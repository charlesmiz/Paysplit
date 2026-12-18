export type UserRole = 'customer' | 'admin' | 'super_admin';

export type AccountStatus =
  | 'pending_verification'
  | 'active'
  | 'restricted'
  | 'suspended'
  | 'closed';

export type OnboardingStep =
  | 'email_verification'
  | 'profile_basics'
  | 'kyc_identity'
  | 'kyc_liveness'
  | 'completed';

export type KycStatus =
  | 'not_started'
  | 'pending_submission'
  | 'in_review'
  | 'approved'
  | 'rejected'
  | 'expired';

export type VerificationStatus =
  | 'NOT_STARTED'
  | 'IN_PROGRESS'
  | 'PENDING_REVIEW'
  | 'ACTION_REQUIRED'
  | 'APPROVED'
  | 'REJECTED'
  | 'REVERIFICATION_REQUIRED';

export type NigerianIdentityType = 'BVN' | 'NIN' | 'PASSPORT';
export type KycPassportMode = 'nigerian_registry' | 'document_inspection';
export type BytidDocumentSandboxOutcome =
  | 'verified'
  | 'unreadable'
  | 'expired'
  | 'tampered'
  | 'not_in_registry'
  | 'other_person'
  | 'face_mismatch';

export type AppModeState = 'sandbox' | 'unconfigured' | 'live' | 'invalid';

export type KycProviderDiagnosticCode =
  | 'MISSING_BYTID_API_KEY'
  | 'INVALID_BYTID_API_KEY_FORMAT'
  | 'BYTID_LIVE_KEY_FORBIDDEN'
  | 'PAYSPLIT_SANDBOX_MODE_REQUIRED'
  | 'BYTID_SANDBOX_CONFIGURED'
  | 'DOJAH_NOT_CONFIGURED'
  | 'DOJAH_SANDBOX_CONFIGURED'
  | 'UNSUPPORTED_KYC_PROVIDER';

export type ProviderSandboxDiagnosticCode =
  | 'PAYSPLIT_SANDBOX_MODE_REQUIRED'
  | 'PAYSPLIT_LIVE_MODE_FORBIDDEN'
  | 'HEPAID_ENV_REQUIRED'
  | 'HEPAID_LIVE_ENV_FORBIDDEN'
  | 'HEPAID_INVALID_BASE_URL'
  | 'HEPAID_LIVE_URL_FORBIDDEN'
  | 'HEPAID_MISSING_CREDENTIALS'
  | 'HEPAID_LIVE_KEY_FORBIDDEN'
  | 'HEPAID_SANDBOX_CONFIGURED';

export type SalaryAccountStatus =
  | 'not_provisioned'
  | 'pending_kyc'
  | 'provisioning'
  | 'active'
  | 'frozen'
  | 'closed'
  | 'failed';

export type SalaryInflowStatus = 'pending' | 'confirmed' | 'failed' | 'reversed';
export type LedgerDirection = 'credit' | 'debit';
export type LedgerOwnerScope = 'customer' | 'system';
export type LedgerAccountType = 'provider_collection_clearing';
export type LedgerJournalType =
  | 'salary_inflow'
  | 'wallet_allocation'
  | 'beneficiary_reservation'
  | 'beneficiary_payout'
  | 'salary_allocation'
  | 'internal_transfer'
  | 'reversal';
export type CustomerDestinationType =
  | 'salary_account'
  | 'wallet'
  | 'beneficiary'
  | 'beneficiary_reserve';
export type SystemDestinationType = 'provider_collection_clearing';
export type DestinationType = CustomerDestinationType | SystemDestinationType;
export type TransactionStatus = 'pending' | 'confirmed' | 'failed';
export type LedgerEntryStatus = TransactionStatus;
export type WalletStatus = 'active' | 'archived';
export type BeneficiaryStatus = 'active' | 'paused';
export type SplitDestinationType = 'wallet' | 'beneficiary';
export type AllocationMethod = 'fixed' | 'percentage';
export type SplitRuleStatus = 'draft' | 'active' | 'paused';
export type AllocationExecutionStatus =
  | 'processing'
  | 'completed'
  | 'partially_completed'
  | 'failed';
export type BeneficiaryReservationStatus =
  | 'reserved_pending_payout'
  | 'payout_initiated'
  | 'paid'
  | 'released'
  | 'failed';
export type BeneficiaryPayoutStatus =
  | 'initiated'
  | 'pending'
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'reversed';

export interface NotificationPreferencesDTO {
  salaryArrivalAlerts: boolean;
  disbursementReceipts: boolean;
  failedTransferAlerts: boolean;
  kycStatusUpdates: boolean;
  monthlySplitSummary: boolean;
}

export interface ProfileDTO {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  countryCode: string | null;
  phoneNumber: string | null;
  emailVerifiedAt: string | null;
  accountStatus: AccountStatus;
  notificationPreferences?: NotificationPreferencesDTO;
  createdAt: string;
  updatedAt: string;
}

export interface OnboardingProgressDTO {
  currentStep: OnboardingStep;
  emailVerified: boolean;
  profileBasicsCompleted: boolean;
  profileBasicsSkipped: boolean;
  kycIdentityCompleted: boolean;
  kycLivenessCompleted: boolean;
  completedAt: string | null;
}

export interface KycSummaryDTO {
  status: KycStatus;
  overallStatus: VerificationStatus;
  identityType: NigerianIdentityType | null;
  identityStatus: VerificationStatus;
  identityMaskedValue: string | null;
  identityVerifiedAt: string | null;
  livenessStatus: VerificationStatus;
  livenessVerifiedAt: string | null;
  faceMatchStatus: VerificationStatus;
  faceMatchVerifiedAt: string | null;
  challengeRequired: boolean;
  challengeExpiresAt: string | null;
  providerName: string | null;
  providerReference: string | null;
  livenessProviderReference: string | null;
  failureCode: string | null;
  attemptCount: number;
  tier: string;
  submittedAt: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
}

export interface KycAuditEventDTO {
  id: string;
  eventType: string;
  actorType: string;
  previousOverallStatus: VerificationStatus | null;
  nextOverallStatus: VerificationStatus;
  previousIdentityStatus: VerificationStatus | null;
  nextIdentityStatus: VerificationStatus;
  previousLivenessStatus: VerificationStatus | null;
  nextLivenessStatus: VerificationStatus;
  previousFaceMatchStatus: VerificationStatus | null;
  nextFaceMatchStatus: VerificationStatus;
  providerName: string | null;
  providerReference: string | null;
  reasonCode: string | null;
  summary: string;
  createdAt: string;
}

export interface KycLivenessSessionDTO {
  providerName: string;
  providerReference: string;
  captureMode: 'camera_selfie' | 'hosted_redirect';
  instructions: string[];
  sessionId?: string | null;
  hostedUrl?: string | null;
  expiresAt?: string | null;
}

export interface KycLivenessSessionPollDTO {
  sessionId: string;
  reference: string | null;
  sessionStatus: 'pending' | 'in_progress' | 'passed' | 'failed' | 'expired';
  livenessStatus: VerificationStatus;
  usableForFaceMatch: boolean;
  expiresAt: string | null;
  failureCode: string | null;
  rejectionReason: string | null;
  summary: string;
}

export type BytidSandboxScenario =
  | 'verified_success'
  | 'verified_alternative'
  | 'face_match_mismatch'
  | 'identity_not_found'
  | 'registry_failure';

export interface KycSandboxFixtureDTO {
  id: string;
  label: string;
  scenario: BytidSandboxScenario;
  suffix: string;
  expectedFirstName: string;
  expectedLastName: string;
  expectedDisplayName: string;
  dateOfBirth: string | null;
  bvnTestNumber: string;
  ninTestNumber: string;
  expectedIdentityOutcome: string;
  expectedFaceMatchOutcome: string;
  notes: string;
}

export interface KycSandboxGuideDTO {
  providerName: 'bytid';
  defaultFixtureId: string;
  accountProfileName: string;
  disclaimer: string;
  numberGenerationNote: string;
  fixtures: KycSandboxFixtureDTO[];
}

export interface KycStatusResponseDTO {
  kyc: KycSummaryDTO;
  onboarding: OnboardingProgressDTO;
  financialEligibility: FinancialEligibilityDTO;
  provider: {
    name: string;
    configured: boolean;
    environment: 'sandbox' | 'production';
    supportedIdentityTypes: NigerianIdentityType[];
    faceMatchSupported: boolean;
    livenessMode: 'passive_image_pad' | 'active_challenge' | 'hosted_active_liveness';
    supportsSandboxSimulation?: boolean;
    supportsPassportRegistry?: boolean;
    supportsPassportDocumentSandbox?: boolean;
    diagnosticCode: KycProviderDiagnosticCode;
    diagnosticMessage: string;
    appMode: AppModeState;
  };
  sandboxGuide?: KycSandboxGuideDTO | null;
  auditEvents: KycAuditEventDTO[];
}

export interface SalaryAccountSummaryDTO {
  status: SalaryAccountStatus;
  currency: string;
  accountNumber: string | null;
  accountName: string | null;
  bankName: string | null;
  bankCode: string | null;
  providerName: string | null;
  providerReference: string | null;
  failureCode: string | null;
  failureReason: string | null;
  provisionedAt: string | null;
  lastSyncedAt: string | null;
}

export interface SalaryAccountStatusResponseDTO {
  salaryAccount: SalaryAccountSummaryDTO;
  financialEligibility: FinancialEligibilityDTO;
  confirmedBalanceMinor: number;
  totalConfirmedInflowsMinor: number;
  confirmedInflowCount: number;
  provider: {
    name: string;
    configured: boolean;
    webhookConfigured: boolean;
    environment: 'sandbox' | 'production';
    missingEnvVars: string[];
    diagnosticCode?: ProviderSandboxDiagnosticCode;
    diagnosticMessage?: string;
    appMode?: AppModeState;
  };
  recentInflows: SalaryInflowDTO[];
}

export interface SalaryProfileDTO {
  employerName: string | null;
  expectedMonthlySalaryMinor: number | null;
  paydayDayOfMonth: number | null;
  currency: string;
  updatedAt: string | null;
}

export interface SalaryInflowDTO {
  id: string;
  providerName: string;
  providerTransactionRef: string;
  amountMinor: number;
  currency: string;
  status: SalaryInflowStatus;
  payerName: string | null;
  payerAccountMasked: string | null;
  payerBankName: string | null;
  narration: string | null;
  confirmedAt: string | null;
  createdAt: string;
}

export interface LedgerTransactionDTO {
  id: string;
  reference: string;
  entryType?: string;
  direction: LedgerDirection;
  category: string;
  destinationType: DestinationType;
  destinationId: string | null;
  destinationLabel: string;
  amountMinor: number;
  currency: string;
  status: TransactionStatus;
  inflowId: string | null;
  allocationExecutionId?: string | null;
  providerReference: string | null;
  narration: string | null;
  occurredAt: string;
  createdAt: string;
  /** Enriched FR-23 detail metadata (null when not applicable; never fabricated) */
  feeMinor?: number | null;
  grossAmountMinor?: number | null;
  sourceAccountLabel?: string | null;
  splitRuleId?: string | null;
  splitRuleName?: string | null;
  allocationExecutionRef?: string | null;
  inflowReference?: string | null;
}

export interface WalletDTO {
  id: string;
  name: string;
  category: string;
  description: string | null;
  targetAmountMinor: number | null;
  accentColor: string;
  balanceMinor: number;
  status: WalletStatus;
  linkedRulesCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WalletDetailDTO {
  wallet: WalletDTO;
  totalAllocatedMinor: number;
  totalMovedOutMinor: number;
  linkedRules: SplitRuleDTO[];
  transactions: LedgerTransactionDTO[];
}

export interface WalletWithdrawalResultDTO {
  wallet: WalletDTO;
  amountMinor: number;
  feeMinor?: number;
  currency: string;
  journalGroupId: string;
  reference: string;
  idempotencyKey?: string;
  idempotencyStatus?: 'executed' | 'already_executed';
  newWalletBalanceMinor: number;
  newSpendableBalanceMinor: number;
  narration: string;
  occurredAt: string;
}

export interface CustomerBankVerificationDTO {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountNumberMasked: string;
  accountName: string;
  providerMode: 'Test' | 'Live';
}

export interface BeneficiaryDTO {
  id: string;
  bankName: string;
  bankCode: string | null;
  accountNumber: string;
  accountNumberMasked: string;
  accountName: string;
  category: string;
  defaultNarration: string | null;
  status: BeneficiaryStatus;
  linkedRulesCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface BeneficiaryDetailDTO {
  beneficiary: BeneficiaryDTO;
  totalAllocatedMinor: number;
  linkedRules: SplitRuleDTO[];
  transactions: LedgerTransactionDTO[];
}

export interface SplitRuleDTO {
  id: string;
  name: string;
  priority: number;
  destinationType: SplitDestinationType;
  walletId: string | null;
  beneficiaryId: string | null;
  destinationName: string;
  allocationMethod: AllocationMethod;
  /** Minor units (kobo) when fixed, basis points (1..10000) when percentage */
  allocationValue: number;
  status: SplitRuleStatus;
  allocatedThisMonthMinor: number;
  createdAt: string;
  updatedAt: string;
}

export interface CashFlowMonthPointDTO {
  monthKey: string;
  monthLabel: string;
  confirmedInflowMinor: number;
  allocatedOutflowMinor: number;
}

export interface SalaryPartitionSliceDTO {
  label: string;
  category: 'wallets' | 'beneficiaries' | 'spend_remainder';
  amountMinor: number;
  percentage: number;
  color: string;
}

export type AllocationExecutionKind =
  | 'internal_wallet_allocation'
  | 'planned_external_payout';

export interface SplitRuleExecutionHistoryItemDTO {
  executionId: string;
  inflowId: string;
  inflowProviderRef: string;
  executedAt: string;
  triggerType: AllocationTriggerType;
  executionStatus: AllocationExecutionStatus;
  outcome: 'allocated' | 'skipped' | 'failed';
  skipReason: AllocationSkipReason | null;
  failureReason: string | null;
  requestedAmountMinor: number;
  allocatedAmountMinor: number;
  currency: string;
  destinationName: string;
  destinationType: SplitDestinationType;
}

export interface SplitRuleDetailDTO {
  rule: SplitRuleDTO;
  history: SplitRuleExecutionHistoryItemDTO[];
  pagination: {
    limit: number;
    offset: number;
    total: number;
    hasMore: boolean;
  };
}

export type AllocationSkipReason =
  | 'RULE_DRAFT'
  | 'RULE_PAUSED'
  | 'INVALID_DESTINATION'
  | 'WALLET_ARCHIVED'
  | 'BENEFICIARY_PAUSED'
  | 'INVALID_ALLOCATION_VALUE'
  | 'ZERO_COMPUTED_AMOUNT'
  | 'INSUFFICIENT_REMAINING_FUNDS'
  | 'STOPPED_AFTER_SHORTFALL';

export interface AllocationRuleEvaluationDTO {
  ruleId: string;
  ruleName: string;
  priority: number;
  destinationType: SplitDestinationType;
  executionKind: AllocationExecutionKind;
  destinationId: string | null;
  destinationName: string;
  allocationMethod: AllocationMethod;
  /** Minor units (kobo) when fixed, basis points (1..10000) when percentage */
  allocationValue: number;
  ruleStatus: SplitRuleStatus;
  outcome: 'allocated' | 'skipped';
  skipReason: AllocationSkipReason | null;
  requestedAmountMinor: number;
  allocatedAmountMinor: number;
  remainingBeforeMinor: number;
  remainingAfterMinor: number;
  shortfallMinor: number;
}

export interface PlannedWalletAllocationItemDTO {
  ruleId: string;
  ruleName: string;
  priority: number;
  walletId: string;
  walletName: string;
  amountMinor: number;
  status: 'planned_internal_not_executed';
}

export interface PlannedBeneficiaryPayoutItemDTO {
  ruleId: string;
  ruleName: string;
  priority: number;
  beneficiaryId: string;
  beneficiaryName: string;
  bankName: string;
  amountMinor: number;
  status: 'planned_external_not_initiated';
}

export interface AllocationPreviewSummaryDTO {
  totalRequestedCommitmentsMinor: number;
  totalAllocatedMinor: number;
  totalAllocatedToWalletsMinor: number;
  totalPlannedForBeneficiariesMinor: number;
  unallocatedRemainderMinor: number;
  isOvercommitted: boolean;
  overcommitmentMinor: number;
  shortfallTriggered: boolean;
  shortfallRuleId: string | null;
  shortfallAmountMinor: number;
  evaluatedRulesCount: number;
  allocatedRulesCount: number;
  skippedRulesCount: number;
}

export type AllocationShortfallPolicy =
  | 'skip_and_continue'
  | 'full_rule_atomic_stop';

export type AllocationTriggerType = 'automatic' | 'manual';

export interface AllocationPreviewResponseDTO {
  mode: 'preview_only';
  executed: false;
  sideEffectsPerformed: false;
  currency: 'NGN';
  inputSource: 'explicit_net_inflow' | 'expected_monthly_salary_estimate';
  isEstimate: boolean;
  netInflowMinor: number;
  shortfallPolicy: AllocationShortfallPolicy;
  summary: AllocationPreviewSummaryDTO;
  evaluations: AllocationRuleEvaluationDTO[];
  walletAllocations: PlannedWalletAllocationItemDTO[];
  plannedBeneficiaryPayouts: PlannedBeneficiaryPayoutItemDTO[];
  partitionSlices: SalaryPartitionSliceDTO[];
  financialEligibility: FinancialEligibilityDTO;
}

export interface ExecutedWalletAllocationItemDTO {
  ruleId: string;
  ruleName: string;
  priority: number;
  walletId: string;
  walletName: string;
  amountMinor: number;
  status: 'completed_internal_transfer';
  ledgerDebitReference: string;
  ledgerCreditReference: string;
}

export interface BeneficiaryReservationDTO {
  reservationId: string;
  allocationExecutionId: string;
  inflowId: string;
  ruleId: string;
  ruleName: string;
  priority: number;
  beneficiaryId: string;
  beneficiaryName: string;
  bankName: string;
  accountNumberMasked: string;
  amountMinor: number;
  currency: string;
  status: BeneficiaryReservationStatus;
  externalPayoutInitiated: boolean;
  journalGroupId: string;
  ledgerDebitReference: string;
  ledgerCreditReference: string;
  narration: string | null;
  reservedAt: string;
}

export interface AllocationExecutionAccountingSummaryDTO {
  journalGroupId: string | null;
  ledgerEntryCount: number;
  totalDebitsMinor: number;
  totalCreditsMinor: number;
  balanced: true;
  totalConfirmedFundsMinor: number;
  internalWalletSavingsMinor: number;
  reservedBeneficiaryCommitmentsMinor: number;
  spendableBalanceMinor: number;
  settledBeneficiaryPayoutsMinor: number;
  externalBeneficiaryPayoutsInitiated: false;
}

export interface AllocationExecutionSummaryDTO {
  executionId: string;
  inflowId: string;
  salaryInflowRef: string;
  status: AllocationExecutionStatus;
  triggerType: AllocationTriggerType;
  currency: 'NGN';
  inflowNetAmountMinor: number;
  totalAllocatedMinor: number;
  totalWalletAllocatedMinor: number;
  totalBeneficiaryReservedMinor: number;
  spendableRemainderMinor: number;
  shortfallTriggered: boolean;
  evaluatedRulesCount: number;
  allocatedRulesCount: number;
  skippedRulesCount: number;
  executedAt: string | null;
  createdAt: string;
}

export interface AllocationExecutionResponseDTO {
  executionId: string;
  inflowId: string;
  salaryInflowRef: string;
  status: AllocationExecutionStatus;
  triggerType: AllocationTriggerType;
  idempotencyStatus: 'executed' | 'already_executed';
  currency: 'NGN';
  inflowNetAmountMinor: number;
  shortfallPolicy: AllocationShortfallPolicy;
  walletAllocationsCompleted: ExecutedWalletAllocationItemDTO[];
  beneficiaryReservations: BeneficiaryReservationDTO[];
  skippedRules: AllocationRuleEvaluationDTO[];
  evaluations: AllocationRuleEvaluationDTO[];
  spendableRemainderMinor: number;
  accountingSummary: AllocationExecutionAccountingSummaryDTO;
  summary: {
    totalRequestedCommitmentsMinor: number;
    totalAllocatedMinor: number;
    totalAllocatedToWalletsMinor: number;
    totalReservedForBeneficiariesMinor: number;
    unallocatedRemainderMinor: number;
    isOvercommitted: boolean;
    overcommitmentMinor: number;
    shortfallTriggered: boolean;
    shortfallRuleId: string | null;
    shortfallAmountMinor: number;
    evaluatedRulesCount: number;
    allocatedRulesCount: number;
    skippedRulesCount: number;
  };
  executedAt: string;
  createdAt: string;
}

export interface ExecuteSplitInflowCandidateDTO {
  id: string;
  providerName: string;
  providerTransactionRef: string;
  netAmountMinor: number;
  currency: string;
  status: SalaryInflowStatus;
  payerName: string | null;
  narration: string | null;
  confirmedAt: string | null;
  createdAt: string;
  executionStatus: 'unallocated' | AllocationExecutionStatus;
  executionId: string | null;
  executedAt: string | null;
}

export interface AllocationExecutionsOverviewDTO {
  balances: {
    totalConfirmedFundsMinor: number;
    internalWalletSavingsMinor: number;
    reservedBeneficiaryCommitmentsMinor: number;
    spendableBalanceMinor: number;
    settledBeneficiaryPayoutsMinor: number;
    totalConfirmedInflowsMinor: number;
  };
  inflows: ExecuteSplitInflowCandidateDTO[];
  executions: AllocationExecutionSummaryDTO[];
  pendingReservations: BeneficiaryReservationDTO[];
}

export interface CustomerDashboardSummaryDTO {
  confirmedBalanceMinor: number;
  spendableBalanceMinor: number;
  reservedBeneficiaryBalanceMinor: number;
  totalCustomerFundsMinor: number;
  totalConfirmedInflowsMinor: number;
  totalInWalletsMinor: number;
  plannedMonthlyAllocationMinor: number;
  plannedSpendRemainderMinor: number;
  plannedWalletAllocationMinor: number;
  plannedBeneficiaryPayoutMinor: number;
  plannedAllocationIsEstimate: boolean;
  plannedAllocationBasis: 'estimated_salary' | 'not_configured';
  plannedAllocationOvercommitted: boolean;
  plannedAllocationOvercommitmentMinor: number;
  expectedMonthlySalaryMinor: number | null;
  expectedNextSplitDate: string | null;
  fundStatus: 'available' | 'awaiting_deposit' | 'unavailable';
  salaryAccount: SalaryAccountSummaryDTO;
  salaryProfile: SalaryProfileDTO;
  cashFlowSeries: CashFlowMonthPointDTO[];
  partitionSlices: SalaryPartitionSliceDTO[];
  recentTransactions: LedgerTransactionDTO[];
  wallets: WalletDTO[];
  pendingBeneficiaryReservations: BeneficiaryReservationDTO[];
  eligibleConfirmedInflows: ExecuteSplitInflowCandidateDTO[];
  recentExecutions: AllocationExecutionSummaryDTO[];
  activeSplitRulesCount: number;
  savedBeneficiariesCount: number;
  providerStatus: {
    name: string;
    configured: boolean;
    environment: 'sandbox' | 'production';
  };
}

export type AnalyticsPeriod = '3m' | '6m' | '12m' | 'custom';

export interface AnalyticsBreakdownItemDTO {
  id: string;
  label: string;
  type: 'wallet' | 'beneficiary' | 'category';
  category: string;
  amountMinor: number;
  transactionCount: number;
  percentage: number;
  color: string;
}

export interface CustomerAnalyticsDTO {
  period: AnalyticsPeriod;
  dateFrom: string;
  dateTo: string;
  totalConfirmedInflowMinor: number;
  totalFundsDistributedMinor: number;
  ruleExecutionSuccessRate: number | null;
  monthlyTargetAttainmentRate: number | null;
  plannedAllocationIsEstimate: boolean;
  cashFlowSeries: CashFlowMonthPointDTO[];
  /** Estimated future monthly split plan (preview only — NOT historical payouts) */
  partitionSlices: SalaryPartitionSliceDTO[];
  /** Actual confirmed historical disbursements within the selected date window */
  historicalDisbursements: {
    totalMinor: number;
    transactionCount: number;
    byWallet: AnalyticsBreakdownItemDTO[];
    byBeneficiary: AnalyticsBreakdownItemDTO[];
    byCategory: AnalyticsBreakdownItemDTO[];
  };
}

export interface AccountClosureBlockerDTO {
  code:
    | 'NON_ZERO_SALARY_BALANCE'
    | 'NON_ZERO_WALLET_BALANCE'
    | 'ACTIVE_BENEFICIARY_RESERVATIONS'
    | 'PENDING_TRANSACTIONS'
    | 'PENDING_INFLOWS'
    | 'PENDING_FUNDING_REQUESTS';
  message: string;
  amountMinor?: number;
  count?: number;
}

export interface AccountClosureCheckDTO {
  canClose: boolean;
  blockers: AccountClosureBlockerDTO[];
  summary: {
    spendableBalanceMinor: number;
    totalWalletBalanceMinor: number;
    reservedBeneficiaryBalanceMinor: number;
    pendingTransactionsCount: number;
    pendingInflowsCount: number;
    activeFundingRequestsCount: number;
  };
}

export interface AccountClosureResultDTO {
  closed: true;
  closedAt: string;
  pausedRulesCount: number;
  revokedSessionsCount: number;
  ledgerPreserved: true;
}

export type FinancialEligibilityBlocker =
  | 'email_not_verified'
  | 'account_not_active'
  | 'profile_basics_incomplete'
  | 'kyc_not_approved'
  | 'salary_account_not_provisioned';

export interface FinancialEligibilityDTO {
  isEligible: boolean;
  canExecuteSplits: boolean;
  canReceiveSalary: boolean;
  blockers: FinancialEligibilityBlocker[];
}

export interface AuthenticatedContextDTO {
  profile: ProfileDTO;
  role: UserRole;
  onboarding: OnboardingProgressDTO;
  kyc: KycSummaryDTO;
  salaryAccount: SalaryAccountSummaryDTO;
  financialEligibility: FinancialEligibilityDTO;
}

export interface AdminCustomerOverviewDTO {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  countryCode: string | null;
  role: UserRole;
  accountStatus: AccountStatus;
  emailVerified: boolean;
  onboardingStep: OnboardingStep;
  profileBasicsCompleted: boolean;
  kycStatus: KycStatus;
  kycOverallStatus: VerificationStatus;
  kycIdentityType: NigerianIdentityType | null;
  kycIdentityStatus: VerificationStatus;
  kycLivenessStatus: VerificationStatus;
  kycFaceMatchStatus: VerificationStatus;
  salaryAccountStatus: SalaryAccountStatus;
  salaryAccountNumber: string | null;
  salaryAccountBankName: string | null;
  totalConfirmedInflowsMinor: number;
  expectedMonthlySalaryMinor: number | null;
  paydayDayOfMonth: number | null;
  activeWalletsCount: number;
  activeSplitRulesCount: number;
  savedBeneficiariesCount: number;
  createdAt: string;
}

export interface AdminRecentInflowDTO {
  id: string;
  profileId: string;
  customerName: string;
  customerEmail: string;
  providerTransactionRef: string;
  amountMinor: number;
  currency: string;
  status: SalaryInflowStatus;
  payerName: string | null;
  confirmedAt: string | null;
  createdAt: string;
}

export interface AdminCustomerDetailDTO {
  context: AuthenticatedContextDTO;
  salaryProfile: SalaryProfileDTO;
  confirmedBalanceMinor: number;
  totalConfirmedInflowsMinor: number;
  transactions: LedgerTransactionDTO[];
  inflows: SalaryInflowDTO[];
  splitRules: SplitRuleDTO[];
  wallets: WalletDTO[];
  beneficiaries: BeneficiaryDTO[];
  kycAuditEvents: KycAuditEventDTO[];
  allocationExecutions?: AllocationExecutionSummaryDTO[];
  sandboxDepositEnabled?: boolean;
}

export interface AdminSandboxDepositResultDTO {
  inflowId: string;
  profileId: string;
  salaryAccountId: string;
  providerName: 'sandbox_admin_deposit';
  providerMode: 'Test';
  providerTransactionRef: string;
  amountMinor: number;
  currency: string;
  narration: string;
  payerName: string;
  simulatedLabel: string;
  confirmedAt: string;
  splitAutoExecuted: boolean;
  autoExecution?: AllocationExecutionResponseDTO | null;
}

export type SandboxFundingRequestStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'credited';

export type SandboxCreditBlocker =
  | 'sandbox_funding_disabled'
  | 'email_not_verified'
  | 'account_not_active'
  | 'kyc_not_approved'
  | 'salary_account_not_provisioned'
  | 'live_account_excluded';

export interface SandboxFundingRequestDTO {
  id: string;
  profileId: string;
  salaryAccountId: string | null;
  amountMinor: number;
  currency: string;
  reason: string;
  status: SandboxFundingRequestStatus;
  idempotencyReference: string;
  rejectionReason: string | null;
  inflowId: string | null;
  providerTransactionRef: string | null;
  simulatedLabel: string;
  reviewedAt: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  creditedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerSandboxFundingRequestsResponseDTO {
  actorRole?: UserRole;
  sandboxFundingEnabled: boolean;
  eligibleToRequest: boolean;
  ineligibilityReason: string | null;
  canReceiveSimulatedCredit: boolean;
  creditBlockers: SandboxCreditBlocker[];
  creditIneligibilityReason: string | null;
  migrationRequired: boolean;
  migrationNotice: string | null;
  requests: SandboxFundingRequestDTO[];
}

export interface AdminSandboxFundingRequestDTO extends SandboxFundingRequestDTO {
  customerName: string;
  customerEmail: string;
  salaryAccountNumberMasked: string | null;
  salaryAccountBankName: string | null;
  salaryAccountStatus: SalaryAccountStatus;
  salaryAccountProviderMode: string | null;
  kycOverallStatus: VerificationStatus;
  canApproveCredit: boolean;
  creditBlockers: SandboxCreditBlocker[];
  creditIneligibilityReason: string | null;
  reviewedByName: string | null;
}

export interface AdminFundingRequestsOverviewDTO {
  sandboxDepositEnabled: boolean;
  migrationRequired: boolean;
  migrationNotice: string | null;
  summary: {
    pendingCount: number;
    pendingAmountMinor: number;
    approvedCount: number;
    creditedCount: number;
    creditedAmountMinor: number;
    rejectedCount: number;
  };
  requests: AdminSandboxFundingRequestDTO[];
}

export interface AdminFundingRequestApproveResultDTO {
  request: AdminSandboxFundingRequestDTO;
  deposit: AdminSandboxDepositResultDTO;
}

export type ReconciliationTriggerSource =
  | 'scheduled'
  | 'admin'
  | 'customer_refresh';

export type ReconciliationAnomalyCode =
  | 'UNPROCESSABLE_TRANSACTION'
  | 'UNKNOWN_TRANSACTION_STATUS'
  | 'NON_VIRTUAL_ACCOUNT_SOURCE'
  | 'VIRTUAL_ACCOUNT_MISMATCH'
  | 'CURRENCY_MISMATCH'
  | 'MODE_MISMATCH'
  | 'PRODUCT_MISMATCH'
  | 'INVALID_AMOUNT_OR_FEE'
  | 'ACCOUNT_INACTIVE'
  | 'CONFLICTING_PROVIDER_TRANSACTION'
  | 'PAGINATION_LOOP_DETECTED'
  | 'PAGINATION_LIMIT_REACHED';

export interface ReconciliationAnomalyDTO {
  accountReference: string;
  providerTransactionId: string | null;
  providerTransactionRef: string | null;
  code: ReconciliationAnomalyCode;
  reason: string;
  rawStatus: string | null;
  rawCurrency: string | null;
}

export interface AccountReconciliationResultDTO {
  profileId: string;
  salaryAccountId: string;
  accountReference: string;
  providerName: string;
  providerMode: string | null;
  providerProductId: string | null;
  status: 'completed' | 'completed_with_anomalies' | 'skipped_overlap';
  skippedDueToOverlap: boolean;
  pagesFetched: number;
  transactionsScanned: number;
  newlyCreditedCount: number;
  newlyCreditedNetMinor: number;
  alreadyRecordedCount: number;
  pendingSkippedCount: number;
  nonCreditIgnoredCount: number;
  anomalyCount: number;
  anomalies: ReconciliationAnomalyDTO[];
  recordedInflowIds: string[];
  startedAt: string;
  completedAt: string;
}

export interface BatchReconciliationResultDTO {
  trigger: ReconciliationTriggerSource;
  providerName: string;
  providerMode: string | null;
  providerProductId: string | null;
  accountsProcessed: number;
  accountsFailed: number;
  skippedOverlapCount: number;
  totalTransactionsScanned: number;
  totalNewlyCreditedCount: number;
  totalNewlyCreditedNetMinor: number;
  totalAlreadyRecordedCount: number;
  totalPendingSkippedCount: number;
  totalNonCreditIgnoredCount: number;
  totalAnomalyCount: number;
  accounts: AccountReconciliationResultDTO[];
  errors: Array<{
    profileId: string;
    accountReference: string;
    code: string;
    message: string;
  }>;
  startedAt: string;
  completedAt: string;
}

export interface PayoutBankOptionDTO {
  code: string;
  name: string;
  logoUrl: string | null;
}

export interface BeneficiaryBankVerificationDTO {
  reservationId: string;
  beneficiaryId: string;
  bankCode: string;
  bankName: string;
  accountNumberMasked: string;
  savedAccountName: string;
  verifiedAccountName: string;
  exactNameMatch: boolean;
  amountMinor: number;
  currency: string;
  verifiedAt: string;
  confirmationExpiresAt: string;
  confirmationToken: string;
  providerMode: 'Test' | 'Live';
}

export interface AdminBeneficiaryPayoutDTO {
  id: string;
  reservationId: string;
  profileId: string;
  customerName: string;
  customerEmail: string;
  allocationExecutionId: string;
  inflowId: string;
  providerName: string;
  operationReference: string;
  providerTransferId: string | null;
  providerReference: string | null;
  providerMode: string | null;
  providerGateway: string | null;
  verifiedBankCode: string;
  verifiedBankName: string;
  verifiedAccountNumberMasked: string;
  verifiedAccountName: string;
  amountMinor: number;
  providerFeeMinor: number;
  currency: string;
  narration: string;
  status: BeneficiaryPayoutStatus;
  initiatedByName: string;
  initiatedAt: string;
  lastReconciledAt: string | null;
  completedAt: string | null;
  failureCode: string | null;
  failureReason: string | null;
  settlementJournalGroupId: string | null;
  reversalJournalGroupId: string | null;
}

export interface AdminPayoutReservationItemDTO {
  reservationId: string;
  profileId: string;
  customerName: string;
  customerEmail: string;
  allocationExecutionId: string;
  allocationExecutionStatus: AllocationExecutionStatus;
  inflowId: string;
  ruleName: string;
  beneficiaryId: string;
  beneficiaryName: string;
  bankName: string;
  bankCode: string | null;
  accountNumberMasked: string;
  amountMinor: number;
  currency: string;
  status: BeneficiaryReservationStatus;
  availableReserveMinor: number;
  eligibleForPayout: boolean;
  ineligibilityReason: string | null;
  reservedAt: string;
  settledAt: string | null;
  latestPayout: AdminBeneficiaryPayoutDTO | null;
}

export interface AdminPayoutsOverviewDTO {
  provider: {
    name: string;
    configured: boolean;
    webhookConfigured: boolean;
    environment: 'sandbox' | 'production';
    sandboxOnlyEnforced: boolean;
    availableBalanceMinor: number | null;
    inTransitBalanceMinor: number | null;
    balanceCurrency: string;
    missingEnvVars: string[];
    diagnosticCode?: ProviderSandboxDiagnosticCode;
    diagnosticMessage?: string;
    appMode?: AppModeState;
  };
  migrationRequired: boolean;
  migrationNotice: string | null;
  summary: {
    eligibleReservationsCount: number;
    eligibleReservationsMinor: number;
    inFlightPayoutsCount: number;
    inFlightPayoutsMinor: number;
    settledPayoutsCount: number;
    settledPayoutsMinor: number;
    failedOrRejectedCount: number;
  };
  reservations: AdminPayoutReservationItemDTO[];
  payouts: AdminBeneficiaryPayoutDTO[];
}

export type AdminSection =
  | 'overview'
  | 'transactions'
  | 'test-runs'
  | 'funding-requests'
  | 'payouts'
  | 'users'
  | 'settings';

export type AdminMetricsPeriod = '7d' | '30d' | '90d' | 'all';

export interface AdminOverviewMetricsDTO {
  period: AdminMetricsPeriod;
  dateFrom: string | null;
  dateTo: string;
  users: {
    totalCustomers: number;
    verifiedEmails: number;
    activeAccounts: number;
    closedAccounts: number;
    restrictedOrSuspendedAccounts: number;
    kycApproved: number;
    kycPendingOrInReview: number;
    kycRejected: number;
    activeSalaryAccounts: number;
  };
  destinationsAndRules: {
    totalWallets: number;
    activeWallets: number;
    totalBeneficiaries: number;
    totalSplitRules: number;
    activeSplitRules: number;
    draftSplitRules: number;
    pausedSplitRules: number;
  };
  inflows: {
    confirmedProviderCount: number;
    confirmedProviderMinor: number;
    simulatedSandboxCount: number;
    simulatedSandboxMinor: number;
    pendingCount: number;
    failedOrReversedCount: number;
    totalConfirmedCount: number;
    totalConfirmedMinor: number;
  };
  executions: {
    totalCount: number;
    completedCount: number;
    partiallyCompletedCount: number;
    failedCount: number;
    processingCount: number;
    totalAllocatedMinor: number;
    totalWalletAllocatedMinor: number;
    totalBeneficiaryReservedMinor: number;
  };
  payouts: {
    succeededCount: number;
    succeededMinor: number;
    inFlightCount: number;
    inFlightMinor: number;
    failedOrRejectedCount: number;
  };
  fundingRequests: {
    pendingCount: number;
    pendingMinor: number;
    creditedCount: number;
    creditedMinor: number;
    rejectedCount: number;
  };
  walletWithdrawals: {
    count: number;
    totalMinor: number;
  };
  ledger: {
    confirmedCustomerEntriesCount: number;
    pendingCustomerEntriesCount: number;
    failedCustomerEntriesCount: number;
  };
}

export type AdminTransactionSourceChannel =
  | 'provider'
  | 'sandbox_simulated'
  | 'internal';

export interface AdminTransactionListItemDTO {
  id: string;
  reference: string;
  profileId: string;
  customerName: string;
  customerEmail: string;
  direction: LedgerDirection;
  entryType: string;
  category: string;
  destinationType: DestinationType;
  destinationId: string | null;
  destinationLabel: string;
  amountMinor: number;
  currency: string;
  status: TransactionStatus;
  sourceChannel: AdminTransactionSourceChannel;
  inflowId: string | null;
  allocationExecutionId: string | null;
  providerReference: string | null;
  narration: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface AdminTransactionsPageDTO {
  items: AdminTransactionListItemDTO[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  summary: {
    totalCount: number;
    confirmedCount: number;
    pendingCount: number;
    failedCount: number;
    providerCount: number;
    sandboxSimulatedCount: number;
    internalCount: number;
  };
}

export interface AdminTransactionDetailDTO {
  readOnly: true;
  transaction: AdminTransactionListItemDTO;
  customer: {
    id: string;
    fullName: string;
    email: string;
    accountStatus: AccountStatus;
    kycOverallStatus: VerificationStatus;
    salaryAccountStatus: SalaryAccountStatus;
    salaryAccountNumberMasked: string | null;
    salaryAccountBankName: string | null;
  };
  journal: {
    journalGroupId: string;
    journalType: string;
    status: string;
    balanced: boolean;
    totalDebitsMinor: number;
    totalCreditsMinor: number;
    entryCount: number;
  } | null;
  inflow: {
    id: string;
    providerName: string;
    providerMode: string | null;
    providerTransactionRef: string;
    grossAmountMinor: number | null;
    providerFeeMinor: number;
    netAmountMinor: number;
    status: SalaryInflowStatus;
    payerName: string | null;
    payerBankName: string | null;
    narration: string | null;
    isSimulated: boolean;
    confirmedAt: string | null;
  } | null;
  allocationExecution: {
    id: string;
    status: AllocationExecutionStatus;
    triggerType: AllocationTriggerType;
    inflowNetAmountMinor: number;
    totalAllocatedMinor: number;
    totalWalletAllocatedMinor: number;
    totalBeneficiaryReservedMinor: number;
    spendableRemainderMinor: number;
    evaluatedRulesCount: number;
    allocatedRulesCount: number;
    skippedRulesCount: number;
    executedAt: string | null;
  } | null;
  payout: {
    id: string;
    operationReference: string;
    providerReference: string | null;
    providerMode: string | null;
    status: BeneficiaryPayoutStatus;
    verifiedBankName: string;
    verifiedAccountNumberMasked: string;
    verifiedAccountName: string;
    amountMinor: number;
    providerFeeMinor: number;
    failureCode: string | null;
    failureReason: string | null;
    initiatedAt: string;
    completedAt: string | null;
  } | null;
  walletWithdrawal: {
    id: string;
    walletId: string;
    reference: string;
    amountMinor: number;
    feeMinor: number;
    narration: string;
    walletBalanceAfterMinor: number;
    spendableBalanceAfterMinor: number;
    occurredAt: string;
  } | null;
}

export type AdminTestRunKind =
  | 'simulated_pay_in'
  | 'funding_request'
  | 'sandbox_payout';

export interface AdminTestRunEligibleCustomerDTO {
  profileId: string;
  customerName: string;
  customerEmail: string;
  salaryAccountNumberMasked: string;
  salaryAccountBankName: string | null;
  salaryAccountProviderMode: string | null;
  activeRulesCount: number;
  activeRulesPreview: Array<{
    id: string;
    priority: number;
    name: string;
    destinationType: SplitDestinationType;
    destinationName: string;
    allocationMethod: AllocationMethod;
    allocationValue: number;
  }>;
}

export interface AdminTestRunIneligibleSummaryDTO {
  totalIneligibleCustomers: number;
  reasons: Array<{
    code: string;
    label: string;
    count: number;
  }>;
}

export interface AdminTestRunItemDTO {
  id: string;
  kind: AdminTestRunKind;
  isSandboxActivity: true;
  label: string;
  profileId: string;
  customerName: string;
  customerEmail: string;
  reference: string;
  amountMinor: number;
  currency: string;
  status: string;
  outcomeSummary: string;
  initiatedByLabel: string;
  inflowId: string | null;
  executionId: string | null;
  executionStatus: AllocationExecutionStatus | null;
  allocatedRulesCount: number | null;
  skippedRulesCount: number | null;
  createdAt: string;
  completedAt: string | null;
}

export interface AdminTestRunDetailDTO {
  run: AdminTestRunItemDTO;
  simulatedLabel: string;
  inflow: {
    id: string;
    providerName: string;
    providerMode: string | null;
    providerTransactionRef: string;
    amountMinor: number;
    currency: string;
    status: SalaryInflowStatus;
    payerName: string | null;
    narration: string | null;
    confirmedAt: string | null;
  } | null;
  execution: {
    executionId: string;
    status: AllocationExecutionStatus;
    triggerType: AllocationTriggerType;
    inflowNetAmountMinor: number;
    totalAllocatedMinor: number;
    totalWalletAllocatedMinor: number;
    totalBeneficiaryReservedMinor: number;
    spendableRemainderMinor: number;
    shortfallTriggered: boolean;
    evaluatedRulesCount: number;
    allocatedRulesCount: number;
    skippedRulesCount: number;
    executedAt: string | null;
    evaluations: AllocationRuleEvaluationDTO[];
  } | null;
  fundingRequest: {
    id: string;
    amountMinor: number;
    reason: string;
    status: SandboxFundingRequestStatus;
    idempotencyReference: string;
    rejectionReason: string | null;
    reviewedAt: string | null;
    creditedAt: string | null;
  } | null;
  payout: {
    id: string;
    operationReference: string;
    providerReference: string | null;
    providerMode: string | null;
    verifiedBankName: string;
    verifiedAccountNumberMasked: string;
    verifiedAccountName: string;
    amountMinor: number;
    providerFeeMinor: number;
    status: BeneficiaryPayoutStatus;
    failureCode: string | null;
    failureReason: string | null;
    initiatedAt: string;
    completedAt: string | null;
  } | null;
}

export interface AdminTestRunsOverviewDTO {
  sandboxDepositEnabled: boolean;
  summary: {
    totalSandboxRuns: number;
    simulatedPayInsCount: number;
    simulatedPayInsMinor: number;
    fundingRequestsCount: number;
    fundingRequestsCreditedCount: number;
    sandboxPayoutsCount: number;
    sandboxPayoutsSucceededCount: number;
  };
  eligibleCustomers: AdminTestRunEligibleCustomerDTO[];
  ineligibleSummary: AdminTestRunIneligibleSummaryDTO;
  runs: AdminTestRunItemDTO[];
}

export type NotificationDeliveryStatus = 'sent' | 'failed' | 'skipped_disabled';

export interface NotificationDeliveryDTO {
  id: string;
  profileId: string;
  notificationType: string;
  reportingPeriod: string | null;
  idempotencyKey: string;
  recipientEmail: string;
  subject: string;
  status: NotificationDeliveryStatus;
  attemptCount: number;
  providerMessageId: string | null;
  failureReason: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MonthlySplitSummaryDTO {
  profileId: string;
  reportingPeriod: string;
  periodLabel: string;
  periodStartUtc: string;
  periodEndUtc: string;
  currency: 'NGN';
  isActualExecutedActivity: true;
  hasActivity: boolean;
  monthlySplitSummaryEnabled: boolean;
  inflows: {
    completedCount: number;
    completedTotalMinor: number;
    providerConfirmedCount: number;
    providerConfirmedMinor: number;
    sandboxSimulatedCount: number;
    sandboxSimulatedMinor: number;
    pendingCount: number;
    failedCount: number;
  };
  allocations: {
    executionsCount: number;
    completedExecutionsCount: number;
    partiallyCompletedExecutionsCount: number;
    failedExecutionsCount: number;
    totalWalletAllocatedMinor: number;
    totalBeneficiaryReservedMinor: number;
    unallocatedRemainderMinor: number;
    byWallet: Array<{
      walletId: string | null;
      walletName: string;
      amountMinor: number;
      allocationCount: number;
    }>;
  };
  walletWithdrawals: {
    count: number;
    totalMinor: number;
  };
  beneficiaryPayouts: {
    reservedCount: number;
    reservedMinor: number;
    settledCount: number;
    settledMinor: number;
    pendingCount: number;
    pendingMinor: number;
    failedCount: number;
    failedMinor: number;
  };
  latestDelivery: NotificationDeliveryDTO | null;
}

export interface MonthlySummarySendResultDTO {
  reportingPeriod: string;
  outcome: 'sent' | 'already_sent' | 'skipped_disabled' | 'failed';
  summary: MonthlySplitSummaryDTO;
  delivery: NotificationDeliveryDTO | null;
  message: string;
}

export interface AdminMonthlySummaryBatchResultDTO {
  reportingPeriod: string;
  eligibleCount: number;
  sentCount: number;
  alreadySentCount: number;
  skippedDisabledCount: number;
  failedCount: number;
  results: Array<{
    profileId: string;
    customerName: string;
    outcome: 'sent' | 'already_sent' | 'skipped_disabled' | 'failed';
    message: string;
  }>;
}

export interface ApiErrorResponse {
  error: string;
  code?: string;
  fieldErrors?: Record<string, string[]>;
}
