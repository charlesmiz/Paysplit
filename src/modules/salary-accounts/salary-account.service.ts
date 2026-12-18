import crypto from 'node:crypto';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import {
  withActorDbContext,
  withSystemAuthDbContext,
  type PaySplitDbTx,
} from '../../db/index.ts';
import {
  kycVerifications,
  paymentWebhookEvents,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  type ProviderBankAccountRecord,
} from '../../db/schema.ts';
import {
  PROFILE_CORE_COLUMNS,
  type ProfileCoreRow,
} from '../../db/schema-capabilities.ts';
import {
  isSandboxAppModeActive,
  normalizeEnvValue,
} from '../../lib/security/app-mode.ts';
import { redactSensitiveText } from '../../lib/security/redaction.ts';
import type {
  AdminSandboxDepositResultDTO,
  AuthenticatedContextDTO,
  SalaryAccountStatusResponseDTO,
  SalaryInflowDTO,
  UserRole,
} from '../../shared/types/domain.ts';
import {
  computeAccountScopedBalances,
} from '../finance/ledger.service.ts';
import {
  getAuthenticatedContextByProfileId,
  notifyCustomerByProfileId,
} from '../users/users.service.ts';
import { tryAutoExecuteSalaryAllocationForInflow } from '../allocations/allocation.service.ts';
import { recordConfirmedSalaryCreditInTx } from './payment-recording.service.ts';
import {
  SalaryProviderError,
  type ProvisionedSalaryAccountResult,
} from './salary-provider.interface.ts';
import { isHePaidSandboxEnv } from './providers/hepaid.provider.ts';
import { getSalaryCollectionProvider } from './salary-provider.registry.ts';
import { PayoutProviderError } from '../payouts/payout-provider.interface.ts';
import { getExternalPayoutProvider } from '../payouts/payout-provider.registry.ts';
import { applyHePaidTransferWebhookInTx } from '../payouts/payout.service.ts';

const PROVISIONING_STALE_MS = 30_000;

export class SalaryAccountServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'SalaryAccountServiceError';
  }
}

function mapInflowRow(row: typeof salaryInflows.$inferSelect): SalaryInflowDTO {
  return {
    id: row.id,
    providerName: row.providerName,
    providerTransactionRef: row.providerTransactionRef,
    amountMinor: Number(row.amountMinor),
    currency: row.currency,
    status: row.status,
    payerName: row.payerName,
    payerAccountMasked: row.payerAccountMasked,
    payerBankName: row.payerBankName,
    narration: row.narration,
    confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function buildDeterministicAccountReference(profileId: string): string {
  return `paysplit-sa-${profileId.replace(/-/g, '').slice(0, 24)}`;
}

function buildDeterministicIdempotencyKey(profileId: string): string {
  return `paysplit_va_${profileId}`;
}

export async function computeConfirmedLedgerBalanceMinor(
  actor: { profileId: string; role: UserRole },
  targetProfileId: string,
): Promise<{
  confirmedBalanceMinor: number;
  totalConfirmedInflowsMinor: number;
  confirmedInflowCount: number;
}> {
  const balances = await computeAccountScopedBalances(actor, targetProfileId);
  return {
    confirmedBalanceMinor: balances.confirmedBalanceMinor,
    totalConfirmedInflowsMinor: balances.totalConfirmedInflowsMinor,
    confirmedInflowCount: balances.confirmedInflowCount,
  };
}

export async function getSalaryAccountStatusForCustomer(actor: {
  profileId: string;
  role: UserRole;
}): Promise<SalaryAccountStatusResponseDTO> {
  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new SalaryAccountServiceError(
      'Customer account not found.',
      404,
      'PROFILE_NOT_FOUND',
    );
  }

  const provider = getSalaryCollectionProvider();
  const providerConfig = provider.getConfigurationStatus();

  const [balances, recentInflowRows] = await Promise.all([
    computeAccountScopedBalances(actor, actor.profileId),
    withActorDbContext(actor, (tx) =>
      tx
        .select()
        .from(salaryInflows)
        .where(eq(salaryInflows.profileId, actor.profileId))
        .orderBy(desc(salaryInflows.createdAt))
        .limit(10),
    ),
  ]);

  return {
    salaryAccount: context.salaryAccount,
    financialEligibility: context.financialEligibility,
    confirmedBalanceMinor: balances.confirmedBalanceMinor,
    totalConfirmedInflowsMinor: balances.totalConfirmedInflowsMinor,
    confirmedInflowCount: balances.confirmedInflowCount,
    provider: {
      name: providerConfig.providerName,
      configured: providerConfig.configured,
      webhookConfigured: providerConfig.webhookConfigured,
      environment: providerConfig.environment,
      missingEnvVars: providerConfig.missingEnvVars,
      diagnosticCode: providerConfig.diagnosticCode,
      diagnosticMessage: providerConfig.diagnosticMessage,
      appMode: providerConfig.appMode,
    },
    recentInflows: recentInflowRows.map(mapInflowRow),
  };
}

async function persistProvisionedAccount(
  profileId: string,
  provisioned: ProvisionedSalaryAccountResult,
  existingProvisionedAt: Date | null,
): Promise<void> {
  await withSystemAuthDbContext(async (tx) => {
    const now = new Date();
    await tx
      .update(salaryCollectionAccounts)
      .set({
        status: provisioned.status,
        currency: provisioned.currency,
        providerName: provisioned.providerName,
        providerReference: provisioned.providerReference,
        providerCustomerId: provisioned.providerCustomerId,
        providerAccountId: provisioned.providerAccountId,
        providerProductId: provisioned.providerProductId,
        providerMode: provisioned.providerMode,
        providerIdentityType: provisioned.providerIdentityType,
        providerGateway: provisioned.providerGateway,
        providerAccountsJson: provisioned.providerAccounts,
        accountNumber: provisioned.accountNumber,
        accountName: provisioned.accountName,
        bankName: provisioned.bankName,
        bankCode: provisioned.bankCode,
        failureCode: provisioned.status === 'failed' ? 'PROVIDER_FAILED' : null,
        failureReason: provisioned.failureReason ?? null,
        provisioningStartedAt: null,
        provisionedAt:
          provisioned.status === 'active'
            ? existingProvisionedAt ?? now
            : existingProvisionedAt,
        lastSyncedAt: now,
        updatedAt: now,
      })
      .where(eq(salaryCollectionAccounts.profileId, profileId));
  });
}

/**
 * Concurrency-safe Dedicated Salary Collection Account Provisioning.
 *
 * Guarantees:
 * - Strictly requires verified email + active account + APPROVED Nigerian KYC.
 * - Atomically claims persistent provisioning intent (`status = 'provisioning'`,
 *   `provisioningIdempotencyKey`, `providerReference`, `provisioningStartedAt`) in
 *   PostgreSQL BEFORE releasing the DB transaction and calling HePaid.
 * - Parallel requests for the same profile never invoke HePaid twice: the second
 *   request receives an explicit `409 PROVISIONING_IN_PROGRESS` (retryable).
 * - On network/timeout ambiguity, preserves the provisioning intent & idempotency key
 *   and reconciles via `GET /v1/virtual-accounts/{reference}` before ever re-creating.
 */
export async function provisionSalaryCollectionAccount(actor: {
  profileId: string;
  role: UserRole;
}): Promise<AuthenticatedContextDTO> {
  const provider = getSalaryCollectionProvider();

  type ClaimResult =
    | { kind: 'already_active' }
    | {
        kind: 'claimed';
        profile: ProfileCoreRow;
        reference: string;
        idempotencyKey: string;
        existingProvisionedAt: Date | null;
        reconcileFirst: boolean;
      };

  const claim: ClaimResult = await withSystemAuthDbContext(async (tx) => {
    const [profile] = await tx
      .select(PROFILE_CORE_COLUMNS)
      .from(profiles)
      .where(eq(profiles.id, actor.profileId))
      .limit(1);

    if (!profile) {
      throw new SalaryAccountServiceError(
        'Customer profile not found.',
        404,
        'PROFILE_NOT_FOUND',
      );
    }

    if (!profile.emailVerifiedAt) {
      throw new SalaryAccountServiceError(
        'Verify your email address before provisioning a salary collection account.',
        403,
        'EMAIL_NOT_VERIFIED',
      );
    }

    if (profile.accountStatus !== 'active') {
      throw new SalaryAccountServiceError(
        'Your account is not active for salary account provisioning.',
        403,
        'ACCOUNT_NOT_ACTIVE',
      );
    }

    const [kyc] = await tx
      .select()
      .from(kycVerifications)
      .where(eq(kycVerifications.profileId, actor.profileId))
      .limit(1);

    const kycApproved =
      kyc?.status === 'approved' &&
      kyc?.overallStatus === 'APPROVED' &&
      kyc?.identityStatus === 'APPROVED' &&
      kyc?.livenessStatus === 'APPROVED' &&
      kyc?.faceMatchStatus === 'APPROVED';

    if (!kycApproved) {
      throw new SalaryAccountServiceError(
        'Complete and pass Nigerian identity verification, biometric liveness, and face matching before provisioning your dedicated salary collection account.',
        403,
        'KYC_APPROVAL_REQUIRED',
      );
    }

    const [existingAccount] = await tx
      .select()
      .from(salaryCollectionAccounts)
      .where(eq(salaryCollectionAccounts.profileId, actor.profileId))
      .limit(1);

    if (existingAccount?.status === 'active' && existingAccount.accountNumber) {
      return { kind: 'already_active' };
    }

    if (
      existingAccount?.status === 'frozen' ||
      existingAccount?.status === 'closed'
    ) {
      throw new SalaryAccountServiceError(
        'Your dedicated salary collection account is currently restricted. Contact support for assistance.',
        403,
        'SALARY_ACCOUNT_RESTRICTED',
      );
    }

    if (!provider.isConfigured()) {
      const cfg = provider.getConfigurationStatus();
      const isSandboxRestriction =
        cfg.diagnosticCode !== undefined &&
        cfg.diagnosticCode !== 'HEPAID_MISSING_CREDENTIALS';
      throw new SalaryAccountServiceError(
        cfg.diagnosticMessage ??
          'HePaid salary collection provider is not configured on this server. Configure HEPAID_BASE_URL and HEPAID_API_KEY in server environment variables (HEPAID_WEBHOOK_SECRET is optional until webhooks are registered).',
        isSandboxRestriction ? 403 : 503,
        isSandboxRestriction ? 'SANDBOX_ONLY_ENFORCED' : 'PROVIDER_NOT_CONFIGURED',
        false,
      );
    }

    const now = new Date();
    const reference =
      existingAccount?.providerReference ??
      buildDeterministicAccountReference(actor.profileId);
    const idempotencyKey =
      existingAccount?.provisioningIdempotencyKey ??
      buildDeterministicIdempotencyKey(actor.profileId);

    // Handle existing `provisioning` state (either concurrent in-flight or stale timeout retry)
    if (existingAccount?.status === 'provisioning') {
      const startedAtMs = existingAccount.provisioningStartedAt?.getTime() ?? 0;
      const isStale = now.getTime() - startedAtMs >= PROVISIONING_STALE_MS;

      if (!isStale) {
        throw new SalaryAccountServiceError(
          'Your dedicated salary collection account is already being provisioned. Please wait a few seconds and refresh.',
          409,
          'PROVISIONING_IN_PROGRESS',
          true,
        );
      }

      // Atomically claim stale provisioning slot for reconciliation
      const claimedStale = await tx
        .update(salaryCollectionAccounts)
        .set({
          provisioningStartedAt: now,
          providerName: provider.providerName,
          providerReference: reference,
          provisioningIdempotencyKey: idempotencyKey,
          updatedAt: now,
        })
        .where(
          and(
            eq(salaryCollectionAccounts.profileId, actor.profileId),
            eq(salaryCollectionAccounts.status, 'provisioning'),
            existingAccount.provisioningStartedAt
              ? eq(
                  salaryCollectionAccounts.provisioningStartedAt,
                  existingAccount.provisioningStartedAt,
                )
              : eq(salaryCollectionAccounts.id, existingAccount.id),
          ),
        )
        .returning({ id: salaryCollectionAccounts.id });

      if (claimedStale.length !== 1) {
        throw new SalaryAccountServiceError(
          'Your dedicated salary collection account is already being provisioned. Please wait a few seconds and refresh.',
          409,
          'PROVISIONING_IN_PROGRESS',
          true,
        );
      }

      return {
        kind: 'claimed',
        profile,
        reference,
        idempotencyKey,
        existingProvisionedAt: existingAccount.provisionedAt,
        reconcileFirst: true,
      };
    }

    if (existingAccount) {
      // Atomic conditional state transition prevents two concurrent requests both claiming
      const claimedRows = await tx
        .update(salaryCollectionAccounts)
        .set({
          status: 'provisioning',
          providerName: provider.providerName,
          providerReference: reference,
          provisioningIdempotencyKey: idempotencyKey,
          provisioningStartedAt: now,
          failureCode: null,
          failureReason: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(salaryCollectionAccounts.profileId, actor.profileId),
            inArray(salaryCollectionAccounts.status, [
              'not_provisioned',
              'pending_kyc',
              'failed',
            ]),
          ),
        )
        .returning({ id: salaryCollectionAccounts.id });

      if (claimedRows.length !== 1) {
        throw new SalaryAccountServiceError(
          'Your dedicated salary collection account is already being provisioned. Please wait a few seconds and refresh.',
          409,
          'PROVISIONING_IN_PROGRESS',
          true,
        );
      }

      return {
        kind: 'claimed',
        profile,
        reference,
        idempotencyKey,
        existingProvisionedAt: existingAccount.provisionedAt,
        reconcileFirst: Boolean(
          existingAccount.status === 'failed' &&
            existingAccount.providerReference,
        ),
      };
    }

    // No row yet: insert provisioning intent atomically (unique constraint prevents concurrent duplicate insert)
    const inserted = await tx
      .insert(salaryCollectionAccounts)
      .values({
        profileId: actor.profileId,
        accountPurpose: 'salary_collection',
        status: 'provisioning',
        currency: 'NGN',
        providerName: provider.providerName,
        providerReference: reference,
        provisioningIdempotencyKey: idempotencyKey,
        provisioningStartedAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: salaryCollectionAccounts.profileId })
      .returning({ id: salaryCollectionAccounts.id });

    if (inserted.length !== 1) {
      throw new SalaryAccountServiceError(
        'Your dedicated salary collection account is already being provisioned. Please wait a few seconds and refresh.',
        409,
        'PROVISIONING_IN_PROGRESS',
        true,
      );
    }

    return {
      kind: 'claimed',
      profile,
      reference,
      idempotencyKey,
      existingProvisionedAt: null,
      reconcileFirst: false,
    };
  });

  if (claim.kind === 'already_active') {
    const ctx = await getAuthenticatedContextByProfileId(actor.profileId, actor);
    if (!ctx) {
      throw new SalaryAccountServiceError(
        'Unable to reload account context.',
        500,
        'CONTEXT_LOAD_FAILED',
      );
    }
    return ctx;
  }

  // Outbound HTTP to HePaid happens strictly OUTSIDE any database transaction
  try {
    let provisioned: ProvisionedSalaryAccountResult | null = null;

    if (claim.reconcileFirst) {
      try {
        const existingRemote = await provider.getCollectionAccount(
          claim.reference,
        );
        if (
          existingRemote.status === 'active' ||
          existingRemote.status === 'provisioning'
        ) {
          provisioned = existingRemote;
        }
      } catch (reconcileError) {
        if (
          !(reconcileError instanceof SalaryProviderError) ||
          reconcileError.code !== 'PROVIDER_NOT_FOUND'
        ) {
          throw reconcileError;
        }
      }
    }

    if (!provisioned) {
      provisioned = await provider.provisionCollectionAccount({
        profileId: actor.profileId,
        reference: claim.reference,
        firstName: claim.profile.firstName,
        lastName: claim.profile.lastName,
        email: claim.profile.email,
        phoneNumber: claim.profile.phoneNumber,
        currency: 'NGN',
        idempotencyKey: claim.idempotencyKey,
      });
    }

    await persistProvisionedAccount(
      actor.profileId,
      provisioned,
      claim.existingProvisionedAt,
    );

    const updated = await getAuthenticatedContextByProfileId(
      actor.profileId,
      actor,
    );
    if (!updated) {
      throw new SalaryAccountServiceError(
        'Unable to reload account context after provisioning.',
        500,
        'CONTEXT_LOAD_FAILED',
      );
    }
    return updated;
  } catch (error) {
    const providerErr =
      error instanceof SalaryProviderError
        ? error
        : new SalaryProviderError(
            'Unable to provision dedicated salary account at this time.',
            'PROVIDER_UNAVAILABLE',
            503,
            true,
          );

    const isAmbiguousTransportFailure =
      providerErr.code === 'PROVIDER_TIMEOUT' ||
      providerErr.code === 'PROVIDER_NETWORK_ERROR';

    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(salaryCollectionAccounts)
        .set({
          // Preserve `provisioning` + idempotency key on network/timeout ambiguity
          // (resetting provisioningStartedAt so the next retry immediately reconciles via GET).
          status: isAmbiguousTransportFailure ? 'provisioning' : 'failed',
          provisioningStartedAt: isAmbiguousTransportFailure
            ? new Date(0)
            : null,
          failureCode: providerErr.code,
          failureReason: redactSensitiveText(providerErr.message),
          updatedAt: new Date(),
        })
        .where(eq(salaryCollectionAccounts.profileId, actor.profileId));
    });

    throw new SalaryAccountServiceError(
      providerErr.message,
      providerErr.statusCode,
      providerErr.code,
      providerErr.retryable,
    );
  }
}

export async function refreshSalaryCollectionAccount(actor: {
  profileId: string;
  role: UserRole;
}): Promise<AuthenticatedContextDTO> {
  const [account] = await withActorDbContext(actor, (tx) =>
    tx
      .select()
      .from(salaryCollectionAccounts)
      .where(eq(salaryCollectionAccounts.profileId, actor.profileId))
      .limit(1),
  );

  // Official HePaid GET endpoint is `/v1/virtual-accounts/{reference}`
  const lookupRef = account?.providerReference ?? account?.providerAccountId;
  if (!account || !lookupRef) {
    throw new SalaryAccountServiceError(
      'No provisioned salary collection account reference exists to refresh yet.',
      400,
      'NO_PROVISIONED_ACCOUNT',
    );
  }

  // Server-side guard: sandbox_internal fallback accounts are managed inside
  // PaySplit and must NEVER invoke HePaid `getCollectionAccount`.
  if (account.providerName === 'sandbox_internal') {
    throw new SalaryAccountServiceError(
      'Sandbox Test Salary Accounts are managed internally by PaySplit and do not sync with HePaid.',
      400,
      'SANDBOX_INTERNAL_ACCOUNT_NO_REFRESH',
      false,
    );
  }

  const provider = getSalaryCollectionProvider();

  try {
    const refreshed = await provider.getCollectionAccount(lookupRef);
    await persistProvisionedAccount(
      actor.profileId,
      refreshed,
      account.provisionedAt,
    );

    const updated = await getAuthenticatedContextByProfileId(
      actor.profileId,
      actor,
    );
    if (!updated) {
      throw new SalaryAccountServiceError(
        'Unable to reload account context.',
        500,
        'CONTEXT_LOAD_FAILED',
      );
    }
    return updated;
  } catch (error) {
    if (error instanceof SalaryProviderError) {
      throw new SalaryAccountServiceError(
        error.message,
        error.statusCode,
        error.code,
        error.retryable,
      );
    }
    throw error;
  }
}

function accountMatchesCandidateNumbers(
  account: typeof salaryCollectionAccounts.$inferSelect,
  candidates: string[],
): boolean {
  if (candidates.length === 0) return false;
  if (account.accountNumber && candidates.includes(account.accountNumber)) {
    return true;
  }
  const storedAccounts = account.providerAccountsJson as
    | ProviderBankAccountRecord[]
    | null;
  if (Array.isArray(storedAccounts)) {
    return storedAccounts.some((a) => candidates.includes(a.accountNumber));
  }
  return false;
}

/**
 * Authenticates and atomically processes an incoming HePaid payment webhook.
 * - Verifies official `HePaid-Signature` (`t=...,v1=...`, 5-min replay window) and
 *   `HePaid-Event-Id` / `HePaid-Event-Type` header-body match over exact raw HTTP bytes.
 * - Deduplicates on `providerEventId` AND `providerTransactionRef` atomically.
 * - Credits `salary_inflows` and `ledger_transactions` ONLY for `virtual_account.credited`
 *   matching an active salary collection account with matching currency/mode/productId.
 */
export async function processHePaidWebhook(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
): Promise<{
  received: true;
  duplicate: boolean;
  ignored: boolean;
  eventId: string;
  inflowId?: string;
  payoutId?: string;
}> {
  const rawEventTypeHeader = headers['hepaid-event-type'];
  const normalizedEventTypeHeader = (
    Array.isArray(rawEventTypeHeader)
      ? rawEventTypeHeader[0]
      : rawEventTypeHeader
  )
    ?.trim()
    .toLowerCase();

  const isTransferWebhook =
    normalizedEventTypeHeader === 'transfer.succeeded' ||
    normalizedEventTypeHeader === 'transfer.failed' ||
    normalizedEventTypeHeader === 'transfer.reversed';

  if (isTransferWebhook) {
    const payoutProvider = getExternalPayoutProvider();
    let transferEvent;
    try {
      transferEvent = await payoutProvider.parseTransferWebhook(
        rawBody,
        headers,
      );
    } catch (error) {
      if (error instanceof PayoutProviderError) {
        throw new SalaryAccountServiceError(
          error.message,
          error.statusCode,
          error.code,
          error.retryable,
        );
      }
      throw error;
    }

    if (!transferEvent) {
      throw new SalaryAccountServiceError(
        'Unsupported HePaid transfer webhook event.',
        400,
        'INVALID_WEBHOOK_PAYLOAD',
        false,
      );
    }

    return withSystemAuthDbContext(async (tx) => {
      const now = new Date();

      const insertedEvents = await tx
        .insert(paymentWebhookEvents)
        .values({
          providerName: transferEvent.providerName,
          providerEventId: transferEvent.providerEventId,
          eventType: transferEvent.eventType,
          providerMode: transferEvent.providerMode,
          eventCreatedAt: transferEvent.eventCreatedAt,
          signatureTimestamp: transferEvent.signatureTimestamp,
          signatureVerified: true,
          processingStatus: 'processing',
          providerTransactionRef:
            transferEvent.transfer.reference ||
            transferEvent.transfer.providerTransferId,
          sanitizedSummary: transferEvent.sanitizedSummary,
          receivedAt: now,
        })
        .onConflictDoNothing({ target: paymentWebhookEvents.providerEventId })
        .returning({ id: paymentWebhookEvents.id });

      if (insertedEvents.length === 0) {
        return {
          received: true,
          duplicate: true,
          ignored: false,
          eventId: transferEvent.providerEventId,
        };
      }

      const webhookRowId = insertedEvents[0].id;
      const outcome = await applyHePaidTransferWebhookInTx(tx, transferEvent);

      if (outcome.outcome === 'unmatched') {
        await tx
          .update(paymentWebhookEvents)
          .set({
            processingStatus: 'unmatched_payout',
            failureReason: outcome.reason,
            processedAt: now,
          })
          .where(eq(paymentWebhookEvents.id, webhookRowId));

        return {
          received: true,
          duplicate: false,
          ignored: true,
          eventId: transferEvent.providerEventId,
        };
      }

      if (outcome.outcome === 'rejected') {
        await tx
          .update(paymentWebhookEvents)
          .set({
            processingStatus: 'rejected',
            failureReason: outcome.reason,
            profileId: outcome.profileId,
            processedAt: now,
          })
          .where(eq(paymentWebhookEvents.id, webhookRowId));

        return {
          received: true,
          duplicate: false,
          ignored: true,
          eventId: transferEvent.providerEventId,
        };
      }

      await tx
        .update(paymentWebhookEvents)
        .set({
          processingStatus: 'processed',
          profileId: outcome.profileId,
          processedAt: now,
        })
        .where(eq(paymentWebhookEvents.id, webhookRowId));

      return {
        received: true,
        duplicate: false,
        ignored: false,
        eventId: transferEvent.providerEventId,
        payoutId: outcome.payoutId,
      };
    });
  }

  const provider = getSalaryCollectionProvider();

  let event;
  try {
    event = await provider.parsePaymentWebhook(rawBody, headers);
  } catch (error) {
    if (error instanceof SalaryProviderError) {
      throw new SalaryAccountServiceError(
        error.message,
        error.statusCode,
        error.code,
        error.retryable,
      );
    }
    throw error;
  }

  const webhookResult = await withSystemAuthDbContext(async (tx) => {
    const now = new Date();

    // 1. Atomic event deduplication
    const insertedEvents = await tx
      .insert(paymentWebhookEvents)
      .values({
        providerName: event.providerName,
        providerEventId: event.providerEventId,
        eventType: event.eventType,
        providerMode: event.providerMode,
        eventCreatedAt: event.eventCreatedAt,
        signatureTimestamp: event.signatureTimestamp,
        signatureVerified: true,
        processingStatus: 'processing',
        providerTransactionRef: event.providerTransactionRef,
        sanitizedSummary: event.sanitizedSummary,
        receivedAt: now,
      })
      .onConflictDoNothing({ target: paymentWebhookEvents.providerEventId })
      .returning({ id: paymentWebhookEvents.id });

    if (insertedEvents.length === 0) {
      return {
        received: true as const,
        duplicate: true,
        ignored: false,
        eventId: event.providerEventId,
      };
    }

    const webhookRowId = insertedEvents[0].id;

    // 2. Ignore non-credit lifecycle events safely while preserving audit record
    if (!event.isCreditEvent) {
      await tx
        .update(paymentWebhookEvents)
        .set({
          processingStatus: 'ignored',
          processedAt: now,
        })
        .where(eq(paymentWebhookEvents.id, webhookRowId));

      return {
        received: true as const,
        duplicate: false,
        ignored: true,
        eventId: event.providerEventId,
      };
    }

    // 3. Match destination dedicated salary collection account
    const lookupConditions = [];
    if (event.providerAccountId) {
      lookupConditions.push(
        eq(salaryCollectionAccounts.providerAccountId, event.providerAccountId),
      );
    }
    if (event.providerAccountReference) {
      lookupConditions.push(
        eq(
          salaryCollectionAccounts.providerReference,
          event.providerAccountReference,
        ),
      );
    }
    if (event.candidateAccountNumbers.length > 0) {
      lookupConditions.push(
        inArray(
          salaryCollectionAccounts.accountNumber,
          event.candidateAccountNumbers,
        ),
      );
    }

    let account: (typeof salaryCollectionAccounts.$inferSelect) | undefined =
      lookupConditions.length > 0
        ? (
            await tx
              .select()
              .from(salaryCollectionAccounts)
              .where(
                lookupConditions.length === 1
                  ? lookupConditions[0]
                  : or(...lookupConditions),
              )
              .limit(1)
          )[0]
        : undefined;

    // Fallback check against secondary bank account numbers in providerAccountsJson
    if (!account && event.candidateAccountNumbers.length > 0) {
      const activeAccounts = await tx
        .select()
        .from(salaryCollectionAccounts)
        .where(eq(salaryCollectionAccounts.status, 'active'));
      account = activeAccounts.find((a) =>
        accountMatchesCandidateNumbers(a, event.candidateAccountNumbers),
      );
    }

    if (!account || account.status !== 'active') {
      await tx
        .update(paymentWebhookEvents)
        .set({
          processingStatus: account ? 'account_inactive' : 'unmatched_account',
          failureReason: account
            ? `Salary account status is ${account.status}`
            : 'No matching salary collection account found',
          profileId: account?.profileId ?? null,
          processedAt: now,
        })
        .where(eq(paymentWebhookEvents.id, webhookRowId));

      return {
        received: true as const,
        duplicate: false,
        ignored: true,
        eventId: event.providerEventId,
      };
    }

    // 4. Converge on the unified atomic payment-recording service (shared with polling reconciliation)
    const recording = await recordConfirmedSalaryCreditInTx(tx, account, {
      sourceChannel: 'webhook',
      providerName: event.providerName,
      providerEventId: event.providerEventId,
      providerTransactionId: event.providerTransactionId,
      providerTransactionRef: event.providerTransactionRef,
      providerMode: event.providerMode,
      providerProductId: event.providerProductId,
      grossAmountMinor: event.grossAmountMinor,
      providerFeeMinor: event.providerFeeMinor,
      netAmountMinor: event.netAmountMinor,
      feeBearer: event.feeBearer,
      currency: event.currency,
      payerName: event.payerName,
      payerAccountMasked: event.payerAccountMasked,
      payerBankName: event.payerBankName,
      senderBankCode: event.senderBankCode,
      senderSessionId: event.senderSessionId,
      narration: event.narration,
      confirmedAt: event.confirmedAt,
    });

    if (recording.outcome === 'rejected') {
      await tx
        .update(paymentWebhookEvents)
        .set({
          processingStatus: recording.processingStatus,
          failureReason: recording.reason,
          profileId: account.profileId,
          processedAt: now,
        })
        .where(eq(paymentWebhookEvents.id, webhookRowId));

      return {
        received: true as const,
        duplicate: false,
        ignored: true,
        eventId: event.providerEventId,
      };
    }

    if (recording.outcome === 'duplicate') {
      await tx
        .update(paymentWebhookEvents)
        .set({
          processingStatus: 'duplicate_transaction',
          profileId: account.profileId,
          processedAt: now,
        })
        .where(eq(paymentWebhookEvents.id, webhookRowId));

      return {
        received: true as const,
        duplicate: true,
        ignored: false,
        eventId: event.providerEventId,
      };
    }

    await tx
      .update(paymentWebhookEvents)
      .set({
        processingStatus: 'processed',
        profileId: account.profileId,
        processedAt: now,
      })
      .where(eq(paymentWebhookEvents.id, webhookRowId));

    return {
      received: true as const,
      duplicate: false,
      ignored: false,
      eventId: event.providerEventId,
      inflowId: recording.inflowId,
      creditedProfileId: account.profileId,
    };
  });

  if (webhookResult.inflowId && 'creditedProfileId' in webhookResult && webhookResult.creditedProfileId) {
    const profileId = webhookResult.creditedProfileId;
    const inflowId = webhookResult.inflowId;
    const formattedAmount = (event.netAmountMinor / 100).toLocaleString('en-NG', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    void notifyCustomerByProfileId({
      profileId,
      preferenceKey: 'salaryArrivalAlerts',
      kind: 'salary_received',
      subject: `PaySplit salary received: ${event.currency} ${formattedAmount}`,
      text: `A confirmed salary credit of ${event.currency} ${formattedAmount}${event.payerName ? ` from ${event.payerName}` : ''} has arrived in your dedicated PaySplit salary collection account (Ref: ${event.providerTransactionRef}).`,
    });
    // PRD v1.2 FR-18: Automatically execute active split rules on confirmed salary arrival
    await tryAutoExecuteSalaryAllocationForInflow(profileId, inflowId);
  }

  return {
    received: webhookResult.received,
    duplicate: webhookResult.duplicate,
    ignored: webhookResult.ignored,
    eventId: webhookResult.eventId,
    ...(webhookResult.inflowId ? { inflowId: webhookResult.inflowId } : {}),
  };
}

export const SANDBOX_ADMIN_DEPOSIT_PROVIDER = 'sandbox_admin_deposit' as const;
export const SANDBOX_ADMIN_DEPOSIT_SIMULATED_LABEL =
  'Simulated Pay-In — Not an actual HePaid payment.';
export const SANDBOX_INTERNAL_ACCOUNT_PROVIDER = 'sandbox_internal' as const;
export const SANDBOX_INTERNAL_BANK_NAME =
  'PaySplit Sandbox Test Bank (Simulated)';
export const SANDBOX_INTERNAL_BANK_CODE = '999';

function buildSandboxInternalAccountNumber(profileId: string, salt = ''): string {
  const digest = crypto
    .createHash('sha256')
    .update(`paysplit-sandbox-nuban:${profileId}:${salt}`)
    .digest();
  const numeric = digest.readUInt32BE(0) % 100_000_000;
  return `99${String(numeric).padStart(8, '0')}`;
}

/**
 * Sandbox-only atomic internal Test Salary Account auto-provisioning.
 *
 * Strictly gated by `isSandboxAdminDepositEnabled()` (PAYSPLIT_APP_MODE=sandbox,
 * HEPAID_ENV=sandbox, ENABLE_SANDBOX_ADMIN_DEPOSIT=true).
 * - Never activates or modifies Live-mode accounts.
 * - Never reopens frozen or closed accounts.
 * - Preserves any already-active Test-mode salary account untouched.
 */
export async function ensureSandboxTestSalaryAccountInTx(
  tx: PaySplitDbTx,
  customer: {
    id: string;
    firstName: string;
    lastName: string;
  },
): Promise<{
  account: typeof salaryCollectionAccounts.$inferSelect;
  autoProvisioned: boolean;
}> {
  if (!isSandboxAdminDepositEnabled()) {
    throw new SalaryAccountServiceError(
      'Sandbox test salary account provisioning is disabled in this environment.',
      403,
      'SANDBOX_DEPOSIT_FORBIDDEN',
      false,
    );
  }

  const [existing] = await tx
    .select()
    .from(salaryCollectionAccounts)
    .where(eq(salaryCollectionAccounts.profileId, customer.id))
    .limit(1);

  if (
    existing?.providerMode &&
    existing.providerMode.trim().toLowerCase() === 'live'
  ) {
    throw new SalaryAccountServiceError(
      'Sandbox test deposits cannot target a Live-mode salary collection account.',
      403,
      'LIVE_ACCOUNT_SIMULATION_FORBIDDEN',
      false,
    );
  }

  if (existing?.status === 'active') {
    return { account: existing, autoProvisioned: false };
  }

  if (existing?.status === 'frozen' || existing?.status === 'closed') {
    throw new SalaryAccountServiceError(
      `Target customer salary account is ${existing.status} and cannot receive a sandbox deposit.`,
      409,
      'SALARY_ACCOUNT_NOT_ACTIVE',
      false,
    );
  }

  const now = new Date();
  const compactId = customer.id.replace(/-/g, '').slice(0, 20);
  const accountName =
    `${customer.firstName} ${customer.lastName} (Sandbox Test)`.trim();

  let accountNumber = buildSandboxInternalAccountNumber(customer.id);
  const [collision] = await tx
    .select({ id: salaryCollectionAccounts.id })
    .from(salaryCollectionAccounts)
    .where(eq(salaryCollectionAccounts.accountNumber, accountNumber))
    .limit(1);
  if (collision) {
    accountNumber = buildSandboxInternalAccountNumber(
      customer.id,
      crypto.randomUUID(),
    );
  }

  const providerReference = `sandbox-sa-${compactId}`;
  const providerAccountId = `sbox_va_${compactId}`;
  const providerAccounts: ProviderBankAccountRecord[] = [
    {
      bankCode: SANDBOX_INTERNAL_BANK_CODE,
      bankName: SANDBOX_INTERNAL_BANK_NAME,
      accountNumber,
      accountName,
    },
  ];

  if (existing) {
    const [updated] = await tx
      .update(salaryCollectionAccounts)
      .set({
        status: 'active',
        currency: existing.currency || 'NGN',
        providerName: SANDBOX_INTERNAL_ACCOUNT_PROVIDER,
        providerReference,
        providerAccountId,
        providerMode: 'Test',
        providerGateway: 'sandbox_internal',
        providerAccountsJson: providerAccounts,
        accountNumber,
        accountName,
        bankName: SANDBOX_INTERNAL_BANK_NAME,
        bankCode: SANDBOX_INTERNAL_BANK_CODE,
        failureCode: null,
        failureReason: null,
        provisioningStartedAt: null,
        provisionedAt: existing.provisionedAt ?? now,
        lastSyncedAt: now,
        updatedAt: now,
      })
      .where(eq(salaryCollectionAccounts.id, existing.id))
      .returning();

    return { account: updated, autoProvisioned: true };
  }

  const [inserted] = await tx
    .insert(salaryCollectionAccounts)
    .values({
      profileId: customer.id,
      accountPurpose: 'salary_collection',
      status: 'active',
      currency: 'NGN',
      providerName: SANDBOX_INTERNAL_ACCOUNT_PROVIDER,
      providerReference,
      providerAccountId,
      providerMode: 'Test',
      providerGateway: 'sandbox_internal',
      providerAccountsJson: providerAccounts,
      accountNumber,
      accountName,
      bankName: SANDBOX_INTERNAL_BANK_NAME,
      bankCode: SANDBOX_INTERNAL_BANK_CODE,
      provisionedAt: now,
      lastSyncedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  return { account: inserted, autoProvisioned: true };
}

/**
 * Strictly requires explicit financial-sandbox configuration and explicit opt-in:
 * 1. PAYSPLIT_APP_MODE === 'sandbox'
 * 2. HEPAID_ENV === 'sandbox'
 * 3. ENABLE_SANDBOX_ADMIN_DEPOSIT === 'true'
 *
 * Decoupled from runtime `NODE_ENV` so hosted assessment deployments running
 * with `NODE_ENV=production` can opt into simulated admin pay-ins while live
 * provider environments and Live-mode accounts remain strictly blocked.
 */
export function isSandboxAdminDepositEnabled(): boolean {
  const explicitOptIn = normalizeEnvValue(
    process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'],
  ).toLowerCase();

  return (
    isSandboxAppModeActive() &&
    isHePaidSandboxEnv(process.env['HEPAID_ENV']) &&
    explicitOptIn === 'true'
  );
}

/**
 * Admin-initiated sandbox test salary deposit (`sandbox_admin_deposit`).
 *
 * HePaid's Product API does not expose an official sandbox inbound pay-in
 * simulator endpoint. This internal PaySplit sandbox tool:
 * - Requires PAYSPLIT_APP_MODE="sandbox", HEPAID_ENV="sandbox", and ENABLE_SANDBOX_ADMIN_DEPOSIT="true".
 * - Requires an authenticated `admin` or `super_admin` actor.
 * - Targets ONLY an eligible KYC-approved customer with an active non-Live salary account.
 * - Enforces positive safe integer minor units and unique idempotency reference (409 on duplicate).
 * - Posts strictly server-side through `recordConfirmedSalaryCreditInTx` + double-entry ledger
 *   using isolated Test-mode clearing (`providerName: 'sandbox_admin_deposit'`, `providerMode: 'Test'`).
 * - Persists initiating admin, target customer, amount, and reference in `payment_webhook_events`.
 * - Explicitly does NOT auto-trigger split allocation (deferred to Step 2).
 */
export async function recordAdminSandboxSalaryDepositInTx(
  tx: PaySplitDbTx,
  adminActor: { profileId: string; role: UserRole },
  input: {
    profileId: string;
    amountMinor: number;
    reference: string;
    payerName?: string;
    narration?: string;
  },
): Promise<AdminSandboxDepositResultDTO> {
  if (!isSandboxAdminDepositEnabled()) {
    throw new SalaryAccountServiceError(
      'Sandbox admin test deposits are disabled. Require PAYSPLIT_APP_MODE="sandbox", HEPAID_ENV="sandbox", and ENABLE_SANDBOX_ADMIN_DEPOSIT="true".',
      403,
      'SANDBOX_DEPOSIT_FORBIDDEN',
      false,
    );
  }

  if (adminActor.role !== 'admin' && adminActor.role !== 'super_admin') {
    throw new SalaryAccountServiceError(
      'Administrator privileges are required to record a sandbox test salary deposit.',
      403,
      'ADMIN_ACCESS_REQUIRED',
      false,
    );
  }

  const cleanRef = input.reference.trim();
  if (cleanRef.length < 4 || cleanRef.length > 80) {
    throw new SalaryAccountServiceError(
      'A unique idempotency reference (4 to 80 characters) is required.',
      400,
      'INVALID_DEPOSIT_REFERENCE',
      false,
    );
  }

  if (
    !Number.isSafeInteger(input.amountMinor) ||
    input.amountMinor <= 0 ||
    input.amountMinor > 50_000_000_000
  ) {
    throw new SalaryAccountServiceError(
      'Deposit amount must be a positive integer in minor units (kobo).',
      400,
      'INVALID_DEPOSIT_AMOUNT',
      false,
    );
  }

  const canonicalTxRef = `SBOX-ADM-${cleanRef}`;
  const providerEventId = `sandbox_admin_deposit:${canonicalTxRef}`;
  const payerName =
    input.payerName?.trim() || 'Sandbox Employer Payroll (Simulated)';
  const baseNarration =
    input.narration?.trim() || 'Sandbox test salary deposit';
  const narration = baseNarration
    .toLowerCase()
    .includes('not an actual hepaid payment')
    ? baseNarration
    : `${baseNarration} [Simulated Pay-In — Not an actual HePaid payment]`;

  const [targetProfile] = await tx
      .select({
        id: profiles.id,
        accountStatus: profiles.accountStatus,
      })
      .from(profiles)
      .where(eq(profiles.id, input.profileId))
      .limit(1);

    if (!targetProfile) {
      throw new SalaryAccountServiceError(
        'Target customer profile not found.',
        404,
        'CUSTOMER_NOT_FOUND',
        false,
      );
    }

    const [kycRow] = await tx
      .select({
        overallStatus: kycVerifications.overallStatus,
      })
      .from(kycVerifications)
      .where(eq(kycVerifications.profileId, input.profileId))
      .limit(1);

    if (!kycRow || kycRow.overallStatus !== 'APPROVED') {
      throw new SalaryAccountServiceError(
        'Target customer must have APPROVED KYC verification before receiving a sandbox salary deposit.',
        403,
        'KYC_APPROVAL_REQUIRED',
        false,
      );
    }

    const [account] = await tx
      .select()
      .from(salaryCollectionAccounts)
      .where(eq(salaryCollectionAccounts.profileId, input.profileId))
      .limit(1);

    if (!account || account.status !== 'active') {
      throw new SalaryAccountServiceError(
        'Target customer must have an active provisioned salary collection account before recording a sandbox deposit.',
        400,
        'SALARY_ACCOUNT_NOT_ACTIVE',
        false,
      );
    }

    if (
      account.providerMode &&
      account.providerMode.trim().toLowerCase() === 'live'
    ) {
      throw new SalaryAccountServiceError(
        'Sandbox test deposits cannot target a Live-mode salary collection account.',
        403,
        'LIVE_ACCOUNT_SIMULATION_FORBIDDEN',
        false,
      );
    }

    const now = new Date();
    const auditSummary = redactSensitiveText(
      `Simulated Pay-In (sandbox_admin_deposit) initiated by admin=${adminActor.profileId} for customer=${input.profileId} amountMinor=${input.amountMinor} ${account.currency} ref=${canonicalTxRef}. Not an actual HePaid payment.`,
    );

    const insertedAudit = await tx
      .insert(paymentWebhookEvents)
      .values({
        providerName: SANDBOX_ADMIN_DEPOSIT_PROVIDER,
        providerEventId,
        eventType: 'sandbox_admin_deposit.credited',
        providerMode: 'Test',
        eventCreatedAt: now,
        signatureTimestamp: Math.floor(now.getTime() / 1000),
        signatureVerified: true,
        processingStatus: 'processing',
        profileId: input.profileId,
        providerTransactionRef: canonicalTxRef,
        sanitizedSummary: auditSummary,
        receivedAt: now,
      })
      .onConflictDoNothing({ target: paymentWebhookEvents.providerEventId })
      .returning({ id: paymentWebhookEvents.id });

    if (insertedAudit.length === 0) {
      throw new SalaryAccountServiceError(
        `A sandbox test deposit with reference "${cleanRef}" has already been recorded. Use a new idempotency reference for another test credit.`,
        409,
        'DUPLICATE_DEPOSIT_REFERENCE',
        false,
      );
    }

    const auditRowId = insertedAudit[0].id;

    const recording = await recordConfirmedSalaryCreditInTx(tx, account, {
      sourceChannel: 'sandbox_admin_deposit',
      providerName: SANDBOX_ADMIN_DEPOSIT_PROVIDER,
      providerEventId,
      providerTransactionId: canonicalTxRef,
      providerTransactionRef: canonicalTxRef,
      providerMode: 'Test',
      providerProductId: 'SANDBOX_ADMIN_SIMULATOR',
      grossAmountMinor: input.amountMinor,
      providerFeeMinor: 0,
      netAmountMinor: input.amountMinor,
      feeBearer: 'Organization',
      currency: account.currency,
      payerName,
      payerAccountMasked: 'SIM-****0000',
      payerBankName: 'PaySplit Sandbox Simulator',
      senderBankCode: null,
      senderSessionId: `admin:${adminActor.profileId}`,
      narration,
      confirmedAt: now,
    });

    if (recording.outcome === 'duplicate') {
      throw new SalaryAccountServiceError(
        `A sandbox test deposit with reference "${cleanRef}" already exists.`,
        409,
        'DUPLICATE_DEPOSIT_REFERENCE',
        false,
      );
    }

    if (recording.outcome === 'rejected') {
      throw new SalaryAccountServiceError(
        recording.reason,
        400,
        'SANDBOX_DEPOSIT_REJECTED',
        false,
      );
    }

    await tx
      .update(paymentWebhookEvents)
      .set({
        processingStatus: 'processed',
        processedAt: now,
      })
      .where(eq(paymentWebhookEvents.id, auditRowId));

    return {
      inflowId: recording.inflowId,
      profileId: input.profileId,
      salaryAccountId: account.id,
      providerName: SANDBOX_ADMIN_DEPOSIT_PROVIDER,
      providerMode: 'Test',
      providerTransactionRef: canonicalTxRef,
      amountMinor: input.amountMinor,
      currency: account.currency,
      narration,
      payerName,
      simulatedLabel: SANDBOX_ADMIN_DEPOSIT_SIMULATED_LABEL,
      confirmedAt: now.toISOString(),
      splitAutoExecuted: false,
    };
}

export async function recordAdminSandboxSalaryDeposit(
  adminActor: { profileId: string; role: UserRole },
  input: {
    profileId: string;
    amountMinor: number;
    reference: string;
    payerName?: string;
    narration?: string;
  },
): Promise<AdminSandboxDepositResultDTO> {
  const result = await withSystemAuthDbContext((tx) =>
    recordAdminSandboxSalaryDepositInTx(tx, adminActor, input),
  );

  const formattedAmount = (result.amountMinor / 100).toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  void notifyCustomerByProfileId({
    profileId: result.profileId,
    preferenceKey: 'salaryArrivalAlerts',
    kind: 'salary_received',
    subject: `PaySplit salary received: ${result.currency} ${formattedAmount}`,
    text: `A confirmed sandbox salary credit of ${result.currency} ${formattedAmount} from ${result.payerName} has been posted to your PaySplit salary collection account (Ref: ${result.providerTransactionRef}).`,
  });

  // PRD v1.2 FR-18 / FR-32: Automatically execute active split rules when salary arrives
  const autoExecution = await tryAutoExecuteSalaryAllocationForInflow(
    result.profileId,
    result.inflowId,
  );

  return {
    ...result,
    splitAutoExecuted: Boolean(autoExecution),
    autoExecution,
  };
}

