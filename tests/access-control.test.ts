import fs from 'node:fs';
import path from 'node:path';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LandingPageView } from '../src/components/landing/LandingPageView.tsx';
import {
  AdminShell,
  AuthShell,
  CustomerShell,
} from '../src/components/layout/PaySplitShell.tsx';
import { ThemeProvider } from '../src/context/ThemeContext.tsx';
import {
  assertResourceOwnership,
  canAccessAdminArea,
  evaluateAdminRouteAccess,
  evaluateCustomerRouteAccess,
  evaluateFinancialEligibility,
  isCustomerRole,
} from '../src/lib/security/access-control.ts';
import type { AuthenticatedContextDTO } from '../src/shared/types/domain.ts';

function buildStubContext(
  role: 'customer' | 'admin' | 'super_admin',
): AuthenticatedContextDTO {
  const now = new Date().toISOString();
  return {
    profile: {
      id: `prof-${role}`,
      email: `${role}@paysplit.test`,
      firstName: role === 'customer' ? 'Ada' : 'Ops',
      lastName: role === 'customer' ? 'Okafor' : 'Admin',
      countryCode: 'NG',
      phoneNumber: null,
      emailVerifiedAt: now,
      accountStatus: 'active',
      createdAt: now,
      updatedAt: now,
    },
    role,
    onboarding: {
      emailVerified: true,
      profileBasicsCompleted: true,
      profileBasicsSkipped: false,
      kycIdentityCompleted: true,
      kycLivenessCompleted: true,
      currentStep: 'completed',
      completedAt: now,
    },
    kyc: {
      status: 'approved',
      overallStatus: 'APPROVED',
      tier: 'tier_2',
      identityType: 'BVN',
      identityMaskedValue: '*******1234',
      identityStatus: 'APPROVED',
      identityVerifiedAt: now,
      livenessStatus: 'APPROVED',
      livenessVerifiedAt: now,
      faceMatchStatus: 'APPROVED',
      faceMatchVerifiedAt: now,
      challengeRequired: false,
      challengeExpiresAt: null,
      providerName: 'bytid',
      providerReference: 'ref-1',
      livenessProviderReference: null,
      failureCode: null,
      attemptCount: 1,
      submittedAt: now,
      reviewedAt: now,
      rejectionReason: null,
    },
    salaryAccount: {
      status: 'active',
      currency: 'NGN',
      accountNumber: '9912345678',
      accountName: 'Ada Okafor',
      bankName: 'Wema Bank',
      bankCode: '035',
      providerName: 'hepaid',
      providerReference: 'ref-sa-1',
      failureCode: null,
      failureReason: null,
      provisionedAt: now,
      lastSyncedAt: null,
    },
    financialEligibility: {
      isEligible: true,
      canExecuteSplits: true,
      canReceiveSalary: true,
      blockers: [],
    },
  };
}

describe('Protected Route & Role Access Control', () => {
  it('blocks unauthenticated users from protected customer routes', () => {
    const decision = evaluateCustomerRouteAccess({
      isAuthenticated: false,
      emailVerified: false,
      requestedPath: '/dashboard',
    });

    expect(decision).toEqual({
      allowed: false,
      redirectTo: '/login',
      reason: 'unauthenticated',
    });
  });

  it('blocks email-unverified users from entering onboarding/dashboard', () => {
    const decision = evaluateCustomerRouteAccess({
      isAuthenticated: true,
      emailVerified: false,
      requestedPath: '/onboarding',
    });

    expect(decision).toEqual({
      allowed: false,
      redirectTo: '/verify-email',
      reason: 'email_unverified',
    });
  });

  it('permits authenticated email-verified customers into customer routes and blocks administrator sessions', () => {
    const decision = evaluateCustomerRouteAccess({
      isAuthenticated: true,
      emailVerified: true,
      role: 'customer',
      requestedPath: '/dashboard',
    });

    expect(decision).toEqual({ allowed: true });

    expect(
      evaluateCustomerRouteAccess({
        isAuthenticated: true,
        emailVerified: true,
        role: 'admin',
        requestedPath: '/dashboard',
      }),
    ).toEqual({
      allowed: false,
      redirectTo: '/admin/dashboard',
      reason: 'admin_not_allowed_in_customer_portal',
    });

    expect(
      evaluateCustomerRouteAccess({
        isAuthenticated: true,
        emailVerified: true,
        role: 'super_admin',
        requestedPath: '/onboarding',
      }),
    ).toEqual({
      allowed: false,
      redirectTo: '/admin/dashboard',
      reason: 'admin_not_allowed_in_customer_portal',
    });
  });

  it('strictly separates customer and administrator access', () => {
    expect(isCustomerRole('customer')).toBe(true);
    expect(isCustomerRole('admin')).toBe(false);
    expect(isCustomerRole('super_admin')).toBe(false);
    expect(canAccessAdminArea('customer')).toBe(false);
    expect(canAccessAdminArea('admin')).toBe(true);
    expect(canAccessAdminArea('super_admin')).toBe(true);
  });

  it('protects dedicated /admin/login and /admin/dashboard routes for unauthenticated, customer, and admin users', () => {
    expect(
      evaluateAdminRouteAccess({
        isAuthenticated: false,
        role: null,
        requestedPath: '/admin/dashboard',
      }),
    ).toEqual({
      allowed: false,
      action: 'redirect',
      redirectTo: '/admin/login',
      reason: 'unauthenticated',
    });

    expect(
      evaluateAdminRouteAccess({
        isAuthenticated: false,
        role: null,
        requestedPath: '/admin/login',
      }),
    ).toEqual({ allowed: true });

    expect(
      evaluateAdminRouteAccess({
        isAuthenticated: true,
        role: 'customer',
        requestedPath: '/admin/dashboard',
      }),
    ).toEqual({
      allowed: false,
      action: 'forbidden',
      reason: 'forbidden_customer',
    });

    expect(
      evaluateAdminRouteAccess({
        isAuthenticated: true,
        role: 'admin',
        requestedPath: '/admin/dashboard',
      }),
    ).toEqual({ allowed: true });

    expect(
      evaluateAdminRouteAccess({
        isAuthenticated: true,
        role: 'super_admin',
        requestedPath: '/admin/dashboard',
      }),
    ).toEqual({ allowed: true });

    expect(
      evaluateAdminRouteAccess({
        isAuthenticated: true,
        role: 'admin',
        requestedPath: '/admin/login',
      }),
    ).toEqual({
      allowed: false,
      action: 'redirect',
      redirectTo: '/admin/dashboard',
      reason: 'already_authenticated_admin',
    });

    expect(
      evaluateAdminRouteAccess({
        isAuthenticated: false,
        role: null,
        requestedPath: '/admin',
      }),
    ).toEqual({
      allowed: false,
      action: 'redirect',
      redirectTo: '/admin/login',
      reason: 'unauthenticated',
    });
  });

  it('enforces customer resource ownership isolation', () => {
    expect(
      assertResourceOwnership({
        actorProfileId: 'profile-a',
        actorRole: 'customer',
        resourceOwnerProfileId: 'profile-a',
      }),
    ).toBe(true);

    expect(
      assertResourceOwnership({
        actorProfileId: 'profile-a',
        actorRole: 'customer',
        resourceOwnerProfileId: 'profile-b',
      }),
    ).toBe(false);

    expect(
      assertResourceOwnership({
        actorProfileId: 'profile-admin',
        actorRole: 'admin',
        resourceOwnerProfileId: 'profile-b',
        allowAdminOverride: false,
      }),
    ).toBe(false);

    expect(
      assertResourceOwnership({
        actorProfileId: 'profile-admin',
        actorRole: 'admin',
        resourceOwnerProfileId: 'profile-b',
        allowAdminOverride: true,
      }),
    ).toBe(true);
  });
});

describe('Public Landing Page & Admin Portal Separation', () => {
  it('omits all Admin Portal, Administrator Login, and Admin Dashboard links from LandingPageView while preserving customer actions', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(LandingPageView, { onNavigate: () => {} }),
      ),
    );

    expect(html).not.toMatch(/Admin Portal/i);
    expect(html).not.toMatch(/Administrator Portal/i);
    expect(html).not.toMatch(/Administrator Login/i);
    expect(html).not.toMatch(/Admin Dashboard/i);

    // Public customer navigation and auth CTAs remain intact
    expect(html).toContain('How It Works');
    expect(html).toContain('Wallets &amp; Rules');
    expect(html).toContain('Security');
    expect(html).toContain('Login');
    expect(html).toContain('Get Started');
    expect(html).toContain('Customer Login');
    expect(html).toContain('Create Account');
  });

  it('omits Administrator Portal links from customer AuthShell and CustomerShell', () => {
    const authHtml = renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(AuthShell, {
          title: 'Sign in',
          subtitle: 'Welcome back',
          portalMode: 'customer',
          onNavigate: () => {},
          children: React.createElement('div', null, 'Form'),
        }),
      ),
    );

    expect(authHtml).not.toMatch(/Admin Portal/i);
    expect(authHtml).not.toMatch(/Administrator Portal/i);
    expect(authHtml).not.toMatch(/Administrator Login/i);
    expect(authHtml).not.toMatch(/Admin Dashboard/i);
    expect(authHtml).toContain('Back to Home');

    const customerShellHtml = renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(CustomerShell, {
          authContext: buildStubContext('customer'),
          currentPath: '/dashboard',
          onNavigate: () => {},
          onLogout: async () => {},
          children: React.createElement('div', null, 'Customer Content'),
        }),
      ),
    );

    expect(customerShellHtml).not.toMatch(/Admin Portal/i);
    expect(customerShellHtml).not.toMatch(/Administrator Portal/i);
    expect(customerShellHtml).not.toMatch(/Admin Dashboard/i);
    expect(customerShellHtml).toContain('Dashboard');
    expect(customerShellHtml).toContain('Transactions');
    expect(customerShellHtml).toContain('Destinations');
    expect(customerShellHtml).toContain('Split Rules');
    expect(customerShellHtml).toContain('Analytics');
  });

  it('keeps AdminShell navigation strictly administrative with Funding Requests and no customer workspace nav links', () => {
    const adminShellHtml = renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(AdminShell, {
          authContext: buildStubContext('super_admin'),
          activeSection: 'funding-requests',
          onSelectSection: () => {},
          onNavigate: () => {},
          onLogout: async () => {},
          children: React.createElement('div', null, 'Admin Content'),
        }),
      ),
    );

    expect(adminShellHtml).toContain('Overview');
    expect(adminShellHtml).toContain('Funding Requests');
    expect(adminShellHtml).toContain('Payouts');
    expect(adminShellHtml).toContain('Manage Users');
    expect(adminShellHtml).toContain('Settings');
    expect(adminShellHtml).toContain('Sign out');

    expect(adminShellHtml).not.toContain('Split Rules');
    expect(adminShellHtml).not.toContain('Destinations');
    expect(adminShellHtml).not.toContain('Analytics');
  });

  it('configures Vercel buildCommand and SPA rewrites so direct /admin/login and /admin/dashboard refreshes serve index.html', () => {
    const vercelConfig = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8'),
    ) as {
      buildCommand: string;
      rewrites: Array<{ source: string; destination: string }>;
    };

    expect(vercelConfig.buildCommand).toBe('npm run build:vercel');
    const spaRewrite = vercelConfig.rewrites.find(
      (r) => r.destination === '/index.html',
    );
    expect(spaRewrite).toBeDefined();
    const spaPattern = new RegExp(`^${spaRewrite!.source}$`);
    expect(spaPattern.test('/admin/login')).toBe(true);
    expect(spaPattern.test('/admin/dashboard')).toBe(true);
    expect(spaPattern.test('/api/v1/admin/funding-requests')).toBe(false);
  });
});

describe('Financial Eligibility Separation', () => {
  it('denies financial execution when only email and profile basics are completed', () => {
    const result = evaluateFinancialEligibility({
      emailVerifiedAt: new Date().toISOString(),
      accountStatus: 'active',
      profileBasicsCompleted: true,
      kycStatus: 'pending_submission',
      salaryAccountStatus: 'pending_kyc',
    });

    expect(result.isEligible).toBe(false);
    expect(result.canExecuteSplits).toBe(false);
    expect(result.canReceiveSalary).toBe(false);
    expect(result.blockers).toContain('kyc_not_approved');
    expect(result.blockers).toContain('salary_account_not_provisioned');
  });

  it('enables financial eligibility only when all prerequisites including KYC and salary account are active', () => {
    const result = evaluateFinancialEligibility({
      emailVerifiedAt: new Date().toISOString(),
      accountStatus: 'active',
      profileBasicsCompleted: true,
      kycStatus: 'approved',
      salaryAccountStatus: 'active',
    });

    expect(result.isEligible).toBe(true);
    expect(result.canExecuteSplits).toBe(true);
    expect(result.canReceiveSalary).toBe(true);
    expect(result.blockers).toHaveLength(0);
  });
});

