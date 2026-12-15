import { and, eq } from 'drizzle-orm';
import {
  withSystemAuthDbContext,
  type PaySplitDbTx,
} from '../../db/index.ts';
import {
  salaryCollectionAccounts,
  salaryInflows,
} from '../../db/schema.ts';
import { maskIdentityNumber } from '../../lib/security/redaction.ts';
import {
  ensureSystemLedgerAccount,
  normalizeProviderModeForLedger,
  postDoubleEntryJournal,
} from '../finance/ledger.service.ts';

export interface ValidatedFeeBreakdown {
  grossAmountMinor: number;
  providerFeeMinor: number;
  netAmountMinor: number;
  feeBearer: 'Organization' | 'Customer';
}

export type FeeValidationResult =
  | { ok: true; value: ValidatedFeeBreakdown }
  | { ok: false; code: string; reason: string };

/**
 * Validates gross amount, provider fee, amountPaid, and net credited amount
 * using the official HePaid fee-bearer semantics (integer minor units only):
 * - Organization bears fee: gross = amount, net = amount - fee, amountPaid (if present) === amount
 * - Customer bears fee: gross = amount + fee, net = amount, amountPaid (if present) === amount + fee
 * - Invariant: grossAmountMinor - providerFeeMinor === netAmountMinor, all positive/non-negative safe integers.
 */
export function validateProviderFeeBreakdown(input: {
  amountMinor: number | null;
  amountPaidMinor: number | null;
  feeMinor: number | null;
  feeBearer: 'Organization' | 'Customer' | null;
  rawFeeBearer?: string | null;
}): FeeValidationResult {
  if (
    input.amountMinor === null ||
    !Number.isSafeInteger(input.amountMinor) ||
    input.amountMinor <= 0
  ) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_OR_FEE',
      reason: 'Transaction amount must be a positive safe integer in minor units.',
    };
  }

  if (
    input.feeMinor === null ||
    !Number.isSafeInteger(input.feeMinor) ||
    input.feeMinor < 0
  ) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_OR_FEE',
      reason: 'Provider fee must be a non-negative safe integer in minor units.',
    };
  }

  if (input.rawFeeBearer && !input.feeBearer) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_OR_FEE',
      reason: `Unsupported feeBearer "${input.rawFeeBearer}".`,
    };
  }

  let feeBearer = input.feeBearer;
  if (!feeBearer) {
    if (input.feeMinor > 0) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT_OR_FEE',
        reason: 'Non-zero provider fee requires an explicit feeBearer (Organization or Customer).',
      };
    }
    feeBearer = 'Organization';
  }

  if (
    input.amountPaidMinor !== null &&
    (!Number.isSafeInteger(input.amountPaidMinor) || input.amountPaidMinor <= 0)
  ) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_OR_FEE',
      reason: 'Transaction amountPaid must be a positive safe integer when provided.',
    };
  }

  let grossAmountMinor: number;
  let netAmountMinor: number;

  if (feeBearer === 'Organization') {
    if (
      input.amountPaidMinor !== null &&
      input.amountPaidMinor !== input.amountMinor
    ) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT_OR_FEE',
        reason: `Organization feeBearer inconsistency: amountPaid (${input.amountPaidMinor}) must equal amount (${input.amountMinor}).`,
      };
    }
    grossAmountMinor = input.amountMinor;
    netAmountMinor = input.amountMinor - input.feeMinor;
  } else {
    const expectedPaid = input.amountMinor + input.feeMinor;
    if (!Number.isSafeInteger(expectedPaid)) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT_OR_FEE',
        reason: 'Computed gross amount exceeds safe integer range.',
      };
    }
    if (
      input.amountPaidMinor !== null &&
      input.amountPaidMinor !== expectedPaid
    ) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT_OR_FEE',
        reason: `Customer feeBearer inconsistency: amountPaid (${input.amountPaidMinor}) must equal amount + fee (${expectedPaid}).`,
      };
    }
    grossAmountMinor = input.amountPaidMinor ?? expectedPaid;
    netAmountMinor = input.amountMinor;
  }

  if (
    !Number.isSafeInteger(grossAmountMinor) ||
    !Number.isSafeInteger(netAmountMinor) ||
    grossAmountMinor <= 0 ||
    netAmountMinor <= 0 ||
    grossAmountMinor - input.feeMinor !== netAmountMinor
  ) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_OR_FEE',
      reason: 'Net credited amount after provider fee must be positive and reconcile with gross - fee.',
    };
  }

  return {
    ok: true,
    value: {
      grossAmountMinor,
      providerFeeMinor: input.feeMinor,
      netAmountMinor,
      feeBearer,
    },
  };
}

export interface ConfirmedIncomingCreditInput {
  sourceChannel: 'webhook' | 'polling' | 'sandbox_admin_deposit';
  providerName: string;
  providerEventId: string;
  providerTransactionId: string | null;
  providerTransactionRef: string;
  providerMode: 'Test' | 'Live' | null;
  providerProductId: string | null;
  grossAmountMinor: number;
  providerFeeMinor: number;
  netAmountMinor: number;
  feeBearer: 'Organization' | 'Customer' | null;
  currency: string;
  payerName: string | null;
  payerAccountMasked: string | null;
  payerBankName: string | null;
  senderBankCode: string | null;
  senderSessionId: string | null;
  narration: string | null;
  confirmedAt: Date;
}

export type RecordConfirmedCreditResult =
  | { outcome: 'recorded'; inflowId: string }
  | { outcome: 'duplicate'; inflowId?: string }
  | {
      outcome: 'rejected';
      processingStatus:
        | 'account_inactive'
        | 'currency_mismatch'
        | 'mode_mismatch'
        | 'product_mismatch'
        | 'invalid_amount_or_fee'
        | 'conflicting_provider_transaction';
      reason: string;
    };

/**
 * Unified, provider-independent atomic incoming payment recorder.
 *
 * Both signed webhooks (`processHePaidWebhook`) and polling-based reconciliation
 * (`reconcileSalaryAccount`) MUST converge here so that a provider transaction
 * observed through either or both channels produces AT MOST ONE `salary_inflows`
 * record and ONE balanced double-entry journal (`DR provider_collection_clearing`
 * / `CR salary_account`) for the validated net credited amount.
 */
export async function recordConfirmedSalaryCreditInTx(
  tx: PaySplitDbTx,
  account: typeof salaryCollectionAccounts.$inferSelect,
  credit: ConfirmedIncomingCreditInput,
): Promise<RecordConfirmedCreditResult> {
  if (account.status !== 'active') {
    return {
      outcome: 'rejected',
      processingStatus: 'account_inactive',
      reason: `Salary account status is ${account.status}.`,
    };
  }

  const normalizedCurrency = credit.currency.trim().toUpperCase();
  const accountCurrency = account.currency.trim().toUpperCase();
  if (!normalizedCurrency || normalizedCurrency !== accountCurrency) {
    return {
      outcome: 'rejected',
      processingStatus: 'currency_mismatch',
      reason: `Transaction currency ${normalizedCurrency || 'MISSING'} does not match account currency ${accountCurrency}.`,
    };
  }

  if (credit.sourceChannel === 'sandbox_admin_deposit') {
    if (
      account.providerMode &&
      account.providerMode.trim().toLowerCase() === 'live'
    ) {
      return {
        outcome: 'rejected',
        processingStatus: 'mode_mismatch',
        reason: 'Sandbox admin test deposits cannot target a Live salary account.',
      };
    }
    if (credit.providerMode?.trim().toLowerCase() !== 'test') {
      return {
        outcome: 'rejected',
        processingStatus: 'mode_mismatch',
        reason: 'Sandbox admin test deposits must use Test providerMode.',
      };
    }
  } else {
    if (
      account.providerMode &&
      credit.providerMode &&
      account.providerMode.toLowerCase() !== credit.providerMode.toLowerCase()
    ) {
      return {
        outcome: 'rejected',
        processingStatus: 'mode_mismatch',
        reason: `Transaction mode ${credit.providerMode} does not match account mode ${account.providerMode}.`,
      };
    }

    if (
      account.providerProductId &&
      credit.providerProductId &&
      account.providerProductId !== credit.providerProductId
    ) {
      return {
        outcome: 'rejected',
        processingStatus: 'product_mismatch',
        reason: 'Transaction productId does not match provisioned account productId.',
      };
    }
  }

  if (
    !credit.providerTransactionRef.trim() ||
    !Number.isSafeInteger(credit.grossAmountMinor) ||
    !Number.isSafeInteger(credit.providerFeeMinor) ||
    !Number.isSafeInteger(credit.netAmountMinor) ||
    credit.grossAmountMinor <= 0 ||
    credit.providerFeeMinor < 0 ||
    credit.netAmountMinor <= 0 ||
    credit.grossAmountMinor - credit.providerFeeMinor !== credit.netAmountMinor
  ) {
    return {
      outcome: 'rejected',
      processingStatus: 'invalid_amount_or_fee',
      reason: 'Confirmed credit failed gross/fee/net positive integer validation.',
    };
  }

  // Secondary deduplication guard on (providerName, providerTransactionId)
  if (credit.providerTransactionId) {
    const [existingByTxId] = await tx
      .select({
        id: salaryInflows.id,
        providerTransactionRef: salaryInflows.providerTransactionRef,
      })
      .from(salaryInflows)
      .where(
        and(
          eq(salaryInflows.providerName, credit.providerName),
          eq(salaryInflows.providerTransactionId, credit.providerTransactionId),
        ),
      )
      .limit(1);

    if (existingByTxId) {
      if (
        existingByTxId.providerTransactionRef === credit.providerTransactionRef
      ) {
        return { outcome: 'duplicate', inflowId: existingByTxId.id };
      }
      return {
        outcome: 'rejected',
        processingStatus: 'conflicting_provider_transaction',
        reason: `Provider transaction ID ${credit.providerTransactionId} is already recorded under a different reference.`,
      };
    }
  }

  // Primary atomic deduplication via UNIQUE(salary_inflows.provider_transaction_ref)
  const insertedInflows = await tx
    .insert(salaryInflows)
    .values({
      profileId: account.profileId,
      salaryAccountId: account.id,
      providerName: credit.providerName,
      providerTransactionId: credit.providerTransactionId,
      providerTransactionRef: credit.providerTransactionRef,
      providerEventId: credit.providerEventId,
      providerMode: credit.providerMode,
      providerProductId: credit.providerProductId,
      amountMinor: credit.netAmountMinor,
      grossAmountMinor: credit.grossAmountMinor,
      providerFeeMinor: credit.providerFeeMinor,
      netAmountMinor: credit.netAmountMinor,
      feeBearer: credit.feeBearer,
      currency: normalizedCurrency,
      status: 'confirmed',
      payerName: credit.payerName,
      payerAccountMasked: credit.payerAccountMasked,
      payerBankName: credit.payerBankName,
      senderBankCode: credit.senderBankCode,
      senderSessionId: credit.senderSessionId,
      narration: credit.narration,
      confirmedAt: credit.confirmedAt,
    })
    .onConflictDoNothing({ target: salaryInflows.providerTransactionRef })
    .returning({ id: salaryInflows.id });

  if (insertedInflows.length === 0) {
    return { outcome: 'duplicate' };
  }

  const inflowId = insertedInflows[0].id;
  const maskedAcct = account.accountNumber
    ? maskIdentityNumber(account.accountNumber)
    : 'Salary Account';

  const resolvedProviderMode = normalizeProviderModeForLedger(
    credit.providerMode ?? account.providerMode,
  );
  const resolvedProviderProductId =
    credit.providerProductId ?? account.providerProductId ?? null;

  const clearingAccount = await ensureSystemLedgerAccount(tx, {
    accountType: 'provider_collection_clearing',
    providerName: credit.providerName,
    providerProductId: resolvedProviderProductId,
    providerMode: resolvedProviderMode,
    currency: normalizedCurrency,
  });

  const inflowNarration =
    credit.narration ??
    (credit.payerName
      ? `Salary deposit from ${credit.payerName}`
      : 'Confirmed salary deposit');

  await postDoubleEntryJournal(tx, {
    profileId: account.profileId,
    journalType: 'salary_inflow',
    currency: normalizedCurrency,
    status: 'confirmed',
    inflowId,
    providerReference: credit.providerTransactionRef,
    description: `Confirmed ${credit.providerName.toUpperCase()} (${resolvedProviderMode}) salary inflow ${credit.providerTransactionRef}`,
    occurredAt: credit.confirmedAt,
    legs: [
      {
        ownerScope: 'system',
        profileId: null,
        ledgerAccountId: clearingAccount.id,
        relatedProfileId: account.profileId,
        reference: `INF-CLR-${credit.providerTransactionRef}`,
        direction: 'debit',
        entryType: 'salary_inflow',
        category: 'Provider Collection Clearing',
        destinationType: 'provider_collection_clearing',
        destinationId: clearingAccount.id,
        destinationLabel: clearingAccount.name,
        amountMinor: credit.netAmountMinor,
        status: 'confirmed',
        inflowId,
        providerReference: credit.providerTransactionRef,
        narration: `Provider settlement receivable for ${credit.providerTransactionRef} (${resolvedProviderMode})`,
      },
      {
        ownerScope: 'customer',
        profileId: account.profileId,
        reference: `INF-${credit.providerTransactionRef}`,
        direction: 'credit',
        entryType: 'salary_inflow',
        category: 'Salary Inflow',
        destinationType: 'salary_account',
        destinationId: account.id,
        destinationLabel: account.bankName
          ? `${account.bankName} (${maskedAcct})`
          : `Salary Account (${maskedAcct})`,
        amountMinor: credit.netAmountMinor,
        status: 'confirmed',
        inflowId,
        providerReference: credit.providerTransactionRef,
        narration: inflowNarration,
      },
    ],
  });

  const now = new Date();
  await tx
    .update(salaryCollectionAccounts)
    .set({ lastSyncedAt: now, updatedAt: now })
    .where(
      and(
        eq(salaryCollectionAccounts.id, account.id),
        eq(salaryCollectionAccounts.profileId, account.profileId),
      ),
    );

  return { outcome: 'recorded', inflowId };
}

/**
 * Records a single confirmed incoming credit inside its own short atomic DB
 * transaction (so callers never hold a DB transaction open during provider HTTP calls).
 */
export async function recordConfirmedSalaryCredit(
  account: typeof salaryCollectionAccounts.$inferSelect,
  credit: ConfirmedIncomingCreditInput,
): Promise<RecordConfirmedCreditResult> {
  return withSystemAuthDbContext(async (tx) => {
    // Re-read authoritative account row inside transaction to guard against status changes
    const [freshAccount] = await tx
      .select()
      .from(salaryCollectionAccounts)
      .where(eq(salaryCollectionAccounts.id, account.id))
      .limit(1);

    if (!freshAccount) {
      return {
        outcome: 'rejected',
        processingStatus: 'account_inactive',
        reason: 'Salary collection account no longer exists.',
      };
    }

    return recordConfirmedSalaryCreditInTx(tx, freshAccount, credit);
  });
}
