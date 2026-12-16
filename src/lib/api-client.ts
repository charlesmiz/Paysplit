import { firebaseAuth } from './firebase.ts';
import type {
  AccountReconciliationResultDTO,
  AdminBeneficiaryPayoutDTO,
  AdminCustomerDetailDTO,
  AdminCustomerOverviewDTO,
  AdminPayoutsOverviewDTO,
  AdminRecentInflowDTO,
  AdminSandboxDepositResultDTO,
  AllocationExecutionResponseDTO,
  AllocationExecutionsOverviewDTO,
  AllocationMethod,
  AllocationPreviewResponseDTO,
  AuthenticatedContextDTO,
  BatchReconciliationResultDTO,
  BeneficiaryBankVerificationDTO,
  BeneficiaryDetailDTO,
  BeneficiaryDTO,
  BytidDocumentSandboxOutcome,
  CustomerAnalyticsDTO,
  CustomerDashboardSummaryDTO,
  DestinationType,
  KycLivenessSessionDTO,
  KycLivenessSessionPollDTO,
  KycPassportMode,
  KycStatusResponseDTO,
  LedgerTransactionDTO,
  NigerianIdentityType,
  PayoutBankOptionDTO,
  SalaryAccountStatusResponseDTO,
  SalaryProfileDTO,
  SplitDestinationType,
  SplitRuleDTO,
  WalletDetailDTO,
  WalletDTO,
} from '../shared/types/domain.ts';

/**
 * Held strictly in JavaScript memory (never written to localStorage or sessionStorage).
 * Supplements HttpOnly; Secure; SameSite=None; Partitioned cookies for embedded iframe previews.
 */
let inMemorySessionToken: string | null = null;

export function setMemorySessionToken(token: string | null): void {
  inMemorySessionToken = token;
}

export class ApiRequestError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly fieldErrors?: Record<string, string[]>,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

async function resolveBearerToken(): Promise<string | null> {
  if (inMemorySessionToken) {
    return inMemorySessionToken;
  }
  try {
    await firebaseAuth.authStateReady();
    const user = firebaseAuth.currentUser;
    if (user) {
      return await user.getIdToken();
    }
  } catch {
    // Firebase user not signed in
  }
  return null;
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    body?: unknown;
    explicitBearer?: string;
  } = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  const headers = new Headers();
  headers.set('Accept', 'application/json');
  headers.set('X-Requested-With', 'PaySplitClient');

  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }

  const bearer = options.explicitBearer ?? (await resolveBearerToken());
  if (bearer) {
    headers.set('Authorization', `Bearer ${bearer}`);
  }

  const response = await fetch(path, {
    method,
    headers,
    credentials: 'include',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new ApiRequestError(
      typeof payload?.error === 'string'
        ? payload.error
        : 'Request failed. Please try again.',
      response.status,
      typeof payload?.code === 'string' ? payload.code : undefined,
      payload?.fieldErrors && typeof payload.fieldErrors === 'object'
        ? (payload.fieldErrors as Record<string, string[]>)
        : undefined,
    );
  }

  return payload as T;
}

async function apiDownloadText(path: string): Promise<string> {
  const headers = new Headers();
  headers.set('Accept', 'text/csv');
  headers.set('X-Requested-With', 'PaySplitClient');
  const bearer = await resolveBearerToken();
  if (bearer) {
    headers.set('Authorization', `Bearer ${bearer}`);
  }
  const response = await fetch(path, {
    method: 'GET',
    headers,
    credentials: 'include',
  });
  if (!response.ok) {
    throw new ApiRequestError('Unable to export statement.', response.status);
  }
  return response.text();
}

export const authApi = {
  getSession: () =>
    apiRequest<{
      authenticated: boolean;
      data: AuthenticatedContextDTO | null;
    }>('/api/v1/auth/session'),

  register: async (input: {
    firstName: string;
    lastName: string;
    email: string;
    password: string;
    confirmPassword: string;
  }) => {
    const res = await apiRequest<{
      data: AuthenticatedContextDTO;
      sessionToken?: string;
      previewVerificationPath?: string;
    }>('/api/v1/auth/register', { method: 'POST', body: input });
    if (res.sessionToken) {
      setMemorySessionToken(res.sessionToken);
    }
    return res;
  },

  login: async (input: {
    email: string;
    password: string;
    adminPortal?: boolean;
  }) => {
    const res = await apiRequest<{
      data: AuthenticatedContextDTO;
      sessionToken?: string;
    }>('/api/v1/auth/login', { method: 'POST', body: input });
    if (res.sessionToken) {
      setMemorySessionToken(res.sessionToken);
    }
    return res;
  },

  syncFirebase: async (idToken: string, adminPortal = false) => {
    setMemorySessionToken(null);
    return apiRequest<{ data: AuthenticatedContextDTO }>(
      '/api/v1/auth/firebase',
      {
        method: 'POST',
        body: { adminPortal },
        explicitBearer: idToken,
      },
    );
  },

  logout: async () => {
    try {
      await apiRequest<{ loggedOut: boolean }>('/api/v1/auth/logout', {
        method: 'POST',
      });
    } finally {
      setMemorySessionToken(null);
    }
  },

  verifyEmail: (token: string) =>
    apiRequest<{
      status: 'verified' | 'already_verified';
      data: AuthenticatedContextDTO;
    }>('/api/v1/auth/verify-email', { method: 'POST', body: { token } }),

  resendVerification: (email?: string) =>
    apiRequest<{ sent: boolean; previewVerificationPath?: string }>(
      '/api/v1/auth/verify-email/resend',
      { method: 'POST', body: { email } },
    ),

  forgotPassword: (email: string) =>
    apiRequest<{ sent: boolean; message: string }>(
      '/api/v1/auth/forgot-password',
      { method: 'POST', body: { email } },
    ),

  resetPassword: (input: {
    token: string;
    password: string;
    confirmPassword: string;
  }) =>
    apiRequest<{ reset: boolean }>('/api/v1/auth/reset-password', {
      method: 'POST',
      body: input,
    }),

  saveProfileBasics: (input: { countryCode: string; phoneNumber: string }) =>
    apiRequest<{ data: AuthenticatedContextDTO }>(
      '/api/v1/onboarding/profile-basics',
      { method: 'POST', body: input },
    ),

  skipProfileBasics: () =>
    apiRequest<{ data: AuthenticatedContextDTO }>(
      '/api/v1/onboarding/skip-profile-basics',
      { method: 'POST' },
    ),

  updateProfile: (input: {
    firstName: string;
    lastName: string;
    countryCode?: string;
    phoneNumber?: string;
  }) =>
    apiRequest<{ data: AuthenticatedContextDTO }>('/api/v1/profile', {
      method: 'PATCH',
      body: input,
    }),

  getAdminBootstrapStatus: () =>
    apiRequest<{ hasAdmin: boolean; requiresSecret: boolean }>(
      '/api/v1/admin/bootstrap-status',
    ),

  bootstrapAdmin: async (input: {
    firstName: string;
    lastName: string;
    email: string;
    password: string;
    confirmPassword: string;
    bootstrapSecret?: string;
  }) => {
    const res = await apiRequest<{
      data: AuthenticatedContextDTO;
      sessionToken?: string;
    }>('/api/v1/admin/bootstrap', { method: 'POST', body: input });
    if (res.sessionToken) {
      setMemorySessionToken(res.sessionToken);
    }
    return res;
  },

  getAdminCustomers: () =>
    apiRequest<{
      data: {
        customers: AdminCustomerOverviewDTO[];
        recentInflows: AdminRecentInflowDTO[];
        summary: {
          totalCustomers: number;
          verifiedEmails: number;
          profileBasicsCompleted: number;
          kycApproved: number;
          kycPending: number;
          activeSalaryAccounts: number;
          totalConfirmedInflowsMinor: number;
        };
      };
    }>('/api/v1/admin/customers'),

  getAdminCustomerDetail: (profileId: string) =>
    apiRequest<{ data: AdminCustomerDetailDTO }>(
      `/api/v1/admin/customers/${encodeURIComponent(profileId)}`,
    ),

  reconcileSalaryAccounts: (input?: {
    profileId?: string;
    maxAccounts?: number;
  }) =>
    apiRequest<{ data: BatchReconciliationResultDTO }>(
      '/api/v1/admin/salary-accounts/reconcile',
      { method: 'POST', body: input ?? {} },
    ),

  createAdminSandboxDeposit: (input: {
    profileId: string;
    amountNgn?: number;
    amountMinor?: number;
    reference: string;
    payerName?: string;
    narration?: string;
  }) =>
    apiRequest<{ data: AdminSandboxDepositResultDTO }>(
      '/api/v1/admin/salary-accounts/sandbox-deposit',
      { method: 'POST', body: input },
    ),
};

export const adminPayoutsApi = {
  getOverview: () =>
    apiRequest<{ data: AdminPayoutsOverviewDTO }>('/api/v1/admin/payouts'),

  listBanks: () =>
    apiRequest<{ data: PayoutBankOptionDTO[] }>('/api/v1/admin/payouts/banks'),

  verifyBeneficiary: (reservationId: string, input?: { bankCode?: string }) =>
    apiRequest<{ data: BeneficiaryBankVerificationDTO }>(
      `/api/v1/admin/payouts/reservations/${encodeURIComponent(reservationId)}/verify-beneficiary`,
      { method: 'POST', body: input ?? {} },
    ),

  initiatePayout: (
    reservationId: string,
    input: {
      confirmationToken: string;
      confirmedBeneficiaryName: string;
      narration?: string;
    },
  ) =>
    apiRequest<{ data: AdminBeneficiaryPayoutDTO }>(
      `/api/v1/admin/payouts/reservations/${encodeURIComponent(reservationId)}/initiate`,
      { method: 'POST', body: input },
    ),

  reconcilePayout: (payoutId: string) =>
    apiRequest<{ data: AdminBeneficiaryPayoutDTO }>(
      `/api/v1/admin/payouts/${encodeURIComponent(payoutId)}/reconcile`,
      { method: 'POST', body: {} },
    ),
};

export const kycApi = {
  getStatus: () =>
    apiRequest<{ data: KycStatusResponseDTO }>('/api/v1/kyc/status'),

  startIdentity: (identityType: NigerianIdentityType) =>
    apiRequest<{ data: AuthenticatedContextDTO }>('/api/v1/kyc/identity/start', {
      method: 'POST',
      body: { identityType },
    }),

  verifyIdentity: (input: {
    identityType: NigerianIdentityType;
    identityNumber?: string;
    passportMode?: KycPassportMode;
    documentImageBase64?: string;
    sandboxOutcome?: BytidDocumentSandboxOutcome;
    sandboxFixtureId?: string;
    dateOfBirth?: string;
  }) =>
    apiRequest<{ data: AuthenticatedContextDTO }>(
      '/api/v1/kyc/identity/verify',
      {
        method: 'POST',
        body: input,
      },
    ),

  verifyChallenge: (code: string) =>
    apiRequest<{ data: AuthenticatedContextDTO }>(
      '/api/v1/kyc/challenge/verify',
      {
        method: 'POST',
        body: { code },
      },
    ),

  startLiveness: () =>
    apiRequest<{
      data: AuthenticatedContextDTO;
      livenessSession: KycLivenessSessionDTO;
    }>('/api/v1/kyc/liveness/start', { method: 'POST' }),

  pollLivenessSession: () =>
    apiRequest<{
      data: AuthenticatedContextDTO;
      session: KycLivenessSessionPollDTO;
    }>('/api/v1/kyc/liveness/session'),

  simulateLiveness: (
    outcome: 'passed' | 'failed' | 'expired',
    face?: string,
  ) =>
    apiRequest<{
      data: AuthenticatedContextDTO;
      session: KycLivenessSessionPollDTO;
    }>('/api/v1/kyc/liveness/simulate', {
      method: 'POST',
      body: face ? { outcome, face } : { outcome },
    }),

  submitLiveness: (input: {
    identityNumber?: string;
    selfieImageBase64?: string;
    documentImageBase64?: string;
    sandboxOutcome?: BytidDocumentSandboxOutcome;
    livenessSessionId?: string;
  }) =>
    apiRequest<{ data: AuthenticatedContextDTO }>(
      '/api/v1/kyc/liveness/submit',
      {
        method: 'POST',
        body: input,
      },
    ),

  refreshStatus: () =>
    apiRequest<{ data: AuthenticatedContextDTO }>('/api/v1/kyc/refresh', {
      method: 'POST',
    }),
};

export const salaryAccountApi = {
  getStatus: () =>
    apiRequest<{ data: SalaryAccountStatusResponseDTO }>('/api/v1/salary-account'),

  provision: () =>
    apiRequest<{ data: AuthenticatedContextDTO }>(
      '/api/v1/salary-account/provision',
      { method: 'POST' },
    ),

  refresh: () =>
    apiRequest<{ data: AuthenticatedContextDTO }>(
      '/api/v1/salary-account/refresh',
      { method: 'POST' },
    ),

  reconcile: () =>
    apiRequest<{
      data: {
        reconciliation: AccountReconciliationResultDTO;
        salaryAccountStatus: SalaryAccountStatusResponseDTO;
      };
    }>('/api/v1/salary-account/reconcile', { method: 'POST', body: {} }),
};

export const financeApi = {
  getDashboardSummary: () =>
    apiRequest<{ data: CustomerDashboardSummaryDTO }>(
      '/api/v1/dashboard/summary',
    ),

  getAnalytics: () =>
    apiRequest<{ data: CustomerAnalyticsDTO }>('/api/v1/analytics'),

  getSalaryProfile: () =>
    apiRequest<{ data: SalaryProfileDTO }>('/api/v1/salary-profile'),

  saveSalaryProfile: (input: {
    employerName?: string;
    expectedMonthlySalaryNgn?: number | null;
    paydayDayOfMonth?: number | null;
  }) =>
    apiRequest<{ data: SalaryProfileDTO }>('/api/v1/salary-profile', {
      method: 'PUT',
      body: input,
    }),

  listTransactions: (params?: {
    destinationType?: DestinationType;
    search?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params?.destinationType) qs.set('destinationType', params.destinationType);
    if (params?.search) qs.set('search', params.search);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiRequest<{ data: LedgerTransactionDTO[] }>(
      `/api/v1/transactions${suffix}`,
    );
  },

  exportTransactionsCsv: () => apiDownloadText('/api/v1/transactions/export'),

  listWallets: () => apiRequest<{ data: WalletDTO[] }>('/api/v1/wallets'),

  getWalletDetail: (walletId: string) =>
    apiRequest<{ data: WalletDetailDTO }>(
      `/api/v1/wallets/${encodeURIComponent(walletId)}`,
    ),

  createWallet: (input: {
    name: string;
    category: string;
    targetAmountNgn?: number | null;
    accentColor: string;
  }) =>
    apiRequest<{ data: WalletDTO }>('/api/v1/wallets', {
      method: 'POST',
      body: input,
    }),

  updateWallet: (
    walletId: string,
    input: {
      name?: string;
      category?: string;
      targetAmountNgn?: number | null;
      accentColor?: string;
      status?: 'active' | 'archived';
    },
  ) =>
    apiRequest<{ data: WalletDTO }>(
      `/api/v1/wallets/${encodeURIComponent(walletId)}`,
      { method: 'PATCH', body: input },
    ),

  deleteWallet: (walletId: string) =>
    apiRequest<{ deleted: boolean }>(
      `/api/v1/wallets/${encodeURIComponent(walletId)}`,
      { method: 'DELETE' },
    ),

  listBeneficiaries: () =>
    apiRequest<{ data: BeneficiaryDTO[] }>('/api/v1/beneficiaries'),

  getBeneficiaryDetail: (beneficiaryId: string) =>
    apiRequest<{ data: BeneficiaryDetailDTO }>(
      `/api/v1/beneficiaries/${encodeURIComponent(beneficiaryId)}`,
    ),

  createBeneficiary: (input: {
    bankName: string;
    bankCode?: string;
    accountNumber: string;
    accountName: string;
    category: string;
    defaultNarration?: string;
  }) =>
    apiRequest<{ data: BeneficiaryDTO }>('/api/v1/beneficiaries', {
      method: 'POST',
      body: input,
    }),

  updateBeneficiary: (
    beneficiaryId: string,
    input: {
      bankName?: string;
      bankCode?: string;
      accountNumber?: string;
      accountName?: string;
      category?: string;
      defaultNarration?: string | null;
      status?: 'active' | 'paused';
    },
  ) =>
    apiRequest<{ data: BeneficiaryDTO }>(
      `/api/v1/beneficiaries/${encodeURIComponent(beneficiaryId)}`,
      { method: 'PATCH', body: input },
    ),

  deleteBeneficiary: (beneficiaryId: string) =>
    apiRequest<{ deleted: boolean }>(
      `/api/v1/beneficiaries/${encodeURIComponent(beneficiaryId)}`,
      { method: 'DELETE' },
    ),

  listSplitRules: () =>
    apiRequest<{ data: SplitRuleDTO[] }>('/api/v1/split-rules'),

  createSplitRule: (input: {
    name: string;
    priority: number;
    destinationType: SplitDestinationType;
    walletId?: string | null;
    beneficiaryId?: string | null;
    allocationMethod: AllocationMethod;
    allocationAmountOrPercent: number;
  }) =>
    apiRequest<{ data: SplitRuleDTO }>('/api/v1/split-rules', {
      method: 'POST',
      body: input,
    }),

  updateSplitRule: (
    ruleId: string,
    input: {
      name?: string;
      priority?: number;
      allocationMethod?: AllocationMethod;
      allocationAmountOrPercent?: number;
      status?: 'active' | 'paused';
    },
  ) =>
    apiRequest<{ data: SplitRuleDTO }>(
      `/api/v1/split-rules/${encodeURIComponent(ruleId)}`,
      { method: 'PATCH', body: input },
    ),

  deleteSplitRule: (ruleId: string) =>
    apiRequest<{ deleted: boolean }>(
      `/api/v1/split-rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' },
    ),

  previewAllocation: (input: {
    netInflowMinor?: number;
    netInflowNgn?: string | number;
    currency?: string;
  }) =>
    apiRequest<{ data: AllocationPreviewResponseDTO }>(
      '/api/v1/allocations/preview',
      { method: 'POST', body: input },
    ),

  executeSplit: (input: {
    inflowId?: string;
    providerTransactionRef?: string;
  }) =>
    apiRequest<{ data: AllocationExecutionResponseDTO }>(
      '/api/v1/financial/execute-split',
      { method: 'POST', body: input },
    ),

  listAllocationExecutions: () =>
    apiRequest<{ data: AllocationExecutionsOverviewDTO }>(
      '/api/v1/allocations/executions',
    ),

  getAllocationExecutionDetail: (executionId: string) =>
    apiRequest<{ data: AllocationExecutionResponseDTO }>(
      `/api/v1/allocations/executions/${encodeURIComponent(executionId)}`,
    ),
};
