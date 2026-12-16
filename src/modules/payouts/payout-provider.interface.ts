import type {
  AppModeState,
  PayoutBankOptionDTO,
  ProviderSandboxDiagnosticCode,
} from '../../shared/types/domain.ts';

export type PayoutProviderErrorCode =
  | 'PROVIDER_NOT_CONFIGURED'
  | 'SANDBOX_ONLY_ENFORCED'
  | 'PROVIDER_AUTH_ERROR'
  | 'PROVIDER_NOT_FOUND'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_NETWORK_ERROR'
  | 'INVALID_PROVIDER_RESPONSE'
  | 'BANK_ACCOUNT_RESOLUTION_FAILED'
  | 'TRANSFER_REJECTED'
  | 'INSUFFICIENT_PROVIDER_BALANCE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'WEBHOOK_SECRET_UNCONFIGURED'
  | 'MISSING_WEBHOOK_SIGNATURE'
  | 'INVALID_WEBHOOK_SIGNATURE'
  | 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE'
  | 'WEBHOOK_HEADER_MISMATCH'
  | 'INVALID_WEBHOOK_PAYLOAD';

export class PayoutProviderError extends Error {
  constructor(
    message: string,
    public readonly code: PayoutProviderErrorCode,
    public readonly statusCode: number,
    public readonly retryable: boolean = false,
    /**
     * True when the transport/provider outcome is uncertain (timeout, network error,
     * 5xx, malformed response) and the transfer MUST be left in `pending` state for
     * reconciliation rather than retried with a new operation reference.
     */
    public readonly ambiguousTransport: boolean = false,
  ) {
    super(message);
    this.name = 'PayoutProviderError';
  }
}

export type ProviderTransferStatus =
  | 'Pending'
  | 'Processing'
  | 'Succeeded'
  | 'Failed'
  | 'Reversed'
  | 'Unknown';

export interface PayoutProviderConfigStatus {
  providerName: string;
  configured: boolean;
  webhookConfigured: boolean;
  environment: 'sandbox' | 'production';
  sandboxOnlyEnforced: boolean;
  missingEnvVars: string[];
  diagnosticCode?: ProviderSandboxDiagnosticCode;
  diagnosticMessage?: string;
  appMode?: AppModeState;
}

export interface ProviderBalanceItem {
  currency: string;
  mode: 'Test' | 'Live';
  availableMinor: number;
  inTransitMinor: number;
}

export interface ResolvedBankAccountResult {
  bankCode: string;
  bankName: string | null;
  accountNumberMasked: string;
  accountName: string;
  providerMode: 'Test' | 'Live';
}

export interface InitiateTransferInput {
  reference: string;
  idempotencyKey: string;
  amountMinor: number;
  currency: string;
  recipient: {
    bankCode: string;
    bankName?: string | null;
    accountNumber: string;
    accountName: string;
  };
  narration: string;
  metadata?: Record<string, string>;
}

export interface ProviderTransferResult {
  providerName: string;
  providerTransferId: string;
  reference: string;
  mode: 'Test' | 'Live' | null;
  status: ProviderTransferStatus;
  amountMinor: number;
  feeMinor: number;
  currency: string;
  gateway: string | null;
  failureReason: string | null;
  recipientBankCode: string | null;
  recipientBankName: string | null;
  recipientAccountNumberMasked: string | null;
  recipientAccountName: string | null;
  createdAt: Date | null;
  completedAt: Date | null;
}

export interface NormalizedTransferWebhookEvent {
  providerName: string;
  providerEventId: string;
  eventType: 'transfer.succeeded' | 'transfer.failed' | 'transfer.reversed';
  providerMode: 'Test' | 'Live' | null;
  eventCreatedAt: Date | null;
  signatureTimestamp: number;
  transfer: ProviderTransferResult;
  sanitizedSummary: string;
}

export interface ExternalPayoutProvider {
  readonly providerName: string;
  isConfigured(): boolean;
  getConfigurationStatus(): PayoutProviderConfigStatus;
  listBanks(currency?: string): Promise<PayoutBankOptionDTO[]>;
  resolveBankAccount(input: {
    bankCode: string;
    accountNumber: string;
    currency?: string;
  }): Promise<ResolvedBankAccountResult>;
  getBalances(): Promise<ProviderBalanceItem[]>;
  initiateTransfer(input: InitiateTransferInput): Promise<ProviderTransferResult>;
  getTransferByReference(reference: string): Promise<ProviderTransferResult>;
  parseTransferWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    nowMs?: number,
  ): Promise<NormalizedTransferWebhookEvent | null>;
}
