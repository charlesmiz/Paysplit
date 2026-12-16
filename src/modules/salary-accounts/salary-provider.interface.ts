import type { ProviderBankAccountRecord } from '../../db/schema.ts';
import type {
  AppModeState,
  ProviderSandboxDiagnosticCode,
  SalaryAccountStatus,
  SalaryInflowStatus,
} from '../../shared/types/domain.ts';

export type SalaryProviderErrorCode =
  | 'PROVIDER_NOT_CONFIGURED'
  | 'SANDBOX_ONLY_ENFORCED'
  | 'PROVIDER_AUTH_ERROR'
  | 'PROVIDER_NOT_FOUND'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_NETWORK_ERROR'
  | 'INVALID_PROVIDER_RESPONSE'
  | 'ACCOUNT_PROVISIONING_REJECTED'
  | 'WEBHOOK_SECRET_UNCONFIGURED'
  | 'MISSING_WEBHOOK_SIGNATURE'
  | 'INVALID_WEBHOOK_SIGNATURE'
  | 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE'
  | 'WEBHOOK_HEADER_MISMATCH'
  | 'INVALID_WEBHOOK_PAYLOAD';

export class SalaryProviderError extends Error {
  constructor(
    message: string,
    public readonly code: SalaryProviderErrorCode,
    public readonly statusCode: number,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'SalaryProviderError';
  }
}

export interface SalaryProviderConfigStatus {
  providerName: string;
  configured: boolean;
  webhookConfigured: boolean;
  environment: 'sandbox' | 'production';
  missingEnvVars: string[];
  diagnosticCode?: ProviderSandboxDiagnosticCode;
  diagnosticMessage?: string;
  appMode?: AppModeState;
}

export interface ProviderProductAuthInfo {
  productId: string;
  productName: string;
  organizationId: string;
  organizationName: string;
  mode: 'Test' | 'Live';
  keyKind: 'Secret' | 'Public';
}

export interface ProvisionSalaryAccountInput {
  profileId: string;
  reference: string;
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string | null;
  currency: string;
  idempotencyKey: string;
  identity?: {
    type: 'Bvn' | 'Nin';
    number: string;
  };
  preferredBanks?: string[];
  metadata?: Record<string, string>;
}

export interface ProvisionedSalaryAccountResult {
  providerName: string;
  providerReference: string;
  providerCustomerId: string | null;
  providerAccountId: string;
  providerProductId: string | null;
  providerMode: 'Test' | 'Live' | null;
  providerIdentityType: string | null;
  providerGateway: string | null;
  providerAccounts: ProviderBankAccountRecord[];
  accountNumber: string | null;
  accountName: string | null;
  bankName: string | null;
  bankCode: string | null;
  currency: string;
  status: SalaryAccountStatus;
  failureReason?: string | null;
}

export interface ProviderTransactionItem {
  id: string | null;
  reference: string | null;
  status: string;
  source: string | null;
  mode: 'Test' | 'Live' | null;
  productId: string | null;
  organizationId: string | null;
  virtualAccountId: string | null;
  virtualAccountReference: string | null;
  amountMinor: number | null;
  amountPaidMinor: number | null;
  feeMinor: number | null;
  feeBearer: 'Organization' | 'Customer' | null;
  rawFeeBearer: string | null;
  currency: string | null;
  payerName: string | null;
  payerAccountMasked: string | null;
  senderBankCode: string | null;
  senderSessionId: string | null;
  paidAt: string | null;
  createdAt: string | null;
  malformedReason: string | null;
}

export interface ProviderTransactionPage {
  items: ProviderTransactionItem[];
  page: number;
  pageSize: number;
  totalCount: number | null;
  totalPages: number | null;
  hasNextPage: boolean;
}

export interface WebhookSignatureCheck {
  valid: boolean;
  timestampSeconds?: number;
  reason?:
    | 'WEBHOOK_SECRET_UNCONFIGURED'
    | 'MISSING_WEBHOOK_SIGNATURE'
    | 'INVALID_WEBHOOK_SIGNATURE'
    | 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE';
}

export interface NormalizedPaymentWebhookEvent {
  providerName: string;
  providerEventId: string;
  eventType: string;
  providerMode: 'Test' | 'Live' | null;
  providerProductId: string | null;
  eventCreatedAt: Date | null;
  signatureTimestamp: number;
  isCreditEvent: boolean;
  inflowStatus: SalaryInflowStatus;
  providerTransactionId: string | null;
  providerTransactionRef: string;
  providerAccountId: string | null;
  providerAccountReference: string | null;
  accountNumber: string | null;
  candidateAccountNumbers: string[];
  grossAmountMinor: number;
  providerFeeMinor: number;
  netAmountMinor: number;
  feeBearer: 'Organization' | 'Customer' | null;
  /** Net amount to credit into the customer's salary collection ledger (minor units) */
  amountMinor: number;
  currency: string;
  payerName: string | null;
  payerAccountMasked: string | null;
  payerBankName: string | null;
  senderBankCode: string | null;
  senderSessionId: string | null;
  narration: string | null;
  confirmedAt: Date;
  sanitizedSummary: string;
}

export interface SalaryCollectionProvider {
  readonly providerName: string;
  isConfigured(): boolean;
  getConfigurationStatus(): SalaryProviderConfigStatus;
  verifyProductAuth?(): Promise<ProviderProductAuthInfo>;
  provisionCollectionAccount(
    input: ProvisionSalaryAccountInput,
  ): Promise<ProvisionedSalaryAccountResult>;
  getCollectionAccount(
    reference: string,
  ): Promise<ProvisionedSalaryAccountResult>;
  listCollectionAccounts?(params: {
    customerExternalId?: string;
    status?: string;
    page?: number;
    pageSize?: number;
  }): Promise<ProvisionedSalaryAccountResult[]>;
  listVirtualAccountTransactions?(
    reference: string,
    params?: { page?: number; pageSize?: number },
  ): Promise<ProviderTransactionItem[]>;
  listVirtualAccountTransactionsPage?(
    reference: string,
    params?: { page?: number; pageSize?: number },
  ): Promise<ProviderTransactionPage>;
  updateVirtualAccountIdentity?(
    reference: string,
    identity: { type: 'Bvn' | 'Nin'; number: string },
    idempotencyKey: string,
  ): Promise<ProvisionedSalaryAccountResult>;
  verifyWebhookSignature(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    nowMs?: number,
  ): WebhookSignatureCheck;
  parsePaymentWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    nowMs?: number,
  ): Promise<NormalizedPaymentWebhookEvent>;
}
