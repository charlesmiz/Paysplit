import * as React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Lock,
  ShieldAlert,
  Wallet,
  X,
} from 'lucide-react';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type {
  AllocationExecutionResponseDTO,
  AllocationPreviewResponseDTO,
  AllocationSkipReason,
  ExecuteSplitInflowCandidateDTO,
} from '../../shared/types/domain.ts';
import {
  formatDateTime,
  formatNgnFromMinor,
  formatShortDate,
} from '../../shared/utilities/format.ts';
import { AlertBanner, Button, Skeleton } from '../ui/primitives.tsx';

function formatSkipReason(reason: AllocationSkipReason | null): string {
  switch (reason) {
    case 'RULE_PAUSED':
      return 'Rule paused';
    case 'INVALID_DESTINATION':
      return 'Destination unavailable';
    case 'WALLET_ARCHIVED':
      return 'Wallet archived';
    case 'BENEFICIARY_PAUSED':
      return 'Beneficiary paused';
    case 'INVALID_ALLOCATION_VALUE':
      return 'Invalid rule value';
    case 'ZERO_COMPUTED_AMOUNT':
      return 'Computed amount is ₦0.00';
    case 'INSUFFICIENT_REMAINING_FUNDS':
      return 'Insufficient remaining funds';
    case 'STOPPED_AFTER_SHORTFALL':
      return 'Stopped after higher-priority shortfall';
    default:
      return 'Skipped';
  }
}

export interface ExecuteSplitModalProps {
  open: boolean;
  /** Eligible confirmed inflow candidate to execute */
  inflow: ExecuteSplitInflowCandidateDTO | null;
  /** Optional existing committed execution ID to inspect read-only */
  inspectExecutionId?: string | null;
  canExecuteSplits: boolean;
  eligibilityBlockers?: string[];
  onClose: () => void;
  onExecuted: (execution: AllocationExecutionResponseDTO) => void;
}

/**
 * Manual Salary Split Allocation Execution & Immutable Receipt Modal (Batch 3B).
 *
 * - Always loads a canonical read-only preview for the confirmed inflow before execution.
 * - Requires explicit confirmation from the user.
 * - Never shows success before backend confirms a committed database transaction.
 * - Strictly separates Completed Internal Wallet Allocations from Reserved Beneficiary
 *   Commitments (never claims an external bank payout was transferred).
 */
export function ExecuteSplitModal({
  open,
  inflow,
  inspectExecutionId,
  canExecuteSplits,
  eligibilityBlockers = [],
  onClose,
  onExecuted,
}: ExecuteSplitModalProps) {
  const [preview, setPreview] =
    React.useState<AllocationPreviewResponseDTO | null>(null);
  const [previewLoading, setPreviewLoading] = React.useState(false);
  const [previewError, setPreviewError] = React.useState<string | null>(null);

  const [executing, setExecuting] = React.useState(false);
  const [executeError, setExecuteError] = React.useState<string | null>(null);
  const [committedResult, setCommittedResult] =
    React.useState<AllocationExecutionResponseDTO | null>(null);

  const [inspectLoading, setInspectLoading] = React.useState(false);
  const [inspectError, setInspectError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) {
      setPreview(null);
      setPreviewError(null);
      setExecuteError(null);
      setCommittedResult(null);
      setInspectError(null);
      return;
    }

    let cancelled = false;

    if (inspectExecutionId) {
      setInspectLoading(true);
      setInspectError(null);
      financeApi
        .getAllocationExecutionDetail(inspectExecutionId)
        .then((res) => {
          if (!cancelled) {
            setCommittedResult(res.data);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setInspectError(
              err instanceof ApiRequestError
                ? err.message
                : 'Unable to load execution details.',
            );
          }
        })
        .finally(() => {
          if (!cancelled) setInspectLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    if (inflow) {
      if (
        (inflow.executionStatus === 'completed' ||
          inflow.executionStatus === 'partially_completed') &&
        inflow.executionId
      ) {
        setInspectLoading(true);
        financeApi
          .getAllocationExecutionDetail(inflow.executionId)
          .then((res) => {
            if (!cancelled) setCommittedResult(res.data);
          })
          .catch((err) => {
            if (!cancelled) {
              setInspectError(
                err instanceof ApiRequestError
                  ? err.message
                  : 'Unable to load existing execution snapshot.',
              );
            }
          })
          .finally(() => {
            if (!cancelled) setInspectLoading(false);
          });
      } else {
        setPreviewLoading(true);
        setPreviewError(null);
        financeApi
          .previewAllocation({
            netInflowMinor: inflow.netAmountMinor,
            currency: inflow.currency,
          })
          .then((res) => {
            if (!cancelled) setPreview(res.data);
          })
          .catch((err) => {
            if (!cancelled) {
              setPreviewError(
                err instanceof ApiRequestError
                  ? err.message
                  : 'Unable to calculate execution preview.',
              );
            }
          })
          .finally(() => {
            if (!cancelled) setPreviewLoading(false);
          });
      }
    }

    return () => {
      cancelled = true;
    };
  }, [open, inflow, inspectExecutionId]);

  if (!open) return null;

  const handleConfirmExecute = async () => {
    if (!inflow || executing) return;
    setExecuting(true);
    setExecuteError(null);
    try {
      const res = await financeApi.executeSplit({ inflowId: inflow.id });
      // Only show committed receipt AFTER backend returns committed DB state
      setCommittedResult(res.data);
      onExecuted(res.data);
    } catch (err) {
      setExecuteError(
        err instanceof ApiRequestError
          ? err.message
          : 'Allocation execution could not be completed. No funds were moved. Please try again.',
      );
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[2px]"
      onClick={() => {
        if (!executing) onClose();
      }}
    >
      <div
        className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] p-6 shadow-xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={
          committedResult
            ? 'Allocation Execution Receipt'
            : 'Confirm Salary Split Execution'
        }
      >
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 dark:border-[#1E304A] pb-4">
          <div>
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              {committedResult
                ? 'Committed Allocation Execution'
                : 'Confirm Internal Split Allocation'}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {committedResult
                ? `Execution snapshot persisted in PostgreSQL (${committedResult.idempotencyStatus === 'already_executed' ? 'Idempotent Replay' : 'Newly Committed'}).`
                : 'Review exact internal wallet credits and beneficiary reservations before committing to the double-entry ledger.'}
            </p>
          </div>
          <button
            type="button"
            disabled={executing}
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-[#192B47] hover:text-slate-600 dark:hover:text-white cursor-pointer disabled:opacity-40"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Loading existing snapshot */}
        {inspectLoading && (
          <div className="mt-5 space-y-3">
            <Skeleton className="h-20 w-full rounded-xl" />
            <Skeleton className="h-32 w-full rounded-xl" />
          </div>
        )}

        {inspectError && (
          <div className="mt-5">
            <AlertBanner tone="error">{inspectError}</AlertBanner>
          </div>
        )}

        {/* COMMITTED RESULT VIEW (only shown after backend confirms commit) */}
        {!inspectLoading && committedResult && (
          <div className="mt-5 space-y-5">
            <div
              className={
                committedResult.status === 'partially_completed'
                  ? 'rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/45 p-4'
                  : committedResult.status === 'failed'
                    ? 'rounded-xl border border-red-200 dark:border-red-800/70 bg-red-50/70 dark:bg-red-950/45 p-4'
                    : 'rounded-xl border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/70 dark:bg-emerald-950/50 p-4'
              }
            >
              <div className="flex items-start gap-3">
                {committedResult.status === 'partially_completed' ? (
                  <AlertTriangle
                    className="mt-0.5 h-5 w-5 shrink-0 text-amber-700 dark:text-amber-300"
                    aria-hidden="true"
                  />
                ) : committedResult.status === 'failed' ? (
                  <ShieldAlert
                    className="mt-0.5 h-5 w-5 shrink-0 text-red-700 dark:text-red-400"
                    aria-hidden="true"
                  />
                ) : (
                  <CheckCircle2
                    className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700 dark:text-emerald-400"
                    aria-hidden="true"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p
                      className={
                        committedResult.status === 'partially_completed'
                          ? 'text-sm font-bold text-amber-950 dark:text-amber-200'
                          : committedResult.status === 'failed'
                            ? 'text-sm font-bold text-red-950 dark:text-red-200'
                            : 'text-sm font-bold text-emerald-950 dark:text-emerald-200'
                      }
                    >
                      {committedResult.status === 'partially_completed'
                        ? 'Split Partially Completed — Some Rules Were Skipped'
                        : committedResult.status === 'failed'
                          ? 'Allocation Failed — No Applicable Rules Were Funded'
                          : 'Internal Allocation Completed in Double-Entry Ledger'}
                    </p>
                    <span className="inline-flex rounded-full bg-white/80 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-800 dark:text-slate-200">
                      {committedResult.triggerType === 'automatic'
                        ? 'Automatic on Salary Arrival'
                        : 'Manual Execution'}
                    </span>
                  </div>
                  <p
                    className={
                      committedResult.status === 'partially_completed'
                        ? 'mt-1 text-xs text-amber-900 dark:text-amber-200/90'
                        : committedResult.status === 'failed'
                          ? 'mt-1 text-xs text-red-900 dark:text-red-200/90'
                          : 'mt-1 text-xs text-emerald-900 dark:text-emerald-300'
                    }
                  >
                    Confirmed inflow{' '}
                    <span className="font-mono font-semibold">
                      {committedResult.salaryInflowRef}
                    </span>{' '}
                    ({formatNgnFromMinor(committedResult.inflowNetAmountMinor)})
                    was processed on{' '}
                    {committedResult.executedAt
                      ? formatDateTime(committedResult.executedAt)
                      : 'just now'}
                    .
                    {committedResult.status === 'partially_completed'
                      ? ' Funded rules were committed cleanly while skipped rules are detailed below.'
                      : committedResult.status === 'failed'
                        ? ' No funds were debited from your salary account; adjust your rules and retry.'
                        : ''}
                  </p>
                </div>
              </div>
            </div>

            {committedResult.summary.totalReservedForBeneficiariesMinor > 0 && (
              <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/80 dark:bg-amber-950/45 px-4 py-3 text-xs text-amber-950 dark:text-amber-200">
                <Clock
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300"
                  aria-hidden="true"
                />
                <div>
                  <p className="font-semibold">
                    Beneficiary Commitments Reserved · External Bank Payouts Not
                    Initiated
                  </p>
                  <p className="mt-0.5 text-amber-900 dark:text-amber-200/90">
                    <span className="font-mono font-semibold">
                      {formatNgnFromMinor(
                        committedResult.summary
                          .totalReservedForBeneficiariesMinor,
                      )}
                    </span>{' '}
                    has been ring-fenced inside PaySplit as pending beneficiary
                    commitments. Reserved funds are excluded from your spendable
                    balance and have NOT been transferred to external bank
                    accounts yet.
                  </p>
                </div>
              </div>
            )}

            {/* Breakdown Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50/70 dark:bg-[#0B1424] p-3.5">
                <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  Confirmed Inflow
                </p>
                <p className="mt-1 font-mono text-base font-bold text-slate-900 dark:text-white tabular-nums">
                  {formatNgnFromMinor(committedResult.inflowNetAmountMinor)}
                </p>
              </div>
              <div className="rounded-xl border border-blue-200 dark:border-[#1E446E] bg-blue-50/50 dark:bg-[#10243C] p-3.5">
                <p className="text-[11px] font-semibold text-blue-700 dark:text-sky-300">
                  Wallets Credited
                </p>
                <p className="mt-1 font-mono text-base font-bold text-blue-900 dark:text-sky-100 tabular-nums">
                  {formatNgnFromMinor(
                    committedResult.summary.totalAllocatedToWalletsMinor,
                  )}
                </p>
              </div>
              <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/60 dark:bg-amber-950/40 p-3.5">
                <p className="text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                  Reserved · Pending Payout
                </p>
                <p className="mt-1 font-mono text-base font-bold text-amber-950 dark:text-amber-100 tabular-nums">
                  {formatNgnFromMinor(
                    committedResult.summary.totalReservedForBeneficiariesMinor,
                  )}
                </p>
              </div>
              <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/50 dark:bg-emerald-950/40 p-3.5">
                <p className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  Spendable Remainder
                </p>
                <p className="mt-1 font-mono text-base font-bold text-emerald-900 dark:text-emerald-200 tabular-nums">
                  {formatNgnFromMinor(committedResult.spendableRemainderMinor)}
                </p>
              </div>
            </div>

            {/* Completed Wallet Allocations */}
            {committedResult.walletAllocationsCompleted.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                  Internal Wallet Allocations Posted (
                  {committedResult.walletAllocationsCompleted.length})
                </h3>
                <div className="divide-y divide-slate-100 dark:divide-[#1E304A] rounded-xl border border-slate-200 dark:border-[#22344D]">
                  {committedResult.walletAllocationsCompleted.map((w) => (
                    <div
                      key={w.ruleId}
                      className="flex items-center justify-between gap-3 px-4 py-3 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 dark:text-white truncate">
                          #{w.priority} · {w.walletName}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          Rule: {w.ruleName} · Ref:{' '}
                          <span className="font-mono">
                            {w.ledgerCreditReference}
                          </span>
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                          +{formatNgnFromMinor(w.amountMinor)}
                        </p>
                        <span className="inline-flex rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                          Posted to Wallet
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Pending Beneficiary Reservations */}
            {committedResult.beneficiaryReservations.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                  Beneficiary Commitments Reserved — Pending External Payout (
                  {committedResult.beneficiaryReservations.length})
                </h3>
                <div className="divide-y divide-slate-100 dark:divide-amber-900/50 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/20 dark:bg-amber-950/25">
                  {committedResult.beneficiaryReservations.map((b) => (
                    <div
                      key={b.reservationId}
                      className="flex items-center justify-between gap-3 px-4 py-3 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 dark:text-white truncate">
                          #{b.priority} · {b.beneficiaryName} ({b.bankName})
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          Acct {b.accountNumberMasked} · Rule: {b.ruleName}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="font-mono font-bold text-amber-900 dark:text-amber-300 tabular-nums">
                          {formatNgnFromMinor(b.amountMinor)}
                        </p>
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 dark:bg-amber-950/70 px-2 py-0.5 text-[10px] font-semibold text-amber-900 dark:text-amber-200">
                          <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                          Reserved · Not Transferred
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Skipped rules */}
            {committedResult.skippedRules.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                  Skipped Rules ({committedResult.skippedRules.length})
                </h3>
                <div className="divide-y divide-slate-100 dark:divide-[#1E304A] rounded-xl border border-slate-200 dark:border-[#22344D]">
                  {committedResult.skippedRules.map((s) => (
                    <div
                      key={s.ruleId}
                      className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-slate-800 dark:text-slate-200 truncate">
                          #{s.priority} · {s.ruleName} ({s.destinationName})
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {formatSkipReason(s.skipReason)}
                        </p>
                      </div>
                      <span className="font-mono text-slate-500 dark:text-slate-400 shrink-0 tabular-nums">
                        Requested {formatNgnFromMinor(s.requestedAmountMinor)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Updated Account Accounting Summary */}
            <div className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] p-4 text-xs space-y-2">
              <p className="font-semibold text-slate-800 dark:text-slate-200">
                Updated Account Balance Reconciliation
              </p>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">
                    Total Confirmed Funds
                  </span>
                  <span className="font-mono font-bold text-slate-900 dark:text-white">
                    {formatNgnFromMinor(
                      committedResult.accountingSummary.totalConfirmedFundsMinor,
                    )}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">
                    Spendable Balance
                  </span>
                  <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400">
                    {formatNgnFromMinor(
                      committedResult.accountingSummary.spendableBalanceMinor,
                    )}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">Wallet Savings</span>
                  <span className="font-mono font-bold text-blue-700 dark:text-sky-300">
                    {formatNgnFromMinor(
                      committedResult.accountingSummary
                        .internalWalletSavingsMinor,
                    )}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">
                    Reserved Beneficiaries
                  </span>
                  <span className="font-mono font-bold text-amber-800 dark:text-amber-300">
                    {formatNgnFromMinor(
                      committedResult.accountingSummary
                        .reservedBeneficiaryCommitmentsMinor,
                    )}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex justify-end pt-2">
              <Button size="sm" onClick={onClose}>
                Done
              </Button>
            </div>
          </div>
        )}

        {/* PRE-EXECUTION CONFIRMATION VIEW */}
        {!inspectLoading && !committedResult && inflow && (
          <div className="mt-5 space-y-5">
            {/* Confirmed Inflow Metadata */}
            <div className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-[#F4F7FB] dark:bg-[#0B1424] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Confirmed Salary Inflow
                </p>
                <p className="mt-1 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {formatNgnFromMinor(inflow.netAmountMinor)}
                </p>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
                  {inflow.payerName ? `From ${inflow.payerName} · ` : ''}
                  Ref:{' '}
                  <span className="font-mono">
                    {inflow.providerTransactionRef}
                  </span>
                </p>
              </div>
              <div className="text-left sm:text-right text-xs text-slate-500 dark:text-slate-400">
                <span className="inline-flex rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800/70 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  Confirmed Deposit
                </span>
                <p className="mt-1.5">
                  Received{' '}
                  {formatShortDate(inflow.confirmedAt ?? inflow.createdAt)}
                </p>
              </div>
            </div>

            {!canExecuteSplits && (
              <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/45 px-4 py-3 text-xs text-amber-950 dark:text-amber-200">
                <ShieldAlert
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300"
                  aria-hidden="true"
                />
                <div>
                  <p className="font-semibold">
                    Financial eligibility required before execution
                  </p>
                  <p className="mt-0.5">
                    Pending requirements:{' '}
                    <span className="font-mono">
                      {eligibilityBlockers.join(', ') || 'KYC_REQUIRED'}
                    </span>
                    .
                  </p>
                </div>
              </div>
            )}

            {previewLoading && (
              <div className="space-y-3">
                <Skeleton className="h-16 w-full rounded-xl" />
                <Skeleton className="h-24 w-full rounded-xl" />
              </div>
            )}

            {previewError && (
              <AlertBanner tone="error">{previewError}</AlertBanner>
            )}

            {executeError && (
              <AlertBanner tone="error" title="Execution Failed (No Funds Moved)">
                {executeError}
              </AlertBanner>
            )}

            {!previewLoading && preview && (
              <>
                {preview.summary.shortfallTriggered && (
                  <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 dark:border-rose-800/70 bg-rose-50 dark:bg-rose-950/45 px-4 py-3 text-xs text-rose-900 dark:text-rose-200">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0 text-rose-700 dark:text-rose-400"
                      aria-hidden="true"
                    />
                    <div>
                      <p className="font-semibold">
                        Shortfall detected — Unfundable rules will be skipped
                        without partial fulfillment
                      </p>
                      <p className="mt-0.5">
                        PaySplit skips any rule exceeding remaining funds and
                        continues evaluating subsequent lower-priority rules.{' '}
                        <span className="font-mono font-semibold">
                          {formatNgnFromMinor(
                            preview.summary.unallocatedRemainderMinor,
                          )}
                        </span>{' '}
                        will stay available in your spendable balance.
                      </p>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="rounded-xl border border-blue-200 dark:border-[#1E446E] bg-blue-50/40 dark:bg-[#10243C] p-3.5">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-blue-700 dark:text-sky-300">
                      <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Internal Wallets</span>
                    </div>
                    <p className="mt-1 font-mono text-lg font-bold text-slate-900 dark:text-white tabular-nums">
                      {formatNgnFromMinor(
                        preview.summary.totalAllocatedToWalletsMinor,
                      )}
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Credited immediately to wallets
                    </p>
                  </div>
                  <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/40 dark:bg-amber-950/35 p-3.5">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                      <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Beneficiary Reserves</span>
                    </div>
                    <p className="mt-1 font-mono text-lg font-bold text-slate-900 dark:text-white tabular-nums">
                      {formatNgnFromMinor(
                        preview.summary.totalPlannedForBeneficiariesMinor,
                      )}
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Reserved · Not sent externally yet
                    </p>
                  </div>
                  <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/40 dark:bg-emerald-950/35 p-3.5">
                    <p className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                      Spendable Remainder
                    </p>
                    <p className="mt-1 font-mono text-lg font-bold text-emerald-900 dark:text-emerald-200 tabular-nums">
                      {formatNgnFromMinor(
                        preview.summary.unallocatedRemainderMinor,
                      )}
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Remains available in salary account
                    </p>
                  </div>
                </div>

                {preview.evaluations.length > 0 ? (
                  <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-[#22344D]">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] text-slate-500 dark:text-slate-400">
                          <th className="py-2.5 px-3">Priority & Rule</th>
                          <th className="py-2.5 px-3">Destination</th>
                          <th className="py-2.5 px-3 text-right">Amount</th>
                          <th className="py-2.5 px-3">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A]">
                        {preview.evaluations.map((ev) => (
                          <tr key={ev.ruleId}>
                            <td className="py-2.5 px-3 font-medium text-slate-900 dark:text-white">
                              #{ev.priority} · {ev.ruleName}
                            </td>
                            <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">
                              {ev.destinationName}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                              {formatNgnFromMinor(ev.allocatedAmountMinor)}
                            </td>
                            <td className="py-2.5 px-3">
                              {ev.outcome === 'allocated' ? (
                                ev.executionKind ===
                                'internal_wallet_allocation' ? (
                                  <span className="inline-flex rounded-full bg-blue-50 dark:bg-[#132944] px-2 py-0.5 text-[10px] font-semibold text-blue-700 dark:text-sky-300">
                                    Credit Wallet
                                  </span>
                                ) : (
                                  <span className="inline-flex rounded-full bg-amber-50 dark:bg-amber-950/60 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200">
                                    Reserve Pending Payout
                                  </span>
                                )
                              ) : (
                                <span className="inline-flex rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:text-slate-300">
                                  Skip · {formatSkipReason(ev.skipReason)}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] px-4 py-3 text-xs text-slate-600 dark:text-slate-300">
                    You have no active split rules. Confirming will record an
                    immutable execution leaving the full{' '}
                    <span className="font-mono font-semibold">
                      {formatNgnFromMinor(inflow.netAmountMinor)}
                    </span>{' '}
                    in your spendable balance.
                  </p>
                )}

                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Note: This action commits balanced internal double-entry
                  ledger journals for this confirmed salary inflow. Beneficiary
                  allocations are safely reserved as pending commitments and
                  will NOT initiate external bank transfers.
                </p>
              </>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-slate-100 dark:border-[#1E304A] pt-4">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={executing}
                onClick={onClose}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={
                  !canExecuteSplits || previewLoading || Boolean(previewError)
                }
                isLoading={executing}
                loadingLabel="Committing Ledger..."
                onClick={() => void handleConfirmExecute()}
              >
                {executeError
                  ? 'Retry Split Execution'
                  : 'Confirm & Execute Split'}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
