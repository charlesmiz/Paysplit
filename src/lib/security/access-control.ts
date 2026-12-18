import type {
  AccountStatus,
  FinancialEligibilityBlocker,
  FinancialEligibilityDTO,
  KycStatus,
  OnboardingProgressDTO,
  OnboardingStep,
  SalaryAccountStatus,
  UserRole,
} from '../../shared/types/domain.ts';

/**
 * Access Control Concept 1 & 2: Authorisation Helpers
 * Strict separation between customer and administrator roles.
 */
export function isCustomerRole(role: UserRole): boolean {
  return role === 'customer';
}

export function isAdminRole(role: UserRole): boolean {
  return role === 'admin' || role === 'super_admin';
}

export function canAccessAdminArea(role: UserRole): boolean {
  return isAdminRole(role);
}

/**
 * Enforces strict resource ownership: customers can only access their own records.
 * Administrators may read across customer records only on explicit admin routes.
 */
export function assertResourceOwnership(params: {
  actorProfileId: string;
  actorRole: UserRole;
  resourceOwnerProfileId: string;
  allowAdminOverride?: boolean;
}): boolean {
  if (params.actorProfileId === params.resourceOwnerProfileId) {
    return true;
  }
  if (params.allowAdminOverride && isAdminRole(params.actorRole)) {
    return true;
  }
  return false;
}

/**
 * Access Control Concept 3: Financial Eligibility
 * Distinct from authentication and role authorisation.
 * Email verification or skipping onboarding NEVER grants KYC approval or financial execution.
 */
export function evaluateFinancialEligibility(input: {
  emailVerifiedAt: Date | string | null;
  accountStatus: AccountStatus;
  profileBasicsCompleted: boolean;
  kycStatus: KycStatus;
  kycOverallStatus?: import('../../shared/types/domain.ts').VerificationStatus;
  kycIdentityStatus?: import('../../shared/types/domain.ts').VerificationStatus;
  kycLivenessStatus?: import('../../shared/types/domain.ts').VerificationStatus;
  kycFaceMatchStatus?: import('../../shared/types/domain.ts').VerificationStatus;
  kycSandboxOnly?: boolean;
  salaryAccountStatus: SalaryAccountStatus;
}): FinancialEligibilityDTO {
  const blockers: FinancialEligibilityBlocker[] = [];

  if (!input.emailVerifiedAt) {
    blockers.push('email_not_verified');
  }

  if (input.accountStatus !== 'active') {
    blockers.push('account_not_active');
  }

  if (!input.profileBasicsCompleted) {
    blockers.push('profile_basics_incomplete');
  }

  const kycFullyApproved =
    !input.kycSandboxOnly &&
    input.kycStatus === 'approved' &&
    (input.kycOverallStatus === undefined ||
      input.kycOverallStatus === 'APPROVED') &&
    (input.kycIdentityStatus === undefined ||
      input.kycIdentityStatus === 'APPROVED') &&
    (input.kycLivenessStatus === undefined ||
      input.kycLivenessStatus === 'APPROVED') &&
    (input.kycFaceMatchStatus === undefined ||
      input.kycFaceMatchStatus === 'APPROVED');

  if (!kycFullyApproved) {
    blockers.push('kyc_not_approved');
  }

  if (input.salaryAccountStatus !== 'active') {
    blockers.push('salary_account_not_provisioned');
  }

  const isEligible = blockers.length === 0;

  return {
    isEligible,
    canExecuteSplits: isEligible,
    canReceiveSalary:
      kycFullyApproved && input.salaryAccountStatus === 'active',
    blockers,
  };
}

/**
 * Computes the next required onboarding step so completed steps are never repeated,
 * while skipped steps still require completion before KYC or financial activation.
 */
export function resolveNextOnboardingStep(
  progress: Pick<
    OnboardingProgressDTO,
    | 'emailVerified'
    | 'profileBasicsCompleted'
    | 'kycIdentityCompleted'
    | 'kycLivenessCompleted'
  >,
): OnboardingStep {
  if (!progress.emailVerified) {
    return 'email_verification';
  }
  if (!progress.profileBasicsCompleted) {
    return 'profile_basics';
  }
  if (!progress.kycIdentityCompleted) {
    return 'kyc_identity';
  }
  if (!progress.kycLivenessCompleted) {
    return 'kyc_liveness';
  }
  return 'completed';
}

/**
 * Determines whether a user can enter customer workspace routes (dashboard/settings).
 * Unverified users are blocked from accessing profile setup as a completed step
 * and redirected to email verification.
 */
export function evaluateCustomerRouteAccess(input: {
  isAuthenticated: boolean;
  emailVerified: boolean;
  role?: UserRole | null;
  requestedPath: string;
}): { allowed: true } | { allowed: false; redirectTo: string; reason: string } {
  if (!input.isAuthenticated) {
    return {
      allowed: false,
      redirectTo: '/login',
      reason: 'unauthenticated',
    };
  }

  if (input.role && !isCustomerRole(input.role)) {
    return {
      allowed: false,
      redirectTo: '/admin/dashboard',
      reason: 'admin_not_allowed_in_customer_portal',
    };
  }

  if (!input.emailVerified) {
    return {
      allowed: false,
      redirectTo: '/verify-email',
      reason: 'email_unverified',
    };
  }

  return { allowed: true };
}

/**
 * Determines route access for dedicated administrator portal paths (/admin, /admin/login, /admin/dashboard).
 * - Unauthenticated visitors to /admin or /admin/dashboard redirect to /admin/login.
 * - Authenticated customers are strictly denied access to /admin/dashboard.
 * - Authenticated admins/super_admins are allowed into /admin/dashboard and redirected there from /admin or /admin/login.
 */
export function evaluateAdminRouteAccess(input: {
  isAuthenticated: boolean;
  role: UserRole | null;
  requestedPath: string;
}):
  | { allowed: true }
  | { allowed: false; action: 'redirect'; redirectTo: string; reason: string }
  | { allowed: false; action: 'forbidden'; reason: string } {
  const isAdmin = Boolean(
    input.isAuthenticated && input.role && canAccessAdminArea(input.role),
  );

  if (input.requestedPath === '/admin' || input.requestedPath === '/admin/') {
    return {
      allowed: false,
      action: 'redirect',
      redirectTo: isAdmin ? '/admin/dashboard' : '/admin/login',
      reason: isAdmin ? 'admin_root_redirect' : 'unauthenticated',
    };
  }

  if (input.requestedPath === '/admin/login') {
    if (isAdmin) {
      return {
        allowed: false,
        action: 'redirect',
        redirectTo: '/admin/dashboard',
        reason: 'already_authenticated_admin',
      };
    }
    return { allowed: true };
  }

  if (input.requestedPath === '/admin/dashboard') {
    if (!input.isAuthenticated) {
      return {
        allowed: false,
        action: 'redirect',
        redirectTo: '/admin/login',
        reason: 'unauthenticated',
      };
    }
    if (!isAdmin) {
      return {
        allowed: false,
        action: 'forbidden',
        reason: 'forbidden_customer',
      };
    }
    return { allowed: true };
  }

  return { allowed: true };
}

