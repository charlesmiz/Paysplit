import * as React from 'react';
import {
  ChevronRight,
  Eye,
  FlaskConical,
  RefreshCw,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import type {
  AdminTestRunDetailDTO,
  AdminTestRunItemDTO,
  AdminTestRunKind,
  AdminTestRunsOverviewDTO,
  AllocationExecutionResponseDTO,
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

export function AdminTestRunsPanel({
  onNavigateOverview,
  onInspectCustomer,
}: {
  onNavigateOverview: () => void;
  onInspectCustomer: (profileId: string) => void;
}) {
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [overview, setOverview] =
    React.useState<AdminTestRunsOverviewDTO | null>(null);

  // Filters for persisted sandbox history
  const [kindFilter, setKindFilter] = React.useState<'' | AdminTestRunKind>('');
  const [search, setSearch] = React.useState('');

  // Quick Simulated Pay-In Launcher (strictly eligible customers only)
  const [selectedProfileId, setSelectedProfileId] = React.useState('');
  const [amountNgn, setAmountNgn] = React.useState('250000');
  const [reference, setReference] = React.useState(
    () => `SIM-RUN-${Date.now().toString(36).toUpperCase()}`,
  );
  const [payerName, setPayerName] = React.useState(
    'Sandbox Payroll Test Employer',
  );
  const [narration, setNarration] = React.useState(
    'Simulated salary pay-in from Admin Test Runs console',
  );
  const [submitting, setSubmitting] = React.useState(false);
  const [launchNotice, setLaunchNotice] = React.useState<{
    tone: 'success' | 'error';
    title: string;
    message: string;
    autoExecution?: AllocationExecutionResponseDTO | null;
  } | null>(null);

  // Run detail inspection modal
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null);
  const [runDetail, setRunDetail] =
    React.useState<AdminTestRunDetailDTO | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);

  const loadOverview = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authApi.listAdminTestRuns({
        kind: kindFilter || undefined,
        search: search.trim() || undefined,
      });
      setOverview(res.data);
      setSelectedProfileId((prev) => {
        if (
          prev &&
          res.data.eligibleCustomers.some((c) => c.profileId === prev)
        ) {
          return prev;
        }
        return res.data.eligibleCustomers[0]?.profileId ?? '';
      });
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load sandbox test runs.',
      );
    } finally {
      setLoading(false);
    }
  }, [kindFilter, search]);

  React.useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const selectedCustomer = React.useMemo(
    () =>
      overview?.eligibleCustomers.find(
        (c) => c.profileId === selectedProfileId,
      ) ?? null,
    [overview, selectedProfileId],
  );

  const handleTriggerSimulatedPayIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfileId) return;
    setLaunchNotice(null);

    const parsedNgn = Number(amountNgn.trim());
    if (!Number.isFinite(parsedNgn) || parsedNgn <= 0) {
      setLaunchNotice({
        tone: 'error',
        title: 'Invalid Amount',
        message: 'Enter a positive NGN amount greater than zero.',
      });
      return;
    }

    const cleanRef = reference.trim();
    if (cleanRef.length < 4) {
      setLaunchNotice({
        tone: 'error',
        title: 'Invalid Reference',
        message: 'Provide a unique reference of at least 4 characters.',
      });
      return;
    }

    setSubmitting(true);
    try {
      const res = await authApi.createAdminSandboxDeposit({
        profileId: selectedProfileId,
        amountNgn: parsedNgn,
        reference: cleanRef,
        payerName: payerName.trim() || undefined,
        narration: narration.trim() || undefined,
      });

      setLaunchNotice({
        tone: 'success',
        title: res.data.splitAutoExecuted
          ? 'Simulated Pay-In Recorded & Split Rules Executed'
          : 'Simulated Pay-In Recorded (Sandbox Only)',
        message: res.data.splitAutoExecuted
          ? `Credited ${formatNgnFromMinor(res.data.amountMinor)} (${res.data.providerTransactionRef}) and automatically ran active split rules.`
          : `Credited ${formatNgnFromMinor(res.data.amountMinor)} (${res.data.providerTransactionRef}). Customer had no active split rules to run.`,
        autoExecution: res.data.autoExecution ?? null,
      });
      setReference(`SIM-RUN-${Date.now().toString(36).toUpperCase()}`);
      await loadOverview();
    } catch (err) {
      setLaunchNotice({
        tone: 'error',
        title: 'Simulated Pay-In Rejected',
        message:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to execute simulated pay-in.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const inspectRun = async (run: AdminTestRunItemDTO) => {
    setSelectedRunId(run.id);
    setRunDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const res = await authApi.getAdminTestRunDetail(run.id);
      setRunDetail(res.data);
    } catch (err) {
      setDetailError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load test run details.',
      );
    } finally {
      setDetailLoading(false);
    }
  };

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
              Sandbox Test Runs
            </span>
          </nav>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
              Sandbox Test Runs &amp; Activity
            </h1>
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 dark:bg-amber-950/80 border border-amber-300 dark:border-amber-700 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wide text-amber-900 dark:text-amber-200">
              <FlaskConical className="h-3 w-3" aria-hidden="true" />
              Educational Sandbox Only — No Real Money
            </span>
          </div>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            Execute end-to-end simulated salary pay-ins for eligible sandbox
            customers and audit all persisted sandbox test runs separately from
            live customer operations.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void loadOverview()}
          isLoading={loading}
          loadingLabel="Refreshing..."
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </div>

      {error && (
        <AlertBanner tone="error" title="Could not load sandbox test runs">
          {error}
        </AlertBanner>
      )}

      {/* Summary KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Total Sandbox Runs
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-16" />
          ) : (
            <p className="mt-1.5 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {overview?.summary.totalSandboxRuns ?? 0}
            </p>
          )}
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            Persisted sandbox records
          </p>
        </IceCard>
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Simulated Pay-Ins
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-24" />
          ) : (
            <p className="mt-1.5 font-mono text-xl font-bold text-amber-700 dark:text-amber-300 tabular-nums">
              {formatNgnFromMinor(overview?.summary.simulatedPayInsMinor ?? 0)}
            </p>
          )}
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            {overview?.summary.simulatedPayInsCount ?? 0} admin test deposits
          </p>
        </IceCard>
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Sandbox Funding Requests
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-16" />
          ) : (
            <p className="mt-1.5 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {overview?.summary.fundingRequestsCount ?? 0}
            </p>
          )}
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            {overview?.summary.fundingRequestsCreditedCount ?? 0} approved &amp;
            credited
          </p>
        </IceCard>
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Sandbox Payouts
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-16" />
          ) : (
            <p className="mt-1.5 font-mono text-2xl font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">
              {overview?.summary.sandboxPayoutsCount ?? 0}
            </p>
          )}
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            {overview?.summary.sandboxPayoutsSucceededCount ?? 0} settled in
            HePaid sandbox
          </p>
        </IceCard>
      </div>

      {/* Simulated Pay-In Launcher (Eligible Users Only) */}
      <Surface className="p-5 sm:p-6 border-amber-300 dark:border-amber-700/70 bg-amber-50/35 dark:bg-amber-950/20 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
              Run Simulated Salary Pay-In (Eligible Sandbox Customers Only)
            </h2>
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
              Only verified, active customers with approved Nigerian KYC and an
              active non-live salary collection account appear below. Active
              split rules execute automatically in priority order.
            </p>
          </div>
          {overview && !overview.sandboxDepositEnabled && (
            <span className="inline-flex items-center gap-1 rounded-full bg-red-50 dark:bg-red-950/60 px-2.5 py-1 text-[11px] font-semibold text-red-700 dark:text-red-300">
              <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
              Disabled in Production
            </span>
          )}
        </div>

        {!loading && overview && overview.eligibleCustomers.length === 0 ? (
          <AlertBanner
            tone="info"
            title="No eligible customers available for simulated pay-in"
          >
            Customers must verify their email, complete Nigerian KYC approval,
            and provision an active sandbox salary collection account before
            receiving simulated test pay-ins.
          </AlertBanner>
        ) : overview?.sandboxDepositEnabled ? (
          <form
            onSubmit={(e) => void handleTriggerSimulatedPayIn(e)}
            className="space-y-4"
          >
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="md:col-span-2">
                <Label htmlFor="testrun-customer">
                  Eligible Sandbox Customer *
                </Label>
                <select
                  id="testrun-customer"
                  value={selectedProfileId}
                  onChange={(e) => setSelectedProfileId(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-xl border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] px-3 text-xs text-slate-900 dark:text-slate-100"
                  required
                >
                  {(overview?.eligibleCustomers ?? []).map((c) => (
                    <option key={c.profileId} value={c.profileId}>
                      {c.customerName} ({c.customerEmail}) —{' '}
                      {c.salaryAccountNumberMasked} · {c.activeRulesCount}{' '}
                      active rule{c.activeRulesCount === 1 ? '' : 's'}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <Label htmlFor="testrun-amount">Amount (NGN) *</Label>
                <Input
                  id="testrun-amount"
                  type="number"
                  min="1"
                  step="0.01"
                  value={amountNgn}
                  onChange={(e) => setAmountNgn(e.target.value)}
                  className="mt-1.5"
                  required
                />
              </div>

              <div>
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="testrun-ref">Idempotency Ref *</Label>
                  <button
                    type="button"
                    onClick={() =>
                      setReference(
                        `SIM-RUN-${Date.now().toString(36).toUpperCase()}`,
                      )
                    }
                    className="text-[11px] font-semibold text-[#0F84D4] dark:text-[#55BCFB] hover:underline cursor-pointer"
                  >
                    New Ref
                  </button>
                </div>
                <Input
                  id="testrun-ref"
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                  className="mt-1.5 font-mono text-xs"
                  required
                />
              </div>

              <div className="md:col-span-2">
                <Label htmlFor="testrun-payer">Simulated Payer Name</Label>
                <Input
                  id="testrun-payer"
                  value={payerName}
                  onChange={(e) => setPayerName(e.target.value)}
                  className="mt-1.5"
                />
              </div>

              <div className="md:col-span-2">
                <Label htmlFor="testrun-narration">Narration</Label>
                <Input
                  id="testrun-narration"
                  value={narration}
                  onChange={(e) => setNarration(e.target.value)}
                  className="mt-1.5"
                />
              </div>
            </div>

            {selectedCustomer && (
              <div className="rounded-xl border border-amber-200/80 dark:border-amber-800/60 bg-white/85 dark:bg-[#0F1A2B]/85 p-3.5 text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-900 dark:text-white">
                    Active Split Rules Preview for{' '}
                    {selectedCustomer.customerName} (
                    {selectedCustomer.activeRulesCount})
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Account: {selectedCustomer.salaryAccountNumberMasked}
                    {selectedCustomer.salaryAccountBankName
                      ? ` · ${selectedCustomer.salaryAccountBankName}`
                      : ''}
                  </span>
                </div>
                {selectedCustomer.activeRulesPreview.length === 0 ? (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    No active split rules configured. Full deposit will credit
                    to spendable salary balance.
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {selectedCustomer.activeRulesPreview.map((r) => (
                      <span
                        key={r.id}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] px-2.5 py-1 text-[11px]"
                      >
                        <span className="font-mono font-bold text-[#0F84D4] dark:text-[#55BCFB]">
                          #{r.priority}
                        </span>
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          {r.name}
                        </span>
                        <span className="text-slate-500">
                          → {r.destinationName}
                        </span>
                        <span className="font-mono font-semibold text-slate-900 dark:text-white">
                          (
                          {r.allocationMethod === 'percentage'
                            ? `${(r.allocationValue / 100).toFixed(2)}%`
                            : formatNgnFromMinor(r.allocationValue)}
                          )
                        </span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {launchNotice && (
              <AlertBanner tone={launchNotice.tone} title={launchNotice.title}>
                {launchNotice.message}
              </AlertBanner>
            )}

            <div className="flex justify-end">
              <Button
                type="submit"
                size="sm"
                isLoading={submitting}
                loadingLabel="Running Simulated Pay-In..."
              >
                <FlaskConical className="h-4 w-4" aria-hidden="true" />
                <span>Execute Simulated Pay-In</span>
              </Button>
            </div>
          </form>
        ) : null}

        {overview && overview.ineligibleSummary.totalIneligibleCustomers > 0 && (
          <div className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-white/80 dark:bg-[#0F1A2B]/80 p-3.5 text-xs space-y-1.5">
            <p className="font-semibold text-slate-800 dark:text-slate-200">
              Excluded Ineligible Customers (
              {overview.ineligibleSummary.totalIneligibleCustomers})
            </p>
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-600 dark:text-slate-300">
              {overview.ineligibleSummary.reasons.map((r) => (
                <li key={r.code}>
                  · {r.label}: <strong className="font-mono">{r.count}</strong>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Surface>

      {/* Persisted Sandbox Activity History */}
      <Surface className="overflow-hidden">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 px-6 py-4 border-b border-slate-200 dark:border-[#22344D]">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
              Persisted Sandbox Activity History ({overview?.runs.length ?? 0})
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Auditable simulated pay-ins, funding requests, and HePaid sandbox
              payout runs.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-full sm:w-56">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search customer or ref..."
                className="h-8 pl-8 text-xs"
              />
            </div>
            <select
              aria-label="Filter sandbox run type"
              value={kindFilter}
              onChange={(e) =>
                setKindFilter(e.target.value as '' | AdminTestRunKind)
              }
              className="h-8 rounded-xl border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] px-3 text-xs text-slate-800 dark:text-slate-100"
            >
              <option value="">All sandbox types</option>
              <option value="simulated_pay_in">Simulated Pay-Ins</option>
              <option value="funding_request">Funding Requests</option>
              <option value="sandbox_payout">Sandbox Payouts</option>
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/80 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                <th className="py-3 px-5">Type</th>
                <th className="py-3 px-4">Customer</th>
                <th className="py-3 px-4">Reference</th>
                <th className="py-3 px-4">Outcome</th>
                <th className="py-3 px-4 text-right">Amount</th>
                <th className="py-3 px-4 text-right">Timestamp</th>
                <th className="py-3 px-5 text-right">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
              {loading ? (
                Array.from({ length: 4 }).map((_, i) => (
                  <tr key={i}>
                    <td colSpan={7} className="py-3.5 px-5">
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : !overview || overview.runs.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="py-12 px-6 text-center text-sm text-slate-500 dark:text-slate-400"
                  >
                    <FlaskConical
                      className="h-6 w-6 mx-auto mb-2 text-slate-400"
                      aria-hidden="true"
                    />
                    No admin test runs yet.
                  </td>
                </tr>
              ) : (
                overview.runs.map((run) => (
                  <tr
                    key={run.id}
                    className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D]"
                  >
                    <td className="py-3 px-5">
                      <span className="inline-flex rounded-full border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/60 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200">
                        {run.label}
                      </span>
                    </td>
                    <td className="py-3 px-4">
                      <button
                        type="button"
                        onClick={() => onInspectCustomer(run.profileId)}
                        className="text-left hover:text-[#1897EB] dark:hover:text-[#55BCFB] cursor-pointer"
                      >
                        <p className="font-semibold text-slate-900 dark:text-white">
                          {run.customerName}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {run.initiatedByLabel}
                        </p>
                      </button>
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-700 dark:text-slate-200">
                      {run.reference}
                    </td>
                    <td className="py-3 px-4">
                      <p className="capitalize font-semibold text-slate-900 dark:text-white">
                        {run.status.replace(/_/g, ' ')}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 max-w-xs truncate">
                        {run.outcomeSummary}
                      </p>
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-semibold text-slate-900 dark:text-white tabular-nums whitespace-nowrap">
                      {formatNgnFromMinor(run.amountMinor)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatDateTime(run.createdAt)}
                    </td>
                    <td className="py-3 px-5 text-right">
                      <button
                        type="button"
                        onClick={() => void inspectRun(run)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-[#263B59] px-2.5 py-1 font-semibold text-slate-700 dark:text-slate-200 hover:border-[#2DA9F8] hover:text-[#0F84D4] dark:hover:text-[#55BCFB] cursor-pointer"
                      >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Inspect</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Surface>

      {/* Run Detail Inspection Modal */}
      {selectedRunId && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[3px]"
          onClick={() => setSelectedRunId(null)}
        >
          <div
            className="w-full max-w-2xl max-h-[88vh] overflow-y-auto rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Sandbox Test Run Breakdown"
          >
            <ModalWaveHeader
              title="Sandbox Test Run Breakdown"
              subtitle="Persisted execution record and rule-by-rule allocation outcome."
              onClose={() => setSelectedRunId(null)}
            />

            <div className="p-6 space-y-5 text-xs">
              {detailLoading ? (
                <div className="space-y-3">
                  <Skeleton className="h-8 w-1/2" />
                  <Skeleton className="h-24 w-full" />
                </div>
              ) : detailError || !runDetail ? (
                <AlertBanner tone="error" title="Unable to load run detail">
                  {detailError ?? 'Test run record not found.'}
                </AlertBanner>
              ) : (
                <>
                  <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/50 dark:bg-amber-950/30 px-4 py-3 text-amber-900 dark:text-amber-200 font-semibold">
                    {runDetail.simulatedLabel}
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 rounded-xl border border-slate-200 dark:border-[#22344D] p-4">
                    <div>
                      <p className="text-slate-500">Customer</p>
                      <p className="font-semibold text-slate-900 dark:text-white">
                        {runDetail.run.customerName}
                      </p>
                    </div>
                    <div>
                      <p className="text-slate-500">Reference</p>
                      <p className="font-mono text-slate-900 dark:text-white">
                        {runDetail.run.reference}
                      </p>
                    </div>
                    <div>
                      <p className="text-slate-500">Amount</p>
                      <p className="font-mono font-bold text-slate-900 dark:text-white">
                        {formatNgnFromMinor(runDetail.run.amountMinor)}
                      </p>
                    </div>
                    <div>
                      <p className="text-slate-500">Status</p>
                      <p className="capitalize font-semibold text-slate-900 dark:text-white">
                        {runDetail.run.status.replace(/_/g, ' ')}
                      </p>
                    </div>
                    <div>
                      <p className="text-slate-500">Actor</p>
                      <p className="text-slate-800 dark:text-slate-200">
                        {runDetail.run.initiatedByLabel}
                      </p>
                    </div>
                    <div>
                      <p className="text-slate-500">Created</p>
                      <p className="font-mono text-slate-700 dark:text-slate-300">
                        {formatDateTime(runDetail.run.createdAt)}
                      </p>
                    </div>
                  </div>

                  {runDetail.execution && (
                    <div className="rounded-xl border border-slate-200 dark:border-[#22344D] p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="font-semibold text-slate-900 dark:text-white">
                          Split Execution Breakdown (
                          {runDetail.execution.status.replace(/_/g, ' ')})
                        </p>
                        <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-700 dark:text-slate-200">
                          {runDetail.execution.triggerType}
                        </span>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div className="rounded-lg bg-slate-50 dark:bg-[#0B1424] p-2.5">
                          <span className="text-[10px] text-slate-500 block">
                            Wallets Credited
                          </span>
                          <span className="font-mono font-bold text-slate-900 dark:text-white">
                            {formatNgnFromMinor(
                              runDetail.execution.totalWalletAllocatedMinor,
                            )}
                          </span>
                        </div>
                        <div className="rounded-lg bg-slate-50 dark:bg-[#0B1424] p-2.5">
                          <span className="text-[10px] text-slate-500 block">
                            Beneficiary Reserves
                          </span>
                          <span className="font-mono font-bold text-amber-800 dark:text-amber-300">
                            {formatNgnFromMinor(
                              runDetail.execution.totalBeneficiaryReservedMinor,
                            )}
                          </span>
                        </div>
                        <div className="rounded-lg bg-slate-50 dark:bg-[#0B1424] p-2.5">
                          <span className="text-[10px] text-slate-500 block">
                            Spendable Remainder
                          </span>
                          <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300">
                            {formatNgnFromMinor(
                              runDetail.execution.spendableRemainderMinor,
                            )}
                          </span>
                        </div>
                        <div className="rounded-lg bg-slate-50 dark:bg-[#0B1424] p-2.5">
                          <span className="text-[10px] text-slate-500 block">
                            Rules Allocated / Skipped
                          </span>
                          <span className="font-mono font-bold text-slate-900 dark:text-white">
                            {runDetail.execution.allocatedRulesCount} /{' '}
                            {runDetail.execution.skippedRulesCount}
                          </span>
                        </div>
                      </div>

                      {runDetail.execution.evaluations.length > 0 && (
                        <div className="divide-y divide-slate-100 dark:divide-[#1E304A] border-t border-slate-100 dark:border-[#1E304A] pt-2">
                          {runDetail.execution.evaluations.map((ev) => (
                            <div
                              key={ev.ruleId}
                              className="flex items-center justify-between gap-2 py-1.5"
                            >
                              <span className="text-slate-700 dark:text-slate-300">
                                #{ev.priority} · {ev.ruleName} →{' '}
                                {ev.destinationName}
                              </span>
                              <span className="font-mono font-semibold text-slate-900 dark:text-white">
                                {ev.outcome === 'allocated'
                                  ? formatNgnFromMinor(ev.allocatedAmountMinor)
                                  : `Skipped (${ev.skipReason ?? 'N/A'})`}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {runDetail.fundingRequest && (
                    <div className="rounded-xl border border-slate-200 dark:border-[#22344D] p-4 space-y-1.5">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        Funding Request Details
                      </p>
                      <p className="text-slate-700 dark:text-slate-300">
                        Reason: {runDetail.fundingRequest.reason}
                      </p>
                      {runDetail.fundingRequest.rejectionReason && (
                        <p className="text-red-600 dark:text-red-400">
                          Rejection Reason:{' '}
                          {runDetail.fundingRequest.rejectionReason}
                        </p>
                      )}
                    </div>
                  )}

                  {runDetail.payout && (
                    <div className="rounded-xl border border-slate-200 dark:border-[#22344D] p-4 space-y-1.5">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        Sandbox Payout Record
                      </p>
                      <p className="text-slate-700 dark:text-slate-300">
                        Recipient: {runDetail.payout.verifiedAccountName} ·{' '}
                        {runDetail.payout.verifiedBankName} (
                        {runDetail.payout.verifiedAccountNumberMasked})
                      </p>
                      {runDetail.payout.failureReason && (
                        <p className="text-red-600 dark:text-red-400">
                          Failure: {runDetail.payout.failureReason}
                        </p>
                      )}
                    </div>
                  )}

                  <div className="flex justify-end pt-3 border-t border-slate-100 dark:border-[#1E304A]">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setSelectedRunId(null)}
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
