import * as React from 'react';
import {
  ArrowLeftRight,
  ChevronRight,
  Eye,
  Filter,
  Lock,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import type {
  AdminCustomerOverviewDTO,
  AdminTransactionDetailDTO,
  AdminTransactionListItemDTO,
  AdminTransactionSourceChannel,
  AdminTransactionsPageDTO,
  TransactionStatus,
} from '../../shared/types/domain.ts';
import {
  formatDateTime,
  formatNgnFromMinor,
} from '../../shared/utilities/format.ts';
import {
  AlertBanner,
  Button,
  IceCard,
  Input,
  ModalWaveHeader,
  PaginationBar,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

const PAGE_SIZE = 20;

function formatSourceChannelBadge(channel: AdminTransactionSourceChannel): {
  label: string;
  classes: string;
} {
  if (channel === 'sandbox_simulated') {
    return {
      label: 'Sandbox Simulated',
      classes:
        'bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-800/70',
    };
  }
  if (channel === 'provider') {
    return {
      label: 'Provider',
      classes:
        'bg-sky-50 text-sky-800 border border-sky-200 dark:bg-sky-950/60 dark:text-sky-200 dark:border-sky-800/70',
    };
  }
  return {
    label: 'Internal Ledger',
    classes:
      'bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700',
  };
}

function formatStatusBadge(status: TransactionStatus): string {
  if (status === 'confirmed') {
    return 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300';
  }
  if (status === 'pending') {
    return 'bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300';
  }
  return 'bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300';
}

export function AdminTransactionsPanel({
  customers,
  onNavigateOverview,
  onInspectCustomer,
}: {
  customers: AdminCustomerOverviewDTO[];
  onNavigateOverview: () => void;
  onInspectCustomer: (profileId: string) => void;
}) {
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [data, setData] = React.useState<AdminTransactionsPageDTO | null>(null);

  const [search, setSearch] = React.useState('');
  const [profileId, setProfileId] = React.useState('');
  const [category, setCategory] = React.useState('');
  const [status, setStatus] = React.useState<'' | TransactionStatus>('');
  const [sourceChannel, setSourceChannel] = React.useState<
    '' | AdminTransactionSourceChannel
  >('');
  const [dateFrom, setDateFrom] = React.useState('');
  const [dateTo, setDateTo] = React.useState('');
  const [page, setPage] = React.useState(1);

  const [selectedTxId, setSelectedTxId] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<AdminTransactionDetailDTO | null>(
    null,
  );
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);

  const customerOptions = React.useMemo(
    () => customers.filter((c) => c.role === 'customer'),
    [customers],
  );

  const loadTransactions = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authApi.listAdminTransactions({
        search: search.trim() || undefined,
        profileId: profileId || undefined,
        category: category.trim() || undefined,
        status: status || undefined,
        sourceChannel: sourceChannel || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        page,
        pageSize: PAGE_SIZE,
      });
      setData(res.data);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load platform transactions.',
      );
    } finally {
      setLoading(false);
    }
  }, [search, profileId, category, status, sourceChannel, dateFrom, dateTo, page]);

  React.useEffect(() => {
    void loadTransactions();
  }, [loadTransactions]);

  const openDetail = async (tx: AdminTransactionListItemDTO) => {
    setSelectedTxId(tx.id);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const res = await authApi.getAdminTransactionDetail(tx.id);
      setDetail(res.data);
    } catch (err) {
      setDetailError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load transaction details.',
      );
    } finally {
      setDetailLoading(false);
    }
  };

  const resetFilters = () => {
    setSearch('');
    setProfileId('');
    setCategory('');
    setStatus('');
    setSourceChannel('');
    setDateFrom('');
    setDateTo('');
    setPage(1);
  };

  const hasActiveFilters = Boolean(
    search.trim() ||
      profileId ||
      category.trim() ||
      status ||
      sourceChannel ||
      dateFrom ||
      dateTo,
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <nav
            aria-label="Breadcrumb"
            className="mb-1.5 flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"
          >
            <button
              type="button"
              onClick={onNavigateOverview}
              className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              Overview
            </button>
            <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
            <span className="font-medium text-slate-800 dark:text-slate-200">
              Platform Transactions
            </span>
          </nav>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
              Platform Transactions
            </h1>
            <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 dark:border-[#263B59] bg-slate-50 dark:bg-[#132238] px-2.5 py-0.5 text-[11px] font-semibold text-slate-700 dark:text-slate-300">
              <Lock className="h-3 w-3" aria-hidden="true" />
              Read-Only Audit View
            </span>
          </div>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            Search and inspect every persisted customer ledger transaction
            across inflows, split allocations, wallet withdrawals, and
            beneficiary payouts.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void loadTransactions()}
          isLoading={loading}
          loadingLabel="Refreshing..."
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </div>

      {error && (
        <AlertBanner tone="error" title="Could not load platform transactions">
          {error}
        </AlertBanner>
      )}

      {/* Summary KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Matching Entries
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-16" />
          ) : (
            <p className="mt-1.5 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {data?.summary.totalCount ?? 0}
            </p>
          )}
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            {data?.summary.confirmedCount ?? 0} confirmed ·{' '}
            {data?.summary.pendingCount ?? 0} pending ·{' '}
            {data?.summary.failedCount ?? 0} failed
          </p>
        </IceCard>
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Provider Channel
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-16" />
          ) : (
            <p className="mt-1.5 font-mono text-2xl font-bold text-sky-700 dark:text-sky-300 tabular-nums">
              {data?.summary.providerCount ?? 0}
            </p>
          )}
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            HePaid inflows &amp; payouts
          </p>
        </IceCard>
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Sandbox Simulated
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-16" />
          ) : (
            <p className="mt-1.5 font-mono text-2xl font-bold text-amber-700 dark:text-amber-300 tabular-nums">
              {data?.summary.sandboxSimulatedCount ?? 0}
            </p>
          )}
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            Admin test deposits &amp; auto-splits
          </p>
        </IceCard>
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Internal Ledger
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-16" />
          ) : (
            <p className="mt-1.5 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {data?.summary.internalCount ?? 0}
            </p>
          )}
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            Wallet allocations &amp; withdrawals
          </p>
        </IceCard>
      </div>

      {/* Filters Bar */}
      <Surface className="p-4 sm:p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
            <Filter className="h-3.5 w-3.5 text-[#1897EB]" aria-hidden="true" />
            <span>Filter Platform Ledger</span>
          </div>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="text-xs font-semibold text-[#1897EB] dark:text-[#55BCFB] hover:underline cursor-pointer"
            >
              Clear filters
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
            <Input
              aria-label="Search transactions"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Reference, user, narration..."
              className="h-9 pl-8 text-xs"
            />
          </div>

          <select
            aria-label="Filter by customer"
            value={profileId}
            onChange={(e) => {
              setProfileId(e.target.value);
              setPage(1);
            }}
            className="h-9 rounded-xl border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] px-3 text-xs text-slate-800 dark:text-slate-100"
          >
            <option value="">All customers</option>
            {customerOptions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.firstName} {c.lastName} ({c.email})
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by status"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as '' | TransactionStatus);
              setPage(1);
            }}
            className="h-9 rounded-xl border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] px-3 text-xs text-slate-800 dark:text-slate-100"
          >
            <option value="">All statuses</option>
            <option value="confirmed">Confirmed</option>
            <option value="pending">Pending</option>
            <option value="failed">Failed</option>
          </select>

          <select
            aria-label="Filter by source channel"
            value={sourceChannel}
            onChange={(e) => {
              setSourceChannel(
                e.target.value as '' | AdminTransactionSourceChannel,
              );
              setPage(1);
            }}
            className="h-9 rounded-xl border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] px-3 text-xs text-slate-800 dark:text-slate-100"
          >
            <option value="">All channels</option>
            <option value="provider">Provider (HePaid)</option>
            <option value="sandbox_simulated">Sandbox Simulated</option>
            <option value="internal">Internal Ledger</option>
          </select>

          <Input
            aria-label="Filter by category or entry type"
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              setPage(1);
            }}
            placeholder="Category (e.g. Salary, Wallet, Withdrawal)"
            className="h-9 text-xs"
          />

          <div className="flex items-center gap-2 sm:col-span-2 lg:col-span-3">
            <Input
              aria-label="Date from"
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setDateFrom(e.target.value);
                setPage(1);
              }}
              className="h-9 text-xs"
            />
            <span className="text-xs text-slate-400">to</span>
            <Input
              aria-label="Date to"
              type="date"
              value={dateTo}
              onChange={(e) => {
                setDateTo(e.target.value);
                setPage(1);
              }}
              className="h-9 text-xs"
            />
          </div>
        </div>
      </Surface>

      {/* Transactions Table */}
      <Surface className="overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/80 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                <th className="py-3 px-5">Reference</th>
                <th className="py-3 px-4">Customer</th>
                <th className="py-3 px-4">Category &amp; Destination</th>
                <th className="py-3 px-4">Channel</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Amount</th>
                <th className="py-3 px-4 text-right">Occurred</th>
                <th className="py-3 px-5 text-right">Inspect</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
              {loading ? (
                Array.from({ length: 6 }).map((_, idx) => (
                  <tr key={idx}>
                    <td colSpan={8} className="py-3.5 px-5">
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : !data || data.items.length === 0 ? (
                <tr>
                  <td
                    colSpan={8}
                    className="py-12 px-6 text-center text-sm text-slate-500 dark:text-slate-400"
                  >
                    <ArrowLeftRight
                      className="h-6 w-6 mx-auto mb-2 text-slate-400"
                      aria-hidden="true"
                    />
                    No persisted transactions match your current filter
                    criteria.
                  </td>
                </tr>
              ) : (
                data.items.map((tx) => {
                  const channelBadge = formatSourceChannelBadge(
                    tx.sourceChannel,
                  );
                  return (
                    <tr
                      key={tx.id}
                      className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D] transition-colors"
                    >
                      <td className="py-3 px-5 font-mono text-[11px] text-slate-700 dark:text-slate-200">
                        {tx.reference}
                      </td>
                      <td className="py-3 px-4">
                        <button
                          type="button"
                          onClick={() => onInspectCustomer(tx.profileId)}
                          className="text-left hover:text-[#1897EB] dark:hover:text-[#55BCFB] cursor-pointer"
                        >
                          <p className="font-semibold text-slate-900 dark:text-white">
                            {tx.customerName}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            {tx.customerEmail}
                          </p>
                        </button>
                      </td>
                      <td className="py-3 px-4">
                        <p className="font-medium text-slate-900 dark:text-white">
                          {tx.category}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {tx.destinationLabel}
                        </p>
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${channelBadge.classes}`}
                        >
                          {channelBadge.label}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${formatStatusBadge(tx.status)}`}
                        >
                          {tx.status}
                        </span>
                      </td>
                      <td
                        className={`py-3 px-4 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                          tx.direction === 'credit'
                            ? 'text-emerald-700 dark:text-emerald-300'
                            : 'text-slate-900 dark:text-white'
                        }`}
                      >
                        {formatNgnFromMinor(tx.amountMinor, {
                          showSign: true,
                          direction: tx.direction,
                        })}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatDateTime(tx.occurredAt)}
                      </td>
                      <td className="py-3 px-5 text-right">
                        <button
                          type="button"
                          onClick={() => void openDetail(tx)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-[#263B59] px-2.5 py-1 font-semibold text-slate-700 dark:text-slate-200 hover:border-[#2DA9F8] hover:text-[#0F84D4] dark:hover:text-[#55BCFB] cursor-pointer"
                        >
                          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Inspect</span>
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {data && (
          <PaginationBar
            currentPage={data.pagination.page}
            totalPages={data.pagination.totalPages}
            totalItems={data.pagination.total}
            pageSize={data.pagination.pageSize}
            onPageChange={setPage}
          />
        )}
      </Surface>

      {/* Read-Only Transaction Detail Modal */}
      {selectedTxId && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[3px]"
          onClick={() => setSelectedTxId(null)}
        >
          <div
            className="w-full max-w-2xl max-h-[88vh] overflow-y-auto rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Transaction Detail Inspection"
          >
            <ModalWaveHeader
              title="Transaction Audit Record (Read-Only)"
              subtitle="Persisted ledger entry, balanced journal proof, and linked execution metadata."
              onClose={() => setSelectedTxId(null)}
            />

            <div className="p-6 space-y-5 text-xs">
              {detailLoading ? (
                <div className="space-y-3">
                  <Skeleton className="h-8 w-1/2" />
                  <Skeleton className="h-24 w-full" />
                  <Skeleton className="h-24 w-full" />
                </div>
              ) : detailError || !detail ? (
                <AlertBanner tone="error" title="Unable to load transaction">
                  {detailError ?? 'Transaction record not found.'}
                </AlertBanner>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50/70 dark:bg-[#0B1424] p-4">
                    <div>
                      <p className="font-mono text-sm font-bold text-slate-900 dark:text-white">
                        {detail.transaction.reference}
                      </p>
                      <p className="mt-0.5 text-slate-600 dark:text-slate-300">
                        {detail.transaction.category} ·{' '}
                        {detail.transaction.destinationLabel}
                      </p>
                    </div>
                    <div className="text-right">
                      <p
                        className={`font-mono text-lg font-bold tabular-nums ${
                          detail.transaction.direction === 'credit'
                            ? 'text-emerald-700 dark:text-emerald-300'
                            : 'text-slate-900 dark:text-white'
                        }`}
                      >
                        {formatNgnFromMinor(detail.transaction.amountMinor, {
                          showSign: true,
                          direction: detail.transaction.direction,
                        })}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {formatDateTime(detail.transaction.occurredAt)}
                      </p>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="rounded-xl border border-slate-200 dark:border-[#22344D] p-4 space-y-2">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        Customer Account
                      </p>
                      <dl className="space-y-1.5">
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Holder</dt>
                          <dd className="font-medium text-slate-900 dark:text-white">
                            {detail.customer.fullName}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Email</dt>
                          <dd className="text-slate-700 dark:text-slate-200 truncate">
                            {detail.customer.email}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Account Status</dt>
                          <dd className="capitalize font-medium text-slate-900 dark:text-white">
                            {detail.customer.accountStatus.replace(/_/g, ' ')}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Salary Account</dt>
                          <dd className="font-mono text-slate-800 dark:text-slate-200">
                            {detail.customer.salaryAccountNumberMasked ??
                              detail.customer.salaryAccountStatus}
                          </dd>
                        </div>
                      </dl>
                    </div>

                    <div className="rounded-xl border border-slate-200 dark:border-[#22344D] p-4 space-y-2">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        Ledger &amp; Journal Integrity
                      </p>
                      <dl className="space-y-1.5">
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Entry Type</dt>
                          <dd className="font-mono text-slate-800 dark:text-slate-200">
                            {detail.transaction.entryType}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Source Channel</dt>
                          <dd className="font-medium text-slate-900 dark:text-white">
                            {
                              formatSourceChannelBadge(
                                detail.transaction.sourceChannel,
                              ).label
                            }
                          </dd>
                        </div>
                        {detail.journal && (
                          <>
                            <div className="flex justify-between gap-2">
                              <dt className="text-slate-500">Journal Proof</dt>
                              <dd className="font-semibold text-emerald-700 dark:text-emerald-300">
                                {detail.journal.balanced
                                  ? `Balanced (${detail.journal.entryCount} legs)`
                                  : 'Unbalanced'}
                              </dd>
                            </div>
                            <div className="flex justify-between gap-2">
                              <dt className="text-slate-500">
                                Debits / Credits
                              </dt>
                              <dd className="font-mono text-slate-800 dark:text-slate-200">
                                {formatNgnFromMinor(
                                  detail.journal.totalDebitsMinor,
                                )}{' '}
                                /{' '}
                                {formatNgnFromMinor(
                                  detail.journal.totalCreditsMinor,
                                )}
                              </dd>
                            </div>
                          </>
                        )}
                      </dl>
                    </div>
                  </div>

                  {detail.transaction.narration && (
                    <div className="rounded-xl border border-slate-200 dark:border-[#22344D] p-3.5">
                      <p className="text-[11px] font-semibold text-slate-500">
                        Narration
                      </p>
                      <p className="mt-1 text-slate-800 dark:text-slate-200">
                        {detail.transaction.narration}
                      </p>
                    </div>
                  )}

                  {detail.inflow && (
                    <div className="rounded-xl border border-slate-200 dark:border-[#22344D] p-4 space-y-2">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        Linked Salary Inflow{' '}
                        {detail.inflow.isSimulated
                          ? '(Simulated Sandbox Deposit)'
                          : `(${detail.inflow.providerName})`}
                      </p>
                      <dl className="grid grid-cols-2 gap-2">
                        <div>
                          <dt className="text-slate-500">Provider Ref</dt>
                          <dd className="font-mono text-slate-800 dark:text-slate-200">
                            {detail.inflow.providerTransactionRef}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Net Credited</dt>
                          <dd className="font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                            {formatNgnFromMinor(detail.inflow.netAmountMinor)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Provider Fee</dt>
                          <dd className="font-mono text-slate-800 dark:text-slate-200">
                            {formatNgnFromMinor(detail.inflow.providerFeeMinor)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Payer</dt>
                          <dd className="text-slate-800 dark:text-slate-200">
                            {detail.inflow.payerName ?? '—'}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  )}

                  {detail.allocationExecution && (
                    <div className="rounded-xl border border-slate-200 dark:border-[#22344D] p-4 space-y-2">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        Linked Split Execution (
                        {detail.allocationExecution.triggerType})
                      </p>
                      <dl className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        <div>
                          <dt className="text-slate-500">Status</dt>
                          <dd className="font-semibold capitalize text-slate-900 dark:text-white">
                            {detail.allocationExecution.status.replace(/_/g, ' ')}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Allocated Total</dt>
                          <dd className="font-mono text-slate-900 dark:text-white">
                            {formatNgnFromMinor(
                              detail.allocationExecution.totalAllocatedMinor,
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Rules Ran</dt>
                          <dd className="font-mono text-slate-900 dark:text-white">
                            {detail.allocationExecution.allocatedRulesCount}{' '}
                            allocated /{' '}
                            {detail.allocationExecution.skippedRulesCount}{' '}
                            skipped
                          </dd>
                        </div>
                      </dl>
                    </div>
                  )}

                  {detail.payout && (
                    <div className="rounded-xl border border-slate-200 dark:border-[#22344D] p-4 space-y-2">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        Linked Beneficiary Payout
                      </p>
                      <dl className="grid grid-cols-2 gap-2">
                        <div>
                          <dt className="text-slate-500">Operation Ref</dt>
                          <dd className="font-mono text-slate-800 dark:text-slate-200">
                            {detail.payout.operationReference}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Recipient</dt>
                          <dd className="text-slate-800 dark:text-slate-200">
                            {detail.payout.verifiedAccountName} ·{' '}
                            {detail.payout.verifiedBankName} (
                            {detail.payout.verifiedAccountNumberMasked})
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Status</dt>
                          <dd className="capitalize font-semibold text-slate-900 dark:text-white">
                            {detail.payout.status}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Provider Mode</dt>
                          <dd className="text-slate-800 dark:text-slate-200">
                            {detail.payout.providerMode ?? 'Test'}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  )}

                  {detail.walletWithdrawal && (
                    <div className="rounded-xl border border-slate-200 dark:border-[#22344D] p-4 space-y-2">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        Linked Wallet Withdrawal
                      </p>
                      <dl className="grid grid-cols-2 gap-2">
                        <div>
                          <dt className="text-slate-500">Reference</dt>
                          <dd className="font-mono text-slate-800 dark:text-slate-200">
                            {detail.walletWithdrawal.reference}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500">Amount / Fee</dt>
                          <dd className="font-mono text-slate-800 dark:text-slate-200">
                            {formatNgnFromMinor(
                              detail.walletWithdrawal.amountMinor,
                            )}{' '}
                            / Fee{' '}
                            {formatNgnFromMinor(
                              detail.walletWithdrawal.feeMinor,
                            )}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  )}

                  <div className="flex items-center justify-between pt-3 border-t border-slate-100 dark:border-[#1E304A]">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      Read-only audit record — transactions cannot be modified
                      or deleted.
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setSelectedTxId(null)}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Close</span>
                    </Button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
