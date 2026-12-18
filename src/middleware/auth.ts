import type { NextFunction, Request, Response } from 'express';
import { adminAuth } from '../lib/firebase-admin.ts';
import {
  assertResourceOwnership,
  isAdminRole,
  isCustomerRole,
} from '../lib/security/access-control.ts';
import {
  resolveSessionFromToken,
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
 * 1. Explicit opaque server session token (`Authorization: Bearer <opaque>`)
 * 2. HttpOnly `paysplit_session` cookie (cleared whenever Firebase sign-in or logout occurs)
 * 3. Firebase ID token JWT (`Authorization: Bearer <jwt>`)
 *
 * Checking the server-issued `paysplit_session` cookie ahead of a Firebase JWT
 * prevents a stale browser-persisted Firebase Google session (for example, an admin
 * account left in IndexedDB) from silently overriding a newly established customer
 * email/password cookie session after page reload.
 */
export async function resolveOptionalAuth(
  req: AuthRequest,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  const bearerToken =
    authHeader && authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : undefined;
  const cookieToken =
    typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
      ? req.cookies[SESSION_COOKIE_NAME]
      : undefined;

  // 1. Opaque server-issued session token in Authorization header (no JWT dots)
  if (bearerToken && !bearerToken.includes('.')) {
    const resolved = await resolveSessionFromToken(bearerToken);
    if (resolved) {
      const context = await getAuthenticatedContextByProfileId(
        resolved.profileId,
      );
      if (context) {
        req.authContext = context;
        req.authSource = 'bearer_session';
        req.rawSessionToken = bearerToken;
        next();
        return;
      }
    }
  }

  // 2. HttpOnly server-issued session cookie
  if (cookieToken) {
    const resolved = await resolveSessionFromToken(cookieToken);
    if (resolved) {
      const context = await getAuthenticatedContextByProfileId(
        resolved.profileId,
      );
      if (context) {
        req.authContext = context;
        req.authSource = 'cookie';
        req.rawSessionToken = cookieToken;
        next();
        return;
      }
    }
  }

  // 3. Firebase ID token JWT in Authorization header
  if (bearerToken && bearerToken.includes('.')) {
    try {
      const decoded = await adminAuth.verifyIdToken(bearerToken);
      const context = await syncFirebaseUserAndHydrate(decoded, 'any');
      req.authContext = context;
      req.authSource = 'firebase';
      next();
      return;
    } catch (error) {
      console.error('Firebase ID token verification failed:', error);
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
    if (req.authContext.profile.accountStatus === 'closed') {
      res.status(403).json({
        error: 'This account has been closed and can no longer be accessed.',
        code: 'ACCOUNT_CLOSED',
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

export function requireCustomer(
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

  if (!isCustomerRole(req.authContext.role)) {
    res.status(403).json({
      error:
        'Customer account authorisation is required for this resource. Administrator sessions cannot access customer workspace endpoints.',
      code: 'FORBIDDEN_CUSTOMER_ONLY',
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
