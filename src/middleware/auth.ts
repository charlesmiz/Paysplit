import type { NextFunction, Request, Response } from 'express';
import { adminAuth } from '../lib/firebase-admin.ts';
import {
  assertResourceOwnership,
  isAdminRole,
} from '../lib/security/access-control.ts';
import {
  resolveProfileIdFromSessionToken,
  syncFirebaseUserAndHydrate,
} from '../modules/auth/auth.service.ts';
import { getAuthenticatedContextByProfileId } from '../modules/users/users.service.ts';
import type { AuthenticatedContextDTO } from '../shared/types/domain.ts';

export const SESSION_COOKIE_NAME = 'paysplit_session';

export interface AuthRequest extends Request {
  authContext?: AuthenticatedContextDTO;
  authSource?: 'cookie' | 'bearer_session' | 'firebase';
  rawSessionToken?: string;
}

export function setSessionCookie(res: Response, rawToken: string): void {
  res.cookie(SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    partitioned: true,
    path: '/',
    maxAge: 1000 * 60 * 60 * 24 * 7,
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    partitioned: true,
    path: '/',
  });
}

/**
 * CSRF defense for cookie-authenticated state-changing requests.
 * Requires either matching Origin/Host or explicit X-Requested-With header.
 */
export function verifyMutationOrigin(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  if (
    req.method === 'GET' ||
    req.method === 'HEAD' ||
    req.method === 'OPTIONS'
  ) {
    next();
    return;
  }

  // Bearer-authenticated requests are immune to browser CSRF
  if (req.headers.authorization?.startsWith('Bearer ')) {
    next();
    return;
  }

  const requestedWith = req.headers['x-requested-with'];
  if (requestedWith === 'XMLHttpRequest' || requestedWith === 'PaySplitClient') {
    next();
    return;
  }

  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === host) {
        next();
        return;
      }
    } catch {
      // Invalid origin URL
    }
  }

  res.status(403).json({
    error: 'Cross-site request blocked.',
    code: 'CSRF_VALIDATION_FAILED',
  });
}

/**
 * Resolves the caller's server-verified identity from:
 * 1. Authorization: Bearer <token> (either Firebase ID token or server session token)
 * 2. HttpOnly paysplit_session cookie
 */
export async function resolveOptionalAuth(
  req: AuthRequest,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  const cookieToken =
    typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
      ? req.cookies[SESSION_COOKIE_NAME]
      : undefined;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token) {
      // First check if token is a server-issued session token (opaque base64url, no JWT dots)
      if (!token.includes('.')) {
        const profileId = await resolveProfileIdFromSessionToken(token);
        if (profileId) {
          const context = await getAuthenticatedContextByProfileId(profileId);
          if (context) {
            req.authContext = context;
            req.authSource = 'bearer_session';
            req.rawSessionToken = token;
            next();
            return;
          }
        }
      } else {
        // JWT format: verify cryptographically as Firebase ID token
        try {
          const decoded = await adminAuth.verifyIdToken(token);
          const context = await syncFirebaseUserAndHydrate(decoded);
          req.authContext = context;
          req.authSource = 'firebase';
          next();
          return;
        } catch (error) {
          console.error('Firebase ID token verification failed:', error);
        }
      }
    }
  }

  if (cookieToken) {
    const profileId = await resolveProfileIdFromSessionToken(cookieToken);
    if (profileId) {
      const context = await getAuthenticatedContextByProfileId(profileId);
      if (context) {
        req.authContext = context;
        req.authSource = 'cookie';
        req.rawSessionToken = cookieToken;
        next();
        return;
      }
    }
  }

  next();
}

export async function requireAuth(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  await resolveOptionalAuth(req, res, () => {
    if (!req.authContext) {
      res.status(401).json({
        error: 'Authentication required. Please sign in to continue.',
        code: 'UNAUTHENTICATED',
      });
      return;
    }
    if (req.authContext.profile.accountStatus === 'suspended') {
      res.status(403).json({
        error: 'This account is suspended.',
        code: 'ACCOUNT_SUSPENDED',
      });
      return;
    }
    next();
  });
}

export function requireVerifiedEmail(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!req.authContext) {
    res.status(401).json({
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    });
    return;
  }

  if (!req.authContext.onboarding.emailVerified) {
    res.status(403).json({
      error: 'Please verify your email address before continuing.',
      code: 'EMAIL_NOT_VERIFIED',
    });
    return;
  }

  next();
}

export function requireAdmin(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!req.authContext) {
    res.status(401).json({
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    });
    return;
  }

  if (!isAdminRole(req.authContext.role)) {
    res.status(403).json({
      error: 'Administrator authorisation is required for this resource.',
      code: 'FORBIDDEN_ADMIN_ONLY',
    });
    return;
  }

  next();
}

export function requireFinancialEligibility(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!req.authContext) {
    res.status(401).json({
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    });
    return;
  }

  if (!req.authContext.financialEligibility.isEligible) {
    res.status(403).json({
      error:
        'Financial execution requires approved KYC verification and an active dedicated salary collection account.',
      code: 'FINANCIAL_ELIGIBILITY_REQUIRED',
      blockers: req.authContext.financialEligibility.blockers,
    });
    return;
  }

  next();
}

export function requireResourceOwner(
  req: AuthRequest,
  res: Response,
  targetProfileId: string,
  allowAdminOverride = false,
): boolean {
  if (!req.authContext) {
    res.status(401).json({ error: 'Authentication required.' });
    return false;
  }

  const permitted = assertResourceOwnership({
    actorProfileId: req.authContext.profile.id,
    actorRole: req.authContext.role,
    resourceOwnerProfileId: targetProfileId,
    allowAdminOverride,
  });

  if (!permitted) {
    res.status(403).json({
      error: 'You do not have permission to access this resource.',
      code: 'RESOURCE_OWNERSHIP_DENIED',
    });
    return false;
  }

  return true;
}
