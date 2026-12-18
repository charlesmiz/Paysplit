import * as React from 'react';
import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Printer,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { financeApi } from '../../lib/api-client.ts';
import type { LedgerTransactionDTO } from '../../shared/types/domain.ts';
import {
  formatDateTime,
  formatNgnFromMinor,
} from '../../shared/utilities/format.ts';
import { downloadTransactionReceiptPdf } from '../../shared/utilities/pdf-export.ts';
import { Button, ModalWaveHeader } from '../ui/primitives.tsx';

/**
 * Transaction Details Modal (FR-23):
 * Hydrates enriched metadata from GET /api/v1/transactions/:id (source account,
 * fee breakdown, split rule, allocation execution ref, provider ref) and passes
 * real persisted values to the PDF receipt generator. Never fabricates missing fields.
 */
export function TransactionDetailModal({
  transaction,
  onClose,
}: {
  transaction: LedgerTransactionDTO | null;
  onClose: () => void;
}) {
  const { authContext } = useAuth();
  const [copiedRef, setCopiedRef] = React.useState(false);
  const [enrichedTx, setEnrichedTx] =
    React.useState<LedgerTransactionDTO | null>(transaction);
  const [loadingDetail, setLoadingDetail] = React.useState(false);

  React.useEffect(() => {
    setEnrichedTx(transaction);
    if (!transaction) return;

    let mounted = true;
    setLoadingDetail(true);
    financeApi
      .getTransaction(transaction.id)
      .then((res) => {
        if (mounted && res.data) {
          setEnrichedTx(res.data);
        }
      })
      .catch(() => {
        // Keep base transaction data if enriched lookup fails
      })
      .finally(() => {
        if (mounted) setLoadingDetail(false);
      });

    return () => {
      mounted = false;
    };
  }, [transaction]);

  if (!transaction || !enrichedTx) return null;

  const activeTx = enrichedTx;
  const ownerName = authContext
    ? `${authContext.profile.firstName} ${authContext.profile.lastName}`.trim()
    : undefined;

  const StatusIcon =
    activeTx.status === 'confirmed'
      ? CheckCircle2
      : activeTx.status === 'failed'
        ? XCircle
        : Clock;

  const statusClasses =
    activeTx.status === 'confirmed'
      ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
      : activeTx.status === 'failed'
        ? 'bg-red-50 dark:bg-red-950/55 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800/70'
        : 'bg-amber-50 dark:bg-amber-950/55 text-amber-700 dark:text-amber-200 border-amber-200 dark:border-amber-800/70';

  const isBeneficiaryReserve =
    activeTx.destinationType === 'beneficiary_reserve' ||
    activeTx.entryType === 'beneficiary_reservation';

  const amountHeading = isBeneficiaryReserve
    ? 'Reserved for Pending Beneficiary Payout'
    : activeTx.direction === 'credit'
      ? 'Total Confirmed Credit'
      : 'Total Internal Allocation Debit';

  const statusLabel = isBeneficiaryReserve
    ? 'Reserved · Pending Payout'
    : activeTx.status;

  const handleCopyRef = async () => {
    try {
      await navigator.clipboard.writeText(activeTx.reference);
      setCopiedRef(true);
      setTimeout(() => setCopiedRef(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Transaction Details"
      >
        <ModalWaveHeader
          title="Transaction Details"
          subtitle="Immutable PaySplit double-entry ledger receipt"
          onClose={onClose}
        />

        <div className="p-6">
          <div className="paysplit-ice-card rounded-2xl p-5 text-center">
            <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
              {amountHeading}
            </p>
            <p className="mt-1.5 font-display text-3xl font-bold text-slate-900 dark:text-white tabular-nums">
              {formatNgnFromMinor(activeTx.amountMinor, {
                showSign: true,
                direction: activeTx.direction,
              })}
            </p>
            <span
              className={`mt-3 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold capitalize ${
                isBeneficiaryReserve
                  ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 border-amber-200 dark:border-amber-800/70'
                  : statusClasses
              }`}
            >
              <StatusIcon className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{statusLabel}</span>
            </span>
            {isBeneficiaryReserve && (
              <p className="mt-2.5 text-[11px] text-amber-800 dark:text-amber-200 leading-relaxed">
                Funds are safely ring-fenced inside PaySplit and unavailable for
                spending until external payout settlement completes.
              </p>
            )}
          </div>

          <dl className="mt-5 divide-y divide-slate-100 dark:divide-[#1E304A] text-sm">
            <div className="flex items-center justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400">Source Account</dt>
              <dd className="font-medium text-slate-900 dark:text-white text-right">
                {activeTx.sourceAccountLabel ??
                  (loadingDetail ? 'Loading...' : 'Unavailable')}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400">
                Recipient / Destination
              </dt>
              <dd className="font-semibold text-slate-900 dark:text-white text-right">
                {activeTx.destinationLabel}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400">
                Destination Type
              </dt>
              <dd className="font-medium text-slate-800 dark:text-slate-200 capitalize text-right">
                {activeTx.destinationType === 'beneficiary_reserve'
                  ? 'Beneficiary Reserve (Pending Payout)'
                  : activeTx.destinationType.replace(/_/g, ' ')}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400">Category</dt>
              <dd className="font-medium text-slate-800 dark:text-slate-200">
                {activeTx.category}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400">Fee Breakdown</dt>
              <dd className="font-mono text-xs text-slate-800 dark:text-slate-200 tabular-nums">
                {typeof activeTx.feeMinor === 'number'
                  ? formatNgnFromMinor(activeTx.feeMinor)
                  : 'Not applicable'}
              </dd>
            </div>
            {typeof activeTx.grossAmountMinor === 'number' && (
              <div className="flex items-center justify-between py-2.5 gap-4">
                <dt className="text-slate-500 dark:text-slate-400">Gross Amount</dt>
                <dd className="font-mono text-xs text-slate-800 dark:text-slate-200 tabular-nums">
                  {formatNgnFromMinor(activeTx.grossAmountMinor)}
                </dd>
              </div>
            )}
            <div className="flex items-center justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400">
                Associated Split Rule
              </dt>
              <dd className="font-medium text-slate-800 dark:text-slate-200 text-right">
                {activeTx.splitRuleName ?? 'Not applicable'}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400 shrink-0">
                Allocation Execution Ref
              </dt>
              <dd className="font-mono text-xs text-slate-800 dark:text-slate-200 text-right truncate">
                {activeTx.allocationExecutionRef ?? 'Not applicable'}
              </dd>
            </div>
            {activeTx.inflowReference && (
              <div className="flex items-center justify-between py-2.5 gap-4">
                <dt className="text-slate-500 dark:text-slate-400 shrink-0">
                  Salary Inflow Ref
                </dt>
                <dd className="font-mono text-xs text-slate-800 dark:text-slate-200 text-right truncate">
                  {activeTx.inflowReference}
                </dd>
              </div>
            )}
            <div className="flex items-center justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400">Timestamp</dt>
              <dd className="font-mono text-xs text-slate-800 dark:text-slate-200 tabular-nums">
                {formatDateTime(activeTx.occurredAt)}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400 shrink-0">
                Transaction Reference
              </dt>
              <dd className="flex items-center justify-end gap-1.5 min-w-0">
                <span className="font-mono text-xs text-slate-800 dark:text-slate-200 truncate">
                  {activeTx.reference}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyRef()}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-200 dark:border-[#263B59] text-slate-500 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#192B47] hover:text-[#1897EB] dark:hover:text-[#55BCFB] cursor-pointer"
                  aria-label="Copy settlement reference"
                  title="Copy reference"
                >
                  {copiedRef ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400 shrink-0">
                Provider Reference
              </dt>
              <dd className="font-mono text-xs text-slate-800 dark:text-slate-200 text-right truncate">
                {activeTx.providerReference ?? 'Not applicable'}
              </dd>
            </div>
            <div className="flex items-start justify-between py-2.5 gap-4">
              <dt className="text-slate-500 dark:text-slate-400 shrink-0">
                Narration
              </dt>
              <dd className="text-xs text-slate-700 dark:text-slate-300 text-right">
                {activeTx.narration || 'Not applicable'}
              </dd>
            </div>
          </dl>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 dark:border-[#1E304A] pt-4">
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  downloadTransactionReceiptPdf(activeTx, ownerName)
                }
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Download PDF</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => window.print()}
              >
                <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Print</span>
              </Button>
            </div>
            <Button type="button" size="sm" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
