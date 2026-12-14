import { describe, expect, it } from 'vitest';
import {
  evaluateFinancialEligibility,
  resolveNextOnboardingStep,
} from '../src/lib/security/access-control.ts';

describe('Onboarding Progress & Resume State Machine', () => {
  it('starts at email_verification for newly registered accounts', () => {
    expect(
      resolveNextOnboardingStep({
        emailVerified: false,
        profileBasicsCompleted: false,
        kycIdentityCompleted: false,
        kycLivenessCompleted: false,
      }),
    ).toBe('email_verification');
  });

  it('advances to profile_basics after email verification without repeating verification', () => {
    expect(
      resolveNextOnboardingStep({
        emailVerified: true,
        profileBasicsCompleted: false,
        kycIdentityCompleted: false,
        kycLivenessCompleted: false,
      }),
    ).toBe('profile_basics');
  });

  it('advances to kyc_identity once profile basics are completed', () => {
    expect(
      resolveNextOnboardingStep({
        emailVerified: true,
        profileBasicsCompleted: true,
        kycIdentityCompleted: false,
        kycLivenessCompleted: false,
      }),
    ).toBe('kyc_identity');
  });

  it('keeps onboarding incomplete and financial execution blocked when profile basics are skipped', () => {
    const nextStep = resolveNextOnboardingStep({
      emailVerified: true,
      profileBasicsCompleted: false,
      kycIdentityCompleted: false,
      kycLivenessCompleted: false,
    });
    const eligibility = evaluateFinancialEligibility({
      emailVerifiedAt: new Date().toISOString(),
      accountStatus: 'active',
      profileBasicsCompleted: false,
      kycStatus: 'not_started',
      salaryAccountStatus: 'not_provisioned',
    });

    expect(nextStep).toBe('profile_basics');
    expect(eligibility.isEligible).toBe(false);
    expect(eligibility.blockers).toContain('profile_basics_incomplete');
    expect(eligibility.blockers).toContain('kyc_not_approved');
  });

  it('reaches completed only after both KYC identity and biometric liveness finish', () => {
    expect(
      resolveNextOnboardingStep({
        emailVerified: true,
        profileBasicsCompleted: true,
        kycIdentityCompleted: true,
        kycLivenessCompleted: false,
      }),
    ).toBe('kyc_liveness');

    expect(
      resolveNextOnboardingStep({
        emailVerified: true,
        profileBasicsCompleted: true,
        kycIdentityCompleted: true,
        kycLivenessCompleted: true,
      }),
    ).toBe('completed');
  });
});
