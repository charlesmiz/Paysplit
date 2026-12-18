import * as React from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Bell,
  Building2,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Download,
  Eye,
  EyeOff,
  FlaskConical,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Split,
  Wallet,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import {
  ApiRequestError,
  financeApi,
  salaryAccountApi,
  sandboxFundingApi,
} from '../../lib/api-client.ts';
import type {
  CustomerDashboardSummaryDTO,
  CustomerSandboxFundingRequestsResponseDTO,
  ExecuteSplitInflowCandidateDTO,
  LedgerTransactionDTO,
  SalaryProfileDTO,
} from '../../shared/types/domain.ts';
import {
  formatDateTime,
  formatNgnFromMinor,
  formatShortDate,
  getGreetingByHour,
  maskAccountForDisplay,
  WALLET_ACCENT_COLORS,
  WALLET_CATEGORIES,
} from '../../shared/utilities/format.ts';
import { ExecuteSplitModal } from '../finance/ExecuteSplitModal.tsx';
import { SalaryAccountModal } from '../finance/SalaryAccountModal.tsx';
import { SandboxFundingRequestModal } from '../finance/SandboxFundingRequestModal.tsx';
import { TransactionDetailModal } from '../finance/TransactionDetailModal.tsx';
import { OnboardingProgressModal } from '../onboarding/OnboardingProgressModal.tsx';
import { SalarySetupModal } from '../onboarding/SalarySetupModal.tsx';
import {
  AlertBanner,
  Button,
  IceCard,
  Input,
  Label,
  ModalWaveHeader,
  Select,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';
import {
  CashFlowBarChart,
  getWalletPastelTheme,
  SalaryPartitionDonut,
} from '../ui/walletTheme.tsx';

interface HeroNotice {
  id: string;
  eyebrow: string;
  title: string;
  detail: string;
  ctaLabel: string;
  onAction: () => void;
}

export function getCustomerSandboxFundingVisibility(input: {
  loading: boolean;
  sandboxFunding: CustomerSandboxFundingRequestsResponseDTO | null;
  sandboxFundingError: string | null;
}): {
  hasHistory: boolean;
  showHeroButton: boolean;
  showSection: boolean;
  showRequestAction: boolean;
  showRequestIneligibility: boolean;
  showCreditPrerequisiteNotice: boolean;
} {
  const sf = input.sandboxFunding;
  const hasHistory = (sf?.requests.length ?? 0) > 0;
  const showHeroButton =
    !input.loading &&
    Boolean(sf?.sandboxFundingEnabled) &&
    Boolean(sf?.eligibleToRequest);
  const showSection =
    !input.loading &&
    (Boolean(input.sandboxFundingError) ||
      Boolean(sf?.sandboxFundingEnabled) ||
      Boolean(sf?.migrationRequired) ||
      hasHistory);
  const showRequestAction = Boolean(
    sf?.sandboxFundingEnabled && sf?.eligibleToRequest,
  );
  const showRequestIneligibility = Boolean(
    sf && !sf.eligibleToRequest && sf.ineligibilityReason,
  );
  const showCreditPrerequisiteNotice = Boolean(
    sf &&
      sf.sandboxFundingEnabled &&
      !sf.canReceiveSimulatedCredit &&
      sf.creditIneligibilityReason,
  );

  return {
    hasHistory,
    showHeroButton,
    showSection,
    showRequestAction,
    showRequestIneligibility,
    showCreditPrerequisiteNotice,
  };
}

/**
 * Figma-aligned Customer Dashboard (Figma P27 Active State, P45 Pre-Onboarding State, P47 Progress Modal)
 * Displays strictly real PostgreSQL-backed balances, confirmed HePaid inflows,
 * wallets, and configured split plans — zero simulated balances or mock notifications.
 */
export function CustomerDashboardView({
  onNavigate,
}: {
  onNavigate: (path: string) => void;
}) {
  const { authContext, refreshSession } = useAuth();
  const [summary, setSummary] =
    React.useState<CustomerDashboardSummaryDTO | null>(null);
  const [salaryProfile, setSalaryProfile] =
    React.useState<SalaryProfileDTO | null>(null);
  const [sandboxFunding, setSandboxFunding] =
    React.useState<CustomerSandboxFundingRequestsResponseDTO | null>(null);
  const [sandboxFundingError, setSandboxFundingError] = React.useState<
    string | null
  >(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  // Activity filter + search
  const [activityTab, setActivityTab] = React.useState<
    'all' | 'wallet' | 'beneficiary'
  >('all');
  const [activitySearch, setActivitySearch] = React.useState('');

  // Balance privacy toggle (Figma P27 KPI 1 eye icon)
  const [hideBalances, setHideBalances] = React.useState(false);

  // Hero notification carousel index
  const [noticeIdx, setNoticeIdx] = React.useState(0);

  // Modals
  const [accountModalOpen, setAccountModalOpen] = React.useState(false);
  const [progressModalOpen, setProgressModalOpen] = React.useState(false);
  const [salaryModalOpen, setSalaryModalOpen] = React.useState(false);
  const [sandboxFundingModalOpen, setSandboxFundingModalOpen] =
    React.useState(false);
  const [sandboxUtilityOpen, setSandboxUtilityOpen] = React.useState(false);
  const [selectedTx, setSelectedTx] =
    React.useState<LedgerTransactionDTO | null>(null);
  const [createWalletOpen, setCreateWalletOpen] = React.useState(false);
  const [exporting, setExporting] = React.useState(false);
  const [checkingDeposits, setCheckingDeposits] = React.useState(false);
  const [depositNotice, setDepositNotice] = React.useState<{
    tone: 'success' | 'info' | 'warning' | 'error';
    title: string;
    message: string;
  } | null>(null);
  const [executeInflowTarget, setExecuteInflowTarget] =
    React.useState<ExecuteSplitInflowCandidateDTO | null>(null);
  const [inspectExecutionId, setInspectExecutionId] = React.useState<
    string | null
  >(null);

  // Create Wallet form state (Figma P37)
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
    setSandboxFundingError(null);
    try {
      const [sumRes, spRes, sfOutcome] = await Promise.all([
        financeApi.getDashboardSummary(),
        financeApi.getSalaryProfile().catch(() => null),
        sandboxFundingApi
          .listCustomerRequests()
          .then((res) => ({
            data: res.data,
            error: null as string | null,
          }))
          .catch((err) => ({
            data: null,
            error:
              err instanceof ApiRequestError
                ? err.message
                : 'Unable to load sandbox funding status and request history.',
          })),
      ]);
      setSummary(sumRes.data);
      if (spRes) setSalaryProfile(spRes.data);
      setSandboxFunding(sfOutcome.data);
      setSandboxFundingError(sfOutcome.error);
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

  React.useEffect(() => {
    if (
      authContext &&
      sandboxFunding?.actorRole &&
      sandboxFunding.actorRole !== authContext.role
    ) {
      void refreshSession();
    }
  }, [authContext, sandboxFunding?.actorRole, refreshSession]);

  if (!authContext) return null;

  const { profile, kyc, salaryAccount, financialEligibility } = authContext;
  const kycApproved = kyc.overallStatus === 'APPROVED';
  const accountActive = salaryAccount.status === 'active';
  const sandboxFundingVisibility = getCustomerSandboxFundingVisibility({
    loading,
    sandboxFunding,
    sandboxFundingError,
  });
  const setupChecklistIncomplete =
    !loading &&
    summary !== null &&
    (!summary.expectedMonthlySalaryMinor ||
      summary.wallets.length === 0 ||
      summary.activeSplitRulesCount === 0);
  const needsOnboardingBanner =
    !kycApproved || !accountActive || setupChecklistIncomplete;

  const unexecutedInflows = (summary?.eligibleConfirmedInflows ?? []).filter(
    (inflow) =>
      inflow.executionStatus !== 'completed' &&
      inflow.executionStatus !== 'partially_completed',
  );
  const pendingReservations = summary?.pendingBeneficiaryReservations ?? [];

  // Build real, live-data-driven carousel notices (zero mock or fabricated messages)
  const heroNotices: HeroNotice[] = [];
  if (unexecutedInflows.length > 0) {
    heroNotices.push({
      id: 'ready-inflow',
      eyebrow: 'Confirmed Inflow Ready',
      title: `${formatNgnFromMinor(unexecutedInflows[0].netAmountMinor)} ready to split`,
      detail:
        'Execute your priority rules to allocate into wallets and reserve beneficiary commitments.',
      ctaLabel: 'Execute Split',
      onAction: () => {
        setInspectExecutionId(null);
        setExecuteInflowTarget(unexecutedInflows[0]);
      },
    });
  }
  if (!kycApproved) {
    heroNotices.push({
      id: 'kyc-pending',
      eyebrow: 'Identity Verification',
      title: 'Complete Nigerian KYC & Liveness',
      detail:
        'Verify your BVN or NIN to unlock your dedicated HePaid NGN salary collection account.',
      ctaLabel: 'Open Onboarding',
      onAction: () => onNavigate('/onboarding'),
    });
  } else if (!accountActive) {
    heroNotices.push({
      id: 'provision-account',
      eyebrow: 'KYC Approved',
      title: 'Provision Dedicated Salary Account',
      detail:
        'Activate your unique HePaid collection NUBAN so employers can deposit directly into PaySplit.',
      ctaLabel: 'Get Account',
      onAction: () => setAccountModalOpen(true),
    });
  }
  if (pendingReservations.length > 0) {
    heroNotices.push({
      id: 'pending-reservations',
      eyebrow: 'Ring-Fenced Commitments',
      title: `${pendingReservations.length} pending beneficiary payout${pendingReservations.length === 1 ? '' : 's'}`,
      detail: `${formatNgnFromMinor(summary?.reservedBeneficiaryBalanceMinor ?? 0)} safely reserved awaiting payout settlement.`,
      ctaLabel: 'View Rules',
      onAction: () => onNavigate('/split-rules'),
    });
  }
  if (heroNotices.length === 0) {
    heroNotices.push({
      id: 'account-active',
      eyebrow: 'Salary Collection Active',
      title: accountActive
        ? `Account ${maskAccountForDisplay(salaryAccount.accountNumber)} active`
        : 'Configure Your Split Plan',
      detail: summary?.expectedNextSplitDate
        ? `Expected next payday: ${formatShortDate(summary.expectedNextSplitDate)} · ${summary.activeSplitRulesCount} active rule${summary.activeSplitRulesCount === 1 ? '' : 's'}.`
        : 'Set your expected monthly salary and payday to preview your split partition.',
      ctaLabel: summary?.expectedMonthlySalaryMinor
        ? 'Manage Rules'
        : 'Set Salary Baseline',
      onAction: () =>
        summary?.expectedMonthlySalaryMinor
          ? onNavigate('/split-rules')
          : setSalaryModalOpen(true),
    });
  }

  const activeNotice = heroNotices[noticeIdx % heroNotices.length];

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

  const handleCheckDeposits = async () => {
    setCheckingDeposits(true);
    setDepositNotice(null);
    try {
      const res = await salaryAccountApi.reconcile();
      const { reconciliation } = res.data;
      if (reconciliation.skippedDueToOverlap) {
        setDepositNotice({
          tone: 'info',
          title: 'Deposit Check Already In Progress',
          message:
            'A reconciliation run is already active for your salary account. Please try again in a moment.',
        });
      } else if (reconciliation.newlyCreditedCount > 0) {
        setDepositNotice({
          tone: 'success',
          title: `${reconciliation.newlyCreditedCount} New Salary Deposit${reconciliation.newlyCreditedCount === 1 ? '' : 's'} Credited`,
          message: `Confirmed ${formatNgnFromMinor(reconciliation.newlyCreditedNetMinor)} in your PaySplit ledger.`,
        });
        await loadDashboard();
      } else if (reconciliation.anomalyCount > 0) {
        setDepositNotice({
          tone: 'warning',
          title: 'No New Eligible Deposits Found',
          message: `Checked ${reconciliation.transactionsScanned} transaction${reconciliation.transactionsScanned === 1 ? '' : 's'} (${reconciliation.anomalyCount} flagged for review).`,
        });
      } else {
        setDepositNotice({
          tone: 'info',
          title: 'No New Deposits Found',
          message:
            reconciliation.pendingSkippedCount > 0
              ? `No newly confirmed deposits yet (${reconciliation.pendingSkippedCount} pending settlement at provider).`
              : `Your ledger is up to date (${reconciliation.transactionsScanned} provider transaction${reconciliation.transactionsScanned === 1 ? '' : 's'} checked).`,
        });
      }
    } catch (err) {
      setDepositNotice({
        tone: 'error',
        title: 'Deposit Check Failed',
        message:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to check for new salary deposits right now.',
      });
    } finally {
      setCheckingDeposits(false);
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
    const matchesTab =
      activityTab === 'all'
        ? true
        : activityTab === 'beneficiary'
          ? tx.destinationType === 'beneficiary' ||
            tx.destinationType === 'beneficiary_reserve'
          : tx.destinationType === activityTab;
    if (!matchesTab) return false;
    if (!activitySearch.trim()) return true;
    const q = activitySearch.trim().toLowerCase();
    return (
      tx.destinationLabel.toLowerCase().includes(q) ||
      tx.reference.toLowerCase().includes(q) ||
      tx.category.toLowerCase().includes(q)
    );
  });

  const todayFormatted = new Date().toLocaleDateString('en-NG', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  const maskMoney = (minor: number) =>
    hideBalances ? '₦••••••••' : formatNgnFromMinor(minor);

  return (
    <div className="space-y-6">
      {/* Figma P45: Ice-Blue Complete Onboarding Banner -> opens P47 Progress Modal */}
      {needsOnboardingBanner && (
        <div className="paysplit-ice-card flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-2xl px-5 py-4">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white/90 dark:bg-[#0F1A2B]/90 text-[#1897EB] dark:text-[#55BCFB] border border-[#CBE4FF] dark:border-[#1E446E]">
              <ShieldCheck className="h-5 w-5" aria-hidden="true" />
            </span>
            <div>
              <p className="text-sm font-bold text-slate-900 dark:text-white">
                {!kycApproved
                  ? 'Complete Onboarding'
                  : !accountActive
                    ? 'Provision Dedicated Salary Collection Account'
                    : 'Finish Your Split Setup Checklist'}
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5 leading-relaxed">
                {!kycApproved
                  ? 'Verify your Nigerian BVN or NIN and biometric liveness to unlock splitting and get a dedicated HePaid salary collection account.'
                  : !accountActive
                    ? 'Your KYC is approved! Provision your dedicated HePaid NGN collection account number to start receiving salary deposits.'
                    : 'Configure your expected salary baseline, wallets, and active split rules in the 4-step checklist.'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setProgressModalOpen(true)}
            >
              View Progress
            </Button>
            <Button
              size="sm"
              onClick={() =>
                !kycApproved
                  ? onNavigate('/onboarding')
                  : !accountActive
                    ? setAccountModalOpen(true)
                    : onNavigate('/setup')
              }
            >
              <span>
                {!kycApproved
                  ? 'Complete Onboarding'
                  : !accountActive
                    ? 'Get Dedicated Account'
                    : 'Open Setup Checklist'}
              </span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
      )}

      {error && (
        <AlertBanner tone="error" title="Dashboard Load Error">
          {error}
        </AlertBanner>
      )}

      {depositNotice && (
        <AlertBanner tone={depositNotice.tone} title={depositNotice.title}>
          {depositNotice.message}
        </AlertBanner>
      )}

      {/* Batch 3B: Ready-to-Execute Confirmed Salary Inflows Banner */}
      {!loading && unexecutedInflows.length > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-2xl border border-[#CBE4FF] dark:border-[#1E446E] bg-[#EDF6FF] dark:bg-[#10243C] px-5 py-4">
          <div className="flex items-start gap-3">
            <Split
              className="mt-0.5 h-5 w-5 shrink-0 text-[#0F84D4] dark:text-[#55BCFB]"
              aria-hidden="true"
            />
            <div>
              <p className="text-sm font-bold text-slate-900 dark:text-white">
                {unexecutedInflows.length === 1
                  ? `Confirmed Salary Deposit Ready to Allocate (${formatNgnFromMinor(unexecutedInflows[0].netAmountMinor)})`
                  : `${unexecutedInflows.length} Confirmed Salary Deposits Ready to Allocate`}
              </p>
              <p className="text-xs text-slate-700 dark:text-slate-300 mt-0.5">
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

      {/* Figma P27 / P54: Dark Navy Hero Banner + Floating Glass Notification Carousel */}
      <section className="paysplit-navy-hero rounded-2xl px-6 py-6 sm:px-8 sm:py-7 text-white">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
          <div className="lg:col-span-7 space-y-4">
            <div>
              <p className="text-xs font-medium text-sky-200/85">
                {todayFormatted}
              </p>
              <h1 className="mt-1.5 font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">
                {getGreetingByHour()}, {profile.firstName}!
              </h1>
              <p className="mt-2 text-sm text-sky-100/80 max-w-xl leading-relaxed">
                {accountActive
                  ? `Your dedicated collection account (${maskAccountForDisplay(salaryAccount.accountNumber)}) is active and ready to receive confirmed NGN salary deposits.`
                  : 'Configure your wallets, beneficiaries, and split rules now so your salary routes automatically once verified.'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setCreateWalletOpen(true)}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#2DA9F8] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#1897EB] transition-colors cursor-pointer"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>Create Wallet</span>
              </button>
              <button
                type="button"
                onClick={() => setSalaryModalOpen(true)}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/10 px-4 py-2.5 text-sm font-semibold text-white hover:bg-white/15 transition-colors cursor-pointer"
              >
                <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
                <span>Salary Baseline</span>
              </button>
              <button
                type="button"
                onClick={() => void handleExport()}
                disabled={exporting}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/5 px-4 py-2.5 text-sm font-semibold text-white hover:bg-white/15 transition-colors cursor-pointer"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
                <span>{exporting ? 'Exporting...' : 'Export'}</span>
              </button>
            </div>
          </div>

          {/* Floating Glass Notification Carousel Card (Figma P27) */}
          <div className="lg:col-span-5">
            <div className="rounded-2xl border border-white/15 bg-white/10 p-4 backdrop-blur-md">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-sky-200">
                  <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{activeNotice.eyebrow}</span>
                </span>
                {heroNotices.length > 1 && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        setNoticeIdx(
                          (prev) =>
                            (prev - 1 + heroNotices.length) %
                            heroNotices.length,
                        )
                      }
                      aria-label="Previous update"
                      className="flex h-6 w-6 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 cursor-pointer"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setNoticeIdx((prev) => (prev + 1) % heroNotices.length)
                      }
                      aria-label="Next update"
                      className="flex h-6 w-6 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 cursor-pointer"
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>

              <p className="mt-2 font-display text-base font-bold text-white">
                {activeNotice.title}
              </p>
              <p className="mt-1 text-xs text-sky-100/80 leading-relaxed">
                {activeNotice.detail}
              </p>

              <div className="mt-3.5 flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={activeNotice.onAction}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#7AD0FF] hover:text-white transition-colors cursor-pointer"
                >
                  <span>{activeNotice.ctaLabel}</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>

                {heroNotices.length > 1 && (
                  <div className="flex items-center gap-1.5">
                    {heroNotices.map((n, idx) => (
                      <button
                        key={n.id}
                        type="button"
                        onClick={() => setNoticeIdx(idx)}
                        aria-label={`View update ${idx + 1}`}
                        className={`h-1.5 rounded-full transition-all cursor-pointer ${
                          idx === noticeIdx % heroNotices.length
                            ? 'w-4 bg-[#2DA9F8]'
                            : 'w-1.5 bg-white/35'
                        }`}
                      />
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Figma P27 / P45: 4 KPI Cards (KPI 1 crisp white with eye toggle, KPIs 2-4 IceCard) */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* KPI 1: Spendable Salary Account Balance */}
        <Surface className="p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                Spendable Salary Balance
              </p>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setHideBalances((prev) => !prev)}
                  aria-label={hideBalances ? 'Show balances' : 'Hide balances'}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-[#192B47] hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                >
                  {hideBalances ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </button>
                <Building2
                  className="h-4 w-4 text-[#1897EB] dark:text-[#55BCFB] shrink-0"
                  aria-hidden="true"
                />
              </div>
            </div>
            {loading ? (
              <Skeleton className="mt-3 h-8 w-36" />
            ) : (
              <>
                <p className="mt-2.5 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {maskMoney(
                    summary?.spendableBalanceMinor ??
                      summary?.confirmedBalanceMinor ??
                      0,
                  )}
                </p>
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                  Total confirmed funds:{' '}
                  <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                    {maskMoney(summary?.totalCustomerFundsMinor ?? 0)}
                  </span>
                </p>
              </>
            )}
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 dark:border-[#1E304A] flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-mono text-slate-500 dark:text-slate-400">
              {accountActive
                ? maskAccountForDisplay(salaryAccount.accountNumber)
                : 'Account pending'}
            </span>
            <div className="flex items-center gap-3">
              {accountActive &&
                salaryAccount.providerName !== 'sandbox_internal' && (
                  <button
                    type="button"
                    disabled={checkingDeposits}
                    onClick={() => void handleCheckDeposits()}
                    className="inline-flex items-center gap-1 font-semibold text-emerald-700 hover:text-emerald-800 dark:text-emerald-400 dark:hover:text-emerald-300 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${checkingDeposits ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>
                      {checkingDeposits ? 'Checking...' : 'Check for Deposits'}
                    </span>
                  </button>
                )}
              <button
                type="button"
                onClick={() => setAccountModalOpen(true)}
                className="font-semibold text-[#1897EB] hover:text-[#0F84D4] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer whitespace-nowrap"
              >
                View Account Details
              </button>
            </div>
          </div>
        </Surface>

        {/* KPI 2: Estimated Split Allocation (IceCard) */}
        <IceCard className="flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                Estimated Split Allocation
              </p>
              <Split
                className="h-4 w-4 text-[#0F84D4] dark:text-[#55BCFB] shrink-0"
                aria-hidden="true"
              />
            </div>
            {loading ? (
              <Skeleton className="mt-3 h-8 w-36" />
            ) : (
              <>
                <p className="mt-2.5 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {summary?.plannedAllocationIsEstimate
                    ? maskMoney(summary.plannedMonthlyAllocationMinor)
                    : 'Not estimated'}
                </p>
                <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-300">
                  {summary?.plannedAllocationIsEstimate
                    ? 'Estimate from expected salary · Not executed'
                    : 'Set expected monthly salary to preview'}
                </p>
              </>
            )}
          </div>
          <div className="mt-4 pt-3 border-t border-[#CBE4FF]/70 dark:border-[#1E446E] flex items-center justify-between text-xs">
            <span className="text-slate-600 dark:text-slate-300">
              {summary?.activeSplitRulesCount ?? 0} active rule
              {(summary?.activeSplitRulesCount ?? 0) === 1 ? '' : 's'}
            </span>
            <button
              type="button"
              onClick={() => onNavigate('/split-rules')}
              className="font-semibold text-[#0F84D4] hover:text-[#0B6EB4] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
            >
              Preview &amp; Manage
            </button>
          </div>
        </IceCard>

        {/* KPI 3: Total in Wallets (IceCard) */}
        <IceCard className="flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                Total in Wallets
              </p>
              <Wallet
                className="h-4 w-4 text-[#0F84D4] dark:text-[#55BCFB] shrink-0"
                aria-hidden="true"
              />
            </div>
            {loading ? (
              <Skeleton className="mt-3 h-8 w-36" />
            ) : (
              <p className="mt-2.5 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                {maskMoney(summary?.totalInWalletsMinor ?? 0)}
              </p>
            )}
          </div>
          <div className="mt-4 pt-3 border-t border-[#CBE4FF]/70 dark:border-[#1E446E] flex items-center justify-between text-xs">
            <span className="text-slate-600 dark:text-slate-300">
              {summary?.wallets.length ?? 0} active wallet
              {(summary?.wallets.length ?? 0) === 1 ? '' : 's'}
            </span>
            <button
              type="button"
              onClick={() => onNavigate('/destinations')}
              className="font-semibold text-[#0F84D4] hover:text-[#0B6EB4] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
            >
              View Wallets
            </button>
          </div>
        </IceCard>

        {/* KPI 4: Reserved Beneficiary Commitments / Next Split (IceCard) */}
        <IceCard className="flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                {(summary?.reservedBeneficiaryBalanceMinor ?? 0) > 0
                  ? 'Reserved Commitments'
                  : 'Expected Next Split Run'}
              </p>
              {(summary?.reservedBeneficiaryBalanceMinor ?? 0) > 0 ? (
                <Lock
                  className="h-4 w-4 text-amber-700 dark:text-amber-300 shrink-0"
                  aria-hidden="true"
                />
              ) : (
                <Calendar
                  className="h-4 w-4 text-[#0F84D4] dark:text-[#55BCFB] shrink-0"
                  aria-hidden="true"
                />
              )}
            </div>
            {loading ? (
              <Skeleton className="mt-3 h-8 w-32" />
            ) : (summary?.reservedBeneficiaryBalanceMinor ?? 0) > 0 ? (
              <>
                <p className="mt-2.5 font-display text-2xl font-bold text-amber-900 dark:text-amber-200 tabular-nums">
                  {maskMoney(summary?.reservedBeneficiaryBalanceMinor ?? 0)}
                </p>
                <p className="mt-1 text-[11px] text-amber-800 dark:text-amber-300">
                  Reserved · Pending external payout
                </p>
              </>
            ) : (
              <p className="mt-2.5 font-display text-xl font-bold text-slate-900 dark:text-white">
                {summary?.expectedNextSplitDate
                  ? formatShortDate(summary.expectedNextSplitDate)
                  : 'Payday not set'}
              </p>
            )}
          </div>
          <div className="mt-4 pt-3 border-t border-[#CBE4FF]/70 dark:border-[#1E446E] flex items-center justify-between text-xs">
            <span className="text-slate-600 dark:text-slate-300">
              {(summary?.reservedBeneficiaryBalanceMinor ?? 0) > 0
                ? `${pendingReservations.length} pending commitment${pendingReservations.length === 1 ? '' : 's'}`
                : 'Fund Status'}
            </span>
            <span
              className={
                summary?.fundStatus === 'available'
                  ? 'font-semibold text-emerald-700 dark:text-emerald-400'
                  : summary?.fundStatus === 'awaiting_deposit'
                    ? 'font-semibold text-[#0F84D4] dark:text-[#55BCFB]'
                    : 'font-semibold text-amber-700 dark:text-amber-300'
              }
            >
              {summary?.fundStatus === 'available'
                ? 'Available'
                : summary?.fundStatus === 'awaiting_deposit'
                  ? 'Awaiting Deposit'
                  : 'Unavailable'}
            </span>
          </div>
        </IceCard>
      </section>

      {/* Pending Beneficiary Commitments Panel (shown whenever reserved funds exist) */}
      {!loading && pendingReservations.length > 0 && (
        <Surface className="p-5 border-amber-200 dark:border-amber-800/70 bg-amber-50/35 dark:bg-amber-950/30">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
            <div>
              <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Lock className="h-4 w-4 text-amber-700 dark:text-amber-300" aria-hidden="true" />
                <span>Pending Beneficiary Commitments (Reserved)</span>
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                These funds are ring-fenced from your spendable balance and
                await external payout release.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('/split-rules')}
              className="text-xs font-semibold text-[#1897EB] hover:text-[#0F84D4] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer shrink-0"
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
                className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-white dark:bg-[#0F1A2B] p-3.5 text-left hover:border-amber-300 dark:hover:border-amber-700 transition-colors cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                    {res.beneficiaryName}
                  </p>
                  <span className="font-mono text-xs font-bold text-amber-900 dark:text-amber-300 tabular-nums shrink-0">
                    {maskMoney(res.amountMinor)}
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {res.bankName} · {res.accountNumberMasked}
                </p>
                <span className="mt-2 inline-flex rounded-full bg-amber-100 dark:bg-amber-950/70 px-2 py-0.5 text-[10px] font-semibold text-amber-900 dark:text-amber-200">
                  Reserved · Pending Payout
                </span>
              </button>
            ))}
          </div>
        </Surface>
      )}

      {/* Figma P27 Middle Row: Interactive Cash Flow Chart + Circular SVG Salary Partition Donut */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Surface className="lg:col-span-2 p-6">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Cash Flow
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Confirmed salary inflows vs. allocated outflows (NGN)
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('/analytics')}
              className="inline-flex items-center gap-1 text-xs font-semibold text-[#1897EB] hover:text-[#0F84D4] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
            >
              <span>Full Analytics</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          {loading ? (
            <Skeleton className="mt-6 h-48 w-full rounded-xl" />
          ) : (
            <CashFlowBarChart
              series={summary?.cashFlowSeries ?? []}
              totalConfirmedInflowMinor={summary?.totalConfirmedInflowsMinor ?? 0}
            />
          )}
        </Surface>

        {/* Estimated Salary Partition Donut (Figma P27) */}
        <Surface className="p-6 flex flex-col justify-between">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
              Estimated Salary Partition
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Preview estimate from expected salary — not executed
            </p>

            {loading ? (
              <Skeleton className="mt-6 h-48 w-full rounded-xl" />
            ) : (
              <SalaryPartitionDonut
                slices={summary?.partitionSlices ?? []}
                isEstimate={Boolean(summary?.plannedAllocationIsEstimate)}
                overcommitted={summary?.plannedAllocationOvercommitted}
                overcommitmentMinor={
                  summary?.plannedAllocationOvercommitmentMinor
                }
                onEditRules={() => onNavigate('/split-rules')}
              />
            )}
          </div>

          <div className="mt-5 pt-4 border-t border-slate-100 dark:border-[#1E304A] flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Financial Execution</span>
            <span className="font-semibold text-slate-800 dark:text-slate-200">
              {financialEligibility.isEligible ? 'Eligible' : 'Awaiting Setup'}
            </span>
          </div>
        </Surface>
      </section>

      {/* Figma P27 Bottom Row: Recent Activity & Splits + Pastel Wallets List */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Surface className="lg:col-span-2 overflow-hidden flex flex-col">
          <div className="flex flex-col gap-3 border-b border-slate-200 dark:border-[#22344D] px-6 py-4">
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Recent Activity &amp; Splits
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('/transactions')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-[#1897EB] hover:text-[#0F84D4] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
              >
                <span>View Full Ledger</span>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="relative flex-1 max-w-xs">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 dark:text-slate-500"
                  aria-hidden="true"
                />
                <Input
                  aria-label="Search recent activity"
                  value={activitySearch}
                  onChange={(e) => setActivitySearch(e.target.value)}
                  placeholder="Search destination or reference..."
                  className="h-8 pl-8 text-xs"
                />
              </div>

              <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'wallet', label: 'Wallets' },
                    { id: 'beneficiary', label: 'Beneficiaries' },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setActivityTab(t.id)}
                    className={`rounded-lg px-2.5 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                      activityTab === t.id
                        ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {loading ? (
            <div className="p-6 space-y-3">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : filteredTx.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                No matching activity yet
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Confirmed salary deposits and split ledger records will appear
                here automatically.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/70 dark:bg-[#0B1424] text-xs font-semibold text-slate-500 dark:text-slate-400">
                    <th className="py-3 px-6">Destination / Reference</th>
                    <th className="py-3 px-4">Category</th>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-6 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A]">
                  {filteredTx.map((tx) => (
                    <tr
                      key={tx.id}
                      onClick={() => setSelectedTx(tx)}
                      className="hover:bg-[#EDF6FF]/50 dark:hover:bg-[#15253D] transition-colors cursor-pointer"
                    >
                      <td className="py-3.5 px-6">
                        <p className="font-semibold text-slate-900 dark:text-white">
                          {tx.destinationLabel}
                        </p>
                        <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          {tx.reference}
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
                        className={`py-3.5 px-6 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                          tx.direction === 'credit'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {hideBalances
                          ? '₦••••'
                          : formatNgnFromMinor(tx.amountMinor, {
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

        {/* Figma P27 / P35 Pastel Wallets Card List */}
        <Surface className="p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => onNavigate('/destinations')}
                className="inline-flex items-center gap-1 font-display text-base font-bold text-slate-900 dark:text-white hover:text-[#1897EB] dark:hover:text-[#55BCFB] cursor-pointer"
              >
                <span>Wallets</span>
                <ChevronRight className="h-4 w-4 text-slate-400 dark:text-slate-500" />
              </button>
              <button
                type="button"
                onClick={() => setCreateWalletOpen(true)}
                className="inline-flex items-center gap-1 text-xs font-semibold text-[#1897EB] hover:text-[#0F84D4] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add Wallet</span>
              </button>
            </div>

            {loading ? (
              <div className="mt-4 space-y-3">
                <Skeleton className="h-20 w-full rounded-xl" />
                <Skeleton className="h-20 w-full rounded-xl" />
              </div>
            ) : (summary?.wallets.length ?? 0) === 0 ? (
              <div className="mt-5 rounded-xl border border-dashed border-slate-200 dark:border-[#263B59] bg-[#F8FAFC] dark:bg-[#0B1424] p-6 text-center">
                <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                  No wallet yet
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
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
                  const theme = getWalletPastelTheme(w.accentColor);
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
                      className={`w-full rounded-2xl border p-4 text-left transition-colors cursor-pointer ${theme.surface}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="h-2.5 w-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: w.accentColor }}
                          />
                          <span className="text-sm font-bold text-slate-900 dark:text-white truncate">
                            {w.name}
                          </span>
                        </div>
                        <span className="font-mono text-sm font-bold text-slate-900 dark:text-white tabular-nums shrink-0">
                          {maskMoney(w.balanceMinor)}
                        </span>
                      </div>
                      {pct !== null && w.targetAmountMinor ? (
                        <div className="mt-3">
                          <div
                            className={`h-2 w-full rounded-full overflow-hidden ${theme.barTrack}`}
                          >
                            <div
                              className="h-full rounded-full paysplit-striped-bar"
                              style={{ width: `${Math.max(pct, 4)}%` }}
                            />
                          </div>
                          <p className="mt-1.5 text-[11px] text-slate-600 dark:text-slate-300 flex justify-between">
                            <span>{w.category}</span>
                            <span className="font-mono">
                              {pct}% · {maskMoney(w.targetAmountMinor)}
                            </span>
                          </p>
                        </div>
                      ) : (
                        <p className="mt-1.5 text-[11px] text-slate-600 dark:text-slate-300">
                          {w.category} · No fixed target
                        </p>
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
            className="mt-5 flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-[#263B59] py-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#192B47] cursor-pointer"
          >
            <span>Manage Destinations</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </Surface>
      </section>

      {/* Collapsible Sandbox Testing Utility (Secondary drawer below core dashboard) */}
      {sandboxFundingVisibility.showSection && (
        <Surface className="overflow-hidden border-slate-200 dark:border-[#22344D]">
          <button
            type="button"
            onClick={() => setSandboxUtilityOpen((open) => !open)}
            aria-expanded={sandboxUtilityOpen}
            className="flex w-full items-center justify-between gap-3 px-6 py-4 text-left hover:bg-slate-50/70 dark:hover:bg-[#132238]/60 transition-colors cursor-pointer"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-50 dark:bg-amber-950/55 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70">
                <FlaskConical className="h-4 w-4" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                    Sandbox Testing Utility
                  </h2>
                  <span className="inline-flex items-center rounded-md bg-amber-100 dark:bg-amber-950/70 border border-amber-200 dark:border-amber-800/70 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-800 dark:text-amber-200">
                    Test Environment Only
                  </span>
                  {sandboxFundingVisibility.hasHistory && (
                    <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      ({sandboxFunding?.requests.length ?? 0} request
                      {(sandboxFunding?.requests.length ?? 0) === 1 ? '' : 's'})
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  Request simulated sandbox salary deposits for testing automatic
                  and manual split workflows.
                </p>
              </div>
            </div>
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-600 dark:text-slate-300 shrink-0">
              <span>{sandboxUtilityOpen ? 'Hide' : 'Expand'}</span>
              {sandboxUtilityOpen ? (
                <ChevronUp className="h-4 w-4" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-4 w-4" aria-hidden="true" />
              )}
            </span>
          </button>

          {sandboxUtilityOpen && (
            <div className="border-t border-slate-200 dark:border-[#22344D]">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-6 py-4 bg-slate-50/50 dark:bg-[#0B1424]/60">
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed max-w-2xl">
                  Simulated Pay-In — Not an actual HePaid payment. Requests
                  require administrator approval before posting to your sandbox
                  ledger. Active split rules run automatically upon confirmation.
                </p>
                {sandboxFundingVisibility.showRequestAction && (
                  <Button
                    size="sm"
                    onClick={() => setSandboxFundingModalOpen(true)}
                    className="shrink-0"
                  >
                    <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Request Sandbox Funding</span>
                  </Button>
                )}
              </div>

              {sandboxFundingError && (
                <div className="px-6 py-4">
                  <AlertBanner
                    tone="error"
                    title="Unable to Load Sandbox Funding Status"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <span>{sandboxFundingError}</span>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void loadDashboard()}
                        className="shrink-0"
                      >
                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Retry</span>
                      </Button>
                    </div>
                  </AlertBanner>
                </div>
              )}

              {sandboxFunding?.migrationRequired &&
                sandboxFunding.migrationNotice && (
                  <div className="px-6 pt-4">
                    <AlertBanner
                      tone="warning"
                      title="Sandbox Funding Setup Pending"
                    >
                      {sandboxFunding.migrationNotice}
                    </AlertBanner>
                  </div>
                )}

              {sandboxFundingVisibility.showRequestIneligibility &&
                !sandboxFunding?.migrationRequired && (
                  <div className="px-6 pt-4">
                    <AlertBanner
                      tone="warning"
                      title="Sandbox Funding Request Unavailable"
                    >
                      <p>{sandboxFunding?.ineligibilityReason}</p>
                    </AlertBanner>
                  </div>
                )}

              {sandboxFundingVisibility.showCreditPrerequisiteNotice &&
                sandboxFundingVisibility.showRequestAction && (
                  <div className="px-6 pt-4">
                    <AlertBanner
                      tone="info"
                      title="Pending Prerequisites Before Admin Can Credit"
                    >
                      <div className="space-y-2">
                        <p>
                          You can submit a sandbox funding request now — it will
                          be saved as{' '}
                          <span className="font-semibold">Pending</span> in the
                          administrator queue. Before an administrator can post
                          the simulated credit:{' '}
                          {sandboxFunding?.creditIneligibilityReason}
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          {sandboxFunding?.creditBlockers.includes(
                            'kyc_not_approved',
                          ) && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => onNavigate('/onboarding')}
                            >
                              Complete KYC Verification
                            </Button>
                          )}
                        </div>
                      </div>
                    </AlertBanner>
                  </div>
                )}

              {sandboxFundingVisibility.showRequestAction &&
                sandboxFunding?.canReceiveSimulatedCredit &&
                !accountActive && (
                  <div className="px-6 pt-4">
                    <AlertBanner
                      tone="info"
                      title="Sandbox Test Account Ready for Auto-Activation"
                    >
                      Your KYC is approved. You do not need a live HePaid salary
                      account to test in sandbox — when an administrator
                      approves your request, PaySplit will automatically
                      activate an internal Sandbox Test Salary Account and
                      credit your simulated deposit.
                    </AlertBanner>
                  </div>
                )}

              {sandboxFunding &&
                (sandboxFunding.requests.length === 0 ? (
                  <div className="px-6 py-6 text-center">
                    <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                      No sandbox funding requests yet
                    </p>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      {sandboxFundingVisibility.showRequestAction
                        ? 'Submit a sandbox funding request to queue a simulated deposit for administrator review.'
                        : 'Your submitted sandbox funding request history will appear here.'}
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/70 dark:bg-[#0B1424] font-semibold text-slate-500 dark:text-slate-400">
                          <th className="py-2.5 px-6">Amount &amp; Reference</th>
                          <th className="py-2.5 px-4">Reason / Review Notes</th>
                          <th className="py-2.5 px-4">Requested</th>
                          <th className="py-2.5 px-6 text-right">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A]">
                        {sandboxFunding.requests.map((req) => (
                          <tr
                            key={req.id}
                            className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D] align-top"
                          >
                            <td className="py-3 px-6 whitespace-nowrap">
                              <p className="font-mono font-bold text-slate-900 dark:text-white tabular-nums">
                                {maskMoney(req.amountMinor)}
                              </p>
                              <p className="font-mono text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                                {req.providerTransactionRef ??
                                  req.idempotencyReference}
                              </p>
                            </td>
                            <td className="py-3 px-4 max-w-sm">
                              <p className="text-slate-800 dark:text-slate-200 break-words">
                                {req.reason}
                              </p>
                              {req.status === 'credited' && (
                                <p className="mt-1 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                  {req.simulatedLabel}
                                </p>
                              )}
                              {req.status === 'pending' &&
                                !req.salaryAccountId && (
                                  <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                                    Queued before salary account provisioning —
                                    active sandbox account &amp; approved KYC
                                    required prior to admin credit.
                                  </p>
                                )}
                              {req.status === 'rejected' &&
                                req.rejectionReason && (
                                  <p className="mt-1 text-[11px] text-red-700 dark:text-red-300">
                                    Admin note: {req.rejectionReason}
                                  </p>
                                )}
                            </td>
                            <td className="py-3 px-4 text-slate-500 dark:text-slate-400 whitespace-nowrap">
                              {formatDateTime(req.createdAt)}
                            </td>
                            <td className="py-3 px-6 text-right whitespace-nowrap">
                              {req.status === 'credited' ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                                  <CheckCircle2
                                    className="h-3 w-3"
                                    aria-hidden="true"
                                  />
                                  <span>Credited</span>
                                </span>
                              ) : req.status === 'approved' ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 dark:bg-sky-950/60 px-2.5 py-0.5 text-[11px] font-semibold text-sky-700 dark:text-sky-300">
                                  <CheckCircle2
                                    className="h-3 w-3"
                                    aria-hidden="true"
                                  />
                                  <span>Approved</span>
                                </span>
                              ) : req.status === 'rejected' ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-red-50 dark:bg-red-950/55 px-2.5 py-0.5 text-[11px] font-semibold text-red-700 dark:text-red-300">
                                  <XCircle
                                    className="h-3 w-3"
                                    aria-hidden="true"
                                  />
                                  <span>Rejected</span>
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 dark:bg-amber-950/55 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200">
                                  <Clock
                                    className="h-3 w-3"
                                    aria-hidden="true"
                                  />
                                  <span>Pending</span>
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}
            </div>
          )}
        </Surface>
      )}

      {/* Modals */}
      <OnboardingProgressModal
        open={progressModalOpen}
        authContext={authContext}
        summary={summary}
        onClose={() => setProgressModalOpen(false)}
        onNavigate={onNavigate}
        onOpenSalaryAccount={() => setAccountModalOpen(true)}
      />

      <SalarySetupModal
        open={salaryModalOpen}
        initialProfile={salaryProfile}
        onClose={() => setSalaryModalOpen(false)}
        onSaved={(updated) => {
          setSalaryProfile(updated);
          void loadDashboard();
        }}
      />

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

      <SandboxFundingRequestModal
        open={sandboxFundingModalOpen}
        salaryAccountLabel={
          salaryAccount.status === 'active' && salaryAccount.accountNumber
            ? `${maskAccountForDisplay(salaryAccount.accountNumber)}${salaryAccount.bankName ? ` (${salaryAccount.bankName})` : ''}`
            : null
        }
        canReceiveSimulatedCredit={
          sandboxFunding?.canReceiveSimulatedCredit ?? false
        }
        creditIneligibilityReason={
          sandboxFunding?.creditIneligibilityReason ?? null
        }
        onClose={() => setSandboxFundingModalOpen(false)}
        onSubmitted={(created) => {
          setDepositNotice({
            tone: 'success',
            title: 'Sandbox Funding Request Submitted',
            message: `Requested ${formatNgnFromMinor(created.amountMinor)} (${created.idempotencyReference}). Your request is now pending administrator approval.`,
          });
          void loadDashboard();
        }}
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

      {/* Figma P37: Create New Wallet Modal with ModalWaveHeader */}
      {createWalletOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
          onClick={() => setCreateWalletOpen(false)}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Create New Wallet"
          >
            <ModalWaveHeader
              title="Create New Wallet"
              subtitle="Set up a dedicated internal savings or bills wallet for automated salary splits."
              onClose={() => setCreateWalletOpen(false)}
            />

            <form onSubmit={handleCreateWallet} className="p-6 space-y-4">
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
                <label className="mt-2 inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={wNoTarget}
                    onChange={(e) => setWNoTarget(e.target.checked)}
                    className="rounded border-slate-300 dark:border-[#37537A] dark:bg-[#0B1424] text-[#2DA9F8] focus:ring-[#2DA9F8]"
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
                          ? 'ring-2 ring-offset-2 ring-slate-900 dark:ring-white dark:ring-offset-[#0F1A2B] scale-105'
                          : ''
                      }`}
                      style={{ backgroundColor: color }}
                      aria-label={`Select color ${color}`}
                    />
                  ))}
                </div>
              </div>
              <div className="pt-3 border-t border-slate-100 dark:border-[#1E304A] flex justify-end gap-2">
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
