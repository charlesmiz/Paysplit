import * as React from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Building2,
  Calendar,
  Download,
  Lock,
  Play,
  Plus,
  ShieldCheck,
  Split,
  Wallet,
  X,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type {
  CustomerDashboardSummaryDTO,
  ExecuteSplitInflowCandidateDTO,
  LedgerTransactionDTO,
} from '../../shared/types/domain.ts';
import {
  formatNgnFromMinor,
  formatShortDate,
  getGreetingByHour,
  maskAccountForDisplay,
  WALLET_ACCENT_COLORS,
  WALLET_CATEGORIES,
} from '../../shared/utilities/format.ts';
import { ExecuteSplitModal } from '../finance/ExecuteSplitModal.tsx';
import { SalaryAccountModal } from '../finance/SalaryAccountModal.tsx';
import { TransactionDetailModal } from '../finance/TransactionDetailModal.tsx';
import {
  AlertBanner,
  Button,
  Input,
  Label,
  Select,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

/**
 * Figma-aligned Customer Dashboard (Figma p27 Active State & p45 Pre-Onboarding State)
 * Displays strictly real PostgreSQL-backed balances, confirmed HePaid inflows,
 * wallets, and configured split plans — zero simulated balances or mock records.
 */
export function CustomerDashboardView({
  onNavigate,
}: {
  onNavigate: (path: string) => void;
}) {
  const { authContext } = useAuth();
  const [summary, setSummary] =
    React.useState<CustomerDashboardSummaryDTO | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [activityTab, setActivityTab] = React.useState<
    'all' | 'wallet' | 'beneficiary'
  >('all');
  const [accountModalOpen, setAccountModalOpen] = React.useState(false);
  const [selectedTx, setSelectedTx] =
    React.useState<LedgerTransactionDTO | null>(null);
  const [createWalletOpen, setCreateWalletOpen] = React.useState(false);
  const [exporting, setExporting] = React.useState(false);
  const [executeInflowTarget, setExecuteInflowTarget] =
    React.useState<ExecuteSplitInflowCandidateDTO | null>(null);
  const [inspectExecutionId, setInspectExecutionId] = React.useState<
    string | null
  >(null);

  // Create Wallet form state (Figma p37)
  const [wName, setWName] = React.useState('');
  const [wCategory, setWCategory] = React.useState<string>(WALLET_CATEGORIES[0]);
  const [wTarget, setWTarget] = React.useState('');
  const [wNoTarget, setWNoTarget] = React.useState(false);
  const [wColor, setWColor] = React.useState<string>(WALLET_ACCENT_COLORS[0]);
  const [wSaving, setWSaving] = React.useState(false);
  const [wError, setWError] = React.useState<string | null>(null);

  const loadDashboard = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await financeApi.getDashboardSummary();
      setSummary(res.data);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load dashboard summary.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  if (!authContext) return null;

  const { profile, kyc, salaryAccount, financialEligibility } = authContext;
  const kycApproved = kyc.overallStatus === 'APPROVED';
  const accountActive = salaryAccount.status === 'active';
  const needsOnboardingBanner = !kycApproved || !accountActive;

  const handleExport = async () => {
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

  const handleCreateWallet = async (e: React.FormEvent) => {
    e.preventDefault();
    setWError(null);
    if (!wName.trim()) {
      setWError('Enter a wallet name.');
      return;
    }
    const targetNum =
      !wNoTarget && wTarget.trim() ? Number(wTarget.trim()) : null;
    if (targetNum !== null && (!Number.isFinite(targetNum) || targetNum <= 0)) {
      setWError('Enter a valid target amount greater than zero.');
      return;
    }

    setWSaving(true);
    try {
      await financeApi.createWallet({
        name: wName.trim(),
        category: wCategory,
        targetAmountNgn: targetNum,
        accentColor: wColor,
      });
      setWName('');
      setWTarget('');
      setWNoTarget(false);
      setCreateWalletOpen(false);
      await loadDashboard();
    } catch (err) {
      setWError(
        err instanceof ApiRequestError
          ? err.message
          : 'Could not create wallet.',
      );
    } finally {
      setWSaving(false);
    }
  };

  const filteredTx = (summary?.recentTransactions ?? []).filter((tx) => {
    if (activityTab === 'all') return true;
    if (activityTab === 'beneficiary') {
      return (
        tx.destinationType === 'beneficiary' ||
        tx.destinationType === 'beneficiary_reserve'
      );
    }
    return tx.destinationType === activityTab;
  });

  const unexecutedInflows = (summary?.eligibleConfirmedInflows ?? []).filter(
    (inflow) => inflow.executionStatus !== 'completed',
  );
  const pendingReservations = summary?.pendingBeneficiaryReservations ?? [];

  const maxCashFlowMinor = Math.max(
    1,
    ...(summary?.cashFlowSeries ?? []).map((p) =>
      Math.max(p.confirmedInflowMinor, p.allocatedOutflowMinor),
    ),
  );

  const todayFormatted = new Date().toLocaleDateString('en-NG', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  return (
    <div className="space-y-6">
      {/* Figma p45: Complete Onboarding / Dedicated Account Banner */}
      {needsOnboardingBanner && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-xl border border-amber-200 bg-amber-50/90 px-5 py-4">
          <div className="flex items-start gap-3">
            <ShieldCheck
              className="mt-0.5 h-5 w-5 shrink-0 text-amber-700"
              aria-hidden="true"
            />
            <div>
              <p className="text-sm font-bold text-slate-900">
                {!kycApproved
                  ? 'Complete Onboarding'
                  : 'Provision Dedicated Salary Collection Account'}
              </p>
              <p className="text-xs text-slate-700 mt-0.5">
                {!kycApproved
                  ? 'Verify your Nigerian BVN or NIN and biometric liveness to unlock splitting and get a dedicated salary collection account number.'
                  : 'Your KYC is approved! Provision your dedicated HePaid NGN collection account number to start receiving salary deposits.'}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            className="shrink-0"
            onClick={() =>
              !kycApproved
                ? onNavigate('/onboarding')
                : setAccountModalOpen(true)
            }
          >
            <span>
              {!kycApproved
                ? 'Complete Onboarding'
                : 'Get Dedicated Account'}
            </span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      )}

      {error && (
        <AlertBanner tone="error" title="Dashboard Load Error">
          {error}
        </AlertBanner>
      )}

      {/* Batch 3B: Ready-to-Execute Confirmed Salary Inflows Banner */}
      {!loading && unexecutedInflows.length > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-xl border border-blue-200 bg-blue-50/90 px-5 py-4">
          <div className="flex items-start gap-3">
            <Split
              className="mt-0.5 h-5 w-5 shrink-0 text-blue-700"
              aria-hidden="true"
            />
            <div>
              <p className="text-sm font-bold text-slate-900">
                {unexecutedInflows.length === 1
                  ? `Confirmed Salary Deposit Ready to Allocate (${formatNgnFromMinor(unexecutedInflows[0].netAmountMinor)})`
                  : `${unexecutedInflows.length} Confirmed Salary Deposits Ready to Allocate`}
              </p>
              <p className="text-xs text-slate-700 mt-0.5">
                Review your priority split breakdown and commit internal wallet
                allocations and beneficiary reservations to the ledger.
              </p>
            </div>
          </div>
          <Button
            size="sm"
            className="shrink-0"
            onClick={() => {
              setInspectExecutionId(null);
              setExecuteInflowTarget(unexecutedInflows[0]);
            }}
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Execute Split Allocation</span>
          </Button>
        </div>
      )}

      {/* Figma p27 / p54: Dark Navy Hero Banner */}
      <section className="rounded-2xl bg-[#0B1E3D] px-6 py-7 sm:px-8 text-white">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          <div>
            <p className="text-xs font-medium text-blue-200/80">
              {todayFormatted}
            </p>
            <h1 className="mt-1.5 font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">
              {getGreetingByHour()}, {profile.firstName}!
            </h1>
            <p className="mt-2 text-sm text-blue-100/80 max-w-xl">
              {accountActive
                ? `Your dedicated collection account (${maskAccountForDisplay(salaryAccount.accountNumber)}) is active and ready to receive confirmed NGN salary deposits.`
                : 'Configure your wallets, beneficiaries, and split rules now so your salary routes automatically once verified.'}
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
            <button
              type="button"
              onClick={() => void handleExport()}
              disabled={exporting}
              className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/10 px-4 py-2.5 text-sm font-semibold text-white hover:bg-white/15 transition-colors cursor-pointer"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              <span>{exporting ? 'Exporting...' : 'Export'}</span>
            </button>
            <button
              type="button"
              onClick={() => setCreateWalletOpen(true)}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-500 transition-colors cursor-pointer"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Create Wallet</span>
            </button>
          </div>
        </div>
      </section>

      {/* Figma p27 / p45: 4 KPI Cards */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* KPI 1: Spendable Salary Account Balance */}
        <Surface className="p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-500">
                Spendable Salary Balance
              </p>
              <Building2
                className="h-4 w-4 text-blue-600 shrink-0"
                aria-hidden="true"
              />
            </div>
            {loading ? (
              <Skeleton className="mt-3 h-8 w-36" />
            ) : (
              <>
                <p className="mt-2.5 font-display text-2xl font-bold text-slate-900 tabular-nums">
                  {formatNgnFromMinor(
                    summary?.spendableBalanceMinor ??
                      summary?.confirmedBalanceMinor ??
                      0,
                  )}
                </p>
                <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
                  Total confirmed funds:{' '}
                  <span className="font-mono font-semibold text-slate-700">
                    {formatNgnFromMinor(summary?.totalCustomerFundsMinor ?? 0)}
                  </span>
                </p>
              </>
            )}
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between gap-2 text-xs">
            <span className="font-mono text-slate-500">
              {accountActive
                ? maskAccountForDisplay(salaryAccount.accountNumber)
                : 'Account pending'}
            </span>
            <button
              type="button"
              onClick={() => setAccountModalOpen(true)}
              className="font-semibold text-blue-600 hover:text-blue-700 cursor-pointer whitespace-nowrap"
            >
              View Account Details
            </button>
          </div>
        </Surface>

        {/* KPI 2: Estimated Split Allocation */}
        <Surface className="p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-500">
                Estimated Split Allocation
              </p>
              <Split
                className="h-4 w-4 text-teal-600 shrink-0"
                aria-hidden="true"
              />
            </div>
            {loading ? (
              <Skeleton className="mt-3 h-8 w-36" />
            ) : (
              <>
                <p className="mt-2.5 font-display text-2xl font-bold text-slate-900 tabular-nums">
                  {summary?.plannedAllocationIsEstimate
                    ? formatNgnFromMinor(summary.plannedMonthlyAllocationMinor)
                    : 'Not estimated'}
                </p>
                <p className="mt-1 text-[11px] text-slate-500">
                  {summary?.plannedAllocationIsEstimate
                    ? 'Estimate from expected salary · Not executed'
                    : 'Set expected monthly salary to preview'}
                </p>
              </>
            )}
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-xs">
            <span className="text-slate-500">
              {summary?.activeSplitRulesCount ?? 0} active rule
              {(summary?.activeSplitRulesCount ?? 0) === 1 ? '' : 's'}
            </span>
            <button
              type="button"
              onClick={() => onNavigate('/split-rules')}
              className="font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
            >
              Preview & Manage
            </button>
          </div>
        </Surface>

        {/* KPI 3: Total in Wallets */}
        <Surface className="p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-500">
                Total in Wallets
              </p>
              <Wallet
                className="h-4 w-4 text-indigo-600 shrink-0"
                aria-hidden="true"
              />
            </div>
            {loading ? (
              <Skeleton className="mt-3 h-8 w-36" />
            ) : (
              <p className="mt-2.5 font-display text-2xl font-bold text-slate-900 tabular-nums">
                {formatNgnFromMinor(summary?.totalInWalletsMinor ?? 0)}
              </p>
            )}
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-xs">
            <span className="text-slate-500">
              {summary?.wallets.length ?? 0} active wallet
              {(summary?.wallets.length ?? 0) === 1 ? '' : 's'}
            </span>
            <button
              type="button"
              onClick={() => onNavigate('/destinations')}
              className="font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
            >
              View Wallets
            </button>
          </div>
        </Surface>

        {/* KPI 4: Reserved Beneficiary Commitments / Next Split */}
        <Surface className="p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-500">
                {(summary?.reservedBeneficiaryBalanceMinor ?? 0) > 0
                  ? 'Reserved Beneficiary Commitments'
                  : 'Expected Next Split Run'}
              </p>
              {(summary?.reservedBeneficiaryBalanceMinor ?? 0) > 0 ? (
                <Lock
                  className="h-4 w-4 text-amber-600 shrink-0"
                  aria-hidden="true"
                />
              ) : (
                <Calendar
                  className="h-4 w-4 text-slate-500 shrink-0"
                  aria-hidden="true"
                />
              )}
            </div>
            {loading ? (
              <Skeleton className="mt-3 h-8 w-32" />
            ) : (summary?.reservedBeneficiaryBalanceMinor ?? 0) > 0 ? (
              <>
                <p className="mt-2.5 font-display text-2xl font-bold text-amber-800 tabular-nums">
                  {formatNgnFromMinor(
                    summary?.reservedBeneficiaryBalanceMinor ?? 0,
                  )}
                </p>
                <p className="mt-1 text-[11px] text-amber-700">
                  Reserved · Pending external payout (not transferred)
                </p>
              </>
            ) : (
              <p className="mt-2.5 font-display text-xl font-bold text-slate-900">
                {summary?.expectedNextSplitDate
                  ? formatShortDate(summary.expectedNextSplitDate)
                  : 'Payday not set'}
              </p>
            )}
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-xs">
            <span className="text-slate-500">
              {(summary?.reservedBeneficiaryBalanceMinor ?? 0) > 0
                ? `${pendingReservations.length} pending commitment${pendingReservations.length === 1 ? '' : 's'}`
                : 'Fund Status'}
            </span>
            <span
              className={
                summary?.fundStatus === 'available'
                  ? 'font-semibold text-emerald-700'
                  : summary?.fundStatus === 'awaiting_deposit'
                    ? 'font-semibold text-blue-700'
                    : 'font-semibold text-amber-700'
              }
            >
              {summary?.fundStatus === 'available'
                ? 'Available'
                : summary?.fundStatus === 'awaiting_deposit'
                  ? 'Awaiting Deposit'
                  : 'Unavailable'}
            </span>
          </div>
        </Surface>
      </section>

      {/* Pending Beneficiary Commitments Panel (shown whenever reserved funds exist) */}
      {!loading && pendingReservations.length > 0 && (
        <Surface className="p-5 border-amber-200 bg-amber-50/30">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
            <div>
              <h2 className="font-display text-sm font-bold text-slate-900 flex items-center gap-2">
                <Lock className="h-4 w-4 text-amber-700" aria-hidden="true" />
                <span>Pending Beneficiary Commitments (Reserved)</span>
              </h2>
              <p className="text-xs text-slate-600 mt-0.5">
                These funds are ring-fenced from your spendable balance and
                await external payout release. No external bank transfer has
                been initiated.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('/split-rules')}
              className="text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer shrink-0"
            >
              View Execution History →
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {pendingReservations.slice(0, 6).map((res) => (
              <button
                key={res.reservationId}
                type="button"
                onClick={() => {
                  setExecuteInflowTarget(null);
                  setInspectExecutionId(res.allocationExecutionId);
                }}
                className="rounded-xl border border-amber-200 bg-white p-3.5 text-left hover:border-amber-300 transition-colors cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-slate-900 truncate">
                    {res.beneficiaryName}
                  </p>
                  <span className="font-mono text-xs font-bold text-amber-900 tabular-nums shrink-0">
                    {formatNgnFromMinor(res.amountMinor)}
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-slate-500 truncate">
                  {res.bankName} · {res.accountNumberMasked}
                </p>
                <span className="mt-2 inline-flex rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-900">
                  Reserved · Pending Payout
                </span>
              </button>
            ))}
          </div>
        </Surface>
      )}

      {/* Figma p27 Middle Row: Cash Flow Chart + Salary Partition */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Surface className="lg:col-span-2 p-6">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="font-display text-base font-bold text-slate-900">
                Salary Allocation & Split Cash Flow
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Confirmed salary inflows vs. allocated outflows over the last 6
                months
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('/analytics')}
              className="inline-flex items-center gap-1 text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
            >
              <span>Full Analytics</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          {loading ? (
            <Skeleton className="mt-6 h-48 w-full rounded-xl" />
          ) : (summary?.totalConfirmedInflowsMinor ?? 0) === 0 ? (
            <div className="mt-6 flex h-48 flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
              <p className="text-sm font-semibold text-slate-700">
                No confirmed salary inflows recorded yet
              </p>
              <p className="mt-1 max-w-sm text-xs text-slate-500">
                Monthly cash flow bars appear automatically as soon as HePaid
                confirms a deposit into your dedicated salary collection account.
              </p>
            </div>
          ) : (
            <div className="mt-6 grid grid-cols-6 gap-3 items-end h-48 pt-4">
              {(summary?.cashFlowSeries ?? []).map((pt) => {
                const inflowPct = Math.max(
                  4,
                  Math.round((pt.confirmedInflowMinor / maxCashFlowMinor) * 100),
                );
                const outPct =
                  pt.allocatedOutflowMinor > 0
                    ? Math.max(
                        4,
                        Math.round(
                          (pt.allocatedOutflowMinor / maxCashFlowMinor) * 100,
                        ),
                      )
                    : 0;
                return (
                  <div
                    key={pt.monthKey}
                    className="flex flex-col items-center h-full justify-end gap-2"
                  >
                    <div className="flex items-end gap-1.5 h-36 w-full justify-center">
                      <div
                        className="w-5 rounded-t-md bg-blue-600 transition-all"
                        style={{
                          height:
                            pt.confirmedInflowMinor > 0 ? `${inflowPct}%` : '4px',
                        }}
                        title={`Inflow: ${formatNgnFromMinor(pt.confirmedInflowMinor)}`}
                      />
                      <div
                        className="w-5 rounded-t-md bg-teal-500 transition-all"
                        style={{
                          height: outPct > 0 ? `${outPct}%` : '4px',
                        }}
                        title={`Allocated: ${formatNgnFromMinor(pt.allocatedOutflowMinor)}`}
                      />
                    </div>
                    <span className="text-xs font-medium text-slate-500">
                      {pt.monthLabel}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </Surface>

        {/* Salary Partition Breakdown (Estimated Preview Only) */}
        <Surface className="p-6 flex flex-col justify-between">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900">
              Estimated Salary Partition
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Preview estimate from expected monthly salary — not transferred or
              executed
            </p>

            {loading ? (
              <Skeleton className="mt-6 h-40 w-full rounded-xl" />
            ) : !summary?.plannedAllocationIsEstimate ||
              (summary?.partitionSlices.length ?? 0) === 0 ? (
              <div className="mt-6 rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
                <p className="text-sm font-semibold text-slate-700">
                  No estimated salary baseline configured
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Set your expected monthly salary in Profile & Settings or run
                  a custom simulation on Split Rules to preview your allocation
                  breakdown.
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-4"
                  onClick={() => onNavigate('/split-rules')}
                >
                  Open Split Preview
                </Button>
              </div>
            ) : (
              <div className="mt-6 space-y-4">
                {summary.plannedAllocationOvercommitted && (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
                    Active rules exceed expected salary by{' '}
                    <span className="font-mono font-semibold">
                      {formatNgnFromMinor(
                        summary.plannedAllocationOvercommitmentMinor,
                      )}
                    </span>
                    . Lower-priority rules stop on shortfall.
                  </p>
                )}

                <div className="flex h-3.5 w-full overflow-hidden rounded-full bg-slate-100">
                  {summary.partitionSlices.map((slice) => (
                    <div
                      key={slice.category}
                      style={{
                        width: `${slice.percentage}%`,
                        backgroundColor: slice.color,
                      }}
                      title={`${slice.label}: ${slice.percentage}%`}
                    />
                  ))}
                </div>

                <div className="space-y-3 pt-2">
                  {summary.partitionSlices.map((slice) => (
                    <div
                      key={slice.category}
                      className="flex items-center justify-between text-xs gap-2"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="h-2.5 w-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: slice.color }}
                        />
                        <span className="font-medium text-slate-700 truncate">
                          {slice.label}
                        </span>
                      </div>
                      <div className="text-right font-mono tabular-nums shrink-0">
                        <span className="font-semibold text-slate-900">
                          {formatNgnFromMinor(slice.amountMinor)}
                        </span>
                        <span className="ml-1.5 text-slate-400">
                          ({slice.percentage}%)
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="mt-6 pt-4 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
            <span>Financial Execution</span>
            <span className="font-semibold text-slate-800">
              {financialEligibility.isEligible ? 'Eligible' : 'Awaiting Setup'}
            </span>
          </div>
        </Surface>
      </section>

      {/* Figma p27 Bottom Row: Recent Activity & Splits + Wallets */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Surface className="lg:col-span-2 overflow-hidden">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 px-6 py-4">
            <h2 className="font-display text-base font-bold text-slate-900">
              Recent Activity & Splits
            </h2>
            <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
              {(
                [
                  { id: 'all', label: 'All Transactions' },
                  { id: 'wallet', label: 'Wallets' },
                  { id: 'beneficiary', label: 'Beneficiaries' },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActivityTab(t.id)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
                    activityTab === t.id
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {loading ? (
            <div className="p-6 space-y-3">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : filteredTx.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <p className="text-sm font-semibold text-slate-700">
                No activity yet
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Confirmed salary deposits and split ledger records will appear
                here automatically.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-500">
                    <th className="py-3 px-6">Destination / Reference</th>
                    <th className="py-3 px-4">Category</th>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-6 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredTx.map((tx) => (
                    <tr
                      key={tx.id}
                      onClick={() => setSelectedTx(tx)}
                      className="hover:bg-blue-50/40 transition-colors cursor-pointer"
                    >
                      <td className="py-3.5 px-6">
                        <p className="font-semibold text-slate-900">
                          {tx.destinationLabel}
                        </p>
                        <p className="font-mono text-[11px] text-slate-500">
                          {tx.reference}
                        </p>
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-600">
                        {tx.category}
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-500 whitespace-nowrap">
                        {formatShortDate(tx.occurredAt)}
                      </td>
                      <td className="py-3.5 px-4">
                        {tx.destinationType === 'beneficiary_reserve' ? (
                          <span className="inline-flex rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                            Reserved · Pending Payout
                          </span>
                        ) : (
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
                        )}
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
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Surface>

        {/* Wallets Card List */}
        <Surface className="p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-display text-base font-bold text-slate-900">
                Wallets
              </h2>
              <button
                type="button"
                onClick={() => setCreateWalletOpen(true)}
                className="inline-flex items-center gap-1 text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add Wallet</span>
              </button>
            </div>

            {loading ? (
              <div className="mt-4 space-y-3">
                <Skeleton className="h-16 w-full rounded-xl" />
                <Skeleton className="h-16 w-full rounded-xl" />
              </div>
            ) : (summary?.wallets.length ?? 0) === 0 ? (
              <div className="mt-5 rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
                <p className="text-sm font-semibold text-slate-700">
                  No wallet yet
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Create your first savings or expense wallet to organize
                  incoming salary splits.
                </p>
                <Button
                  size="sm"
                  className="mt-4"
                  onClick={() => setCreateWalletOpen(true)}
                >
                  Create First Wallet
                </Button>
              </div>
            ) : (
              <div className="mt-4 space-y-3">
                {summary?.wallets.slice(0, 4).map((w) => {
                  const pct =
                    w.targetAmountMinor && w.targetAmountMinor > 0
                      ? Math.min(
                          100,
                          Math.round(
                            (w.balanceMinor / w.targetAmountMinor) * 100,
                          ),
                        )
                      : null;
                  return (
                    <button
                      key={w.id}
                      type="button"
                      onClick={() => onNavigate(`/destinations?wallet=${w.id}`)}
                      className="w-full rounded-xl border border-slate-200 p-3.5 text-left hover:border-blue-300 hover:bg-blue-50/20 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="h-2.5 w-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: w.accentColor }}
                          />
                          <span className="text-sm font-semibold text-slate-900 truncate">
                            {w.name}
                          </span>
                        </div>
                        <span className="font-mono text-sm font-bold text-slate-900 tabular-nums">
                          {formatNgnFromMinor(w.balanceMinor)}
                        </span>
                      </div>
                      {pct !== null && w.targetAmountMinor && (
                        <div className="mt-2.5">
                          <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${pct}%`,
                                backgroundColor: w.accentColor,
                              }}
                            />
                          </div>
                          <p className="mt-1 text-[11px] text-slate-500 flex justify-between">
                            <span>{w.category}</span>
                            <span>
                              Target: {formatNgnFromMinor(w.targetAmountMinor)}
                            </span>
                          </p>
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => onNavigate('/destinations')}
            className="mt-5 flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            <span>Manage Destinations</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </Surface>
      </section>

      {/* Modals */}
      <SalaryAccountModal
        open={accountModalOpen}
        onClose={() => setAccountModalOpen(false)}
        onNavigate={onNavigate}
        onUpdated={() => void loadDashboard()}
      />

      <TransactionDetailModal
        transaction={selectedTx}
        onClose={() => setSelectedTx(null)}
      />

      <ExecuteSplitModal
        open={Boolean(executeInflowTarget || inspectExecutionId)}
        inflow={executeInflowTarget}
        inspectExecutionId={inspectExecutionId}
        canExecuteSplits={financialEligibility.isEligible}
        eligibilityBlockers={financialEligibility.blockers}
        onClose={() => {
          setExecuteInflowTarget(null);
          setInspectExecutionId(null);
        }}
        onExecuted={() => {
          void loadDashboard();
        }}
      />

      {/* Figma p37: Create New Wallet Modal */}
      {createWalletOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px]"
          onClick={() => setCreateWalletOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Create New Wallet"
          >
            <div className="flex items-center justify-between">
              <h2 className="font-display text-lg font-bold text-slate-900">
                Create New Wallet
              </h2>
              <button
                type="button"
                onClick={() => setCreateWalletOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleCreateWallet} className="mt-5 space-y-4">
              {wError && <AlertBanner tone="error">{wError}</AlertBanner>}
              <div>
                <Label htmlFor="dash-wallet-name">Wallet Name</Label>
                <Input
                  id="dash-wallet-name"
                  value={wName}
                  onChange={(e) => setWName(e.target.value)}
                  placeholder="e.g. House Rent, Emergency Fund"
                  className="mt-1.5"
                  required
                />
              </div>
              <div>
                <Label htmlFor="dash-wallet-cat">Category</Label>
                <Select
                  id="dash-wallet-cat"
                  value={wCategory}
                  onChange={(e) => setWCategory(e.target.value)}
                  className="mt-1.5"
                >
                  {WALLET_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="dash-wallet-target">
                  Budget Target Amount (₦)
                </Label>
                <Input
                  id="dash-wallet-target"
                  type="number"
                  min="0"
                  step="100"
                  disabled={wNoTarget}
                  value={wTarget}
                  onChange={(e) => setWTarget(e.target.value)}
                  placeholder="500000"
                  className="mt-1.5 font-mono"
                />
                <label className="mt-2 inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={wNoTarget}
                    onChange={(e) => setWNoTarget(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>No Targeted Amount</span>
                </label>
              </div>
              <div>
                <Label>Accent Color</Label>
                <div className="mt-2 flex items-center gap-2.5">
                  {WALLET_ACCENT_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      onClick={() => setWColor(color)}
                      className={`h-7 w-7 rounded-full cursor-pointer transition-transform ${
                        wColor === color
                          ? 'ring-2 ring-offset-2 ring-slate-900 scale-105'
                          : ''
                      }`}
                      style={{ backgroundColor: color }}
                      aria-label={`Select color ${color}`}
                    />
                  ))}
                </div>
              </div>
              <div className="pt-2 flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setCreateWalletOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  isLoading={wSaving}
                  loadingLabel="Creating..."
                >
                  Save Wallet
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
