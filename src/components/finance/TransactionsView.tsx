import * as React from 'react';
import { ChevronRight, Download, Eye, FileText, Search } from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type {
  DestinationType,
  LedgerTransactionDTO,
  TransactionStatus,
} from '../../shared/types/domain.ts';
import {
  formatNgnFromMinor,
  formatShortDate,
} from '../../shared/utilities/format.ts';
import { downloadTransactionStatementPdf } from '../../shared/utilities/pdf-export.ts';
import { TransactionDetailModal } from './TransactionDetailModal.tsx';
import {
  AlertBanner,
  Button,
  Input,
  PaginationBar,
  Select,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

const PAGE_SIZE = 10;

/**
 * Figma P32–P33 (Transactions Page) + P34 (Transaction Details Modal)
 */
export function TransactionsView({
  onNavigate,
}: {
  onNavigate?: (path: string) => void;
}) {
  const { authContext } = useAuth();
  const [transactions, setTransactions] = React.useState<
    LedgerTransactionDTO[]
  >([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<'all' | DestinationType>('all');
  const [statusFilter, setStatusFilter] = React.useState<
    'all' | TransactionStatus
  >('all');
  const [dateFrom, setDateFrom] = React.useState('');
  const [dateTo, setDateTo] = React.useState('');
  const [search, setSearch] = React.useState('');
  const [selectedTx, setSelectedTx] =
    React.useState<LedgerTransactionDTO | null>(null);
  const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set());
  const [page, setPage] = React.useState(1);
  const [exporting, setExporting] = React.useState(false);

  const loadTransactions = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await financeApi.listTransactions({
        destinationType: tab === 'all' ? undefined : tab,
        status: statusFilter === 'all' ? undefined : statusFilter,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        search: search.trim() || undefined,
      });
      setTransactions(res.data);
      setPage(1);
      setSelectedIds(new Set());
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load transaction history.',
      );
    } finally {
      setLoading(false);
    }
  }, [tab, statusFilter, dateFrom, dateTo, search]);

  React.useEffect(() => {
    const timer = setTimeout(() => {
      void loadTransactions();
    }, 150);
    return () => clearTimeout(timer);
  }, [loadTransactions]);

  const totalPages = Math.max(1, Math.ceil(transactions.length / PAGE_SIZE));
  const pagedTransactions = transactions.slice(
    (page - 1) * PAGE_SIZE,
    page * PAGE_SIZE,
  );

  const allOnPageSelected =
    pagedTransactions.length > 0 &&
    pagedTransactions.every((tx) => selectedIds.has(tx.id));

  const toggleSelectAllOnPage = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) {
        for (const tx of pagedTransactions) next.delete(tx.id);
      } else {
        for (const tx of pagedTransactions) next.add(tx.id);
      }
      return next;
    });
  };

  const toggleSelectRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleExportCsv = async () => {
    setExporting(true);
    try {
      if (selectedIds.size > 0) {
        const chosen = transactions.filter((t) => selectedIds.has(t.id));
        const header = [
          'Reference',
          'Destination',
          'Destination Type',
          'Category',
          'Date',
          'Status',
          'Direction',
          'Amount (NGN)',
        ];
        const escapeCell = (raw: string) => {
          const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
          return `"${safe.replace(/"/g, '""')}"`;
        };
        const rows = chosen.map((t) => [
          t.reference,
          t.destinationLabel,
          t.destinationType,
          t.category,
          t.occurredAt,
          t.status,
          t.direction,
          (t.amountMinor / 100).toFixed(2),
        ]);
        const csv = [header, ...rows]
          .map((r) => r.map((cell) => escapeCell(String(cell))).join(','))
          .join('\n');
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `paysplit-selected-${chosen.length}.csv`;
        a.click();
        URL.revokeObjectURL(url);
        return;
      }

      const csv = await financeApi.exportTransactionsCsv({
        destinationType: tab === 'all' ? undefined : tab,
        status: statusFilter === 'all' ? undefined : statusFilter,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        search: search.trim() || undefined,
      });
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
      {/* Breadcrumb + Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          {onNavigate && (
            <nav
              aria-label="Breadcrumb"
              className="mb-1.5 flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"
            >
              <button
                type="button"
                onClick={() => onNavigate('/dashboard')}
                className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                Dashboard
              </button>
              <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
              <span className="font-medium text-slate-800 dark:text-slate-200">Transactions</span>
            </nav>
          )}
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Transactions &amp; Splits History
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Inspect every confirmed salary inflow, wallet allocation, and
            beneficiary reservation in your PaySplit ledger.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={() => {
              const targetRows =
                selectedIds.size > 0
                  ? transactions.filter((t) => selectedIds.has(t.id))
                  : transactions;
              const ownerName = authContext
                ? `${authContext.profile.firstName} ${authContext.profile.lastName}`.trim()
                : undefined;
              downloadTransactionStatementPdf(targetRows, {
                ownerName,
                destinationType: tab,
                status: statusFilter,
                dateFrom: dateFrom || undefined,
                dateTo: dateTo || undefined,
                search: search.trim() || undefined,
              });
            }}
          >
            <FileText className="h-4 w-4" aria-hidden="true" />
            <span>
              {selectedIds.size > 0
                ? `Export Selected PDF (${selectedIds.size})`
                : 'Export PDF'}
            </span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            isLoading={exporting}
            loadingLabel="Exporting..."
            onClick={() => void handleExportCsv()}
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            <span>
              {selectedIds.size > 0
                ? `Export Selected CSV (${selectedIds.size})`
                : 'Export CSV'}
            </span>
          </Button>
        </div>
      </div>

      {error && (
        <AlertBanner tone="error" title="Could not load transactions">
          {error}
        </AlertBanner>
      )}

      <Surface className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-slate-200 dark:border-[#22344D] p-4 sm:px-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 dark:text-slate-500"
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
              className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1"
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
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    tab === item.id
                      ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="tx-status-filter"
                className="text-slate-500 dark:text-slate-400 font-medium"
              >
                Status:
              </label>
              <Select
                id="tx-status-filter"
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(e.target.value as 'all' | TransactionStatus)
                }
                className="h-8 w-32 text-xs py-1"
              >
                <option value="all">All Statuses</option>
                <option value="confirmed">Confirmed</option>
                <option value="pending">Pending</option>
                <option value="failed">Failed</option>
              </Select>
            </div>
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="tx-date-from"
                className="text-slate-500 dark:text-slate-400 font-medium"
              >
                From:
              </label>
              <Input
                id="tx-date-from"
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="h-8 w-36 text-xs py-1"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="tx-date-to"
                className="text-slate-500 dark:text-slate-400 font-medium"
              >
                To:
              </label>
              <Input
                id="tx-date-to"
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="h-8 w-36 text-xs py-1"
              />
            </div>
            {(statusFilter !== 'all' || dateFrom || dateTo || search) && (
              <button
                type="button"
                onClick={() => {
                  setStatusFilter('all');
                  setDateFrom('');
                  setDateTo('');
                  setSearch('');
                }}
                className="text-xs font-semibold text-[#1897EB] hover:text-[#0F84D4] dark:text-[#55BCFB] cursor-pointer ml-1"
              >
                Clear filters
              </button>
            )}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/70 dark:bg-[#0B1424] text-xs font-semibold text-slate-500 dark:text-slate-400">
                <th className="py-3 pl-5 pr-2 w-10">
                  <input
                    type="checkbox"
                    aria-label="Select all transactions on this page"
                    checked={allOnPageSelected}
                    onChange={toggleSelectAllOnPage}
                    className="h-4 w-4 rounded border-slate-300 dark:border-[#37537A] dark:bg-[#0B1424] text-[#2DA9F8] focus:ring-[#2DA9F8] cursor-pointer"
                  />
                </th>
                <th className="py-3 px-4">Reference</th>
                <th className="py-3 px-4">Destination</th>
                <th className="py-3 px-4">Category</th>
                <th className="py-3 px-4">Date</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Amount</th>
                <th className="py-3 pl-2 pr-5 text-right">Receipt</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A]">
              {loading ? (
                Array.from({ length: 5 }).map((_, idx) => (
                  <tr key={idx}>
                    <td colSpan={8} className="py-4 px-6">
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : pagedTransactions.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-14 px-6 text-center">
                    <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                      No transactions recorded yet
                    </p>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      Confirmed HePaid salary inflows and split allocations will
                      appear in this table automatically.
                    </p>
                  </td>
                </tr>
              ) : (
                pagedTransactions.map((tx) => {
                  const isChecked = selectedIds.has(tx.id);
                  return (
                    <tr
                      key={tx.id}
                      onClick={() => setSelectedTx(tx)}
                      className={`hover:bg-[#EDF6FF]/50 dark:hover:bg-[#15253D] transition-colors cursor-pointer ${
                        isChecked ? 'bg-[#EDF6FF]/40 dark:bg-[#132944]/60' : ''
                      }`}
                    >
                      <td
                        className="py-3.5 pl-5 pr-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          aria-label={`Select transaction ${tx.reference}`}
                          checked={isChecked}
                          onChange={() => toggleSelectRow(tx.id)}
                          className="h-4 w-4 rounded border-slate-300 dark:border-[#37537A] dark:bg-[#0B1424] text-[#2DA9F8] focus:ring-[#2DA9F8] cursor-pointer"
                        />
                      </td>
                      <td className="py-3.5 px-4 font-mono text-xs text-slate-700 dark:text-slate-300">
                        {tx.reference}
                      </td>
                      <td className="py-3.5 px-4">
                        <p className="font-semibold text-slate-900 dark:text-white">
                          {tx.destinationLabel}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 capitalize">
                          {tx.destinationType.replace(/_/g, ' ')}
                        </p>
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-600 dark:text-slate-300">
                        {tx.category}
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatShortDate(tx.occurredAt)}
                      </td>
                      <td className="py-3.5 px-4">
                        {tx.destinationType === 'beneficiary_reserve' ? (
                          <span className="inline-flex rounded-full bg-amber-50 dark:bg-amber-950/55 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200 whitespace-nowrap">
                            Reserved · Pending
                          </span>
                        ) : (
                          <span
                            className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold capitalize whitespace-nowrap ${
                              tx.status === 'confirmed'
                                ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                                : tx.status === 'failed'
                                  ? 'bg-red-50 dark:bg-red-950/55 text-red-700 dark:text-red-300'
                                  : 'bg-amber-50 dark:bg-amber-950/55 text-amber-700 dark:text-amber-200'
                            }`}
                          >
                            {tx.status}
                          </span>
                        )}
                      </td>
                      <td
                        className={`py-3.5 px-4 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                          tx.direction === 'credit'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {formatNgnFromMinor(tx.amountMinor, {
                          showSign: true,
                          direction: tx.direction,
                        })}
                      </td>
                      <td
                        className="py-3.5 pl-2 pr-5 text-right"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => setSelectedTx(tx)}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 dark:border-[#263B59] text-slate-500 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#192B47] hover:text-[#1897EB] dark:hover:text-[#55BCFB] cursor-pointer"
                          aria-label={`View receipt for ${tx.reference}`}
                          title="View receipt"
                        >
                          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <PaginationBar
          currentPage={page}
          totalPages={totalPages}
          totalItems={transactions.length}
          pageSize={PAGE_SIZE}
          onPageChange={setPage}
        />
      </Surface>

      <TransactionDetailModal
        transaction={selectedTx}
        onClose={() => setSelectedTx(null)}
      />
    </div>
  );
}
