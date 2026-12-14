import * as React from 'react';
import { Download, Search } from 'lucide-react';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type {
  DestinationType,
  LedgerTransactionDTO,
} from '../../shared/types/domain.ts';
import {
  formatNgnFromMinor,
  formatShortDate,
} from '../../shared/utilities/format.ts';
import { TransactionDetailModal } from './TransactionDetailModal.tsx';
import {
  AlertBanner,
  Button,
  Input,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

/**
 * Figma p32 (Transactions Page) + p34 (Transaction Details Modal)
 */
export function TransactionsView() {
  const [transactions, setTransactions] = React.useState<
    LedgerTransactionDTO[]
  >([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<'all' | DestinationType>('all');
  const [search, setSearch] = React.useState('');
  const [selectedTx, setSelectedTx] =
    React.useState<LedgerTransactionDTO | null>(null);
  const [exporting, setExporting] = React.useState(false);

  const loadTransactions = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await financeApi.listTransactions({
        destinationType: tab === 'all' ? undefined : tab,
        search: search.trim() || undefined,
      });
      setTransactions(res.data);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load transaction history.',
      );
    } finally {
      setLoading(false);
    }
  }, [tab, search]);

  React.useEffect(() => {
    const timer = setTimeout(() => {
      void loadTransactions();
    }, 150);
    return () => clearTimeout(timer);
  }, [loadTransactions]);

  const handleExportCsv = async () => {
    setExporting(true);
    try {
      const csv = await financeApi.exportTransactionsCsv();
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'paysplit-statement.csv';
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setError('Unable to export CSV statement right now.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Transactions & Splits History
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Inspect every confirmed salary inflow, wallet allocation, and
            beneficiary payout in your PaySplit ledger.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          isLoading={exporting}
          loadingLabel="Exporting..."
          onClick={() => void handleExportCsv()}
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          <span>Export Statement CSV</span>
        </Button>
      </div>

      {error && (
        <AlertBanner tone="error" title="Could not load transactions">
          {error}
        </AlertBanner>
      )}

      <Surface className="overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 p-4 sm:px-6">
          <div className="relative flex-1 max-w-sm">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400"
              aria-hidden="true"
            />
            <Input
              aria-label="Search transactions"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by reference, destination, or narration..."
              className="h-9 pl-9 text-xs"
            />
          </div>

          <div
            className="flex items-center gap-1 rounded-lg bg-slate-100 p-1"
            role="tablist"
            aria-label="Filter transaction destination"
          >
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'salary_account', label: 'Inflows' },
                { id: 'wallet', label: 'Wallet' },
                { id: 'beneficiary', label: 'Beneficiary' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => setTab(item.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  tab === item.id
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-500">
                <th className="py-3 px-6">Reference</th>
                <th className="py-3 px-4">Destination</th>
                <th className="py-3 px-4">Category</th>
                <th className="py-3 px-4">Date</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-6 text-right">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                Array.from({ length: 4 }).map((_, idx) => (
                  <tr key={idx}>
                    <td colSpan={6} className="py-4 px-6">
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : transactions.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-14 px-6 text-center">
                    <p className="text-sm font-semibold text-slate-700">
                      No transactions recorded yet
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      Confirmed HePaid salary inflows and split allocations will
                      appear in this table automatically.
                    </p>
                  </td>
                </tr>
              ) : (
                transactions.map((tx) => (
                  <tr
                    key={tx.id}
                    onClick={() => setSelectedTx(tx)}
                    className="hover:bg-blue-50/40 transition-colors cursor-pointer"
                  >
                    <td className="py-3.5 px-6 font-mono text-xs text-slate-700">
                      {tx.reference}
                    </td>
                    <td className="py-3.5 px-4">
                      <p className="font-semibold text-slate-900">
                        {tx.destinationLabel}
                      </p>
                      <p className="text-xs text-slate-500 capitalize">
                        {tx.destinationType.replace(/_/g, ' ')}
                      </p>
                    </td>
                    <td className="py-3.5 px-4 text-xs text-slate-600">
                      {tx.category}
                    </td>
                    <td className="py-3.5 px-4 text-xs text-slate-500 whitespace-nowrap">
                      {formatShortDate(tx.occurredAt)}
                    </td>
                    <td className="py-3.5 px-4">
                      <span
                        className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold capitalize ${
                          tx.status === 'confirmed'
                            ? 'bg-emerald-50 text-emerald-700'
                            : tx.status === 'failed'
                              ? 'bg-red-50 text-red-700'
                              : 'bg-amber-50 text-amber-700'
                        }`}
                      >
                        {tx.status}
                      </span>
                    </td>
                    <td
                      className={`py-3.5 px-6 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                        tx.direction === 'credit'
                          ? 'text-emerald-700'
                          : 'text-slate-900'
                      }`}
                    >
                      {formatNgnFromMinor(tx.amountMinor, {
                        showSign: true,
                        direction: tx.direction,
                      })}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Surface>

      <TransactionDetailModal
        transaction={selectedTx}
        onClose={() => setSelectedTx(null)}
      />
    </div>
  );
}
