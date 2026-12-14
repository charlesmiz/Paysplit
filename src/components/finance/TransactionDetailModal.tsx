import * as React from 'react';
import { CheckCircle2, Clock, X, XCircle } from 'lucide-react';
import type { LedgerTransactionDTO } from '../../shared/types/domain.ts';
import {
  formatDateTime,
  formatNgnFromMinor,
} from '../../shared/utilities/format.ts';
import { Button } from '../ui/primitives.tsx';

/**
 * Figma p34: Transaction Details Modal
 */
export function TransactionDetailModal({
  transaction,
  onClose,
}: {
  transaction: LedgerTransactionDTO | null;
  onClose: () => void;
}) {
  if (!transaction) return null;

  const StatusIcon =
    transaction.status === 'confirmed'
      ? CheckCircle2
      : transaction.status === 'failed'
        ? XCircle
        : Clock;

  const statusClasses =
    transaction.status === 'confirmed'
      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
      : transaction.status === 'failed'
        ? 'bg-red-50 text-red-700 border-red-200'
        : 'bg-amber-50 text-amber-700 border-amber-200';

  const isBeneficiaryReserve =
    transaction.destinationType === 'beneficiary_reserve' ||
    transaction.entryType === 'beneficiary_reservation';

  const amountHeading = isBeneficiaryReserve
    ? 'Reserved for Pending Beneficiary Payout'
    : transaction.direction === 'credit'
      ? 'Total Confirmed Credit'
      : 'Total Internal Allocation Debit';

  const statusLabel = isBeneficiaryReserve
    ? 'Reserved · Pending Payout'
    : transaction.status;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Transaction Details"
      >
        <div className="flex items-center justify-between">
          <h2 className="font-display text-lg font-bold text-slate-900">
            Transaction Details
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 cursor-pointer"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-5 rounded-xl bg-[#F4F7FB] p-5 text-center">
          <p className="text-xs font-medium text-slate-500">{amountHeading}</p>
          <p className="mt-1.5 font-display text-3xl font-bold text-slate-900 tabular-nums">
            {formatNgnFromMinor(transaction.amountMinor, {
              showSign: true,
              direction: transaction.direction,
            })}
          </p>
          <span
            className={`mt-3 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold capitalize ${
              isBeneficiaryReserve
                ? 'bg-amber-50 text-amber-800 border-amber-200'
                : statusClasses
            }`}
          >
            <StatusIcon className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{statusLabel}</span>
          </span>
          {isBeneficiaryReserve && (
            <p className="mt-2.5 text-[11px] text-amber-800">
              Funds are safely ring-fenced inside PaySplit and unavailable for
              spending. External bank payout has not been initiated yet.
            </p>
          )}
        </div>

        <dl className="mt-5 divide-y divide-slate-100 text-sm">
          <div className="flex items-center justify-between py-3 gap-4">
            <dt className="text-slate-500">Recipient / Destination</dt>
            <dd className="font-semibold text-slate-900 text-right">
              {transaction.destinationLabel}
            </dd>
          </div>
          <div className="flex items-center justify-between py-3 gap-4">
            <dt className="text-slate-500">Destination Type</dt>
            <dd className="font-medium text-slate-800 capitalize">
              {transaction.destinationType === 'beneficiary_reserve'
                ? 'Beneficiary Reserve (Pending Payout)'
                : transaction.destinationType.replace(/_/g, ' ')}
            </dd>
          </div>
          <div className="flex items-center justify-between py-3 gap-4">
            <dt className="text-slate-500">Category</dt>
            <dd className="font-medium text-slate-800">
              {transaction.category}
            </dd>
          </div>
          <div className="flex items-center justify-between py-3 gap-4">
            <dt className="text-slate-500">Timestamp</dt>
            <dd className="font-mono text-xs text-slate-800 tabular-nums">
              {formatDateTime(transaction.occurredAt)}
            </dd>
          </div>
          <div className="flex items-center justify-between py-3 gap-4">
            <dt className="text-slate-500">Settlement Reference</dt>
            <dd className="font-mono text-xs text-slate-800 break-all text-right">
              {transaction.reference}
            </dd>
          </div>
          {transaction.narration && (
            <div className="flex items-start justify-between py-3 gap-4">
              <dt className="text-slate-500 shrink-0">Narration</dt>
              <dd className="text-xs text-slate-700 text-right">
                {transaction.narration}
              </dd>
            </div>
          )}
        </dl>

        <div className="mt-6 flex justify-end">
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </div>
  );
}
