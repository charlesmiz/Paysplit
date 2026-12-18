import * as React from 'react';
import {
  Building2,
  Check,
  CheckCircle2,
  Copy,
  RefreshCw,
  ShieldAlert,
  X,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, salaryAccountApi } from '../../lib/api-client.ts';
import type { SalaryAccountStatusResponseDTO } from '../../shared/types/domain.ts';
import {
  formatDateTime,
  formatNgnFromMinor,
} from '../../shared/utilities/format.ts';
import { AlertBanner, Button } from '../ui/primitives.tsx';

export function SalaryAccountModal({
  open,
  onClose,
  onNavigate,
  onUpdated,
}: {
  open: boolean;
  onClose: () => void;
  onNavigate: (path: string) => void;
  onUpdated?: () => void;
}) {
  const { authContext, setAuthContext } = useAuth();
  const [statusData, setStatusData] =
    React.useState<SalaryAccountStatusResponseDTO | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [provisioning, setProvisioning] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [reconciling, setReconciling] = React.useState(false);
  const [reconcileNotice, setReconcileNotice] = React.useState<{
    tone: 'success' | 'info' | 'warning';
    title: string;
    message: string;
  } | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);

  const loadStatus = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await salaryAccountApi.getStatus();
      setStatusData(res.data);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load salary collection account status.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (open) {
      setReconcileNotice(null);
      void loadStatus();
    }
  }, [open, loadStatus]);

  if (!open || !authContext) return null;

  const account = statusData?.salaryAccount ?? authContext.salaryAccount;
  const kycApproved = authContext.kyc.overallStatus === 'APPROVED';

  const handleProvision = async () => {
    setProvisioning(true);
    setError(null);
    setReconcileNotice(null);
    try {
      const res = await salaryAccountApi.provision();
      setAuthContext(res.data);
      await loadStatus();
      onUpdated?.();
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Could not provision dedicated salary collection account.',
      );
    } finally {
      setProvisioning(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      const res = await salaryAccountApi.refresh();
      setAuthContext(res.data);
      await loadStatus();
      onUpdated?.();
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to sync salary collection account status.',
      );
    } finally {
      setRefreshing(false);
    }
  };

  const handleCheckDeposits = async () => {
    setReconciling(true);
    setError(null);
    setReconcileNotice(null);
    try {
      const res = await salaryAccountApi.reconcile();
      const { reconciliation, salaryAccountStatus } = res.data;
      setStatusData(salaryAccountStatus);
      if (reconciliation.skippedDueToOverlap) {
        setReconcileNotice({
          tone: 'info',
          title: 'Deposit Check Already In Progress',
          message:
            'A reconciliation run is already active for this salary account. Please wait a moment and try again.',
        });
      } else if (reconciliation.newlyCreditedCount > 0) {
        setReconcileNotice({
          tone: 'success',
          title: `${reconciliation.newlyCreditedCount} New Deposit${reconciliation.newlyCreditedCount === 1 ? '' : 's'} Credited`,
          message: `Confirmed and credited ${formatNgnFromMinor(reconciliation.newlyCreditedNetMinor)} to your PaySplit ledger.`,
        });
        onUpdated?.();
      } else if (reconciliation.anomalyCount > 0) {
        setReconcileNotice({
          tone: 'warning',
          title: 'No New Eligible Deposits Found',
          message: `Scanned ${reconciliation.transactionsScanned} transaction${reconciliation.transactionsScanned === 1 ? '' : 's'} (${reconciliation.anomalyCount} flagged for review).`,
        });
      } else {
        setReconcileNotice({
          tone: 'info',
          title: 'No New Deposits Found',
          message:
            reconciliation.pendingSkippedCount > 0
              ? `No newly confirmed deposits yet (${reconciliation.pendingSkippedCount} still pending settlement at provider).`
              : `Your PaySplit ledger is up to date (${reconciliation.transactionsScanned} provider transaction${reconciliation.transactionsScanned === 1 ? '' : 's'} checked).`,
        });
      }
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to check HePaid for new deposits right now.',
      );
    } finally {
      setReconciling(false);
    }
  };

  const handleCopy = async () => {
    if (!account.accountNumber) return;
    try {
      await navigator.clipboard.writeText(account.accountNumber);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] p-6 shadow-xl max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Dedicated Salary Collection Account"
      >
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-50 dark:bg-[#132944] text-blue-600 dark:text-[#55BCFB]">
              <Building2 className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                Dedicated Salary Collection Account
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Share these bank details with your employer payroll to receive
                confirmed NGN salary deposits.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-[#192B47] hover:text-slate-600 dark:hover:text-white cursor-pointer"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-5 space-y-4">
          {error && (
            <AlertBanner tone="error" title="Salary Account Action Failed">
              {error}
            </AlertBanner>
          )}

          {reconcileNotice && (
            <AlertBanner
              tone={reconcileNotice.tone}
              title={reconcileNotice.title}
            >
              {reconcileNotice.message}
            </AlertBanner>
          )}

          {!kycApproved && (
            <AlertBanner tone="warning" title="KYC Verification Required First">
              <p>
                Pass Nigerian BVN or NIN verification, biometric liveness, and
                face matching before PaySplit can issue your dedicated HePaid
                sandbox collection account.
              </p>
              <Button
                size="sm"
                className="mt-3"
                onClick={() => {
                  onClose();
                  onNavigate('/onboarding');
                }}
              >
                Complete KYC Verification
              </Button>
            </AlertBanner>
          )}

          {kycApproved &&
            statusData &&
            !statusData.provider.configured &&
            account.status !== 'active' && (
              <AlertBanner
                tone="warning"
                title="HePaid Sandbox Provider Not Configured"
              >
                <p>
                  {statusData.provider.diagnosticMessage ?? (
                    <>
                      This server is missing required HePaid environment
                      variables:{' '}
                      <span className="font-mono font-semibold">
                        {statusData.provider.missingEnvVars.join(', ')}
                      </span>
                      . Configure them on the server to provision dedicated
                      sandbox virtual accounts.
                    </>
                  )}
                </p>
              </AlertBanner>
            )}

          {account.status === 'active' && account.accountNumber ? (
            <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/40 dark:bg-emerald-950/35 p-5 space-y-4">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                  Active Dedicated NUBAN ({account.currency})
                </span>
                <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                  {account.providerName?.toUpperCase() ?? 'HEPAID'}
                </span>
              </div>

              <dl className="space-y-3 text-sm">
                <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-emerald-100 dark:border-emerald-900/60">
                  <dt className="text-slate-600 dark:text-slate-300">Account Number</dt>
                  <dd className="flex items-center gap-2 font-mono text-base font-bold text-slate-900 dark:text-white tabular-nums">
                    <span>{account.accountNumber}</span>
                    <button
                      type="button"
                      onClick={() => void handleCopy()}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0F1A2B] px-2 py-1 text-xs font-sans font-medium text-slate-700 dark:text-slate-200 hover:text-blue-600 dark:hover:text-[#55BCFB] cursor-pointer"
                    >
                      {copied ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-emerald-100 dark:border-emerald-900/60">
                  <dt className="text-slate-600 dark:text-slate-300">Account Name</dt>
                  <dd className="font-semibold text-slate-900 dark:text-white text-right">
                    {account.accountName}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-emerald-100 dark:border-emerald-900/60">
                  <dt className="text-slate-600 dark:text-slate-300">Bank Name</dt>
                  <dd className="font-semibold text-slate-900 dark:text-white text-right">
                    {account.bankName}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-300">Confirmed Balance</dt>
                  <dd className="font-mono font-bold text-slate-900 dark:text-white tabular-nums">
                    {formatNgnFromMinor(statusData?.confirmedBalanceMinor ?? 0)}
                  </dd>
                </div>
              </dl>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Provisioned: {formatDateTime(account.provisionedAt)}
                </p>
                {account.providerName === 'sandbox_internal' ? (
                  <p className="text-[11px] font-medium text-amber-800 dark:text-amber-300">
                    Internal Sandbox Account · Credited via approved sandbox
                    funding requests or admin simulated pay-in.
                  </p>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      isLoading={refreshing}
                      loadingLabel="Syncing..."
                      onClick={() => void handleRefresh()}
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Sync Status</span>
                    </Button>
                    <Button
                      size="sm"
                      isLoading={reconciling}
                      loadingLabel="Checking..."
                      onClick={() => void handleCheckDeposits()}
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Check for Deposits</span>
                    </Button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] p-5 space-y-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
                <ShieldAlert
                  className="h-4 w-4 text-slate-500 dark:text-slate-400"
                  aria-hidden="true"
                />
                <span>
                  Status:{' '}
                  {account.status.replace(/_/g, ' ').replace(/\b\w/g, (c) =>
                    c.toUpperCase(),
                  )}
                </span>
              </div>
              {account.failureReason && (
                <p className="text-xs text-red-600 dark:text-red-400">{account.failureReason}</p>
              )}
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                PaySplit collects your salary directly into a dedicated NGN
                collection account rather than debiting your personal bank card.
                Deposits confirmed via HePaid webhooks automatically credit your
                PaySplit ledger.
              </p>

              {kycApproved && (
                <Button
                  className="w-full"
                  isLoading={provisioning || loading}
                  loadingLabel="Provisioning Dedicated Account..."
                  onClick={() => void handleProvision()}
                >
                  {account.status === 'failed'
                    ? 'Retry Provisioning Dedicated Salary Account'
                    : 'Provision Dedicated Salary Collection Account'}
                </Button>
              )}
            </div>
          )}

          {statusData && statusData.recentInflows.length > 0 && (
            <div className="space-y-2 pt-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Recent Confirmed Inflows
              </h3>
              <div className="divide-y divide-slate-100 dark:divide-[#1E304A] rounded-xl border border-slate-200 dark:border-[#22344D]">
                {statusData.recentInflows.slice(0, 5).map((inf) => (
                  <div
                    key={inf.id}
                    className="flex items-center justify-between px-3.5 py-2.5 text-xs"
                  >
                    <div>
                      <p className="font-semibold text-slate-900 dark:text-white">
                        {inf.payerName ?? 'Employer Payroll Deposit'}
                      </p>
                      <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {inf.providerTransactionRef} ·{' '}
                        {formatDateTime(inf.confirmedAt ?? inf.createdAt)}
                      </p>
                    </div>
                    <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                      +{formatNgnFromMinor(inf.amountMinor)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
