import * as React from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Building2,
  Eye,
  RefreshCw,
  Search,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { AdminPayoutsPanel } from './AdminPayoutsPanel.tsx';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import type {
  AdminCustomerDetailDTO,
  AdminCustomerOverviewDTO,
  AdminRecentInflowDTO,
} from '../../shared/types/domain.ts';
import {
  formatDateTime,
  formatNgnFromMinor,
  formatShortDate,
} from '../../shared/utilities/format.ts';
import {
  AlertBanner,
  Button,
  Input,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

type AdminSection = 'overview' | 'payouts' | 'users' | 'settings';
type CustomerDetailTab =
  | 'transactions'
  | 'splits'
  | 'wallets'
  | 'beneficiaries'
  | 'profile';

/**
 * Figma-aligned Administrator Console:
 * - p56: Admin Dashboard Overview (4 KPIs + Recent Users + Recent Confirmed Inflows)
 * - p57/p64: Manage Users directory (KPIs + Search + All/Verified/Unverified filter + Inspect action)
 * - p58–62: 5-tab User Detail drill-down (Transactions | Split Rules | Wallets | Beneficiaries | Profile & Verification)
 * - p63: Admin Settings & Governance overview
 *
 * Note on PRD alignment: PaySplit is a personal salary collection & splitting platform, not employer payroll software.
 * Accordingly, employer "Pay salary" disbursement triggers shown in Figma p56/p57/p64 are intentionally replaced
 * with real confirmed HePaid salary inflow tracking.
 */
export function AdminDashboardView({
  activeSection = 'overview',
  onSelectSection,
}: {
  activeSection?: AdminSection;
  onSelectSection?: (section: AdminSection) => void;
}) {
  const { authContext } = useAuth();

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

  // Directory filters (Figma p57/p64)
  const [query, setQuery] = React.useState('');
  const [kycFilter, setKycFilter] = React.useState<
    'all' | 'verified' | 'unverified'
  >('all');
  const [roleFilter, setRoleFilter] = React.useState<
    'customer' | 'admin' | 'all'
  >('customer');

  // Customer detail drill-down (Figma p58–62)
  const [selectedCustomerId, setSelectedCustomerId] = React.useState<
    string | null
  >(null);
  const [detailData, setDetailData] =
    React.useState<AdminCustomerDetailDTO | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [detailTab, setDetailTab] =
    React.useState<CustomerDetailTab>('transactions');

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

  React.useEffect(() => {
    void loadDirectory();
  }, [loadDirectory]);

  // Clear detail view when switching top-level admin sections
  React.useEffect(() => {
    setSelectedCustomerId(null);
    setDetailData(null);
    setDetailError(null);
  }, [activeSection]);

  const inspectCustomer = React.useCallback(async (profileId: string) => {
    setSelectedCustomerId(profileId);
    setDetailTab('transactions');
    setDetailLoading(true);
    setDetailError(null);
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

  const formatLabel = (raw: string) =>
    raw
      .split('_')
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase())
      .join(' ');

  const customerRowsOnly = customers.filter((c) => c.role === 'customer');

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

  // =========================================================================
  // Drill-down: Figma p58–62 Customer Detail (5 Tabs)
  // =========================================================================
  if (selectedCustomerId) {
    const ctx = detailData?.context;

    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setSelectedCustomerId(null);
                setDetailData(null);
              }}
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>Back to Users</span>
            </Button>
            <div>
              <h1 className="font-display text-xl sm:text-2xl font-bold text-slate-900">
                {ctx
                  ? `${ctx.profile.firstName} ${ctx.profile.lastName}`
                  : 'Customer Details'}
              </h1>
              {ctx && (
                <p className="text-xs text-slate-500">
                  {ctx.profile.email} · Joined{' '}
                  {formatShortDate(ctx.profile.createdAt)} · KYC{' '}
                  {formatLabel(ctx.kyc.overallStatus)}
                </p>
              )}
            </div>
          </div>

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

        {detailError && (
          <AlertBanner tone="error" title="Unable to load customer record">
            {detailError}
          </AlertBanner>
        )}

        {/* 4 Summary KPIs (Figma p58–62) */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {detailLoading || !detailData ? (
            Array.from({ length: 4 }).map((_, i) => (
              <Surface key={i} className="p-4">
                <Skeleton className="h-4 w-24" />
                <Skeleton className="mt-2 h-7 w-28" />
              </Surface>
            ))
          ) : (
            <>
              <Surface className="p-4">
                <p className="text-xs font-medium text-slate-500">
                  Confirmed Ledger Balance
                </p>
                <p className="mt-1.5 font-mono text-xl font-bold text-slate-900 tabular-nums">
                  {formatNgnFromMinor(detailData.confirmedBalanceMinor)}
                </p>
              </Surface>
              <Surface className="p-4">
                <p className="text-xs font-medium text-slate-500">
                  Active Wallets
                </p>
                <p className="mt-1.5 font-mono text-xl font-bold text-slate-900 tabular-nums">
                  {detailData.wallets.filter((w) => w.status === 'active').length}
                </p>
              </Surface>
              <Surface className="p-4">
                <p className="text-xs font-medium text-slate-500">
                  Active Split Rules
                </p>
                <p className="mt-1.5 font-mono text-xl font-bold text-slate-900 tabular-nums">
                  {
                    detailData.splitRules.filter((r) => r.status === 'active')
                      .length
                  }
                </p>
              </Surface>
              <Surface className="p-4">
                <p className="text-xs font-medium text-slate-500">
                  Saved Beneficiaries
                </p>
                <p className="mt-1.5 font-mono text-xl font-bold text-slate-900 tabular-nums">
                  {detailData.beneficiaries.length}
                </p>
              </Surface>
            </>
          )}
        </div>

        {/* 5 Tabs (Figma p58, p59, p60, p61, p62) */}
        <div
          className="flex flex-wrap items-center gap-1 border-b border-slate-200 pb-2"
          role="tablist"
          aria-label="Customer detail sections"
        >
          {(
            [
              { id: 'transactions', label: 'Transactions' },
              { id: 'splits', label: 'Split Rules' },
              { id: 'wallets', label: 'Wallets' },
              { id: 'beneficiaries', label: 'Beneficiaries' },
              { id: 'profile', label: 'Profile & Verification' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={detailTab === tab.id}
              onClick={() => setDetailTab(tab.id)}
              className={`rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors cursor-pointer ${
                detailTab === tab.id
                  ? 'bg-[#0B1E3D] text-white'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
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
            {/* Tab 1: Transactions (Figma p58) */}
            {detailTab === 'transactions' && (
              <Surface className="overflow-hidden">
                <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
                  <h2 className="font-display text-sm font-bold text-slate-900">
                    Ledger Transactions ({detailData.transactions.length})
                  </h2>
                  <p className="text-xs text-slate-500">
                    Total Confirmed Inflows:{' '}
                    <span className="font-mono font-semibold text-slate-900">
                      {formatNgnFromMinor(detailData.totalConfirmedInflowsMinor)}
                    </span>
                  </p>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                        <th className="py-3 px-6">Reference</th>
                        <th className="py-3 px-4">Title</th>
                        <th className="py-3 px-4">Destination</th>
                        <th className="py-3 px-4">Status</th>
                        <th className="py-3 px-4 text-right">Amount</th>
                        <th className="py-3 px-6 text-right">Date</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {detailData.transactions.length === 0 ? (
                        <tr>
                          <td
                            colSpan={6}
                            className="py-10 px-6 text-center text-slate-500"
                          >
                            No confirmed ledger transactions recorded yet for
                            this customer.
                          </td>
                        </tr>
                      ) : (
                        detailData.transactions.map((tx) => (
                          <tr key={tx.id} className="hover:bg-slate-50/70">
                            <td className="py-3 px-6 font-mono text-slate-700">
                              {tx.reference}
                            </td>
                            <td className="py-3 px-4 font-medium text-slate-900">
                              {tx.category}
                            </td>
                            <td className="py-3 px-4 text-slate-600">
                              {tx.destinationLabel}
                            </td>
                            <td className="py-3 px-4 font-medium capitalize text-emerald-700">
                              {tx.status}
                            </td>
                            <td
                              className={`py-3 px-4 text-right font-mono font-semibold tabular-nums ${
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
                            <td className="py-3 px-6 text-right font-mono text-slate-500">
                              {formatShortDate(tx.occurredAt)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </Surface>
            )}

            {/* Tab 2: Split Rules (Figma p59) */}
            {detailTab === 'splits' && (
              <Surface className="overflow-hidden">
                <div className="px-6 py-4 border-b border-slate-200">
                  <h2 className="font-display text-sm font-bold text-slate-900">
                    Configured Split Rules ({detailData.splitRules.length})
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                        <th className="py-3 px-6">Priority</th>
                        <th className="py-3 px-4">Rule Name</th>
                        <th className="py-3 px-4">Destination</th>
                        <th className="py-3 px-4">Allocation</th>
                        <th className="py-3 px-6 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {detailData.splitRules.length === 0 ? (
                        <tr>
                          <td
                            colSpan={5}
                            className="py-10 px-6 text-center text-slate-500"
                          >
                            No split rules configured yet.
                          </td>
                        </tr>
                      ) : (
                        detailData.splitRules.map((rule) => (
                          <tr key={rule.id}>
                            <td className="py-3 px-6 font-mono font-semibold text-slate-700">
                              #{rule.priority}
                            </td>
                            <td className="py-3 px-4 font-medium text-slate-900">
                              {rule.name}
                            </td>
                            <td className="py-3 px-4 text-slate-600">
                              {rule.destinationName} ({rule.destinationType})
                            </td>
                            <td className="py-3 px-4 font-mono font-semibold text-slate-900">
                              {rule.allocationMethod === 'percentage'
                                ? `${(rule.allocationValue / 100).toFixed(2)}%`
                                : formatNgnFromMinor(rule.allocationValue)}
                            </td>
                            <td className="py-3 px-6 text-right capitalize font-medium text-slate-700">
                              {rule.status}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </Surface>
            )}

            {/* Tab 3: Wallets (Figma p60) */}
            {detailTab === 'wallets' && (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {detailData.wallets.length === 0 ? (
                  <Surface className="md:col-span-2 lg:col-span-3 p-10 text-center text-sm text-slate-500">
                    This customer has not created any destination wallets yet.
                  </Surface>
                ) : (
                  detailData.wallets.map((w) => (
                    <Surface key={w.id} className="p-5 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className="h-3 w-3 rounded-full"
                            style={{ backgroundColor: w.accentColor }}
                          />
                          <h3 className="font-display text-sm font-bold text-slate-900">
                            {w.name}
                          </h3>
                        </div>
                        <span className="text-[11px] font-semibold uppercase text-slate-500">
                          {w.status}
                        </span>
                      </div>
                      <p className="text-xs text-slate-500">{w.category}</p>
                      <p className="font-mono text-xl font-bold text-slate-900 tabular-nums">
                        {formatNgnFromMinor(w.balanceMinor)}
                      </p>
                      {w.targetAmountMinor && (
                        <p className="text-xs text-slate-500">
                          Target:{' '}
                          <span className="font-mono font-medium text-slate-700">
                            {formatNgnFromMinor(w.targetAmountMinor)}
                          </span>
                        </p>
                      )}
                    </Surface>
                  ))
                )}
              </div>
            )}

            {/* Tab 4: Beneficiaries (Figma p61) */}
            {detailTab === 'beneficiaries' && (
              <Surface className="overflow-hidden">
                <div className="px-6 py-4 border-b border-slate-200">
                  <h2 className="font-display text-sm font-bold text-slate-900">
                    Saved Beneficiaries ({detailData.beneficiaries.length})
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                        <th className="py-3 px-6">Account Name</th>
                        <th className="py-3 px-4">Bank</th>
                        <th className="py-3 px-4">Account Number</th>
                        <th className="py-3 px-4">Category</th>
                        <th className="py-3 px-6 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {detailData.beneficiaries.length === 0 ? (
                        <tr>
                          <td
                            colSpan={5}
                            className="py-10 px-6 text-center text-slate-500"
                          >
                            No saved beneficiaries recorded for this customer.
                          </td>
                        </tr>
                      ) : (
                        detailData.beneficiaries.map((b) => (
                          <tr key={b.id}>
                            <td className="py-3 px-6 font-medium text-slate-900">
                              {b.accountName}
                            </td>
                            <td className="py-3 px-4 text-slate-600">
                              {b.bankName}
                            </td>
                            <td className="py-3 px-4 font-mono text-slate-800">
                              {b.accountNumber.length > 4
                                ? `••••••${b.accountNumber.slice(-4)}`
                                : b.accountNumber}
                            </td>
                            <td className="py-3 px-4 text-slate-600">
                              {b.category}
                            </td>
                            <td className="py-3 px-6 text-right capitalize font-medium text-slate-700">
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

            {/* Tab 5: Profile & Verification (Figma p62) */}
            {detailTab === 'profile' && ctx && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <Surface className="p-6 space-y-4">
                  <h2 className="font-display text-sm font-bold text-slate-900 pb-3 border-b border-slate-200">
                    Identity, Verification &amp; KYC Audit
                  </h2>
                  <dl className="space-y-2.5 text-xs">
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Overall KYC Status</dt>
                      <dd className="font-semibold text-slate-900">
                        {formatLabel(ctx.kyc.overallStatus)}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Identity Check</dt>
                      <dd className="font-medium text-slate-800">
                        {ctx.kyc.identityType ?? 'Not selected'} ·{' '}
                        {formatLabel(ctx.kyc.identityStatus)}
                        {ctx.kyc.identityMaskedValue
                          ? ` (${ctx.kyc.identityMaskedValue})`
                          : ''}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Biometric Liveness</dt>
                      <dd className="font-medium text-slate-800">
                        {formatLabel(ctx.kyc.livenessStatus)}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Face Match</dt>
                      <dd className="font-medium text-slate-800">
                        {formatLabel(ctx.kyc.faceMatchStatus)}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Phone</dt>
                      <dd className="font-mono text-slate-800">
                        {ctx.profile.phoneNumber ?? '—'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Country</dt>
                      <dd className="font-mono text-slate-800">
                        {ctx.profile.countryCode ?? '—'}
                      </dd>
                    </div>
                  </dl>

                  {detailData.kycAuditEvents.length > 0 && (
                    <div className="pt-3 border-t border-slate-100">
                      <p className="text-xs font-semibold text-slate-700 mb-2">
                        Recent KYC Audit Events
                      </p>
                      <ul className="space-y-1.5 text-[11px] text-slate-600">
                        {detailData.kycAuditEvents.slice(0, 6).map((evt) => (
                          <li
                            key={evt.id}
                            className="flex items-center justify-between gap-2"
                          >
                            <span>
                              {evt.summary} ({evt.nextOverallStatus})
                            </span>
                            <span className="font-mono text-slate-400">
                              {formatShortDate(evt.createdAt)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </Surface>

                <Surface className="p-6 space-y-4">
                  <h2 className="font-display text-sm font-bold text-slate-900 pb-3 border-b border-slate-200">
                    Dedicated HePaid Salary Account &amp; Income Profile
                  </h2>
                  <dl className="space-y-2.5 text-xs">
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Account Status</dt>
                      <dd className="font-semibold capitalize text-slate-900">
                        {ctx.salaryAccount.status.replace(/_/g, ' ')}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Account Number</dt>
                      <dd className="font-mono font-semibold text-slate-900">
                        {ctx.salaryAccount.accountNumber ?? 'Not provisioned'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Bank Name</dt>
                      <dd className="font-medium text-slate-800">
                        {ctx.salaryAccount.bankName ?? '—'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Employer / Source</dt>
                      <dd className="font-medium text-slate-800">
                        {detailData.salaryProfile.employerName ?? 'Not set'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Expected Salary</dt>
                      <dd className="font-mono font-semibold text-slate-900">
                        {detailData.salaryProfile.expectedMonthlySalaryMinor
                          ? formatNgnFromMinor(
                              detailData.salaryProfile
                                .expectedMonthlySalaryMinor,
                            )
                          : 'Not set'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-500">Expected Payday</dt>
                      <dd className="font-mono text-slate-800">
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
  // Section 2: Batch 3C — External Beneficiary Payouts (HePaid Sandbox)
  // =========================================================================
  if (activeSection === 'payouts') {
    return <AdminPayoutsPanel />;
  }

  // =========================================================================
  // Section 3: Figma p63 — Admin Settings & Governance
  // =========================================================================
  if (activeSection === 'settings') {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Administrator Settings
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Role-based access controls, audit posture, and platform governance
            details.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Surface className="p-6 space-y-4">
            <div className="flex items-center gap-2.5 pb-3 border-b border-slate-200">
              <ShieldCheck
                className="h-5 w-5 text-blue-600"
                aria-hidden="true"
              />
              <h2 className="font-display text-base font-bold text-slate-900">
                Active Administrator Session
              </h2>
            </div>
            <dl className="space-y-3 text-sm">
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Administrator</dt>
                <dd className="font-semibold text-slate-900">
                  {authContext?.profile.firstName}{' '}
                  {authContext?.profile.lastName}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Email</dt>
                <dd className="font-mono text-xs text-slate-700">
                  {authContext?.profile.email}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">RBAC Role</dt>
                <dd className="font-semibold capitalize text-blue-700">
                  {authContext?.role.replace('_', ' ')}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Database Security</dt>
                <dd className="font-medium text-emerald-700">
                  PostgreSQL RLS Enforced
                </dd>
              </div>
            </dl>
          </Surface>

          <Surface className="p-6 space-y-4">
            <div className="flex items-center gap-2.5 pb-3 border-b border-slate-200">
              <Building2
                className="h-5 w-5 text-blue-600"
                aria-hidden="true"
              />
              <h2 className="font-display text-base font-bold text-slate-900">
                Platform Controls &amp; Providers
              </h2>
            </div>
            <ul className="space-y-2.5 text-xs text-slate-600 leading-relaxed">
              <li>
                · <strong className="text-slate-900">Identity &amp; KYC:</strong>{' '}
                Nigerian BVN/NIN verification with hosted active liveness
                (Bytid) and government-photo face matching via a
                provider-independent adapter layer. Raw BVN/NIN numbers and
                biometric images are never persisted.
              </li>
              <li>
                ·{' '}
                <strong className="text-slate-900">
                  Salary Collection Accounts:
                </strong>{' '}
                HePaid dedicated NGN virtual accounts provisioned strictly after
                full KYC approval.
              </li>
              <li>
                ·{' '}
                <strong className="text-slate-900">
                  Incoming Payment Confirmation:
                </strong>{' '}
                HMAC-SHA256 raw-body webhook signature verification with atomic
                database deduplication before ledger credit posting.
              </li>
              <li>
                ·{' '}
                <strong className="text-slate-900">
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
    );
  }

  // =========================================================================
  // Section 1: Figma p56 — Admin Overview
  // =========================================================================
  if (activeSection === 'overview') {
    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div>
            <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
              Operations Overview
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Live customer onboarding, Nigerian KYC readiness, and confirmed
              HePaid salary collection inflows.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              onClick={() => onSelectSection?.('payouts')}
            >
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
              <span>Beneficiary Payouts</span>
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
              onClick={() => void loadDirectory()}
              isLoading={loading}
              loadingLabel="Refreshing..."
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Refresh</span>
            </Button>
          </div>
        </div>

        {error && (
          <AlertBanner tone="error" title="Could not load overview">
            {error}
          </AlertBanner>
        )}

        {/* 4 Overview KPIs (Figma p56 adapted to PaySplit PRD) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            {
              label: 'Total Users',
              value: String(summary.totalCustomers),
              sub: `${summary.verifiedEmails} emails verified`,
            },
            {
              label: 'Verified Users (KYC Approved)',
              value: String(summary.kycApproved),
              sub: `${summary.activeSalaryAccounts} active salary accounts`,
            },
            {
              label: 'Pending Verification',
              value: String(summary.kycPending),
              sub: `${summary.profileBasicsCompleted} profile basics done`,
            },
            {
              label: 'Total Confirmed Inflows',
              value: formatNgnFromMinor(summary.totalConfirmedInflowsMinor),
              sub: 'Webhook-confirmed HePaid credits',
            },
          ].map((kpi) => (
            <Surface key={kpi.label} className="p-5">
              <p className="text-xs font-medium text-slate-500">{kpi.label}</p>
              {loading ? (
                <Skeleton className="mt-2 h-8 w-24" />
              ) : (
                <>
                  <p className="mt-2 font-mono text-2xl font-bold text-slate-900 tabular-nums">
                    {kpi.value}
                  </p>
                  <p className="mt-1 text-xs text-slate-500">{kpi.sub}</p>
                </>
              )}
            </Surface>
          ))}
        </div>

        {/* Two tables: Recent Users + Recent Confirmed Inflows (Figma p56) */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          <Surface className="overflow-hidden">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
              <h2 className="font-display text-base font-bold text-slate-900">
                Recent Users
              </h2>
              <button
                type="button"
                onClick={() => onSelectSection?.('users')}
                className="text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
              >
                View all
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-600">
                    <th className="py-3 px-6">User</th>
                    <th className="py-3 px-4">KYC Status</th>
                    <th className="py-3 px-4">Salary Account</th>
                    <th className="py-3 px-6 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {loading ? (
                    Array.from({ length: 4 }).map((_, i) => (
                      <tr key={i}>
                        <td colSpan={4} className="py-3.5 px-6">
                          <Skeleton className="h-5 w-full" />
                        </td>
                      </tr>
                    ))
                  ) : customerRowsOnly.length === 0 ? (
                    <tr>
                      <td
                        colSpan={4}
                        className="py-10 px-6 text-center text-slate-500"
                      >
                        No customer accounts registered yet.
                      </td>
                    </tr>
                  ) : (
                    customerRowsOnly.slice(0, 6).map((row) => (
                      <tr key={row.id} className="hover:bg-blue-50/30">
                        <td className="py-3 px-6">
                          <p className="font-semibold text-slate-900">
                            {row.firstName} {row.lastName}
                          </p>
                          <p className="text-[11px] text-slate-500">
                            {row.email}
                          </p>
                        </td>
                        <td className="py-3 px-4 font-medium text-slate-700">
                          {formatLabel(row.kycOverallStatus)}
                        </td>
                        <td className="py-3 px-4 text-slate-600">
                          {row.salaryAccountNumber ? (
                            <span className="font-mono text-slate-900">
                              {row.salaryAccountNumber}
                            </span>
                          ) : (
                            formatLabel(row.salaryAccountStatus)
                          )}
                        </td>
                        <td className="py-3 px-6 text-right">
                          <button
                            type="button"
                            onClick={() => void inspectCustomer(row.id)}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 font-semibold text-slate-700 hover:border-blue-300 hover:text-blue-700 cursor-pointer"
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

          <Surface className="overflow-hidden">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
              <h2 className="font-display text-base font-bold text-slate-900">
                Recent Confirmed Salary Inflows
              </h2>
              <span className="text-xs text-slate-500">HePaid Webhooks</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-600">
                    <th className="py-3 px-6">Customer</th>
                    <th className="py-3 px-4">Reference</th>
                    <th className="py-3 px-4 text-right">Amount</th>
                    <th className="py-3 px-6 text-right">Confirmed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {loading ? (
                    Array.from({ length: 4 }).map((_, i) => (
                      <tr key={i}>
                        <td colSpan={4} className="py-3.5 px-6">
                          <Skeleton className="h-5 w-full" />
                        </td>
                      </tr>
                    ))
                  ) : recentInflows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={4}
                        className="py-10 px-6 text-center text-slate-500"
                      >
                        No confirmed salary inflows received yet. Confirmed
                        HePaid webhook credits appear here automatically.
                      </td>
                    </tr>
                  ) : (
                    recentInflows.slice(0, 6).map((inf) => (
                      <tr key={inf.id} className="hover:bg-blue-50/30">
                        <td className="py-3 px-6">
                          <button
                            type="button"
                            onClick={() => void inspectCustomer(inf.profileId)}
                            className="text-left hover:text-blue-700 cursor-pointer"
                          >
                            <p className="font-semibold text-slate-900">
                              {inf.customerName}
                            </p>
                            <p className="text-[11px] text-slate-500">
                              {inf.payerName ?? inf.customerEmail}
                            </p>
                          </button>
                        </td>
                        <td className="py-3 px-4 font-mono text-slate-600">
                          {inf.providerTransactionRef}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-semibold text-emerald-700 tabular-nums">
                          +{formatNgnFromMinor(inf.amountMinor)}
                        </td>
                        <td className="py-3 px-6 text-right font-mono text-slate-500 whitespace-nowrap">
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
  // Section 2: Figma p57 / p64 — Manage Users Directory
  // =========================================================================
  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Manage Users
          </h1>
          <p className="mt-1 text-sm text-slate-600">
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

      {/* 3 Directory KPIs (Figma p57) */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {[
          { label: 'Total Registered Users', value: summary.totalCustomers },
          { label: 'KYC Approved', value: summary.kycApproved },
          {
            label: 'Active Salary Accounts',
            value: summary.activeSalaryAccounts,
          },
        ].map((metric) => (
          <Surface key={metric.label} className="p-5">
            <p className="text-xs font-medium text-slate-500">{metric.label}</p>
            {loading ? (
              <Skeleton className="mt-2 h-7 w-14" />
            ) : (
              <p className="mt-2 font-mono text-2xl font-bold text-slate-900 tabular-nums">
                {metric.value}
              </p>
            )}
          </Surface>
        ))}
      </div>

      <Surface className="overflow-hidden">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-200 p-4 sm:px-6">
          <div className="relative flex-1 max-w-sm">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400"
              aria-hidden="true"
            />
            <Input
              aria-label="Search users by name, email, country, or salary account"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search name, email, country, or NUBAN..."
              className="h-9 pl-9 text-xs"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Verification Status Filter (Figma p57/p64) */}
            <div
              className="flex items-center gap-1 rounded-lg bg-slate-100 p-1"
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
                  onClick={() => setKycFilter(tab.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    kycFilter === tab.id
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Role Filter */}
            <div
              className="flex items-center gap-1 rounded-lg bg-slate-100 p-1"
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
                  onClick={() => setRoleFilter(tab.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    roleFilter === tab.id
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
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
              <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-600">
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
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading ? (
                Array.from({ length: 4 }).map((_, idx) => (
                  <tr key={idx}>
                    <td className="py-3.5 px-6" colSpan={8}>
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : filteredDirectory.length === 0 ? (
                <tr>
                  <td
                    colSpan={8}
                    className="py-12 px-6 text-center text-sm text-slate-500"
                  >
                    No matching accounts found.
                  </td>
                </tr>
              ) : (
                filteredDirectory.map((row) => (
                  <tr
                    key={row.id}
                    className="hover:bg-blue-50/30 transition-colors"
                  >
                    <td className="py-3.5 px-6">
                      <p className="font-semibold text-slate-900">
                        {row.firstName} {row.lastName}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {row.email}
                        {row.role !== 'customer'
                          ? ` · ${formatLabel(row.role)}`
                          : ''}
                      </p>
                    </td>
                    <td className="py-3.5 px-4 font-mono text-slate-700">
                      {row.countryCode ?? '—'}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-slate-500 whitespace-nowrap">
                      {formatShortDate(row.createdAt)}
                    </td>
                    <td className="py-3.5 px-4">
                      <p
                        className={`font-semibold ${
                          row.kycOverallStatus === 'APPROVED'
                            ? 'text-emerald-700'
                            : 'text-slate-800'
                        }`}
                      >
                        {formatLabel(row.kycOverallStatus)}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {row.kycIdentityType ?? 'ID'}:{' '}
                        {formatLabel(row.kycIdentityStatus)} · Liveness:{' '}
                        {formatLabel(row.kycLivenessStatus)}
                      </p>
                    </td>
                    <td className="py-3.5 px-4">
                      <p className="font-mono font-medium text-slate-900">
                        {row.salaryAccountNumber ??
                          formatLabel(row.salaryAccountStatus)}
                      </p>
                      {row.salaryAccountBankName && (
                        <p className="text-[11px] text-slate-500">
                          {row.salaryAccountBankName}
                        </p>
                      )}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono font-semibold text-slate-900 tabular-nums">
                      {formatNgnFromMinor(row.totalConfirmedInflowsMinor)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-slate-700 tabular-nums">
                      {row.expectedMonthlySalaryMinor
                        ? formatNgnFromMinor(row.expectedMonthlySalaryMinor)
                        : '—'}
                      {row.paydayDayOfMonth && (
                        <p className="text-[11px] text-slate-400">
                          Day {row.paydayDayOfMonth}
                        </p>
                      )}
                    </td>
                    <td className="py-3.5 px-6 text-right">
                      <button
                        type="button"
                        onClick={() => void inspectCustomer(row.id)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 font-semibold text-slate-700 hover:border-blue-300 hover:text-blue-700 cursor-pointer"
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
    </div>
  );
}
