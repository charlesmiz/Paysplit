import * as React from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Clock,
  Eye,
  FlaskConical,
  RefreshCw,
  Search,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { ApiRequestError, sandboxFundingApi } from '../../lib/api-client.ts';
import type {
  AdminFundingRequestsOverviewDTO,
  AdminSandboxFundingRequestDTO,
  SandboxFundingRequestStatus,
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
  Label,
  ModalWaveHeader,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

function StatusBadge({ status }: { status: SandboxFundingRequestStatus }) {
  if (status === 'credited') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
        <span>Credited</span>
      </span>
    );
  }
  if (status === 'approved') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 dark:bg-sky-950/60 px-2.5 py-0.5 text-[11px] font-semibold text-sky-700 dark:text-sky-300">
        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
        <span>Approved</span>
      </span>
    );
  }
  if (status === 'rejected') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-red-50 dark:bg-red-950/55 px-2.5 py-0.5 text-[11px] font-semibold text-red-700 dark:text-red-300">
        <XCircle className="h-3 w-3" aria-hidden="true" />
        <span>Rejected</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 dark:bg-amber-950/55 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200">
      <Clock className="h-3 w-3" aria-hidden="true" />
      <span>Pending</span>
    </span>
  );
}

export function AdminFundingRequestsPanel({
  onNavigateOverview,
  onInspectCustomer,
}: {
  onNavigateOverview: () => void;
  onInspectCustomer?: (profileId: string) => void;
}) {
  const [overview, setOverview] =
    React.useState<AdminFundingRequestsOverviewDTO | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [statusFilter, setStatusFilter] = React.useState<
    'pending' | 'all' | 'credited' | 'approved' | 'rejected'
  >('pending');
  const [search, setSearch] = React.useState('');

  const [actionNotice, setActionNotice] = React.useState<{
    tone: 'success' | 'error' | 'info';
    title: string;
    message: string;
  } | null>(null);

  const [approveTarget, setApproveTarget] =
    React.useState<AdminSandboxFundingRequestDTO | null>(null);
  const [approving, setApproving] = React.useState(false);

  const [rejectTarget, setRejectTarget] =
    React.useState<AdminSandboxFundingRequestDTO | null>(null);
  const [rejectionReason, setRejectionReason] = React.useState('');
  const [rejecting, setRejecting] = React.useState(false);

  const loadRequests = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await sandboxFundingApi.listAdminRequests();
      setOverview(res.data);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load sandbox funding requests.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadRequests();
  }, [loadRequests]);

  const handleApprove = async () => {
    if (!approveTarget) return;
    setApproving(true);
    setActionNotice(null);
    try {
      const res = await sandboxFundingApi.approveRequest(approveTarget.id);
      setActionNotice({
        tone: 'success',
        title: 'Sandbox Funding Request Approved & Credited',
        message: `Credited ${formatNgnFromMinor(res.data.deposit.amountMinor)} to ${res.data.request.customerName} (${res.data.deposit.providerTransactionRef}). ${res.data.deposit.simulatedLabel} Split rules were not auto-executed.`,
      });
      setApproveTarget(null);
      await loadRequests();
    } catch (err) {
      setActionNotice({
        tone: 'error',
        title: 'Approval Failed',
        message:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to approve this funding request.',
      });
      setApproveTarget(null);
      await loadRequests();
    } finally {
      setApproving(false);
    }
  };

  const handleReject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectTarget) return;
    setRejecting(true);
    setActionNotice(null);
    try {
      const updated = await sandboxFundingApi.rejectRequest(rejectTarget.id, {
        rejectionReason: rejectionReason.trim() || undefined,
      });
      setActionNotice({
        tone: 'info',
        title: 'Sandbox Funding Request Rejected',
        message: `Rejected ${formatNgnFromMinor(updated.data.amountMinor)} request from ${updated.data.customerName}. No ledger credit was created.`,
      });
      setRejectTarget(null);
      setRejectionReason('');
      await loadRequests();
    } catch (err) {
      setActionNotice({
        tone: 'error',
        title: 'Rejection Failed',
        message:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to reject this funding request.',
      });
      setRejectTarget(null);
      await loadRequests();
    } finally {
      setRejecting(false);
    }
  };

  const filteredRequests = (overview?.requests ?? []).filter((req) => {
    if (statusFilter !== 'all' && req.status !== statusFilter) {
      return false;
    }
    if (!search.trim()) return true;
    const q = search.trim().toLowerCase();
    return (
      req.customerName.toLowerCase().includes(q) ||
      req.customerEmail.toLowerCase().includes(q) ||
      req.reason.toLowerCase().includes(q) ||
      req.idempotencyReference.toLowerCase().includes(q) ||
      (req.providerTransactionRef ?? '').toLowerCase().includes(q)
    );
  });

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
              Funding Requests
            </span>
          </nav>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Sandbox Funding Requests
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            Review customer-initiated simulated salary deposit requests. Every
            approved credit posts once via the confirmed-inflow double-entry
            ledger without auto-executing splits.
          </p>
        </div>

        <Button
          variant="outline"
          size="sm"
          onClick={() => void loadRequests()}
          isLoading={loading}
          loadingLabel="Refreshing..."
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Refresh Queue</span>
        </Button>
      </div>

      {error && (
        <AlertBanner tone="error" title="Could not load funding requests">
          {error}
        </AlertBanner>
      )}

      {overview?.migrationRequired && overview.migrationNotice && (
        <AlertBanner tone="warning" title="Database Migration Required">
          {overview.migrationNotice}
        </AlertBanner>
      )}

      {overview && !overview.sandboxDepositEnabled && (
        <AlertBanner tone="warning" title="Sandbox Funding Approvals Disabled">
          Approving sandbox funding requests requires{' '}
          <span className="font-mono font-semibold">PAYSPLIT_APP_MODE=sandbox</span>,{' '}
          <span className="font-mono font-semibold">HEPAID_ENV=sandbox</span>, and{' '}
          <span className="font-mono font-semibold">
            ENABLE_SANDBOX_ADMIN_DEPOSIT=true
          </span>
          . Rejections and read-only audit inspection remain available.
        </AlertBanner>
      )}

      {actionNotice && (
        <AlertBanner tone={actionNotice.tone} title={actionNotice.title}>
          {actionNotice.message}
        </AlertBanner>
      )}

      {/* 4 KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Pending Review
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-8 w-24" />
          ) : (
            <>
              <p className="mt-2 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                {overview?.summary.pendingCount ?? 0}
              </p>
              <p className="mt-1 text-[11px] font-mono text-slate-600 dark:text-slate-300">
                {formatNgnFromMinor(overview?.summary.pendingAmountMinor ?? 0)}{' '}
                requested
              </p>
            </>
          )}
        </IceCard>

        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Credited Requests
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-8 w-24" />
          ) : (
            <>
              <p className="mt-2 font-mono text-2xl font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">
                {overview?.summary.creditedCount ?? 0}
              </p>
              <p className="mt-1 text-[11px] font-mono text-slate-600 dark:text-slate-300">
                {formatNgnFromMinor(overview?.summary.creditedAmountMinor ?? 0)}{' '}
                total simulated
              </p>
            </>
          )}
        </IceCard>

        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Rejected Requests
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-8 w-24" />
          ) : (
            <>
              <p className="mt-2 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                {overview?.summary.rejectedCount ?? 0}
              </p>
              <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-300">
                Zero ledger credits created
              </p>
            </>
          )}
        </IceCard>

        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Simulated Pay-In Gate
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-8 w-24" />
          ) : (
            <>
              <p
                className={`mt-2 font-display text-lg font-bold ${
                  overview?.sandboxDepositEnabled
                    ? 'text-emerald-700 dark:text-emerald-300'
                    : 'text-amber-700 dark:text-amber-300'
                }`}
              >
                {overview?.sandboxDepositEnabled ? 'Sandbox Active' : 'Locked'}
              </p>
              <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-300">
                Live accounts always excluded
              </p>
            </>
          )}
        </IceCard>
      </div>

      {/* Filter & Queue Table */}
      <Surface className="overflow-hidden">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 px-6 py-4 border-b border-slate-200 dark:border-[#22344D]">
          <div className="flex flex-wrap items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1">
            {(
              [
                {
                  id: 'pending',
                  label: `Pending (${overview?.summary.pendingCount ?? 0})`,
                },
                { id: 'all', label: `All (${overview?.requests.length ?? 0})` },
                {
                  id: 'credited',
                  label: `Credited (${overview?.summary.creditedCount ?? 0})`,
                },
                {
                  id: 'rejected',
                  label: `Rejected (${overview?.summary.rejectedCount ?? 0})`,
                },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                  statusFilter === tab.id
                    ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="relative w-full lg:w-72">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 dark:text-slate-500"
              aria-hidden="true"
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search customer, reason, or ref..."
              className="h-9 pl-8 text-xs"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/80 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                <th className="py-3 px-6">Customer &amp; Salary Account</th>
                <th className="py-3 px-4">Requested Amount</th>
                <th className="py-3 px-4">Reason &amp; Notes</th>
                <th className="py-3 px-4">Date</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-6 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
              {loading ? (
                Array.from({ length: 4 }).map((_, i) => (
                  <tr key={i}>
                    <td colSpan={6} className="py-4 px-6">
                      <Skeleton className="h-6 w-full" />
                    </td>
                  </tr>
                ))
              ) : filteredRequests.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="py-12 px-6 text-center text-slate-500 dark:text-slate-400"
                  >
                    {statusFilter === 'pending'
                      ? 'No pending sandbox funding requests awaiting review.'
                      : 'No sandbox funding requests match your current filter.'}
                  </td>
                </tr>
              ) : (
                filteredRequests.map((req) => (
                  <tr
                    key={req.id}
                    className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D] align-top"
                  >
                    <td className="py-4 px-6">
                      <div className="space-y-1">
                        <p className="font-semibold text-slate-900 dark:text-white">
                          {req.customerName}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {req.customerEmail}
                        </p>
                        <p className="font-mono text-[11px] text-slate-600 dark:text-slate-300">
                          {req.salaryAccountStatus === 'active' &&
                          req.salaryAccountNumberMasked ? (
                            <>
                              {req.salaryAccountNumberMasked}
                              {req.salaryAccountBankName
                                ? ` · ${req.salaryAccountBankName}`
                                : ''}
                              {req.salaryAccountProviderMode
                                ? ` (${req.salaryAccountProviderMode})`
                                : ''}
                            </>
                          ) : req.canApproveCredit ? (
                            <span className="font-sans font-medium text-[#0F84D4] dark:text-[#55BCFB]">
                              Sandbox Test Account will auto-provision on approval
                            </span>
                          ) : (
                            <span className="font-sans font-medium text-amber-700 dark:text-amber-300">
                              No active salary account ({req.salaryAccountStatus})
                            </span>
                          )}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <span
                            className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                              req.kycOverallStatus === 'APPROVED'
                                ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                                : 'bg-amber-50 dark:bg-amber-950/55 text-amber-800 dark:text-amber-200'
                            }`}
                          >
                            KYC {req.kycOverallStatus}
                          </span>
                          {req.salaryAccountProviderMode?.toLowerCase() ===
                            'live' && (
                            <span className="inline-flex rounded-full bg-red-50 dark:bg-red-950/55 px-2 py-0.5 text-[10px] font-semibold text-red-700 dark:text-red-300">
                              Live Mode (Excluded)
                            </span>
                          )}
                          {onInspectCustomer && (
                            <button
                              type="button"
                              onClick={() => onInspectCustomer(req.profileId)}
                              className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#1897EB] hover:text-[#0F84D4] dark:text-[#55BCFB] cursor-pointer"
                            >
                              <Eye className="h-3 w-3" aria-hidden="true" />
                              <span>Inspect</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </td>

                    <td className="py-4 px-4 whitespace-nowrap">
                      <p className="font-mono text-sm font-bold text-slate-900 dark:text-white tabular-nums">
                        {formatNgnFromMinor(req.amountMinor)}
                      </p>
                      <p className="mt-0.5 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                        {req.idempotencyReference}
                      </p>
                    </td>

                    <td className="py-4 px-4 max-w-xs">
                      <p className="text-slate-800 dark:text-slate-200 leading-relaxed break-words">
                        {req.reason}
                      </p>
                      {req.status === 'pending' &&
                        !req.canApproveCredit &&
                        req.creditIneligibilityReason && (
                          <p className="mt-1.5 rounded-lg border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/35 px-2.5 py-1.5 text-[11px] text-amber-900 dark:text-amber-200 leading-relaxed">
                            <span className="font-semibold">
                              Credit blocked:
                            </span>{' '}
                            {req.creditIneligibilityReason}
                          </p>
                        )}
                      {req.status === 'credited' && req.providerTransactionRef && (
                        <div className="mt-1.5 space-y-0.5">
                          <p className="font-mono text-[10px] text-emerald-700 dark:text-emerald-300">
                            Ref: {req.providerTransactionRef}
                          </p>
                          <p className="text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            {req.simulatedLabel}
                          </p>
                        </div>
                      )}
                      {req.status === 'rejected' && req.rejectionReason && (
                        <p className="mt-1.5 text-[11px] text-red-700 dark:text-red-300">
                          Rejection reason: {req.rejectionReason}
                        </p>
                      )}
                      {req.reviewedByName && req.reviewedAt && (
                        <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                          Reviewed by {req.reviewedByName} ·{' '}
                          {formatDateTime(req.reviewedAt)}
                        </p>
                      )}
                    </td>

                    <td className="py-4 px-4 text-slate-600 dark:text-slate-300 whitespace-nowrap">
                      {formatDateTime(req.createdAt)}
                    </td>

                    <td className="py-4 px-4 whitespace-nowrap">
                      <StatusBadge status={req.status} />
                    </td>

                    <td className="py-4 px-6 text-right whitespace-nowrap">
                      {req.status === 'pending' ? (
                        <div className="inline-flex items-center justify-end gap-2">
                          <Button
                            size="sm"
                            disabled={
                              !overview?.sandboxDepositEnabled ||
                              !req.canApproveCredit
                            }
                            title={
                              !req.canApproveCredit
                                ? (req.creditIneligibilityReason ??
                                  'Customer does not meet simulated credit prerequisites')
                                : undefined
                            }
                            onClick={() => setApproveTarget(req)}
                          >
                            Approve
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            className="border-red-200 dark:border-red-900/70 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40"
                            onClick={() => {
                              setRejectionReason('');
                              setRejectTarget(req);
                            }}
                          >
                            Reject
                          </Button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-slate-400 dark:text-slate-500">
                          Finalized
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Surface>

      {/* Approve Confirmation Modal */}
      {approveTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
          onClick={() => !approving && setApproveTarget(null)}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Approve Sandbox Funding Request"
          >
            <ModalWaveHeader
              title="Approve & Credit Sandbox Funding"
              subtitle="Confirm simulated pay-in posting to the customer salary ledger."
              onClose={() => !approving && setApproveTarget(null)}
            />

            <div className="p-6 space-y-4">
              <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/75 dark:bg-amber-950/35 p-3.5 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
                <FlaskConical
                  className="h-4 w-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-300"
                  aria-hidden="true"
                />
                <div className="leading-relaxed">
                  <p className="font-semibold">
                    Simulated Pay-In — Not an actual HePaid payment
                  </p>
                  <p className="mt-0.5">
                    Approving will credit the exact requested amount once using
                    idempotent reference{' '}
                    <span className="font-mono font-semibold">
                      {approveTarget.idempotencyReference}
                    </span>
                    . Split rules will NOT auto-execute.
                    {approveTarget.salaryAccountStatus !== 'active' && (
                      <>
                        {' '}
                        Because this KYC-approved customer does not have an
                        active salary account yet, an internal Sandbox Test
                        Salary Account (Test mode) will be activated
                        automatically before crediting.
                      </>
                    )}
                  </p>
                </div>
              </div>

              <dl className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50/70 dark:bg-[#0B1424] p-4 space-y-2 text-xs">
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">
                    Customer
                  </dt>
                  <dd className="font-semibold text-slate-900 dark:text-white text-right">
                    {approveTarget.customerName}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">
                    Salary Account
                  </dt>
                  <dd className="font-mono text-slate-800 dark:text-slate-200 text-right">
                    {approveTarget.salaryAccountStatus === 'active' &&
                    approveTarget.salaryAccountNumberMasked
                      ? approveTarget.salaryAccountNumberMasked
                      : 'Auto-provision Sandbox Test Account (Test)'}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Amount</dt>
                  <dd className="font-mono text-sm font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">
                    {formatNgnFromMinor(approveTarget.amountMinor)}
                  </dd>
                </div>
                <div className="pt-2 border-t border-slate-200 dark:border-[#22344D]">
                  <dt className="text-slate-500 dark:text-slate-400 mb-1">
                    Customer Reason
                  </dt>
                  <dd className="text-slate-800 dark:text-slate-200 leading-relaxed">
                    {approveTarget.reason}
                  </dd>
                </div>
              </dl>

              <div className="pt-2 flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={approving}
                  onClick={() => setApproveTarget(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  isLoading={approving}
                  loadingLabel="Crediting..."
                  onClick={() => void handleApprove()}
                >
                  Confirm Approve &amp; Credit
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Reject Confirmation Modal */}
      {rejectTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
          onClick={() => !rejecting && setRejectTarget(null)}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Reject Sandbox Funding Request"
          >
            <ModalWaveHeader
              title="Reject Sandbox Funding Request"
              subtitle="Decline this request without posting any credit to the ledger."
              onClose={() => !rejecting && setRejectTarget(null)}
            />

            <form onSubmit={handleReject} className="p-6 space-y-4">
              <div className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50/70 dark:bg-[#0B1424] p-3.5 text-xs space-y-1">
                <p className="font-semibold text-slate-900 dark:text-white">
                  {rejectTarget.customerName} ·{' '}
                  <span className="font-mono">
                    {formatNgnFromMinor(rejectTarget.amountMinor)}
                  </span>
                </p>
                <p className="text-slate-600 dark:text-slate-300">
                  {rejectTarget.reason}
                </p>
              </div>

              <div className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300">
                <ShieldAlert
                  className="h-4 w-4 shrink-0 text-red-500 mt-0.5"
                  aria-hidden="true"
                />
                <span>
                  Rejecting marks this request as permanently declined and never
                  creates any salary inflow or ledger entry.
                </span>
              </div>

              <div>
                <Label htmlFor="admin-reject-reason">
                  Rejection Reason (Optional)
                </Label>
                <textarea
                  id="admin-reject-reason"
                  rows={3}
                  maxLength={300}
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  placeholder="Optional note visible to the customer..."
                  className="mt-1.5 w-full rounded-xl border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-[#2DA9F8] focus:outline-none focus:ring-2 focus:ring-[#2DA9F8]/20"
                />
              </div>

              <div className="pt-2 flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={rejecting}
                  onClick={() => setRejectTarget(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  variant="destructive"
                  isLoading={rejecting}
                  loadingLabel="Rejecting..."
                >
                  Confirm Reject
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
