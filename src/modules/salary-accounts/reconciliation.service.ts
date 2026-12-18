import crypto from 'node:crypto';
import { and, asc, eq, lt, sql } from 'drizzle-orm';
import {
  withActorDbContext,
  withSystemAuthDbContext,
} from '../../db/index.ts';
import {
  paymentWebhookEvents,
  rateLimitBuckets,
  salaryCollectionAccounts,
} from '../../db/schema.ts';
import { resolveAppMode } from '../../lib/security/app-mode.ts';
import { redactSensitiveText } from '../../lib/security/redaction.ts';
import type {
  AccountReconciliationResultDTO,
  BatchReconciliationResultDTO,
  ReconciliationAnomalyCode,
  ReconciliationAnomalyDTO,
  ReconciliationTriggerSource,
  UserRole,
} from '../../shared/types/domain.ts';
import { tryAutoExecuteSalaryAllocationForInflow } from '../allocations/allocation.service.ts';
import { notifyCustomerByProfileId } from '../users/users.service.ts';
import {
  recordConfirmedSalaryCredit,
  validateProviderFeeBreakdown,
} from './payment-recording.service.ts';
import {
  SANDBOX_INTERNAL_ACCOUNT_PROVIDER,
  SalaryAccountServiceError,
} from './salary-account.service.ts';
import {
  SalaryProviderError,
  type ProviderProductAuthInfo,
  type ProviderTransactionItem,
  type SalaryCollectionProvider,
} from './salary-provider.interface.ts';
import { getSalaryCollectionProvider } from './salary-provider.registry.ts';

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_PAGES = 50;
const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_BATCH_MAX_ACCOUNTS = 50;

const PENDING_STATUSES = new Set(['pending', 'processing', 'initiated']);
const NON_CREDIT_TERMINAL_STATUSES = new Set([
  'failed',
  'cancelled',
  'canceled',
  'reversed',
  'expired',
  'abandoned',
]);

export interface ReconcileAccountOptions {
  trigger: ReconciliationTriggerSource;
  pageSize?: number;
  maxPages?: number;
  leaseTtlMs?: number;
  throwOnOverlap?: boolean;
  /** Optional pre-verified product auth info shared across a batch run */
  verifiedProductAuth?: ProviderProductAuthInfo | null;
}

export interface ReconcileBatchOptions {
  trigger: ReconciliationTriggerSource;
  profileId?: string;
  maxAccounts?: number;
  pageSize?: number;
  maxPages?: number;
  leaseTtlMs?: number;
}

/**
 * Acquires a short-lived distributed lease lock in PostgreSQL without holding
 * any database transaction or connection open during outbound HTTP calls.
 */
async function acquireReconciliationLease(
  leaseKey: string,
  leaseTtlMs: number,
): Promise<Date | null> {
  const now = new Date();
  const staleCutoff = new Date(now.getTime() - leaseTtlMs);

  const acquired = await withSystemAuthDbContext(async (tx) => {
    const rows = await tx
      .insert(rateLimitBuckets)
      .values({
        bucketKey: leaseKey,
        windowStart: now,
        requestCount: 1,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: rateLimitBuckets.bucketKey,
        set: {
          windowStart: now,
          requestCount: 1,
          updatedAt: now,
        },
        where: lt(rateLimitBuckets.updatedAt, staleCutoff),
      })
      .returning({ windowStart: rateLimitBuckets.windowStart });

    return rows[0]?.windowStart ?? null;
  });

  return acquired;
}

/**
 * Releases the distributed lease using an owner-fenced timestamp check so a
 * slow/expired runner can never delete a newer runner's lease.
 */
async function releaseReconciliationLease(
  leaseKey: string,
  acquiredAt: Date,
): Promise<void> {
  try {
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .delete(rateLimitBuckets)
        .where(
          and(
            eq(rateLimitBuckets.bucketKey, leaseKey),
            eq(rateLimitBuckets.windowStart, acquiredAt),
          ),
        );
    });
  } catch (err) {
    console.warn(
      '[PaySplit Reconciliation] Failed to release reconciliation lease:',
      err instanceof Error ? redactSensitiveText(err.message) : 'unknown error',
    );
  }
}

async function persistReconciliationAnomaly(params: {
  providerName: string;
  providerMode: 'Test' | 'Live' | null;
  profileId: string;
  accountReference: string;
  anomaly: ReconciliationAnomalyDTO;
}): Promise<void> {
  const fingerprint = crypto
    .createHash('sha256')
    .update(
      [
        params.providerName,
        params.accountReference,
        params.anomaly.code,
        params.anomaly.providerTransactionId ?? '',
        params.anomaly.providerTransactionRef ?? '',
        params.anomaly.reason,
      ].join('|'),
    )
    .digest('hex')
    .slice(0, 32);

  const providerEventId = `poll_exc:${params.providerName}:${fingerprint}`;
  const now = new Date();

  await withSystemAuthDbContext(async (tx) => {
    await tx
      .insert(paymentWebhookEvents)
      .values({
        providerName: params.providerName,
        providerEventId,
        eventType: 'polling.reconciliation_exception',
        providerMode: params.providerMode,
        signatureVerified: false,
        processingStatus: 'reconciliation_exception',
        failureReason: redactSensitiveText(
          `${params.anomaly.code}: ${params.anomaly.reason}`,
        ),
        providerTransactionRef: params.anomaly.providerTransactionRef,
        profileId: params.profileId,
        sanitizedSummary: redactSensitiveText(
          `Polling reconciliation exception (${params.anomaly.code}) on ${params.accountReference}`,
        ),
        receivedAt: now,
        processedAt: now,
      })
      .onConflictDoNothing({ target: paymentWebhookEvents.providerEventId });
  });
}

/**
 * Verifies HePaid product identity, key kind (`Secret`), and configured mode
 * (`Test` sandbox only in this assessment build) outside any DB transaction.
 */
async function verifyProviderProductAndMode(
  provider: SalaryCollectionProvider,
): Promise<ProviderProductAuthInfo | null> {
  const appModeResolution = resolveAppMode();
  if (!appModeResolution.ok) {
    throw new SalaryAccountServiceError(
      appModeResolution.message,
      403,
      'SANDBOX_ONLY_ENFORCED',
      false,
    );
  }

  const configStatus = provider.getConfigurationStatus();
  if (configStatus.environment !== 'sandbox') {
    throw new SalaryAccountServiceError(
      configStatus.diagnosticMessage ??
        'Production HePaid mode is blocked in this sandbox-only assessment build.',
      403,
      'SANDBOX_ONLY_ENFORCED',
      false,
    );
  }

  if (!provider.isConfigured()) {
    throw new SalaryAccountServiceError(
      configStatus.diagnosticMessage ??
        'HePaid salary collection provider is not configured on this server. Configure HEPAID_BASE_URL and HEPAID_API_KEY in server environment variables.',
      configStatus.diagnosticCode &&
        configStatus.diagnosticCode !== 'HEPAID_MISSING_CREDENTIALS'
        ? 403
        : 503,
      configStatus.diagnosticCode &&
        configStatus.diagnosticCode !== 'HEPAID_MISSING_CREDENTIALS'
        ? 'SANDBOX_ONLY_ENFORCED'
        : 'PROVIDER_NOT_CONFIGURED',
      false,
    );
  }

  const expectedMode: 'Test' = 'Test';

  if (!provider.verifyProductAuth) {
    return null;
  }

  let productAuth: ProviderProductAuthInfo;
  try {
    productAuth = await provider.verifyProductAuth();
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

  if (productAuth.keyKind !== 'Secret') {
    throw new SalaryAccountServiceError(
      `Provider API key must be a Secret key for server-side reconciliation (received ${productAuth.keyKind}).`,
      503,
      'PROVIDER_KEY_KIND_INVALID',
      false,
    );
  }

  if (productAuth.mode !== expectedMode) {
    throw new SalaryAccountServiceError(
      `Provider mode mismatch: PaySplit operates strictly in sandbox (Test mode), but provider authenticated in ${productAuth.mode} mode.`,
      403,
      'SANDBOX_ONLY_ENFORCED',
      false,
    );
  }

  return productAuth;
}

function buildAnomaly(
  accountReference: string,
  item: ProviderTransactionItem | null,
  code: ReconciliationAnomalyCode,
  reason: string,
): ReconciliationAnomalyDTO {
  return {
    accountReference,
    providerTransactionId: item?.id ?? null,
    providerTransactionRef: item?.reference ?? null,
    code,
    reason: redactSensitiveText(reason),
    rawStatus: item?.status ?? null,
    rawCurrency: item?.currency ?? null,
  };
}

function parseConfirmedTimestamp(item: ProviderTransactionItem): Date {
  for (const raw of [item.paidAt, item.createdAt]) {
    if (raw) {
      const d = new Date(raw);
      if (!Number.isNaN(d.getTime())) return d;
    }
  }
  return new Date();
}

/**
 * Reconciles incoming confirmed credits for a single registered PaySplit salary
 * collection account by polling the provider's paginated virtual-account
 * transactions endpoint (`GET /v1/virtual-accounts/{reference}/transactions`).
 *
 * Guarantees:
 * - Never holds a database transaction open across provider HTTP requests.
 * - Acquires an owner-fenced PostgreSQL lease lock to prevent overlapping runs.
 * - Verifies provider product, mode, account reference, status, source,
 *   currency, and documented fee-bearer gross/fee/net arithmetic.
 * - Converges on `recordConfirmedSalaryCredit` (shared with signed webhooks)
 *   so every confirmed credit is recorded at most once.
 * - Surfaces unknown, inconsistent, or unprocessable transactions explicitly
 *   as anomalies without silently crediting them.
 */
async function reconcileSingleAccountRecord(
  account: typeof salaryCollectionAccounts.$inferSelect,
  provider: SalaryCollectionProvider,
  options: ReconcileAccountOptions,
): Promise<AccountReconciliationResultDTO> {
  const startedAt = new Date();
  const accountReference = account.providerReference?.trim() ?? '';

  if (account.status !== 'active' || !accountReference) {
    throw new SalaryAccountServiceError(
      'Salary collection account must be active with a valid provider reference before reconciliation.',
      400,
      'SALARY_ACCOUNT_NOT_ACTIVE',
    );
  }

  if (!provider.listVirtualAccountTransactionsPage) {
    throw new SalaryAccountServiceError(
      'Active salary collection provider does not support paginated transaction reconciliation.',
      501,
      'RECONCILIATION_UNSUPPORTED',
    );
  }

  const leaseKey = `recon-lock:account:${account.id}`;
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const leaseAcquiredAt = await acquireReconciliationLease(
    leaseKey,
    leaseTtlMs,
  );

  if (!leaseAcquiredAt) {
    if (options.throwOnOverlap) {
      throw new SalaryAccountServiceError(
        'Incoming payment reconciliation is already in progress for this salary collection account. Please wait a moment and retry.',
        409,
        'RECONCILIATION_IN_PROGRESS',
        true,
      );
    }
    return {
      profileId: account.profileId,
      salaryAccountId: account.id,
      accountReference,
      providerName: provider.providerName,
      providerMode: account.providerMode,
      providerProductId: account.providerProductId,
      status: 'skipped_overlap',
      skippedDueToOverlap: true,
      pagesFetched: 0,
      transactionsScanned: 0,
      newlyCreditedCount: 0,
      newlyCreditedNetMinor: 0,
      alreadyRecordedCount: 0,
      pendingSkippedCount: 0,
      nonCreditIgnoredCount: 0,
      anomalyCount: 0,
      anomalies: [],
      recordedInflowIds: [],
      startedAt: startedAt.toISOString(),
      completedAt: new Date().toISOString(),
    };
  }

  try {
    // 1. Verify provider product & mode (strictly outside DB transaction)
    const productAuth =
      options.verifiedProductAuth !== undefined
        ? options.verifiedProductAuth
        : await verifyProviderProductAndMode(provider);

    const anomalies: ReconciliationAnomalyDTO[] = [];

    // Account-level product & mode consistency checks before scanning transactions
    if (
      productAuth &&
      account.providerProductId &&
      account.providerProductId !== productAuth.productId
    ) {
      const anomaly = buildAnomaly(
        accountReference,
        null,
        'PRODUCT_MISMATCH',
        `Account productId (${account.providerProductId}) does not match authenticated provider productId (${productAuth.productId}).`,
      );
      anomalies.push(anomaly);
      await persistReconciliationAnomaly({
        providerName: provider.providerName,
        providerMode: productAuth.mode,
        profileId: account.profileId,
        accountReference,
        anomaly,
      });

      return {
        profileId: account.profileId,
        salaryAccountId: account.id,
        accountReference,
        providerName: provider.providerName,
        providerMode: productAuth.mode,
        providerProductId: productAuth.productId,
        status: 'completed_with_anomalies',
        skippedDueToOverlap: false,
        pagesFetched: 0,
        transactionsScanned: 0,
        newlyCreditedCount: 0,
        newlyCreditedNetMinor: 0,
        alreadyRecordedCount: 0,
        pendingSkippedCount: 0,
        nonCreditIgnoredCount: 0,
        anomalyCount: anomalies.length,
        anomalies,
        recordedInflowIds: [],
        startedAt: startedAt.toISOString(),
        completedAt: new Date().toISOString(),
      };
    }

    if (
      productAuth &&
      account.providerMode &&
      account.providerMode.toLowerCase() !== productAuth.mode.toLowerCase()
    ) {
      const anomaly = buildAnomaly(
        accountReference,
        null,
        'MODE_MISMATCH',
        `Account mode (${account.providerMode}) does not match authenticated provider mode (${productAuth.mode}).`,
      );
      anomalies.push(anomaly);
      await persistReconciliationAnomaly({
        providerName: provider.providerName,
        providerMode: productAuth.mode,
        profileId: account.profileId,
        accountReference,
        anomaly,
      });

      return {
        profileId: account.profileId,
        salaryAccountId: account.id,
        accountReference,
        providerName: provider.providerName,
        providerMode: productAuth.mode,
        providerProductId: productAuth.productId,
        status: 'completed_with_anomalies',
        skippedDueToOverlap: false,
        pagesFetched: 0,
        transactionsScanned: 0,
        newlyCreditedCount: 0,
        newlyCreditedNetMinor: 0,
        alreadyRecordedCount: 0,
        pendingSkippedCount: 0,
        nonCreditIgnoredCount: 0,
        anomalyCount: anomalies.length,
        anomalies,
        recordedInflowIds: [],
        startedAt: startedAt.toISOString(),
        completedAt: new Date().toISOString(),
      };
    }

    // 2. Paginate through all virtual account transactions OUTSIDE any DB transaction
    const pageSize = Math.min(
      100,
      Math.max(1, Math.floor(options.pageSize ?? DEFAULT_PAGE_SIZE)),
    );
    const maxPages = Math.min(
      200,
      Math.max(1, Math.floor(options.maxPages ?? DEFAULT_MAX_PAGES)),
    );

    const fetchedItems: ProviderTransactionItem[] = [];
    const seenPageSignatures = new Set<string>();
    let pagesFetched = 0;

    for (let currentPage = 1; currentPage <= maxPages; currentPage += 1) {
      let pageRes;
      try {
        pageRes = await provider.listVirtualAccountTransactionsPage(
          accountReference,
          { page: currentPage, pageSize },
        );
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

      pagesFetched += 1;

      if (pageRes.items.length > 0) {
        const pageSig = pageRes.items
          .map((it) => `${it.id ?? ''}:${it.reference ?? ''}`)
          .join(',');
        if (seenPageSignatures.has(pageSig)) {
          anomalies.push(
            buildAnomaly(
              accountReference,
              null,
              'PAGINATION_LOOP_DETECTED',
              `Provider repeated identical transaction page at page ${currentPage}; pagination stopped safely.`,
            ),
          );
          break;
        }
        seenPageSignatures.add(pageSig);
        fetchedItems.push(...pageRes.items);
      }

      if (!pageRes.hasNextPage) {
        break;
      }

      if (currentPage === maxPages && pageRes.hasNextPage) {
        anomalies.push(
          buildAnomaly(
            accountReference,
            null,
            'PAGINATION_LIMIT_REACHED',
            `Reached configured maxPages limit (${maxPages}) while more provider pages remained.`,
          ),
        );
      }
    }

    // 3. Validate and record each transaction independently in short atomic DB transactions
    let newlyCreditedCount = 0;
    let newlyCreditedNetMinor = 0;
    let alreadyRecordedCount = 0;
    let pendingSkippedCount = 0;
    let nonCreditIgnoredCount = 0;
    const recordedInflowIds: string[] = [];

    const expectedMode: 'Test' = 'Test';
    const expectedProductId =
      productAuth?.productId ?? account.providerProductId ?? null;

    for (const item of fetchedItems) {
      const normalizedStatus = item.status.trim().toLowerCase();

      // Pending / in-flight items are safely skipped without crediting or flagging an error
      if (PENDING_STATUSES.has(normalizedStatus)) {
        pendingSkippedCount += 1;
        continue;
      }

      // Failed / reversed / cancelled items are safely ignored without crediting
      if (NON_CREDIT_TERMINAL_STATUSES.has(normalizedStatus)) {
        nonCreditIgnoredCount += 1;
        continue;
      }

      // Any unknown status is surfaced for reconciliation rather than silently credited
      if (normalizedStatus !== 'succeeded') {
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            'UNKNOWN_TRANSACTION_STATUS',
            `Unexpected provider transaction status "${item.status}".`,
          ),
        );
        continue;
      }

      // Malformed payload fields
      if (item.malformedReason) {
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            'UNPROCESSABLE_TRANSACTION',
            item.malformedReason,
          ),
        );
        continue;
      }

      // Strictly accept ONLY confirmed VirtualAccount credits
      if (!item.source || item.source.trim().toLowerCase() !== 'virtualaccount') {
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            'NON_VIRTUAL_ACCOUNT_SOURCE',
            `Transaction source "${item.source ?? 'MISSING'}" is not VirtualAccount.`,
          ),
        );
        continue;
      }

      // Verify virtual account reference & ID match this registered PaySplit salary account
      if (
        item.virtualAccountReference &&
        item.virtualAccountReference !== accountReference
      ) {
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            'VIRTUAL_ACCOUNT_MISMATCH',
            `Transaction virtualAccountReference "${item.virtualAccountReference}" does not match account reference "${accountReference}".`,
          ),
        );
        continue;
      }

      if (
        item.virtualAccountId &&
        account.providerAccountId &&
        item.virtualAccountId !== account.providerAccountId
      ) {
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            'VIRTUAL_ACCOUNT_MISMATCH',
            `Transaction virtualAccountId "${item.virtualAccountId}" does not match account providerAccountId.`,
          ),
        );
        continue;
      }

      // Verify mode & product consistency
      if (
        expectedMode &&
        item.mode &&
        item.mode.toLowerCase() !== expectedMode.toLowerCase()
      ) {
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            'MODE_MISMATCH',
            `Transaction mode "${item.mode}" does not match expected mode "${expectedMode}".`,
          ),
        );
        continue;
      }

      if (
        expectedProductId &&
        item.productId &&
        item.productId !== expectedProductId
      ) {
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            'PRODUCT_MISMATCH',
            'Transaction productId does not match expected HePaid productId.',
          ),
        );
        continue;
      }

      // Validate currency against expected salary collection account currency
      if (
        !item.currency ||
        item.currency.toUpperCase() !== account.currency.toUpperCase()
      ) {
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            'CURRENCY_MISMATCH',
            `Transaction currency "${item.currency ?? 'MISSING'}" does not match expected account currency "${account.currency}".`,
          ),
        );
        continue;
      }

      // Validate gross amount, provider fee, and net amount via documented fee-bearer math
      const feeValidation = validateProviderFeeBreakdown({
        amountMinor: item.amountMinor,
        amountPaidMinor: item.amountPaidMinor,
        feeMinor: item.feeMinor,
        feeBearer: item.feeBearer,
        rawFeeBearer: item.rawFeeBearer,
      });

      if (!feeValidation.ok) {
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            'INVALID_AMOUNT_OR_FEE',
            feeValidation.reason,
          ),
        );
        continue;
      }

      const providerTransactionRef = item.reference ?? item.id ?? '';
      if (!providerTransactionRef) {
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            'UNPROCESSABLE_TRANSACTION',
            'Confirmed transaction is missing both reference and id.',
          ),
        );
        continue;
      }

      // Converge on unified atomic payment-recording service (shared with webhooks)
      const recording = await recordConfirmedSalaryCredit(account, {
        sourceChannel: 'polling',
        providerName: provider.providerName,
        providerEventId: `poll:${provider.providerName}:${item.id ?? providerTransactionRef}`,
        providerTransactionId: item.id,
        providerTransactionRef,
        providerMode: item.mode ?? expectedMode,
        providerProductId: item.productId ?? expectedProductId,
        grossAmountMinor: feeValidation.value.grossAmountMinor,
        providerFeeMinor: feeValidation.value.providerFeeMinor,
        netAmountMinor: feeValidation.value.netAmountMinor,
        feeBearer: feeValidation.value.feeBearer,
        currency: item.currency.toUpperCase(),
        payerName: item.payerName,
        payerAccountMasked: item.payerAccountMasked,
        payerBankName: item.senderBankCode
          ? `Bank (${item.senderBankCode})`
          : null,
        senderBankCode: item.senderBankCode,
        senderSessionId: item.senderSessionId,
        narration: item.payerName
          ? `Salary transfer from ${item.payerName}`
          : null,
        confirmedAt: parseConfirmedTimestamp(item),
      });

      if (recording.outcome === 'recorded') {
        newlyCreditedCount += 1;
        newlyCreditedNetMinor += feeValidation.value.netAmountMinor;
        recordedInflowIds.push(recording.inflowId);

        const formattedAmount = (
          feeValidation.value.netAmountMinor / 100
        ).toLocaleString('en-NG', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
        void notifyCustomerByProfileId({
          profileId: account.profileId,
          preferenceKey: 'salaryArrivalAlerts',
          kind: 'salary_received',
          subject: `PaySplit salary received: ${item.currency.toUpperCase()} ${formattedAmount}`,
          text: `A confirmed salary credit of ${item.currency.toUpperCase()} ${formattedAmount}${item.payerName ? ` from ${item.payerName}` : ''} was reconciled into your PaySplit salary collection account (Ref: ${providerTransactionRef}).`,
        });
        await tryAutoExecuteSalaryAllocationForInflow(
          account.profileId,
          recording.inflowId,
        );
      } else if (recording.outcome === 'duplicate') {
        alreadyRecordedCount += 1;
      } else {
        const codeMap: Record<
          typeof recording.processingStatus,
          ReconciliationAnomalyCode
        > = {
          account_inactive: 'ACCOUNT_INACTIVE',
          currency_mismatch: 'CURRENCY_MISMATCH',
          mode_mismatch: 'MODE_MISMATCH',
          product_mismatch: 'PRODUCT_MISMATCH',
          invalid_amount_or_fee: 'INVALID_AMOUNT_OR_FEE',
          conflicting_provider_transaction: 'CONFLICTING_PROVIDER_TRANSACTION',
        };
        anomalies.push(
          buildAnomaly(
            accountReference,
            item,
            codeMap[recording.processingStatus],
            recording.reason,
          ),
        );
      }
    }

    // 4. Persist sanitized reconciliation anomalies for admin visibility & update lastSyncedAt
    for (const anomaly of anomalies) {
      await persistReconciliationAnomaly({
        providerName: provider.providerName,
        providerMode: expectedMode,
        profileId: account.profileId,
        accountReference,
        anomaly,
      });
    }

    const completedAt = new Date();
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(salaryCollectionAccounts)
        .set({ lastSyncedAt: completedAt, updatedAt: completedAt })
        .where(
          and(
            eq(salaryCollectionAccounts.id, account.id),
            eq(salaryCollectionAccounts.profileId, account.profileId),
          ),
        );
    });

    return {
      profileId: account.profileId,
      salaryAccountId: account.id,
      accountReference,
      providerName: provider.providerName,
      providerMode: expectedMode,
      providerProductId: expectedProductId,
      status:
        anomalies.length > 0 ? 'completed_with_anomalies' : 'completed',
      skippedDueToOverlap: false,
      pagesFetched,
      transactionsScanned: fetchedItems.length,
      newlyCreditedCount,
      newlyCreditedNetMinor,
      alreadyRecordedCount,
      pendingSkippedCount,
      nonCreditIgnoredCount,
      anomalyCount: anomalies.length,
      anomalies,
      recordedInflowIds,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
    };
  } finally {
    await releaseReconciliationLease(leaseKey, leaseAcquiredAt);
  }
}

/**
 * Customer-initiated server-side reconciliation trigger.
 * - Reads ONLY the authenticated customer's own salary collection account under
 *   customer-scoped PostgreSQL RLS (`withActorDbContext`).
 * - Never accepts payment amounts, references, or transaction payloads from the client.
 */
export async function reconcileSalaryAccountForCustomer(
  actor: { profileId: string; role: UserRole },
  options?: { pageSize?: number; maxPages?: number; leaseTtlMs?: number },
): Promise<AccountReconciliationResultDTO> {
  const [account] = await withActorDbContext(actor, (tx) =>
    tx
      .select()
      .from(salaryCollectionAccounts)
      .where(eq(salaryCollectionAccounts.profileId, actor.profileId))
      .limit(1),
  );

  if (!account || !account.providerReference) {
    throw new SalaryAccountServiceError(
      'No provisioned salary collection account exists for your profile yet.',
      400,
      'NO_PROVISIONED_ACCOUNT',
    );
  }

  if (account.status !== 'active') {
    throw new SalaryAccountServiceError(
      'Your dedicated salary collection account must be active before incoming payments can be reconciled.',
      400,
      'SALARY_ACCOUNT_NOT_ACTIVE',
    );
  }

  if (account.providerName === SANDBOX_INTERNAL_ACCOUNT_PROVIDER) {
    throw new SalaryAccountServiceError(
      'Internal Sandbox Test Salary Accounts are funded exclusively via administrator-approved sandbox requests and do not poll HePaid for live transfers.',
      400,
      'SANDBOX_INTERNAL_ACCOUNT_NO_POLLING',
    );
  }

  const provider = getSalaryCollectionProvider();
  return reconcileSingleAccountRecord(account, provider, {
    trigger: 'customer_refresh',
    pageSize: options?.pageSize,
    maxPages: options?.maxPages,
    leaseTtlMs: options?.leaseTtlMs,
    throwOnOverlap: true,
  });
}

/**
 * Administrative or server-side scheduled batch reconciliation across registered
 * active PaySplit salary collection accounts.
 */
async function executeBatchReconciliation(
  options: ReconcileBatchOptions,
): Promise<BatchReconciliationResultDTO> {
  const startedAt = new Date();
  const provider = getSalaryCollectionProvider();

  // Verify provider product & mode once before scanning accounts
  const productAuth = await verifyProviderProductAndMode(provider);

  const maxAccounts = Math.min(
    200,
    Math.max(1, Math.floor(options.maxAccounts ?? DEFAULT_BATCH_MAX_ACCOUNTS)),
  );

  // Load registered active salary accounts in a short DB transaction (then release DB!)
  const rawAccounts = await withSystemAuthDbContext(async (tx) => {
    if (options.profileId) {
      return tx
        .select()
        .from(salaryCollectionAccounts)
        .where(
          and(
            eq(salaryCollectionAccounts.profileId, options.profileId),
            eq(salaryCollectionAccounts.status, 'active'),
          ),
        )
        .limit(1);
    }

    return tx
      .select()
      .from(salaryCollectionAccounts)
      .where(
        and(
          eq(salaryCollectionAccounts.status, 'active'),
          sql`${salaryCollectionAccounts.providerReference} IS NOT NULL`,
        ),
      )
      .orderBy(asc(salaryCollectionAccounts.lastSyncedAt))
      .limit(maxAccounts);
  });

  if (options.profileId && rawAccounts.length === 0) {
    throw new SalaryAccountServiceError(
      'No active salary collection account found for the specified customer profile.',
      404,
      'SALARY_ACCOUNT_NOT_FOUND',
    );
  }

  if (
    options.profileId &&
    rawAccounts[0]?.providerName === SANDBOX_INTERNAL_ACCOUNT_PROVIDER
  ) {
    throw new SalaryAccountServiceError(
      'Internal Sandbox Test Salary Accounts do not use HePaid polling reconciliation.',
      400,
      'SANDBOX_INTERNAL_ACCOUNT_NO_POLLING',
    );
  }

  // Never poll HePaid for PaySplit-internal sandbox test salary accounts.
  const accounts = rawAccounts.filter(
    (acct) => acct.providerName !== SANDBOX_INTERNAL_ACCOUNT_PROVIDER,
  );

  const results: AccountReconciliationResultDTO[] = [];
  const errors: Array<{
    profileId: string;
    accountReference: string;
    code: string;
    message: string;
  }> = [];

  for (const account of accounts) {
    if (!account.providerReference) continue;
    try {
      const res = await reconcileSingleAccountRecord(account, provider, {
        trigger: options.trigger,
        pageSize: options.pageSize,
        maxPages: options.maxPages,
        leaseTtlMs: options.leaseTtlMs,
        throwOnOverlap: Boolean(options.profileId),
        verifiedProductAuth: productAuth,
      });
      results.push(res);
    } catch (error) {
      if (
        options.profileId &&
        error instanceof SalaryAccountServiceError &&
        error.code === 'RECONCILIATION_IN_PROGRESS'
      ) {
        throw error;
      }
      const code =
        error instanceof SalaryAccountServiceError ||
        error instanceof SalaryProviderError
          ? error.code
          : 'RECONCILIATION_FAILED';
      const message =
        error instanceof Error
          ? redactSensitiveText(error.message)
          : 'Failed to reconcile salary account.';
      errors.push({
        profileId: account.profileId,
        accountReference: account.providerReference,
        code,
        message,
      });
    }
  }

  let totalTransactionsScanned = 0;
  let totalNewlyCreditedCount = 0;
  let totalNewlyCreditedNetMinor = 0;
  let totalAlreadyRecordedCount = 0;
  let totalPendingSkippedCount = 0;
  let totalNonCreditIgnoredCount = 0;
  let totalAnomalyCount = 0;
  let skippedOverlapCount = 0;

  for (const r of results) {
    totalTransactionsScanned += r.transactionsScanned;
    totalNewlyCreditedCount += r.newlyCreditedCount;
    totalNewlyCreditedNetMinor += r.newlyCreditedNetMinor;
    totalAlreadyRecordedCount += r.alreadyRecordedCount;
    totalPendingSkippedCount += r.pendingSkippedCount;
    totalNonCreditIgnoredCount += r.nonCreditIgnoredCount;
    totalAnomalyCount += r.anomalyCount;
    if (r.skippedDueToOverlap) skippedOverlapCount += 1;
  }

  return {
    trigger: options.trigger,
    providerName: provider.providerName,
    providerMode: productAuth?.mode ?? null,
    providerProductId: productAuth?.productId ?? null,
    accountsProcessed: results.length,
    accountsFailed: errors.length,
    skippedOverlapCount,
    totalTransactionsScanned,
    totalNewlyCreditedCount,
    totalNewlyCreditedNetMinor,
    totalAlreadyRecordedCount,
    totalPendingSkippedCount,
    totalNonCreditIgnoredCount,
    totalAnomalyCount,
    accounts: results,
    errors,
    startedAt: startedAt.toISOString(),
    completedAt: new Date().toISOString(),
  };
}

/**
 * Protected administrative reconciliation entry point (single profile or batch).
 */
export async function reconcileSalaryAccountsForAdmin(
  actor: { profileId: string; role: UserRole },
  options?: {
    profileId?: string;
    maxAccounts?: number;
    pageSize?: number;
    maxPages?: number;
    leaseTtlMs?: number;
  },
): Promise<BatchReconciliationResultDTO> {
  if (actor.role !== 'admin' && actor.role !== 'super_admin') {
    throw new SalaryAccountServiceError(
      'Administrator privileges are required to run reconciliation.',
      403,
      'ADMIN_REQUIRED',
    );
  }

  return executeBatchReconciliation({
    trigger: 'admin',
    profileId: options?.profileId,
    maxAccounts: options?.maxAccounts,
    pageSize: options?.pageSize,
    maxPages: options?.maxPages,
    leaseTtlMs: options?.leaseTtlMs,
  });
}

/**
 * Server-side scheduled reconciliation entry point ready for Vercel Cron
 * or external cron runners once scheduled execution is enabled.
 */
export async function reconcileAllActiveSalaryAccountsForScheduler(options?: {
  maxAccounts?: number;
  pageSize?: number;
  maxPages?: number;
  leaseTtlMs?: number;
}): Promise<BatchReconciliationResultDTO> {
  return executeBatchReconciliation({
    trigger: 'scheduled',
    maxAccounts: options?.maxAccounts,
    pageSize: options?.pageSize,
    maxPages: options?.maxPages,
    leaseTtlMs: options?.leaseTtlMs,
  });
}
