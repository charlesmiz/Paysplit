import { describe, expect, it } from 'vitest';
import {
  assertResourceOwnership,
  canAccessAdminArea,
  evaluateCustomerRouteAccess,
  evaluateFinancialEligibility,
} from '../src/lib/security/access-control.ts';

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

  it('permits authenticated email-verified customers into customer routes', () => {
    const decision = evaluateCustomerRouteAccess({
      isAuthenticated: true,
      emailVerified: true,
      requestedPath: '/dashboard',
    });

    expect(decision).toEqual({ allowed: true });
  });

  it('strictly separates customer and administrator access', () => {
    expect(canAccessAdminArea('customer')).toBe(false);
    expect(canAccessAdminArea('admin')).toBe(true);
    expect(canAccessAdminArea('super_admin')).toBe(true);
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
