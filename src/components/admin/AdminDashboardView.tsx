import * as React from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Building2,
  CheckCircle2,
  ChevronRight,
  Clock,
  Eye,
  FlaskConical,
  KeyRound,
  RefreshCw,
  Search,
  ShieldCheck,
  Users,
  Wallet,
} from 'lucide-react';
import { AdminFundingRequestsPanel } from './AdminFundingRequestsPanel.tsx';
import { AdminPayoutsPanel } from './AdminPayoutsPanel.tsx';
import { AdminTestRunsPanel } from './AdminTestRunsPanel.tsx';
import { AdminTransactionsPanel } from './AdminTransactionsPanel.tsx';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import type {
  AdminCustomerDetailDTO,
  AdminCustomerOverviewDTO,
  AdminMetricsPeriod,
  AdminOverviewMetricsDTO,
  AdminRecentInflowDTO,
  AdminSection,
  AllocationExecutionResponseDTO,
} from '../../shared/types/domain.ts';
import {
  formatDateTime,
  formatNgnFromMinor,
  formatShortDate,
  getGreetingByHour,
  maskAccountForDisplay,
} from '../../shared/utilities/format.ts';
import {
  AlertBanner,
  Button,
  IceCard,
  Input,
  Label,
  PaginationBar,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';
import { getWalletPastelTheme } from '../ui/walletTheme.tsx';

type CustomerDetailTab =
  | 'transactions'
  | 'splits'
  | 'wallets'
  | 'beneficiaries'
  | 'profile';

const PAGE_SIZE = 10;

/**
 * Figma-aligned Administrator Console:
 * - P56: Admin Dashboard Overview (Greeting + 4 IceCard KPIs + searchable Recent Users & Confirmed Inflows)
 * - P57: Manage Users directory (Breadcrumb + 3 IceCard KPIs + Search + All/Verified/Unverified + PaginationBar)
 * - P58–P62: 5-tab User Detail drill-down (Transactions | Split Rules | Pastel Wallets | Masked Beneficiaries | KYC & Details)
 * - P63: Admin Settings & Governance overview (Breadcrumb + left IceCard admin profile + right governance card)
 *
 * Employer "Pay salary" triggers (Figma P57/P64) are intentionally excluded per PaySplit PRD.
 */
export function AdminDashboardView({
  activeSection = 'overview',
  onSelectSection,
}: {
  activeSection?: AdminSection;
  onSelectSection?: (section: AdminSection) => void;
}) {
  const { authContext, setAuthContext } = useAuth();

  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [customers, setCustomers] = React.useState<AdminCustomerOverviewDTO[]>(
    [],
  );
  const [recentInflows, setRecentInflows] = React.useState<
    AdminRecentInflowDTO[]
  >([]);
  const [summary, setSummary] = React.useState({
    totalCustomers: 0,
    verifiedEmails: 0,
    profileBasicsCompleted: 0,
    kycApproved: 0,
    kycPending: 0,
    activeSalaryAccounts: 0,
    totalConfirmedInflowsMinor: 0,
  });

  // FR-29: Real DB-backed period-bounded platform overview metrics
  const [metricsPeriod, setMetricsPeriod] =
    React.useState<AdminMetricsPeriod>('30d');
  const [overviewMetrics, setOverviewMetrics] =
    React.useState<AdminOverviewMetricsDTO | null>(null);
  const [metricsLoading, setMetricsLoading] = React.useState(true);
  const [metricsError, setMetricsError] = React.useState<string | null>(null);

  // Overview table search filters (P56)
  const [overviewUserSearch, setOverviewUserSearch] = React.useState('');
  const [overviewInflowSearch, setOverviewInflowSearch] = React.useState('');

  // Directory filters & pagination (P57)
  const [query, setQuery] = React.useState('');
  const [kycFilter, setKycFilter] = React.useState<
    'all' | 'verified' | 'unverified'
  >('all');
  const [roleFilter, setRoleFilter] = React.useState<
    'customer' | 'admin' | 'all'
  >('customer');
  const [usersPage, setUsersPage] = React.useState(1);

  // Customer detail drill-down (P58–P62)
  const [selectedCustomerId, setSelectedCustomerId] = React.useState<
    string | null
  >(null);
  const [detailData, setDetailData] =
    React.useState<AdminCustomerDetailDTO | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [detailTab, setDetailTab] =
    React.useState<CustomerDetailTab>('transactions');
  const [detailTxSearch, setDetailTxSearch] = React.useState('');
  const [detailTxPage, setDetailTxPage] = React.useState(1);

  // Batch 1: Deposit Reconciliation state (Overview + Customer Detail)
  const [reconcilingDeposits, setReconcilingDeposits] = React.useState(false);
  const [reconcileNotice, setReconcileNotice] = React.useState<{
    tone: 'success' | 'info' | 'warning' | 'error';
    title: string;
    message: string;
  } | null>(null);

  // Batch 1: Sandbox Simulated Pay-In state (non-production only)
  const [simAmountNgn, setSimAmountNgn] = React.useState('250000');
  const [simReference, setSimReference] = React.useState(
    () => `SIM-PAY-${Date.now().toString(36).toUpperCase()}`,
  );
  const [simPayerName, setSimPayerName] = React.useState(
    'Sandbox Payroll Test Employer',
  );
  const [simNarration, setSimNarration] = React.useState(
    'Simulated monthly salary pay-in (sandbox test)',
  );
  const [simSubmitting, setSimSubmitting] = React.useState(false);
  const [simNotice, setSimNotice] = React.useState<{
    tone: 'success' | 'error';
    title: string;
    message: string;
    autoExecution?: AllocationExecutionResponseDTO | null;
  } | null>(null);

  // FR-33: Editable Admin Profile & Password Change state
  const [adminFirstName, setAdminFirstName] = React.useState(
    authContext?.profile.firstName ?? '',
  );
  const [adminLastName, setAdminLastName] = React.useState(
    authContext?.profile.lastName ?? '',
  );
  const [adminPhone, setAdminPhone] = React.useState(
    authContext?.profile.phoneNumber ?? '',
  );
  const [adminProfileSaving, setAdminProfileSaving] = React.useState(false);
  const [adminProfileNotice, setAdminProfileNotice] = React.useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  const [adminCurrPwd, setAdminCurrPwd] = React.useState('');
  const [adminNewPwd, setAdminNewPwd] = React.useState('');
  const [adminConfirmPwd, setAdminConfirmPwd] = React.useState('');
  const [adminPwdSaving, setAdminPwdSaving] = React.useState(false);
  const [adminPwdNotice, setAdminPwdNotice] = React.useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  React.useEffect(() => {
    if (!authContext) return;
    setAdminFirstName(authContext.profile.firstName);
    setAdminLastName(authContext.profile.lastName);
    setAdminPhone(authContext.profile.phoneNumber ?? '');
  }, [
    authContext?.profile.firstName,
    authContext?.profile.lastName,
    authContext?.profile.phoneNumber,
  ]);

  const loadDirectory = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await authApi.getAdminCustomers();
      setCustomers(response.data.customers);
      setRecentInflows(response.data.recentInflows);
      setSummary(response.data.summary);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Failed to load administrator directory.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  const loadOverviewMetrics = React.useCallback(
    async (period: AdminMetricsPeriod) => {
      setMetricsLoading(true);
      setMetricsError(null);
      try {
        const res = await authApi.getAdminOverviewMetrics(period);
        setOverviewMetrics(res.data);
      } catch (err) {
        setMetricsError(
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to load platform overview metrics.',
        );
      } finally {
        setMetricsLoading(false);
      }
    },
    [],
  );

  React.useEffect(() => {
    void loadDirectory();
  }, [loadDirectory]);

  React.useEffect(() => {
    void loadOverviewMetrics(metricsPeriod);
  }, [loadOverviewMetrics, metricsPeriod]);

  // Clear detail view when switching top-level admin sections
  React.useEffect(() => {
    setSelectedCustomerId(null);
    setDetailData(null);
    setDetailError(null);
    setReconcileNotice(null);
    setSimNotice(null);
  }, [activeSection]);

  const inspectCustomer = React.useCallback(async (profileId: string) => {
    setSelectedCustomerId(profileId);
    setDetailTab('transactions');
    setDetailTxSearch('');
    setDetailTxPage(1);
    setDetailLoading(true);
    setDetailError(null);
    setReconcileNotice(null);
    setSimNotice(null);
    setSimReference(`SIM-PAY-${Date.now().toString(36).toUpperCase()}`);
    try {
      const res = await authApi.getAdminCustomerDetail(profileId);
      setDetailData(res.data);
    } catch (err) {
      setDetailError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load customer detail.',
      );
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const handleReconcileDeposits = React.useCallback(
    async (profileId?: string) => {
      setReconcilingDeposits(true);
      setReconcileNotice(null);
      try {
        const res = await authApi.reconcileSalaryAccounts(
          profileId ? { profileId } : {},
        );
        const batch = res.data;
        if (batch.accountsFailed > 0 && batch.totalNewlyCreditedCount === 0) {
          const firstErr = batch.errors[0];
          setReconcileNotice({
            tone: 'error',
            title: 'Deposit Reconciliation Encountered Errors',
            message: firstErr
              ? `${firstErr.message} (${batch.accountsFailed} account${batch.accountsFailed === 1 ? '' : 's'} failed).`
              : `${batch.accountsFailed} account${batch.accountsFailed === 1 ? '' : 's'} failed during reconciliation.`,
          });
        } else if (batch.totalNewlyCreditedCount > 0) {
          setReconcileNotice({
            tone: 'success',
            title: `${batch.totalNewlyCreditedCount} New Deposit${batch.totalNewlyCreditedCount === 1 ? '' : 's'} Reconciled`,
            message: `Credited ${formatNgnFromMinor(batch.totalNewlyCreditedNetMinor)} across ${batch.accountsProcessed} account${batch.accountsProcessed === 1 ? '' : 's'} (${batch.totalTransactionsScanned} scanned).`,
          });
        } else if (batch.skippedOverlapCount > 0 && batch.accountsProcessed === 0) {
          setReconcileNotice({
            tone: 'info',
            title: 'Reconciliation Already Running',
            message:
              'Another reconciliation run is currently active. Please wait a moment before retrying.',
          });
        } else if (batch.totalAnomalyCount > 0) {
          setReconcileNotice({
            tone: 'warning',
            title: 'No New Eligible Deposits Found',
            message: `Checked ${batch.accountsProcessed} account${batch.accountsProcessed === 1 ? '' : 's'} (${batch.totalTransactionsScanned} transactions scanned, ${batch.totalAnomalyCount} anomalies flagged).`,
          });
        } else {
          setReconcileNotice({
            tone: 'info',
            title: 'No New Deposits Found',
            message: `Checked ${batch.accountsProcessed} active salary account${batch.accountsProcessed === 1 ? '' : 's'} (${batch.totalTransactionsScanned} transactions scanned). All confirmed deposits are already recorded.`,
          });
        }

        await loadDirectory();
        if (profileId) {
          const refreshed = await authApi.getAdminCustomerDetail(profileId);
          setDetailData(refreshed.data);
        }
      } catch (err) {
        setReconcileNotice({
          tone: 'error',
          title: 'Reconciliation Failed',
          message:
            err instanceof ApiRequestError
              ? err.message
              : 'Unable to reconcile HePaid salary deposits right now.',
        });
      } finally {
        setReconcilingDeposits(false);
      }
    },
    [loadDirectory],
  );

  const handleSimulatedPayIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomerId) return;
    setSimNotice(null);

    const parsedNgn = Number(simAmountNgn.trim());
    if (!Number.isFinite(parsedNgn) || parsedNgn <= 0) {
      setSimNotice({
        tone: 'error',
        title: 'Invalid Deposit Amount',
        message: 'Enter a positive NGN amount greater than zero.',
      });
      return;
    }
    const cleanRef = simReference.trim();
    if (cleanRef.length < 4) {
      setSimNotice({
        tone: 'error',
        title: 'Invalid Reference',
        message: 'Provide a unique reference (at least 4 characters).',
      });
      return;
    }

    setSimSubmitting(true);
    try {
      const res = await authApi.createAdminSandboxDeposit({
        profileId: selectedCustomerId,
        amountNgn: parsedNgn,
        reference: cleanRef,
        payerName: simPayerName.trim() || undefined,
        narration: simNarration.trim() || undefined,
      });
      setSimNotice({
        tone: 'success',
        title: res.data.splitAutoExecuted
          ? 'Simulated Pay-In Credited & Split Rules Auto-Executed'
          : 'Simulated Pay-In Recorded (Not an Actual HePaid Payment)',
        message: res.data.splitAutoExecuted
          ? `Credited ${formatNgnFromMinor(res.data.amountMinor)} (Ref: ${res.data.providerTransactionRef}) and automatically executed the customer's active split rules.`
          : `Credited ${formatNgnFromMinor(res.data.amountMinor)} to the customer's PaySplit ledger (Ref: ${res.data.providerTransactionRef}). No active split rules were configured to auto-execute.`,
        autoExecution: res.data.autoExecution ?? null,
      });
      setSimReference(`SIM-PAY-${Date.now().toString(36).toUpperCase()}`);
      await loadDirectory();
      const refreshed = await authApi.getAdminCustomerDetail(selectedCustomerId);
      setDetailData(refreshed.data);
    } catch (err) {
      setSimNotice({
        tone: 'error',
        title: 'Simulated Pay-In Rejected',
        message:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to record simulated sandbox pay-in.',
      });
    } finally {
      setSimSubmitting(false);
    }
  };

  const handleSaveAdminProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminProfileNotice(null);
    if (!adminFirstName.trim() || !adminLastName.trim()) {
      setAdminProfileNotice({
        tone: 'error',
        text: 'First name and last name are required.',
      });
      return;
    }
    setAdminProfileSaving(true);
    try {
      const res = await authApi.updateAdminProfile({
        firstName: adminFirstName.trim(),
        lastName: adminLastName.trim(),
        phoneNumber: adminPhone.trim() ? adminPhone.trim() : null,
      });
      setAuthContext(res.data);
      setAdminProfileNotice({
        tone: 'success',
        text: 'Administrator profile updated and audit logged.',
      });
    } catch (err) {
      setAdminProfileNotice({
        tone: 'error',
        text:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to update administrator profile.',
      });
    } finally {
      setAdminProfileSaving(false);
    }
  };

  const handleChangeAdminPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminPwdNotice(null);
    if (!adminCurrPwd || !adminNewPwd || !adminConfirmPwd) {
      setAdminPwdNotice({
        tone: 'error',
        text: 'Complete all three password fields.',
      });
      return;
    }
    if (adminNewPwd !== adminConfirmPwd) {
      setAdminPwdNotice({
        tone: 'error',
        text: 'New password and confirmation do not match.',
      });
      return;
    }
    setAdminPwdSaving(true);
    try {
      await authApi.changeAdminPassword({
        currentPassword: adminCurrPwd,
        newPassword: adminNewPwd,
        confirmPassword: adminConfirmPwd,
      });
      setAdminCurrPwd('');
      setAdminNewPwd('');
      setAdminConfirmPwd('');
      setAdminPwdNotice({
        tone: 'success',
        text: 'Administrator password updated. Other active sessions were signed out.',
      });
    } catch (err) {
      setAdminPwdNotice({
        tone: 'error',
        text:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to change administrator password.',
      });
    } finally {
      setAdminPwdSaving(false);
    }
  };

  const formatLabel = (raw: string) =>
    raw
      .split('_')
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase())
      .join(' ');

  const todayFormatted = new Date().toLocaleDateString('en-NG', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  const customerRowsOnly = customers.filter((c) => c.role === 'customer');

  const filteredOverviewUsers = customerRowsOnly.filter((row) => {
    if (!overviewUserSearch.trim()) return true;
    const q = overviewUserSearch.trim().toLowerCase();
    return (
      `${row.firstName} ${row.lastName}`.toLowerCase().includes(q) ||
      row.email.toLowerCase().includes(q)
    );
  });

  const filteredOverviewInflows = recentInflows.filter((inf) => {
    if (!overviewInflowSearch.trim()) return true;
    const q = overviewInflowSearch.trim().toLowerCase();
    return (
      inf.customerName.toLowerCase().includes(q) ||
      inf.providerTransactionRef.toLowerCase().includes(q) ||
      (inf.payerName ?? '').toLowerCase().includes(q)
    );
  });

  const filteredDirectory = customers.filter((row) => {
    if (roleFilter === 'customer' && row.role !== 'customer') return false;
    if (roleFilter === 'admin' && row.role === 'customer') return false;
    if (kycFilter === 'verified' && row.kycOverallStatus !== 'APPROVED')
      return false;
    if (kycFilter === 'unverified' && row.kycOverallStatus === 'APPROVED')
      return false;
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return (
      row.email.toLowerCase().includes(q) ||
      `${row.firstName} ${row.lastName}`.toLowerCase().includes(q) ||
      (row.countryCode ?? '').toLowerCase().includes(q) ||
      (row.salaryAccountNumber ?? '').toLowerCase().includes(q)
    );
  });

  const usersTotalPages = Math.max(
    1,
    Math.ceil(filteredDirectory.length / PAGE_SIZE),
  );
  const pagedDirectory = filteredDirectory.slice(
    (usersPage - 1) * PAGE_SIZE,
    usersPage * PAGE_SIZE,
  );

  // =========================================================================
  // Drill-down: Figma P58–P62 Customer Detail (5 Tabs)
  // =========================================================================
  if (selectedCustomerId) {
    const ctx = detailData?.context;
    const initials = ctx
      ? `${ctx.profile.firstName.charAt(0)}${ctx.profile.lastName.charAt(0)}`.toUpperCase()
      : 'CU';

    const filteredDetailTx = (detailData?.transactions ?? []).filter((tx) => {
      if (!detailTxSearch.trim()) return true;
      const q = detailTxSearch.trim().toLowerCase();
      return (
        tx.reference.toLowerCase().includes(q) ||
        tx.destinationLabel.toLowerCase().includes(q) ||
        tx.category.toLowerCase().includes(q)
      );
    });
    const detailTxTotalPages = Math.max(
      1,
      Math.ceil(filteredDetailTx.length / PAGE_SIZE),
    );
    const pagedDetailTx = filteredDetailTx.slice(
      (detailTxPage - 1) * PAGE_SIZE,
      detailTxPage * PAGE_SIZE,
    );

    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1.5">
            <nav
              aria-label="Breadcrumb"
              className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"
            >
              <button
                type="button"
                onClick={() => {
                  setSelectedCustomerId(null);
                  setDetailData(null);
                  onSelectSection?.('users');
                }}
                className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                Manage Users
              </button>
              <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
              <span className="font-medium text-slate-800 dark:text-slate-200">
                {ctx
                  ? `${ctx.profile.firstName} ${ctx.profile.lastName}`
                  : 'Customer Details'}
              </span>
            </nav>

            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#0B1E3D] dark:bg-[#132944] text-sm font-bold text-white dark:text-[#7DD3FC]">
                {initials}
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="font-display text-xl sm:text-2xl font-bold text-slate-900 dark:text-white">
                    {ctx
                      ? `${ctx.profile.firstName} ${ctx.profile.lastName}`
                      : 'Customer Details'}
                  </h1>
                  {ctx && (
                    <span
                      className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                        ctx.kyc.overallStatus === 'APPROVED'
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : 'bg-amber-50 text-amber-800 dark:bg-amber-950/55 dark:text-amber-200'
                      }`}
                    >
                      KYC {formatLabel(ctx.kyc.overallStatus)}
                    </span>
                  )}
                </div>
                {ctx && (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {ctx.profile.email} · Joined{' '}
                    {formatShortDate(ctx.profile.createdAt)}
                  </p>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setSelectedCustomerId(null);
                setDetailData(null);
              }}
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Back to Users</span>
            </Button>
            {ctx?.salaryAccount.status === 'active' && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void handleReconcileDeposits(selectedCustomerId)}
                isLoading={reconcilingDeposits}
                loadingLabel="Reconciling..."
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reconcile Deposits</span>
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => void inspectCustomer(selectedCustomerId)}
              isLoading={detailLoading}
              loadingLabel="Refreshing..."
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Refresh</span>
            </Button>
          </div>
        </div>

        {detailError && (
          <AlertBanner tone="error" title="Unable to load customer record">
            {detailError}
          </AlertBanner>
        )}

        {reconcileNotice && (
          <AlertBanner tone={reconcileNotice.tone} title={reconcileNotice.title}>
            {reconcileNotice.message}
          </AlertBanner>
        )}

        {/* Batch 1: Clearly Labelled Sandbox Simulated Pay-In (Non-Production Only) */}
        {!detailLoading &&
          detailData?.sandboxDepositEnabled &&
          ctx &&
          ctx.kyc.overallStatus === 'APPROVED' &&
          ctx.salaryAccount.status === 'active' && (
            <Surface className="p-5 border-amber-300 dark:border-amber-700/70 bg-amber-50/40 dark:bg-amber-950/25 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <FlaskConical
                    className="h-5 w-5 text-amber-700 dark:text-amber-300 mt-0.5 shrink-0"
                    aria-hidden="true"
                  />
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                        Simulated Salary Pay-In (Sandbox Test Tool)
                      </h2>
                      <span className="inline-flex rounded-full bg-amber-100 dark:bg-amber-950/80 border border-amber-300 dark:border-amber-700 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-900 dark:text-amber-200">
                        Simulated Pay-In — Not an actual HePaid payment
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                      Records a verified sandbox salary credit through
                      PaySplit&apos;s double-entry ledger using an isolated test
                      clearing account. When this customer has active split
                      rules, PaySplit automatically partitions the deposit in
                      priority order immediately upon confirmation.
                    </p>
                  </div>
                </div>
              </div>

              {/* Active Split Rules Preview (FR-32) */}
              {(() => {
                const activeRules = detailData.splitRules.filter(
                  (r) => r.status === 'active',
                );
                return (
                  <div className="rounded-xl border border-amber-200/80 dark:border-amber-800/60 bg-white/80 dark:bg-[#0F1A2B]/80 p-3.5 text-xs space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        Active Split Rules to Run ({activeRules.length})
                      </span>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                        Policy: Skip unfundable rules &amp; continue
                      </span>
                    </div>
                    {activeRules.length === 0 ? (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        No active split rules configured for this customer —
                        full deposit will remain spendable until rules are
                        activated.
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        {activeRules.map((r) => (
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
                            <span className="text-slate-500 dark:text-slate-400">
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
                );
              })()}

              {simNotice && (
                <div className="space-y-3">
                  <AlertBanner tone={simNotice.tone} title={simNotice.title}>
                    {simNotice.message}
                  </AlertBanner>
                  {simNotice.autoExecution && (
                    <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/70 bg-white dark:bg-[#0F1A2B] p-4 text-xs space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-emerald-900 dark:text-emerald-200">
                          Automatic Split Execution Breakdown
                        </span>
                        <span className="rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-0.5 text-[10px] font-semibold uppercase text-emerald-700 dark:text-emerald-300">
                          {simNotice.autoExecution.triggerType}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div className="rounded-lg bg-slate-50 dark:bg-[#0B1424] p-2.5">
                          <span className="text-[10px] text-slate-500 block">
                            Wallets Credited
                          </span>
                          <span className="font-mono font-bold text-slate-900 dark:text-white">
                            {formatNgnFromMinor(
                              simNotice.autoExecution.summary
                                .totalAllocatedToWalletsMinor,
                            )}
                          </span>
                        </div>
                        <div className="rounded-lg bg-slate-50 dark:bg-[#0B1424] p-2.5">
                          <span className="text-[10px] text-slate-500 block">
                            Beneficiary Reserves
                          </span>
                          <span className="font-mono font-bold text-amber-800 dark:text-amber-300">
                            {formatNgnFromMinor(
                              simNotice.autoExecution.summary
                                .totalReservedForBeneficiariesMinor,
                            )}
                          </span>
                        </div>
                        <div className="rounded-lg bg-slate-50 dark:bg-[#0B1424] p-2.5">
                          <span className="text-[10px] text-slate-500 block">
                            Spendable Remainder
                          </span>
                          <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400">
                            {formatNgnFromMinor(
                              simNotice.autoExecution.spendableRemainderMinor,
                            )}
                          </span>
                        </div>
                        <div className="rounded-lg bg-slate-50 dark:bg-[#0B1424] p-2.5">
                          <span className="text-[10px] text-slate-500 block">
                            Rules Allocated / Skipped
                          </span>
                          <span className="font-mono font-bold text-slate-900 dark:text-white">
                            {simNotice.autoExecution.summary.allocatedRulesCount}{' '}
                            / {simNotice.autoExecution.summary.skippedRulesCount}
                          </span>
                        </div>
                      </div>
                      {simNotice.autoExecution.evaluations.length > 0 && (
                        <div className="divide-y divide-slate-100 dark:divide-[#1E304A] border-t border-slate-100 dark:border-[#1E304A] pt-2">
                          {simNotice.autoExecution.evaluations.map((ev) => (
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
                </div>
              )}

              <form
                onSubmit={(e) => void handleSimulatedPayIn(e)}
                className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end"
              >
                <div>
                  <Label htmlFor="sim-amount-ngn">Amount (NGN) *</Label>
                  <Input
                    id="sim-amount-ngn"
                    type="number"
                    min="1"
                    step="0.01"
                    value={simAmountNgn}
                    onChange={(e) => setSimAmountNgn(e.target.value)}
                    placeholder="250000"
                    required
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="sim-reference">
                      Idempotency Reference *
                    </Label>
                    <button
                      type="button"
                      onClick={() =>
                        setSimReference(
                          `SIM-PAY-${Date.now().toString(36).toUpperCase()}`,
                        )
                      }
                      className="text-[11px] font-semibold text-[#0F84D4] dark:text-[#55BCFB] hover:underline cursor-pointer"
                    >
                      New Ref
                    </button>
                  </div>
                  <Input
                    id="sim-reference"
                    type="text"
                    value={simReference}
                    onChange={(e) => setSimReference(e.target.value)}
                    placeholder="SIM-PAY-001"
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="sim-payer">Payer Name</Label>
                  <Input
                    id="sim-payer"
                    type="text"
                    value={simPayerName}
                    onChange={(e) => setSimPayerName(e.target.value)}
                    placeholder="Sandbox Payroll Test Employer"
                  />
                </div>
                <div>
                  <Button
                    type="submit"
                    size="sm"
                    className="w-full"
                    isLoading={simSubmitting}
                    loadingLabel="Crediting..."
                  >
                    Record Simulated Pay-In
                  </Button>
                </div>
                <div className="sm:col-span-2 lg:col-span-4">
                  <Label htmlFor="sim-narration">Narration (Optional)</Label>
                  <Input
                    id="sim-narration"
                    type="text"
                    value={simNarration}
                    onChange={(e) => setSimNarration(e.target.value)}
                    placeholder="Simulated monthly salary pay-in (sandbox test)"
                  />
                </div>
              </form>
            </Surface>
          )}

        {/* 4 IceCard Summary KPIs (Figma P58–P62) */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {detailLoading || !detailData ? (
            Array.from({ length: 4 }).map((_, i) => (
              <IceCard key={i}>
                <Skeleton className="h-4 w-24" />
                <Skeleton className="mt-2 h-7 w-28" />
              </IceCard>
            ))
          ) : (
            <>
              <IceCard>
                <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Confirmed Ledger Balance
                </p>
                <p className="mt-1.5 font-mono text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {formatNgnFromMinor(detailData.confirmedBalanceMinor)}
                </p>
              </IceCard>
              <IceCard>
                <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Active Wallets
                </p>
                <p className="mt-1.5 font-mono text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {
                    detailData.wallets.filter((w) => w.status === 'active')
                      .length
                  }
                </p>
              </IceCard>
              <IceCard>
                <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Active Split Rules
                </p>
                <p className="mt-1.5 font-mono text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {
                    detailData.splitRules.filter((r) => r.status === 'active')
                      .length
                  }
                </p>
              </IceCard>
              <IceCard>
                <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Saved Beneficiaries
                </p>
                <p className="mt-1.5 font-mono text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {detailData.beneficiaries.length}
                </p>
              </IceCard>
            </>
          )}
        </div>

        {/* 5 Tabs (Figma P58–P62 underline active state) */}
        <div
          className="flex flex-wrap items-center gap-1 border-b border-slate-200 dark:border-[#22344D]"
          role="tablist"
          aria-label="Customer detail sections"
        >
          {(
            [
              { id: 'transactions', label: 'Transactions' },
              { id: 'splits', label: 'Split Rules' },
              { id: 'wallets', label: 'Wallets' },
              { id: 'beneficiaries', label: 'Beneficiaries' },
              { id: 'profile', label: 'KYC & Details' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={detailTab === tab.id}
              onClick={() => setDetailTab(tab.id)}
              className={`border-b-2 px-4 py-2.5 text-xs font-semibold transition-colors cursor-pointer ${
                detailTab === tab.id
                  ? 'border-[#2DA9F8] text-slate-900 dark:text-white'
                  : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {detailLoading || !detailData ? (
          <Surface className="p-6 space-y-3">
            <Skeleton className="h-6 w-1/3" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </Surface>
        ) : (
          <>
            {/* Tab 1: Transactions (Figma P58) */}
            {detailTab === 'transactions' && (
              <Surface className="overflow-hidden">
                <div className="px-6 py-4 border-b border-slate-200 dark:border-[#22344D] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                      Ledger Transactions ({detailData.transactions.length})
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Total Confirmed Inflows:{' '}
                      <span className="font-mono font-semibold text-slate-900 dark:text-white">
                        {formatNgnFromMinor(
                          detailData.totalConfirmedInflowsMinor,
                        )}
                      </span>
                    </p>
                  </div>
                  <div className="relative w-full sm:w-64">
                    <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
                    <Input
                      value={detailTxSearch}
                      onChange={(e) => {
                        setDetailTxSearch(e.target.value);
                        setDetailTxPage(1);
                      }}
                      placeholder="Filter reference or destination..."
                      className="h-8 pl-8 text-xs"
                    />
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                        <th className="py-3 px-6">Reference</th>
                        <th className="py-3 px-4">Title</th>
                        <th className="py-3 px-4">Destination</th>
                        <th className="py-3 px-4">Status</th>
                        <th className="py-3 px-4 text-right">Amount</th>
                        <th className="py-3 px-6 text-right">Date</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
                      {pagedDetailTx.length === 0 ? (
                        <tr>
                          <td
                            colSpan={6}
                            className="py-10 px-6 text-center text-slate-500 dark:text-slate-400"
                          >
                            No confirmed ledger transactions match your filter.
                          </td>
                        </tr>
                      ) : (
                        pagedDetailTx.map((tx) => (
                          <tr
                            key={tx.id}
                            className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D]"
                          >
                            <td className="py-3 px-6 font-mono text-slate-700 dark:text-slate-200">
                              {tx.reference}
                            </td>
                            <td className="py-3 px-4 font-medium text-slate-900 dark:text-white">
                              {tx.category}
                            </td>
                            <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                              {tx.destinationLabel}
                            </td>
                            <td className="py-3 px-4 font-medium capitalize text-emerald-700 dark:text-emerald-300">
                              {tx.status}
                            </td>
                            <td
                              className={`py-3 px-4 text-right font-mono font-semibold tabular-nums ${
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
                            <td className="py-3 px-6 text-right font-mono text-slate-500 dark:text-slate-400">
                              {formatShortDate(tx.occurredAt)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <PaginationBar
                  currentPage={detailTxPage}
                  totalPages={detailTxTotalPages}
                  totalItems={filteredDetailTx.length}
                  pageSize={PAGE_SIZE}
                  onPageChange={setDetailTxPage}
                />
              </Surface>
            )}

            {/* Tab 2: Split Rules */}
            {detailTab === 'splits' && (
              <Surface className="overflow-hidden">
                <div className="px-6 py-4 border-b border-slate-200 dark:border-[#22344D]">
                  <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                    Configured Split Rules ({detailData.splitRules.length})
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                        <th className="py-3 px-6">Priority</th>
                        <th className="py-3 px-4">Rule Name</th>
                        <th className="py-3 px-4">Destination</th>
                        <th className="py-3 px-4">Allocation</th>
                        <th className="py-3 px-6 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
                      {detailData.splitRules.length === 0 ? (
                        <tr>
                          <td
                            colSpan={5}
                            className="py-10 px-6 text-center text-slate-500 dark:text-slate-400"
                          >
                            No split rules configured yet.
                          </td>
                        </tr>
                      ) : (
                        detailData.splitRules.map((rule) => (
                          <tr
                            key={rule.id}
                            className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D]"
                          >
                            <td className="py-3 px-6 font-mono font-semibold text-slate-700 dark:text-slate-200">
                              #{rule.priority}
                            </td>
                            <td className="py-3 px-4 font-medium text-slate-900 dark:text-white">
                              {rule.name}
                            </td>
                            <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                              {rule.destinationName} ({rule.destinationType})
                            </td>
                            <td className="py-3 px-4 font-mono font-semibold text-slate-900 dark:text-white">
                              {rule.allocationMethod === 'percentage'
                                ? `${(rule.allocationValue / 100).toFixed(2)}%`
                                : formatNgnFromMinor(rule.allocationValue)}
                            </td>
                            <td className="py-3 px-6 text-right capitalize font-medium text-slate-700 dark:text-slate-200">
                              {rule.status}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Recent Split Executions for this Customer (FR-32) */}
                <div className="border-t border-slate-200 dark:border-[#22344D]">
                  <div className="px-6 py-4 border-b border-slate-100 dark:border-[#1E304A]">
                    <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                      Recent Split Executions (
                      {detailData.allocationExecutions?.length ?? 0})
                    </h3>
                  </div>
                  {(detailData.allocationExecutions?.length ?? 0) === 0 ? (
                    <p className="py-8 px-6 text-center text-xs text-slate-500 dark:text-slate-400">
                      No split executions recorded for this customer yet.
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] font-semibold text-slate-600 dark:text-slate-300">
                            <th className="py-2.5 px-6">Inflow Reference</th>
                            <th className="py-2.5 px-4">Status</th>
                            <th className="py-2.5 px-4">Trigger</th>
                            <th className="py-2.5 px-4 text-right">Inflow</th>
                            <th className="py-2.5 px-4 text-right">
                              Allocated
                            </th>
                            <th className="py-2.5 px-4 text-right">
                              Remainder
                            </th>
                            <th className="py-2.5 px-6 text-right">Executed</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A]">
                          {(detailData.allocationExecutions ?? []).map((ex) => (
                            <tr
                              key={ex.executionId}
                              className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D]"
                            >
                              <td className="py-2.5 px-6 font-mono text-slate-700 dark:text-slate-200">
                                {ex.salaryInflowRef}
                              </td>
                              <td className="py-2.5 px-4">
                                <span
                                  className={
                                    ex.status === 'completed'
                                      ? 'inline-flex rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300'
                                      : ex.status === 'partially_completed'
                                        ? 'inline-flex rounded-full bg-amber-50 dark:bg-amber-950/60 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300'
                                        : ex.status === 'failed'
                                          ? 'inline-flex rounded-full bg-red-50 dark:bg-red-950/60 px-2 py-0.5 text-[10px] font-semibold text-red-700 dark:text-red-300'
                                          : 'inline-flex rounded-full bg-slate-100 dark:bg-[#152338] px-2 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200'
                                  }
                                >
                                  {ex.status === 'completed'
                                    ? 'Completed'
                                    : ex.status === 'partially_completed'
                                      ? 'Partially Completed'
                                      : ex.status === 'failed'
                                        ? 'Failed'
                                        : 'Processing'}
                                </span>
                              </td>
                              <td className="py-2.5 px-4">
                                <span className="inline-flex rounded-full bg-slate-100 dark:bg-[#152338] px-2 py-0.5 text-[10px] font-semibold capitalize text-slate-700 dark:text-slate-200">
                                  {ex.triggerType}
                                </span>
                              </td>
                              <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                                {formatNgnFromMinor(ex.inflowNetAmountMinor)}
                              </td>
                              <td className="py-2.5 px-4 text-right font-mono font-semibold tabular-nums text-emerald-700 dark:text-emerald-300">
                                {formatNgnFromMinor(ex.totalAllocatedMinor)}
                              </td>
                              <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                                {formatNgnFromMinor(
                                  ex.spendableRemainderMinor,
                                )}
                              </td>
                              <td className="py-2.5 px-6 text-right font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                                {formatDateTime(ex.executedAt ?? ex.createdAt)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </Surface>
            )}

            {/* Tab 3: Pastel Wallets with Striped Progress Bars (Figma P59) */}
            {detailTab === 'wallets' && (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {detailData.wallets.length === 0 ? (
                  <Surface className="md:col-span-2 lg:col-span-3 p-10 text-center text-sm text-slate-500 dark:text-slate-400">
                    This customer has not created any destination wallets yet.
                  </Surface>
                ) : (
                  detailData.wallets.map((w) => {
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
                      <div
                        key={w.id}
                        className={`rounded-2xl border p-5 space-y-3 ${theme.surface}`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-white"
                              style={{ backgroundColor: w.accentColor }}
                            >
                              <Wallet className="h-4 w-4" aria-hidden="true" />
                            </span>
                            <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                              {w.name}
                            </h3>
                          </div>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${theme.badge}`}
                          >
                            {w.status}
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-300">
                          {w.category}
                        </p>
                        <p className="font-mono text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                          {formatNgnFromMinor(w.balanceMinor)}
                        </p>
                        {w.targetAmountMinor ? (
                          <div className="space-y-1.5">
                            <div
                              className={`h-2 w-full rounded-full overflow-hidden ${theme.barTrack}`}
                            >
                              <div
                                className="h-full rounded-full paysplit-striped-bar"
                                style={{ width: `${Math.max(pct ?? 0, 4)}%` }}
                              />
                            </div>
                            <p className="text-xs text-slate-600 dark:text-slate-300 flex justify-between">
                              <span>Target</span>
                              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                                {formatNgnFromMinor(w.targetAmountMinor)} (
                                {pct ?? 0}%)
                              </span>
                            </p>
                          </div>
                        ) : (
                          <p className="text-xs text-slate-600 dark:text-slate-300">
                            No fixed goal target
                          </p>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* Tab 4: Beneficiaries with Strictly Masked Accounts (Figma P60) */}
            {detailTab === 'beneficiaries' && (
              <Surface className="overflow-hidden">
                <div className="px-6 py-4 border-b border-slate-200 dark:border-[#22344D]">
                  <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                    Saved Beneficiaries ({detailData.beneficiaries.length})
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                        <th className="py-3 px-6">Account Name</th>
                        <th className="py-3 px-4">Bank</th>
                        <th className="py-3 px-4">Account Number</th>
                        <th className="py-3 px-4">Category</th>
                        <th className="py-3 px-6 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
                      {detailData.beneficiaries.length === 0 ? (
                        <tr>
                          <td
                            colSpan={5}
                            className="py-10 px-6 text-center text-slate-500 dark:text-slate-400"
                          >
                            No saved beneficiaries recorded for this customer.
                          </td>
                        </tr>
                      ) : (
                        detailData.beneficiaries.map((b) => (
                          <tr
                            key={b.id}
                            className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D]"
                          >
                            <td className="py-3 px-6 font-medium text-slate-900 dark:text-white">
                              {b.accountName}
                            </td>
                            <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                              {b.bankName}
                            </td>
                            <td className="py-3 px-4 font-mono text-slate-800 dark:text-slate-200">
                              {b.accountNumberMasked}
                            </td>
                            <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                              {b.category}
                            </td>
                            <td className="py-3 px-6 text-right capitalize font-medium text-slate-700 dark:text-slate-200">
                              {b.status}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </Surface>
            )}

            {/* Tab 5: KYC & Details (Figma P62 — 2-col Account/Other Details + KYC Checklist Badges) */}
            {detailTab === 'profile' && ctx && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <Surface className="p-6 space-y-5">
                  <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white pb-3 border-b border-slate-200 dark:border-[#22344D]">
                    KYC Verification Checklist
                  </h2>

                  <div className="space-y-2.5">
                    {[
                      {
                        label: 'Email Ownership Verified',
                        done: ctx.onboarding.emailVerified,
                        detail: ctx.profile.emailVerifiedAt
                          ? formatShortDate(ctx.profile.emailVerifiedAt)
                          : 'Pending',
                      },
                      {
                        label: `Government ID (${ctx.kyc.identityType ?? 'BVN / NIN'})`,
                        done: ctx.kyc.identityStatus === 'APPROVED',
                        detail: `${formatLabel(ctx.kyc.identityStatus)}${ctx.kyc.identityMaskedValue ? ` · ${ctx.kyc.identityMaskedValue}` : ''}`,
                      },
                      {
                        label: 'Biometric Active Liveness',
                        done: ctx.kyc.livenessStatus === 'APPROVED',
                        detail: formatLabel(ctx.kyc.livenessStatus),
                      },
                      {
                        label: 'Government Photo Face Match',
                        done: ctx.kyc.faceMatchStatus === 'APPROVED',
                        detail: formatLabel(ctx.kyc.faceMatchStatus),
                      },
                    ].map((check) => (
                      <div
                        key={check.label}
                        className="flex items-center justify-between gap-3 rounded-xl border border-slate-200/80 dark:border-[#263B59] bg-[#F8FAFC] dark:bg-[#0B1424] px-3.5 py-2.5 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {check.done ? (
                            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                          ) : (
                            <Clock className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
                          )}
                          <span className="font-semibold text-slate-900 dark:text-white truncate">
                            {check.label}
                          </span>
                        </div>
                        <span
                          className={`font-medium whitespace-nowrap ${
                            check.done
                              ? 'text-emerald-700 dark:text-emerald-300'
                              : 'text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {check.detail}
                        </span>
                      </div>
                    ))}
                  </div>

                  {detailData.kycAuditEvents.length > 0 && (
                    <div className="pt-3 border-t border-slate-100 dark:border-[#1E304A]">
                      <p className="text-xs font-semibold text-slate-700 dark:text-slate-200 mb-2">
                        Recent KYC Audit Events
                      </p>
                      <ul className="space-y-1.5 text-[11px] text-slate-600 dark:text-slate-300">
                        {detailData.kycAuditEvents.slice(0, 6).map((evt) => (
                          <li
                            key={evt.id}
                            className="flex items-center justify-between gap-2"
                          >
                            <span>
                              {evt.summary} ({evt.nextOverallStatus})
                            </span>
                            <span className="font-mono text-slate-400 dark:text-slate-500">
                              {formatShortDate(evt.createdAt)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </Surface>

                <Surface className="p-6 space-y-4">
                  <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white pb-3 border-b border-slate-200 dark:border-[#22344D]">
                    Account &amp; Salary Collection Details
                  </h2>
                  <dl className="space-y-2.5 text-xs">
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500 dark:text-slate-400">
                        Phone
                      </dt>
                      <dd className="font-mono text-slate-800 dark:text-slate-200">
                        {ctx.profile.phoneNumber ?? '—'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500 dark:text-slate-400">
                        Country
                      </dt>
                      <dd className="font-mono text-slate-800 dark:text-slate-200">
                        {ctx.profile.countryCode ?? '—'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500 dark:text-slate-400">
                        Salary Account Status
                      </dt>
                      <dd className="font-semibold capitalize text-slate-900 dark:text-white">
                        {ctx.salaryAccount.status.replace(/_/g, ' ')}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500 dark:text-slate-400">
                        Account Number
                      </dt>
                      <dd className="font-mono font-semibold text-slate-900 dark:text-white">
                        {ctx.salaryAccount.accountNumber
                          ? maskAccountForDisplay(
                              ctx.salaryAccount.accountNumber,
                            )
                          : 'Not provisioned'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500 dark:text-slate-400">
                        Bank Name
                      </dt>
                      <dd className="font-medium text-slate-800 dark:text-slate-200">
                        {ctx.salaryAccount.bankName ?? '—'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500 dark:text-slate-400">
                        Employer / Source
                      </dt>
                      <dd className="font-medium text-slate-800 dark:text-slate-200">
                        {detailData.salaryProfile.employerName ?? 'Not set'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500 dark:text-slate-400">
                        Expected Salary
                      </dt>
                      <dd className="font-mono font-semibold text-slate-900 dark:text-white">
                        {detailData.salaryProfile.expectedMonthlySalaryMinor
                          ? formatNgnFromMinor(
                              detailData.salaryProfile
                                .expectedMonthlySalaryMinor,
                            )
                          : 'Not set'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500 dark:text-slate-400">
                        Expected Payday
                      </dt>
                      <dd className="font-mono text-slate-800 dark:text-slate-200">
                        {detailData.salaryProfile.paydayDayOfMonth
                          ? `Day ${detailData.salaryProfile.paydayDayOfMonth} of month`
                          : 'Not set'}
                      </dd>
                    </div>
                  </dl>
                </Surface>
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  // =========================================================================
  // Section 2A: Platform-Wide Transactions Explorer (FR-31)
  // =========================================================================
  if (activeSection === 'transactions') {
    return (
      <AdminTransactionsPanel
        customers={customers}
        onNavigateOverview={() => onSelectSection?.('overview')}
        onInspectCustomer={(profileId) => void inspectCustomer(profileId)}
      />
    );
  }

  // =========================================================================
  // Section 2B: Sandbox Test Runs & Activity History (FR-32)
  // =========================================================================
  if (activeSection === 'test-runs') {
    return (
      <AdminTestRunsPanel
        onNavigateOverview={() => onSelectSection?.('overview')}
        onInspectCustomer={(profileId) => void inspectCustomer(profileId)}
      />
    );
  }

  // =========================================================================
  // Section 2C: Sandbox Funding Requests Review Queue
  // =========================================================================
  if (activeSection === 'funding-requests') {
    return (
      <AdminFundingRequestsPanel
        onNavigateOverview={() => onSelectSection?.('overview')}
        onInspectCustomer={(profileId) => void inspectCustomer(profileId)}
      />
    );
  }

  // =========================================================================
  // Section 2D: Batch 3C — External Beneficiary Payouts (HePaid Sandbox)
  // =========================================================================
  if (activeSection === 'payouts') {
    return (
      <AdminPayoutsPanel
        onNavigateOverview={() => onSelectSection?.('overview')}
      />
    );
  }

  // =========================================================================
  // Section 3: Figma P63 — Admin Settings & Governance
  // =========================================================================
  if (activeSection === 'settings') {
    const adminInitials = authContext
      ? `${authContext.profile.firstName.charAt(0)}${authContext.profile.lastName.charAt(0)}`.toUpperCase()
      : 'AD';

    return (
      <div className="space-y-6">
        <div>
          <nav
            aria-label="Breadcrumb"
            className="mb-1.5 flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"
          >
            <button
              type="button"
              onClick={() => onSelectSection?.('overview')}
              className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              Overview
            </button>
            <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
            <span className="font-medium text-slate-800 dark:text-slate-200">
              Settings
            </span>
          </nav>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Administrator Settings
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            Role-based access controls, audit posture, and platform governance
            details.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <IceCard className="lg:col-span-5 p-6 space-y-5">
            <div className="flex items-center gap-3.5">
              <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-[#0B1E3D] dark:bg-[#132944] text-lg font-bold text-white dark:text-[#7DD3FC]">
                {adminInitials}
              </div>
              <div className="min-w-0">
                <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white truncate">
                  {authContext?.profile.firstName}{' '}
                  {authContext?.profile.lastName}
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-300 truncate">
                  {authContext?.profile.email}
                </p>
                <span className="mt-1.5 inline-flex items-center gap-1 rounded-full bg-white/90 dark:bg-[#132944] border border-[#CBE4FF] dark:border-[#1E446E] px-2.5 py-0.5 text-[11px] font-semibold capitalize text-[#0F84D4] dark:text-[#7DD3FC]">
                  <ShieldCheck className="h-3 w-3" />
                  {authContext?.role.replace('_', ' ')}
                </span>
              </div>
            </div>

            <dl className="pt-4 border-t border-[#CBE4FF]/80 dark:border-[#22344D] space-y-3 text-xs">
              <div className="flex justify-between gap-2">
                <dt className="text-slate-600 dark:text-slate-300">
                  Database Security
                </dt>
                <dd className="font-semibold text-emerald-700 dark:text-emerald-300">
                  PostgreSQL RLS Enforced
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-600 dark:text-slate-300">
                  Bootstrap Lock
                </dt>
                <dd className="font-semibold text-slate-900 dark:text-white">
                  Permanently Locked
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-600 dark:text-slate-300">
                  Account Status
                </dt>
                <dd className="font-semibold capitalize text-slate-900 dark:text-white">
                  {authContext?.profile.accountStatus.replace(/_/g, ' ')}
                </dd>
              </div>
            </dl>
          </IceCard>

          <div className="lg:col-span-7 space-y-6">
            {/* Editable Administrator Profile (FR-33) */}
            <Surface className="p-6 space-y-4">
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white pb-3 border-b border-slate-200 dark:border-[#22344D]">
                Administrator Profile Details
              </h2>
              <form
                onSubmit={(e) => void handleSaveAdminProfile(e)}
                className="space-y-4"
              >
                {adminProfileNotice && (
                  <AlertBanner tone={adminProfileNotice.tone}>
                    {adminProfileNotice.text}
                  </AlertBanner>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <Label htmlFor="admin-prof-first">First Name</Label>
                    <Input
                      id="admin-prof-first"
                      value={adminFirstName}
                      onChange={(e) => setAdminFirstName(e.target.value)}
                      className="mt-1.5"
                      required
                    />
                  </div>
                  <div>
                    <Label htmlFor="admin-prof-last">Last Name</Label>
                    <Input
                      id="admin-prof-last"
                      value={adminLastName}
                      onChange={(e) => setAdminLastName(e.target.value)}
                      className="mt-1.5"
                      required
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <Label htmlFor="admin-prof-email">Email Address</Label>
                    <Input
                      id="admin-prof-email"
                      value={authContext?.profile.email ?? ''}
                      disabled
                      className="mt-1.5"
                    />
                  </div>
                  <div>
                    <Label htmlFor="admin-prof-phone">
                      Phone Number (Optional)
                    </Label>
                    <Input
                      id="admin-prof-phone"
                      type="tel"
                      value={adminPhone}
                      onChange={(e) => setAdminPhone(e.target.value)}
                      placeholder="+2348012345678"
                      className="mt-1.5 font-mono"
                    />
                  </div>
                </div>
                <div className="flex justify-end pt-2 border-t border-slate-100 dark:border-[#1E304A]">
                  <Button
                    type="submit"
                    size="sm"
                    isLoading={adminProfileSaving}
                    loadingLabel="Saving Profile..."
                  >
                    Save Profile Changes
                  </Button>
                </div>
              </form>
            </Surface>

            {/* Change Administrator Password (FR-33) */}
            <Surface className="p-6 space-y-4">
              <div className="flex items-center gap-2 pb-3 border-b border-slate-200 dark:border-[#22344D]">
                <KeyRound
                  className="h-4 w-4 text-[#1897EB] dark:text-[#55BCFB]"
                  aria-hidden="true"
                />
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Change Administrator Password
                </h2>
              </div>
              <form
                onSubmit={(e) => void handleChangeAdminPassword(e)}
                className="space-y-4"
              >
                {adminPwdNotice && (
                  <AlertBanner tone={adminPwdNotice.tone}>
                    {adminPwdNotice.text}
                  </AlertBanner>
                )}
                <div>
                  <Label htmlFor="admin-curr-pwd">Current Password</Label>
                  <Input
                    id="admin-curr-pwd"
                    type="password"
                    autoComplete="current-password"
                    value={adminCurrPwd}
                    onChange={(e) => setAdminCurrPwd(e.target.value)}
                    className="mt-1.5"
                    required
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <Label htmlFor="admin-new-pwd">New Password</Label>
                    <Input
                      id="admin-new-pwd"
                      type="password"
                      autoComplete="new-password"
                      value={adminNewPwd}
                      onChange={(e) => setAdminNewPwd(e.target.value)}
                      placeholder="10+ chars with symbols"
                      className="mt-1.5"
                      required
                    />
                  </div>
                  <div>
                    <Label htmlFor="admin-confirm-pwd">
                      Confirm New Password
                    </Label>
                    <Input
                      id="admin-confirm-pwd"
                      type="password"
                      autoComplete="new-password"
                      value={adminConfirmPwd}
                      onChange={(e) => setAdminConfirmPwd(e.target.value)}
                      className="mt-1.5"
                      required
                    />
                  </div>
                </div>
                <div className="flex justify-end pt-2 border-t border-slate-100 dark:border-[#1E304A]">
                  <Button
                    type="submit"
                    size="sm"
                    isLoading={adminPwdSaving}
                    loadingLabel="Updating Password..."
                  >
                    Update Password
                  </Button>
                </div>
              </form>
            </Surface>

            <Surface className="p-6 space-y-4">
              <div className="flex items-center gap-2.5 pb-3 border-b border-slate-200 dark:border-[#22344D]">
                <Building2
                  className="h-5 w-5 text-[#1897EB] dark:text-[#55BCFB]"
                  aria-hidden="true"
                />
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Platform Controls &amp; Providers
                </h2>
              </div>
              <ul className="space-y-3 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                <li>
                  ·{' '}
                  <strong className="text-slate-900 dark:text-white">
                    Identity &amp; KYC:
                  </strong>{' '}
                  Nigerian BVN/NIN verification with hosted active liveness
                  (Bytid) and government-photo face matching via a
                  provider-independent adapter layer. Raw BVN/NIN numbers and
                  biometric images are never persisted.
                </li>
                <li>
                  ·{' '}
                  <strong className="text-slate-900 dark:text-white">
                    Salary Collection Accounts:
                  </strong>{' '}
                  HePaid dedicated NGN virtual accounts provisioned strictly
                  after full KYC approval.
                </li>
                <li>
                  ·{' '}
                  <strong className="text-slate-900 dark:text-white">
                    Incoming Payment Confirmation &amp; Auto-Splits:
                  </strong>{' '}
                  HMAC-SHA256 raw-body webhook signature verification with
                  atomic database deduplication before ledger credit posting and
                  automatic priority-ordered split execution.
                </li>
                <li>
                  ·{' '}
                  <strong className="text-slate-900 dark:text-white">
                    External Beneficiary Payouts (Sandbox):
                  </strong>{' '}
                  Manual administrator-confirmed HePaid sandbox transfers with
                  bank account name resolution, idempotent operation references,
                  reconciliation, and balanced double-entry ledger settlement.
                </li>
              </ul>
            </Surface>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // Section 1: Figma P56 — Admin Overview
  // =========================================================================
  if (activeSection === 'overview') {
    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div>
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              {todayFormatted}
            </p>
            <h1 className="mt-1 font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
              {getGreetingByHour()}, {authContext?.profile.firstName ?? 'Admin'}
            </h1>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
              Live customer onboarding, Nigerian KYC readiness, and confirmed
              HePaid salary collection inflows.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => onSelectSection?.('payouts')}>
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
              <span>Beneficiary Payouts</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleReconcileDeposits()}
              isLoading={reconcilingDeposits}
              loadingLabel="Reconciling..."
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Reconcile Deposits</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onSelectSection?.('users')}
            >
              <Users className="h-4 w-4" aria-hidden="true" />
              <span>Manage Users</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onSelectSection?.('funding-requests')}
            >
              <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Funding Requests</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onSelectSection?.('transactions')}
            >
              <span>Transactions</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onSelectSection?.('test-runs')}
            >
              <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Test Runs</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void loadDirectory();
                void loadOverviewMetrics(metricsPeriod);
              }}
              isLoading={loading || metricsLoading}
              loadingLabel="Refreshing..."
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Refresh</span>
            </Button>
          </div>
        </div>

        {(error || metricsError) && (
          <AlertBanner tone="error" title="Could not load overview">
            {error ?? metricsError}
          </AlertBanner>
        )}

        {reconcileNotice && (
          <AlertBanner tone={reconcileNotice.tone} title={reconcileNotice.title}>
            {reconcileNotice.message}
          </AlertBanner>
        )}

        {/* FR-29: Explicit UTC Reporting Period Controls */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#E5ECF3] dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] px-4 py-3">
          <div className="text-xs text-slate-600 dark:text-slate-300">
            <span className="font-semibold text-slate-900 dark:text-white">
              Metrics Reporting Window (UTC):
            </span>{' '}
            {overviewMetrics
              ? overviewMetrics.dateFrom
                ? `${formatShortDate(overviewMetrics.dateFrom)} → ${formatShortDate(overviewMetrics.dateTo)}`
                : `All recorded history through ${formatShortDate(overviewMetrics.dateTo)}`
              : 'Loading window...'}
          </div>
          <div
            className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1"
            role="tablist"
            aria-label="Admin overview reporting period"
          >
            {(
              [
                { id: '7d', label: '7D' },
                { id: '30d', label: '30D' },
                { id: '90d', label: '90D' },
                { id: 'all', label: 'All Time' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={metricsPeriod === opt.id}
                onClick={() => setMetricsPeriod(opt.id)}
                className={`rounded-lg px-3 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                  metricsPeriod === opt.id
                    ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* FR-29 Primary KPIs: Customers, KYC, Provider vs Sandbox Inflows */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            {
              label: 'Total Customer Accounts',
              value: String(
                overviewMetrics?.users.totalCustomers ?? summary.totalCustomers,
              ),
              sub: `${overviewMetrics?.users.activeAccounts ?? 0} active · ${overviewMetrics?.users.closedAccounts ?? 0} closed · ${overviewMetrics?.users.verifiedEmails ?? summary.verifiedEmails} verified`,
            },
            {
              label: 'KYC Approved & Accounts',
              value: String(
                overviewMetrics?.users.kycApproved ?? summary.kycApproved,
              ),
              sub: `${overviewMetrics?.users.activeSalaryAccounts ?? summary.activeSalaryAccounts} active salary accts · ${overviewMetrics?.users.kycPendingOrInReview ?? summary.kycPending} pending`,
            },
            {
              label: 'Confirmed Provider Inflows',
              value: formatNgnFromMinor(
                overviewMetrics?.inflows.confirmedProviderMinor ?? 0,
              ),
              sub: `${overviewMetrics?.inflows.confirmedProviderCount ?? 0} HePaid inflows · ${overviewMetrics?.inflows.pendingCount ?? 0} pending · ${overviewMetrics?.inflows.failedOrReversedCount ?? 0} failed`,
            },
            {
              label: 'Simulated Sandbox Inflows',
              value: formatNgnFromMinor(
                overviewMetrics?.inflows.simulatedSandboxMinor ?? 0,
              ),
              sub: `${overviewMetrics?.inflows.simulatedSandboxCount ?? 0} admin test credits (clearly separated)`,
            },
          ].map((kpi) => (
            <IceCard key={kpi.label}>
              <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                {kpi.label}
              </p>
              {loading || metricsLoading ? (
                <Skeleton className="mt-2 h-8 w-24" />
              ) : (
                <>
                  <p className="mt-2 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                    {kpi.value}
                  </p>
                  <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
                    {kpi.sub}
                  </p>
                </>
              )}
            </IceCard>
          ))}
        </div>

        {/* FR-29 Operational Breakdown Row: Wallets & Rules, Split Executions, Payouts, Funding & Withdrawals */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <Surface className="p-4 space-y-1">
            <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Wallets &amp; Split Rules
            </p>
            {metricsLoading ? (
              <Skeleton className="h-6 w-24" />
            ) : (
              <>
                <p className="font-mono text-lg font-bold text-slate-900 dark:text-white">
                  {overviewMetrics?.destinationsAndRules.activeWallets ?? 0}{' '}
                  wallets ·{' '}
                  {overviewMetrics?.destinationsAndRules.activeSplitRules ?? 0}{' '}
                  active rules
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {overviewMetrics?.destinationsAndRules.draftSplitRules ?? 0}{' '}
                  draft ·{' '}
                  {overviewMetrics?.destinationsAndRules.pausedSplitRules ?? 0}{' '}
                  paused ·{' '}
                  {overviewMetrics?.destinationsAndRules.totalBeneficiaries ?? 0}{' '}
                  beneficiaries
                </p>
              </>
            )}
          </Surface>

          <Surface className="p-4 space-y-1">
            <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Split Executions (Period)
            </p>
            {metricsLoading ? (
              <Skeleton className="h-6 w-24" />
            ) : (
              <>
                <p className="font-mono text-lg font-bold text-slate-900 dark:text-white">
                  {formatNgnFromMinor(
                    overviewMetrics?.executions.totalAllocatedMinor ?? 0,
                  )}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {overviewMetrics?.executions.completedCount ?? 0} completed ·{' '}
                  {overviewMetrics?.executions.partiallyCompletedCount ?? 0}{' '}
                  partial · {overviewMetrics?.executions.failedCount ?? 0}{' '}
                  failed
                </p>
              </>
            )}
          </Surface>

          <Surface className="p-4 space-y-1">
            <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Beneficiary Payouts (Period)
            </p>
            {metricsLoading ? (
              <Skeleton className="h-6 w-24" />
            ) : (
              <>
                <p className="font-mono text-lg font-bold text-emerald-700 dark:text-emerald-300">
                  {formatNgnFromMinor(
                    overviewMetrics?.payouts.succeededMinor ?? 0,
                  )}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {overviewMetrics?.payouts.succeededCount ?? 0} settled ·{' '}
                  {overviewMetrics?.payouts.inFlightCount ?? 0} in-flight ·{' '}
                  {overviewMetrics?.payouts.failedOrRejectedCount ?? 0}{' '}
                  failed/rejected
                </p>
              </>
            )}
          </Surface>

          <Surface className="p-4 space-y-1">
            <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Funding Requests &amp; Withdrawals
            </p>
            {metricsLoading ? (
              <Skeleton className="h-6 w-24" />
            ) : (
              <>
                <p className="font-mono text-lg font-bold text-slate-900 dark:text-white">
                  {overviewMetrics?.fundingRequests.pendingCount ?? 0} pending
                  req
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {overviewMetrics?.walletWithdrawals.count ?? 0} wallet
                  withdrawals (
                  {formatNgnFromMinor(
                    overviewMetrics?.walletWithdrawals.totalMinor ?? 0,
                  )}
                  )
                </p>
              </>
            )}
          </Surface>
        </div>

        {/* Two searchable tables: Recent Users + Recent Confirmed Inflows (Figma P56) */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          <Surface className="overflow-hidden">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-6 py-4 border-b border-slate-200 dark:border-[#22344D]">
              <div className="flex items-center gap-3">
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Recent Users
                </h2>
                <button
                  type="button"
                  onClick={() => onSelectSection?.('users')}
                  className="text-xs font-semibold text-[#1897EB] dark:text-[#55BCFB] hover:text-[#0F84D4] dark:hover:text-[#7DD3FC] cursor-pointer"
                >
                  View all
                </button>
              </div>
              <div className="relative w-full sm:w-48">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
                <Input
                  value={overviewUserSearch}
                  onChange={(e) => setOverviewUserSearch(e.target.value)}
                  placeholder="Search user..."
                  className="h-8 pl-8 text-xs"
                />
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/80 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                    <th className="py-3 px-6">User</th>
                    <th className="py-3 px-4">KYC Status</th>
                    <th className="py-3 px-4">Salary Account</th>
                    <th className="py-3 px-6 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
                  {loading ? (
                    Array.from({ length: 4 }).map((_, i) => (
                      <tr key={i}>
                        <td colSpan={4} className="py-3.5 px-6">
                          <Skeleton className="h-5 w-full" />
                        </td>
                      </tr>
                    ))
                  ) : filteredOverviewUsers.length === 0 ? (
                    <tr>
                      <td
                        colSpan={4}
                        className="py-10 px-6 text-center text-slate-500 dark:text-slate-400"
                      >
                        No matching customer accounts found.
                      </td>
                    </tr>
                  ) : (
                    filteredOverviewUsers.slice(0, 6).map((row) => (
                      <tr
                        key={row.id}
                        className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D]"
                      >
                        <td className="py-3 px-6">
                          <p className="font-semibold text-slate-900 dark:text-white">
                            {row.firstName} {row.lastName}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            {row.email}
                          </p>
                        </td>
                        <td className="py-3 px-4">
                          <span
                            className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                              row.kycOverallStatus === 'APPROVED'
                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                                : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                            }`}
                          >
                            {formatLabel(row.kycOverallStatus)}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                          {row.salaryAccountNumber ? (
                            <span className="font-mono text-slate-900 dark:text-white">
                              {maskAccountForDisplay(row.salaryAccountNumber)}
                            </span>
                          ) : (
                            formatLabel(row.salaryAccountStatus)
                          )}
                        </td>
                        <td className="py-3 px-6 text-right">
                          <button
                            type="button"
                            onClick={() => void inspectCustomer(row.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-[#263B59] px-2.5 py-1 font-semibold text-slate-700 dark:text-slate-200 hover:border-[#2DA9F8] hover:text-[#0F84D4] dark:hover:text-[#55BCFB] cursor-pointer"
                          >
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>View</span>
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </Surface>

          <Surface className="overflow-hidden">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-6 py-4 border-b border-slate-200 dark:border-[#22344D]">
              <div>
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Recent Confirmed Salary Inflows
                </h2>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Read-only HePaid webhook-confirmed deposits
                </p>
              </div>
              <div className="relative w-full sm:w-48">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
                <Input
                  value={overviewInflowSearch}
                  onChange={(e) => setOverviewInflowSearch(e.target.value)}
                  placeholder="Search inflow ref..."
                  className="h-8 pl-8 text-xs"
                />
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/80 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                    <th className="py-3 px-6">Customer</th>
                    <th className="py-3 px-4">Reference</th>
                    <th className="py-3 px-4 text-right">Amount</th>
                    <th className="py-3 px-6 text-right">Confirmed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
                  {loading ? (
                    Array.from({ length: 4 }).map((_, i) => (
                      <tr key={i}>
                        <td colSpan={4} className="py-3.5 px-6">
                          <Skeleton className="h-5 w-full" />
                        </td>
                      </tr>
                    ))
                  ) : filteredOverviewInflows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={4}
                        className="py-10 px-6 text-center text-slate-500 dark:text-slate-400"
                      >
                        No confirmed salary inflows recorded yet. Confirmed
                        HePaid webhook credits appear here automatically.
                      </td>
                    </tr>
                  ) : (
                    filteredOverviewInflows.slice(0, 6).map((inf) => (
                      <tr
                        key={inf.id}
                        className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D]"
                      >
                        <td className="py-3 px-6">
                          <button
                            type="button"
                            onClick={() => void inspectCustomer(inf.profileId)}
                            className="text-left hover:text-[#1897EB] dark:hover:text-[#55BCFB] cursor-pointer"
                          >
                            <p className="font-semibold text-slate-900 dark:text-white">
                              {inf.customerName}
                            </p>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                              {inf.payerName ?? inf.customerEmail}
                            </p>
                          </button>
                        </td>
                        <td className="py-3 px-4 font-mono text-slate-600 dark:text-slate-300">
                          {inf.providerTransactionRef}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-semibold text-emerald-700 dark:text-emerald-300 tabular-nums">
                          +{formatNgnFromMinor(inf.amountMinor)}
                        </td>
                        <td className="py-3 px-6 text-right font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                          {formatDateTime(inf.confirmedAt ?? inf.createdAt)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </Surface>
        </div>
      </div>
    );
  }

  // =========================================================================
  // Section 2: Figma P57 — Manage Users Directory (NO Pay Salary button)
  // =========================================================================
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
              onClick={() => onSelectSection?.('overview')}
              className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              Overview
            </button>
            <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
            <span className="font-medium text-slate-800 dark:text-slate-200">
              Manage Users
            </span>
          </nav>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Manage Users
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            Inspect customer onboarding status, KYC checks, dedicated salary
            accounts, and confirmed inflows.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void loadDirectory()}
          isLoading={loading}
          loadingLabel="Refreshing..."
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </div>

      {error && (
        <AlertBanner tone="error" title="Could not load user directory">
          {error}
        </AlertBanner>
      )}

      {/* 3 IceCard Directory KPIs (Figma P57) */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {[
          { label: 'Total Registered Users', value: summary.totalCustomers },
          { label: 'KYC Approved', value: summary.kycApproved },
          {
            label: 'Active Salary Accounts',
            value: summary.activeSalaryAccounts,
          },
        ].map((metric) => (
          <IceCard key={metric.label}>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
              {metric.label}
            </p>
            {loading ? (
              <Skeleton className="mt-2 h-7 w-14" />
            ) : (
              <p className="mt-2 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                {metric.value}
              </p>
            )}
          </IceCard>
        ))}
      </div>

      <Surface className="overflow-hidden">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-200 dark:border-[#22344D] p-4 sm:px-6">
          <div className="relative flex-1 max-w-sm">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 dark:text-slate-500"
              aria-hidden="true"
            />
            <Input
              aria-label="Search users by name, email, country, or salary account"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setUsersPage(1);
              }}
              placeholder="Search name, email, country, or NUBAN..."
              className="h-9 pl-9 text-xs"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Verification Status Filter (Figma P57) */}
            <div
              className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1"
              role="tablist"
              aria-label="Filter by KYC verification status"
            >
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'verified', label: 'Verified' },
                  { id: 'unverified', label: 'Unverified' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={kycFilter === tab.id}
                  onClick={() => {
                    setKycFilter(tab.id);
                    setUsersPage(1);
                  }}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                    kycFilter === tab.id
                      ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Role Filter */}
            <div
              className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1"
              role="tablist"
              aria-label="Filter account role"
            >
              {(
                [
                  { id: 'customer', label: 'Customers' },
                  { id: 'admin', label: 'Admins' },
                  { id: 'all', label: 'All Roles' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={roleFilter === tab.id}
                  onClick={() => {
                    setRoleFilter(tab.id);
                    setUsersPage(1);
                  }}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                    roleFilter === tab.id
                      ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/80 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                <th className="py-3 px-6">Account Holder</th>
                <th className="py-3 px-4">Country</th>
                <th className="py-3 px-4">Date Joined</th>
                <th className="py-3 px-4">KYC Verification</th>
                <th className="py-3 px-4">Salary Account</th>
                <th className="py-3 px-4 text-right">Confirmed Inflows</th>
                <th className="py-3 px-4 text-right">Expected Salary</th>
                <th className="py-3 px-6 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
              {loading ? (
                Array.from({ length: 4 }).map((_, idx) => (
                  <tr key={idx}>
                    <td className="py-3.5 px-6" colSpan={8}>
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : pagedDirectory.length === 0 ? (
                <tr>
                  <td
                    colSpan={8}
                    className="py-12 px-6 text-center text-sm text-slate-500 dark:text-slate-400"
                  >
                    No matching accounts found.
                  </td>
                </tr>
              ) : (
                pagedDirectory.map((row) => (
                  <tr
                    key={row.id}
                    className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D] transition-colors"
                  >
                    <td className="py-3.5 px-6">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        {row.firstName} {row.lastName}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {row.email}
                        {row.role !== 'customer'
                          ? ` · ${formatLabel(row.role)}`
                          : ''}
                      </p>
                    </td>
                    <td className="py-3.5 px-4 font-mono text-slate-700 dark:text-slate-200">
                      {row.countryCode ?? '—'}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatShortDate(row.createdAt)}
                    </td>
                    <td className="py-3.5 px-4">
                      <p
                        className={`font-semibold ${
                          row.kycOverallStatus === 'APPROVED'
                            ? 'text-emerald-700 dark:text-emerald-300'
                            : 'text-slate-800 dark:text-slate-200'
                        }`}
                      >
                        {formatLabel(row.kycOverallStatus)}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {row.kycIdentityType ?? 'ID'}:{' '}
                        {formatLabel(row.kycIdentityStatus)} · Liveness:{' '}
                        {formatLabel(row.kycLivenessStatus)}
                      </p>
                    </td>
                    <td className="py-3.5 px-4">
                      <p className="font-mono font-medium text-slate-900 dark:text-white">
                        {row.salaryAccountNumber
                          ? maskAccountForDisplay(row.salaryAccountNumber)
                          : formatLabel(row.salaryAccountStatus)}
                      </p>
                      {row.salaryAccountBankName && (
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {row.salaryAccountBankName}
                        </p>
                      )}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                      {formatNgnFromMinor(row.totalConfirmedInflowsMinor)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-slate-700 dark:text-slate-200 tabular-nums">
                      {row.expectedMonthlySalaryMinor
                        ? formatNgnFromMinor(row.expectedMonthlySalaryMinor)
                        : '—'}
                      {row.paydayDayOfMonth && (
                        <p className="text-[11px] text-slate-400 dark:text-slate-500">
                          Day {row.paydayDayOfMonth}
                        </p>
                      )}
                    </td>
                    <td className="py-3.5 px-6 text-right">
                      <button
                        type="button"
                        onClick={() => void inspectCustomer(row.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-[#263B59] px-2.5 py-1.5 font-semibold text-slate-700 dark:text-slate-200 hover:border-[#2DA9F8] hover:text-[#0F84D4] dark:hover:text-[#55BCFB] cursor-pointer"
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

        <PaginationBar
          currentPage={usersPage}
          totalPages={usersTotalPages}
          totalItems={filteredDirectory.length}
          pageSize={PAGE_SIZE}
          onPageChange={setUsersPage}
        />
      </Surface>
    </div>
  );
}
