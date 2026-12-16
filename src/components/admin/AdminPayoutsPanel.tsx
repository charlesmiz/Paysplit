import * as React from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Building2,
  CheckCircle2,
  ChevronRight,
  Clock,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { adminPayoutsApi, ApiRequestError } from '../../lib/api-client.ts';
import type {
  AdminBeneficiaryPayoutDTO,
  AdminPayoutReservationItemDTO,
  AdminPayoutsOverviewDTO,
  BeneficiaryBankVerificationDTO,
  BeneficiaryPayoutStatus,
  PayoutBankOptionDTO,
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
  Select,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

function formatStatusLabel(status: string): string {
  return status
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

function getPayoutStatusTone(status: BeneficiaryPayoutStatus): string {
  switch (status) {
    case 'succeeded':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70';
    case 'initiated':
    case 'pending':
    case 'processing':
      return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/55 dark:text-amber-200 dark:border-amber-800/70';
    case 'failed':
    case 'rejected':
      return 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/55 dark:text-red-300 dark:border-red-800/70';
    case 'reversed':
      return 'bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-950/55 dark:text-purple-300 dark:border-purple-800/70';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
  }
}

function getReservationStatusTone(status: string): string {
  switch (status) {
    case 'paid':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70';
    case 'payout_initiated':
      return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/55 dark:text-amber-200 dark:border-amber-800/70';
    case 'reserved_pending_payout':
      return 'bg-[#EDF6FF] text-[#0F84D4] border-[#CBE4FF] dark:bg-[#132944] dark:text-[#7DD3FC] dark:border-[#1E446E]';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
  }
}

/**
 * Batch 3C External Beneficiary Payouts Console visually aligned with Figma Admin Portal.
 * Preserves 100% of sandbox-only guards, HePaid bank verification, explicit verified-name
 * confirmation, idempotency, reconciliation, and double-entry ledger settlement safeguards.
 */
export function AdminPayoutsPanel({
  onNavigateOverview,
}: {
  onNavigateOverview?: () => void;
}) {
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<{
    tone: 'success' | 'info' | 'warning' | 'error';
    title: string;
    message: string;
  } | null>(null);
  const [overview, setOverview] = React.useState<AdminPayoutsOverviewDTO | null>(
    null,
  );
  const [banks, setBanks] = React.useState<PayoutBankOptionDTO[]>([]);
  const [banksLoading, setBanksLoading] = React.useState(false);

  // Modal state for 2-step manual verification + explicit admin confirmation
  const [activeReservation, setActiveReservation] =
    React.useState<AdminPayoutReservationItemDTO | null>(null);
  const [selectedBankCode, setSelectedBankCode] = React.useState('');
  const [verifying, setVerifying] = React.useState(false);
  const [verification, setVerification] =
    React.useState<BeneficiaryBankVerificationDTO | null>(null);
  const [verificationError, setVerificationError] = React.useState<
    string | null
  >(null);
  const [narration, setNarration] = React.useState('');
  const [confirmChecked, setConfirmChecked] = React.useState(false);
  const [initiating, setInitiating] = React.useState(false);

  // Per-row reconcile spinner
  const [reconcilingPayoutId, setReconcilingPayoutId] = React.useState<
    string | null
  >(null);

  // Filter for reservations table
  const [reservationFilter, setReservationFilter] = React.useState<
    'all' | 'eligible' | 'in_flight' | 'paid'
  >('all');

  const loadOverview = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adminPayoutsApi.getOverview();
      setOverview(res.data);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load beneficiary payout overview.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const ensureBanksLoaded = React.useCallback(async () => {
    if (banks.length > 0 || banksLoading) return;
    setBanksLoading(true);
    try {
      const res = await adminPayoutsApi.listBanks();
      setBanks(res.data);
    } catch {
      // Optional dropdown fallback; admin can still enter or use stored bank code
    } finally {
      setBanksLoading(false);
    }
  }, [banks.length, banksLoading]);

  const openPayoutModal = (reservation: AdminPayoutReservationItemDTO) => {
    setActiveReservation(reservation);
    setSelectedBankCode(reservation.bankCode ?? '');
    setVerification(null);
    setVerificationError(null);
    setNarration(`PaySplit payout - ${reservation.ruleName}`.slice(0, 100));
    setConfirmChecked(false);
    void ensureBanksLoaded();
  };

  const closePayoutModal = () => {
    if (initiating || verifying) return;
    setActiveReservation(null);
    setVerification(null);
    setVerificationError(null);
    setConfirmChecked(false);
  };

  const handleVerifyBeneficiary = async () => {
    if (!activeReservation) return;
    setVerifying(true);
    setVerificationError(null);
    setVerification(null);
    setConfirmChecked(false);
    try {
      const res = await adminPayoutsApi.verifyBeneficiary(
        activeReservation.reservationId,
        selectedBankCode.trim()
          ? { bankCode: selectedBankCode.trim() }
          : undefined,
      );
      setVerification(res.data);
      setSelectedBankCode(res.data.bankCode);
    } catch (err) {
      setVerificationError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to verify beneficiary account with HePaid.',
      );
    } finally {
      setVerifying(false);
    }
  };

  const handleInitiatePayout = async () => {
    if (!activeReservation || !verification || !confirmChecked) return;
    setInitiating(true);
    setVerificationError(null);
    try {
      const res = await adminPayoutsApi.initiatePayout(
        activeReservation.reservationId,
        {
          confirmationToken: verification.confirmationToken,
          confirmedBeneficiaryName: verification.verifiedAccountName,
          narration: narration.trim() || undefined,
        },
      );
      const payout: AdminBeneficiaryPayoutDTO = res.data;
      setActiveReservation(null);
      setVerification(null);
      setConfirmChecked(false);

      if (payout.status === 'succeeded') {
        setNotice({
          tone: 'success',
          title: 'Sandbox payout settled',
          message: `Transfer ${payout.operationReference} (${formatNgnFromMinor(payout.amountMinor)}) to ${payout.verifiedAccountName} succeeded and settled in the double-entry ledger.`,
        });
      } else if (
        payout.status === 'pending' ||
        payout.status === 'processing' ||
        payout.status === 'initiated'
      ) {
        setNotice({
          tone: 'info',
          title: `Payout ${payout.status}`,
          message: `Transfer ${payout.operationReference} was submitted to HePaid Sandbox and is currently ${payout.status}. Use Reconcile Status or await webhook confirmation.`,
        });
      } else {
        setNotice({
          tone: 'warning',
          title: `Payout ${payout.status}`,
          message: `Transfer ${payout.operationReference} ended as ${payout.status}${payout.failureReason ? `: ${payout.failureReason}` : ''}. Beneficiary reserve remains intact.`,
        });
      }

      await loadOverview();
    } catch (err) {
      setVerificationError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to initiate sandbox payout.',
      );
      await loadOverview();
    } finally {
      setInitiating(false);
    }
  };

  const handleReconcilePayout = async (payout: AdminBeneficiaryPayoutDTO) => {
    setReconcilingPayoutId(payout.id);
    setNotice(null);
    try {
      const res = await adminPayoutsApi.reconcilePayout(payout.id);
      const updated = res.data;
      setNotice({
        tone:
          updated.status === 'succeeded'
            ? 'success'
            : updated.status === 'failed' ||
                updated.status === 'rejected' ||
                updated.status === 'reversed'
              ? 'warning'
              : 'info',
        title: `Reconciliation complete (${formatStatusLabel(updated.status)})`,
        message: `Operation ${updated.operationReference} is now ${formatStatusLabel(updated.status)}${updated.failureReason ? ` — ${updated.failureReason}` : ''}.`,
      });
      await loadOverview();
    } catch (err) {
      setNotice({
        tone: 'error',
        title: 'Reconciliation failed',
        message:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to reconcile transfer status with HePaid.',
      });
    } finally {
      setReconcilingPayoutId(null);
    }
  };

  const filteredReservations = (overview?.reservations ?? []).filter((item) => {
    if (reservationFilter === 'eligible') return item.eligibleForPayout;
    if (reservationFilter === 'in_flight')
      return item.status === 'payout_initiated';
    if (reservationFilter === 'paid') return item.status === 'paid';
    return true;
  });

  return (
    <div className="space-y-6">
      {/* Breadcrumb + Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          {onNavigateOverview && (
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
                Beneficiary Payouts
              </span>
            </nav>
          )}
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
              External Beneficiary Payouts
            </h1>
            <span className="inline-flex items-center gap-1 rounded-full border border-[#CBE4FF] dark:border-[#1E446E] bg-[#EDF6FF] dark:bg-[#132944] px-2.5 py-0.5 text-xs font-semibold text-[#0F84D4] dark:text-[#7DD3FC]">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              HePaid Sandbox Only
            </span>
          </div>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            Verify beneficiary bank details, manually initiate sandbox payouts
            for reserved split allocations, and reconcile transfer settlement in
            the double-entry ledger.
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

      {/* Notices & Guard Banners */}
      {error && (
        <AlertBanner tone="error" title="Could not load payout operations">
          {error}
        </AlertBanner>
      )}

      {notice && (
        <AlertBanner tone={notice.tone} title={notice.title}>
          {notice.message}
        </AlertBanner>
      )}

      {overview?.migrationRequired && overview.migrationNotice && (
        <AlertBanner
          tone="warning"
          title="Database migration 0004_beneficiary_payouts pending"
        >
          {overview.migrationNotice}
        </AlertBanner>
      )}

      {overview && !overview.provider.configured && (
        <AlertBanner
          tone="warning"
          title="HePaid sandbox payout provider is not fully configured"
        >
          {overview.provider.diagnosticMessage ??
            `Missing or invalid server configuration: ${
              overview.provider.missingEnvVars.join(', ') || 'HEPAID_API_KEY'
            }.`}
        </AlertBanner>
      )}

      {/* Provider Status & Sandbox Balance Strip */}
      <Surface className="p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#0B1E3D] dark:bg-[#132944] text-white dark:text-[#55BCFB]">
              <Building2 className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <p className="text-sm font-bold text-slate-900 dark:text-white">
                HePaid Payout Provider (
                {overview?.provider.environment ?? 'sandbox'})
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Manual administrator-initiated transfers only · Sandbox-only
                guard enforced ·{' '}
                {overview?.provider.webhookConfigured
                  ? 'Webhook signature verification active'
                  : 'Webhook secret not yet configured (manual reconciliation active)'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-6 border-t lg:border-t-0 pt-3 lg:pt-0 border-slate-100 dark:border-[#1E304A]">
            <div>
              <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
                HePaid Sandbox Available
              </p>
              {loading ? (
                <Skeleton className="mt-1 h-6 w-28" />
              ) : (
                <p className="mt-0.5 font-mono text-lg font-bold text-slate-900 dark:text-white tabular-nums">
                  {overview?.provider.availableBalanceMinor !== null &&
                  overview?.provider.availableBalanceMinor !== undefined
                    ? formatNgnFromMinor(overview.provider.availableBalanceMinor)
                    : '—'}
                </p>
              )}
            </div>
            <div>
              <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
                In Transit
              </p>
              {loading ? (
                <Skeleton className="mt-1 h-6 w-20" />
              ) : (
                <p className="mt-0.5 font-mono text-lg font-bold text-slate-700 dark:text-slate-200 tabular-nums">
                  {overview?.provider.inTransitBalanceMinor !== null &&
                  overview?.provider.inTransitBalanceMinor !== undefined
                    ? formatNgnFromMinor(overview.provider.inTransitBalanceMinor)
                    : '—'}
                </p>
              )}
            </div>
          </div>
        </div>
      </Surface>

      {/* 4 Figma IceCard Summary KPIs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          {
            label: 'Eligible Reservations',
            value: overview
              ? String(overview.summary.eligibleReservationsCount)
              : '0',
            sub: overview
              ? formatNgnFromMinor(overview.summary.eligibleReservationsMinor)
              : '₦0.00',
          },
          {
            label: 'In-Flight Payouts',
            value: overview
              ? String(overview.summary.inFlightPayoutsCount)
              : '0',
            sub: overview
              ? formatNgnFromMinor(overview.summary.inFlightPayoutsMinor)
              : '₦0.00',
          },
          {
            label: 'Settled Payouts',
            value: overview
              ? String(overview.summary.settledPayoutsCount)
              : '0',
            sub: overview
              ? formatNgnFromMinor(overview.summary.settledPayoutsMinor)
              : '₦0.00',
          },
          {
            label: 'Failed / Rejected Attempts',
            value: overview
              ? String(overview.summary.failedOrRejectedCount)
              : '0',
            sub: 'Reserve preserved on failure',
          },
        ].map((kpi) => (
          <IceCard key={kpi.label}>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
              {kpi.label}
            </p>
            {loading ? (
              <Skeleton className="mt-2 h-8 w-24" />
            ) : (
              <>
                <p className="mt-2 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {kpi.value}
                </p>
                <p className="mt-1 font-mono text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                  {kpi.sub}
                </p>
              </>
            )}
          </IceCard>
        ))}
      </div>

      {/* Table 1: Beneficiary Reservations Queue */}
      <Surface className="overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-6 py-4 border-b border-slate-200 dark:border-[#22344D]">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
              Beneficiary Reservations Queue
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Only completed split allocations with sufficient confirmed
              beneficiary reserve balance can be verified and paid out.
            </p>
          </div>
          <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'eligible', label: 'Eligible' },
                { id: 'in_flight', label: 'In Flight' },
                { id: 'paid', label: 'Paid' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setReservationFilter(tab.id)}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                  reservationFilter === tab.id
                    ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/80 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                <th className="py-3 px-6">Customer &amp; Rule</th>
                <th className="py-3 px-4">Beneficiary</th>
                <th className="py-3 px-4 text-right">Reserved Amount</th>
                <th className="py-3 px-4 text-right">Available Reserve</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-6 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
              {loading ? (
                Array.from({ length: 3 }).map((_, idx) => (
                  <tr key={idx}>
                    <td colSpan={6} className="py-4 px-6">
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : filteredReservations.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="py-10 px-6 text-center text-slate-500 dark:text-slate-400"
                  >
                    No beneficiary reservations match the selected filter yet.
                    Once a customer executes a salary split with an active
                    beneficiary rule, reserved payouts appear here.
                  </td>
                </tr>
              ) : (
                filteredReservations.map((res) => (
                  <tr
                    key={res.reservationId}
                    className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D]"
                  >
                    <td className="py-3.5 px-6">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        {res.customerName}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {res.ruleName} · {res.customerEmail}
                      </p>
                    </td>
                    <td className="py-3.5 px-4">
                      <p className="font-medium text-slate-900 dark:text-white">
                        {res.beneficiaryName}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                        {res.bankName}
                        {res.bankCode ? ` (${res.bankCode})` : ''} ·{' '}
                        {res.accountNumberMasked}
                      </p>
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                      {formatNgnFromMinor(res.amountMinor)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-slate-700 dark:text-slate-200 tabular-nums">
                      {formatNgnFromMinor(res.availableReserveMinor)}
                    </td>
                    <td className="py-3.5 px-4">
                      <span
                        className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${getReservationStatusTone(res.status)}`}
                      >
                        {formatStatusLabel(res.status)}
                      </span>
                      {res.ineligibilityReason && !res.eligibleForPayout && (
                        <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 max-w-[220px]">
                          {res.ineligibilityReason}
                        </p>
                      )}
                    </td>
                    <td className="py-3.5 px-6 text-right">
                      {res.eligibleForPayout && !overview?.migrationRequired ? (
                        <Button
                          size="sm"
                          onClick={() => openPayoutModal(res)}
                          disabled={!overview?.provider.configured}
                        >
                          <ArrowUpRight
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>Verify &amp; Pay Out</span>
                        </Button>
                      ) : res.latestPayout &&
                        (res.latestPayout.status === 'initiated' ||
                          res.latestPayout.status === 'pending' ||
                          res.latestPayout.status === 'processing') ? (
                        <Button
                          variant="outline"
                          size="sm"
                          isLoading={
                            reconcilingPayoutId === res.latestPayout.id
                          }
                          loadingLabel="Checking..."
                          onClick={() =>
                            void handleReconcilePayout(res.latestPayout!)
                          }
                        >
                          <RefreshCw
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>Reconcile</span>
                        </Button>
                      ) : (
                        <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                          {res.status === 'paid' ? 'Settled' : 'Unavailable'}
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

      {/* Table 2: External Payout Audit Log */}
      <Surface className="overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 dark:border-[#22344D] flex items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
              External Payout Attempts &amp; Audit Trail
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Every HePaid sandbox transfer reference, reconciliation timestamp,
              ledger settlement link, and failure diagnostic.
            </p>
          </div>
          <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
            {overview?.payouts.length ?? 0} records
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/80 dark:bg-[#0B1424] text-xs font-semibold text-slate-600 dark:text-slate-300">
                <th className="py-3 px-6">References</th>
                <th className="py-3 px-4">Verified Beneficiary</th>
                <th className="py-3 px-4 text-right">Amount</th>
                <th className="py-3 px-4">Status &amp; Diagnostics</th>
                <th className="py-3 px-4">Audit</th>
                <th className="py-3 px-6 text-right">Reconcile</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A] text-xs">
              {loading ? (
                Array.from({ length: 3 }).map((_, idx) => (
                  <tr key={idx}>
                    <td colSpan={6} className="py-4 px-6">
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))
              ) : !overview || overview.payouts.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="py-10 px-6 text-center text-slate-500 dark:text-slate-400"
                  >
                    No external payout attempts recorded yet.
                  </td>
                </tr>
              ) : (
                overview.payouts.map((payout) => {
                  const canReconcile =
                    payout.status === 'initiated' ||
                    payout.status === 'pending' ||
                    payout.status === 'processing';
                  return (
                    <tr
                      key={payout.id}
                      className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D]"
                    >
                      <td className="py-3.5 px-6">
                        <p className="font-mono font-semibold text-slate-900 dark:text-white">
                          {payout.operationReference}
                        </p>
                        <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                          {payout.providerTransferId
                            ? `HePaid ID: ${payout.providerTransferId}`
                            : 'Awaiting provider transfer ID'}
                        </p>
                        {payout.settlementJournalGroupId && (
                          <p className="text-[11px] font-mono text-emerald-700 dark:text-emerald-300">
                            Ledger: {payout.settlementJournalGroupId.slice(0, 8)}
                          </p>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        <p className="font-medium text-slate-900 dark:text-white">
                          {payout.verifiedAccountName}
                        </p>
                        <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                          {payout.verifiedBankName} ({payout.verifiedBankCode}) ·{' '}
                          {payout.verifiedAccountNumberMasked}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          Customer: {payout.customerName}
                        </p>
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                        {formatNgnFromMinor(payout.amountMinor)}
                        {payout.providerFeeMinor > 0 && (
                          <p className="text-[11px] font-normal text-slate-500 dark:text-slate-400">
                            Fee: {formatNgnFromMinor(payout.providerFeeMinor)}
                          </p>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${getPayoutStatusTone(payout.status)}`}
                        >
                          {payout.status === 'succeeded' ? (
                            <CheckCircle2
                              className="h-3 w-3"
                              aria-hidden="true"
                            />
                          ) : canReconcile ? (
                            <Clock className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <XCircle className="h-3 w-3" aria-hidden="true" />
                          )}
                          {formatStatusLabel(payout.status)}
                        </span>
                        {payout.failureReason && (
                          <p className="mt-1 text-[11px] text-red-700 dark:text-red-300 max-w-[240px]">
                            {payout.failureReason}
                          </p>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-[11px] text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        <p>By {payout.initiatedByName}</p>
                        <p className="font-mono text-slate-500 dark:text-slate-400">
                          Init: {formatDateTime(payout.initiatedAt)}
                        </p>
                        {payout.lastReconciledAt && (
                          <p className="font-mono text-slate-500 dark:text-slate-400">
                            Sync: {formatDateTime(payout.lastReconciledAt)}
                          </p>
                        )}
                      </td>
                      <td className="py-3.5 px-6 text-right">
                        {canReconcile ? (
                          <Button
                            variant="outline"
                            size="sm"
                            isLoading={reconcilingPayoutId === payout.id}
                            loadingLabel="Syncing..."
                            onClick={() => void handleReconcilePayout(payout)}
                          >
                            <RefreshCw
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>Reconcile Status</span>
                          </Button>
                        ) : (
                          <span className="text-[11px] text-slate-400 dark:text-slate-500">
                            Final
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </Surface>

      {/* Two-Step Beneficiary Verification & Confirmation Modal (ModalWaveHeader) */}
      {activeReservation && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 dark:bg-slate-950/75 p-4 backdrop-blur-[3px]"
          onClick={closePayoutModal}
        >
          <div
            className="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl max-h-[92vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Verify Beneficiary and Initiate Sandbox Payout"
          >
            <ModalWaveHeader
              title="Verify Beneficiary & Confirm Payout"
              subtitle="HePaid Sandbox Transfer · Resolve account name before initiating payout."
              onClose={closePayoutModal}
            />

            <div className="p-6 overflow-y-auto space-y-5">
              {/* Reservation Summary */}
              <div className="paysplit-ice-card rounded-2xl p-4 space-y-2 text-xs">
                <div className="flex justify-between gap-2">
                  <span className="text-slate-600 dark:text-slate-300">
                    Customer
                  </span>
                  <span className="font-semibold text-slate-900 dark:text-white">
                    {activeReservation.customerName}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-600 dark:text-slate-300">
                    Saved Beneficiary
                  </span>
                  <span className="font-semibold text-slate-900 dark:text-white">
                    {activeReservation.beneficiaryName}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-600 dark:text-slate-300">
                    Bank &amp; Masked Account
                  </span>
                  <span className="font-mono text-slate-800 dark:text-slate-200">
                    {activeReservation.bankName} ·{' '}
                    {activeReservation.accountNumberMasked}
                  </span>
                </div>
                <div className="flex justify-between gap-2 pt-2 border-t border-[#CBE4FF] dark:border-[#22344D]">
                  <span className="text-slate-700 dark:text-slate-200 font-semibold">
                    Exact Payout Amount
                  </span>
                  <span className="font-mono text-base font-bold text-slate-900 dark:text-white tabular-nums">
                    {formatNgnFromMinor(activeReservation.amountMinor)}
                  </span>
                </div>
              </div>

              {/* Step 1: HePaid Bank Verification */}
              <div className="space-y-3">
                <p className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
                  Step 1 · Resolve Bank Account via HePaid
                </p>

                <div className="space-y-1.5">
                  <label
                    htmlFor="payout-bank-select"
                    className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
                  >
                    HePaid Bank Code (NGN)
                  </label>
                  {banks.length > 0 ? (
                    <Select
                      id="payout-bank-select"
                      value={selectedBankCode}
                      onChange={(e) => {
                        setSelectedBankCode(e.target.value);
                        setVerification(null);
                        setConfirmChecked(false);
                      }}
                    >
                      <option value="">
                        Use saved bank ({activeReservation.bankName}
                        {activeReservation.bankCode
                          ? ` - ${activeReservation.bankCode}`
                          : ''}
                        )
                      </option>
                      {banks.map((bank) => (
                        <option key={bank.code} value={bank.code}>
                          {bank.name} ({bank.code})
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <Input
                      id="payout-bank-select"
                      value={selectedBankCode}
                      onChange={(e) => {
                        setSelectedBankCode(e.target.value);
                        setVerification(null);
                        setConfirmChecked(false);
                      }}
                      placeholder={
                        banksLoading
                          ? 'Loading HePaid Nigerian bank list...'
                          : 'e.g. 058 (GTBank), 044 (Access Bank)'
                      }
                    />
                  )}
                </div>

                <Button
                  variant="outline"
                  className="w-full"
                  isLoading={verifying}
                  loadingLabel="Resolving account with HePaid..."
                  onClick={() => void handleVerifyBeneficiary()}
                >
                  <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                  <span>Verify Beneficiary Bank Account</span>
                </Button>
              </div>

              {verificationError && (
                <AlertBanner tone="error" title="Verification / Payout Notice">
                  {verificationError}
                </AlertBanner>
              )}

              {/* Step 2: Explicit Verified Name Confirmation */}
              {verification && (
                <div className="space-y-4 border-t border-slate-200 dark:border-[#22344D] pt-4">
                  <p className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
                    Step 2 · Confirm Verified Beneficiary &amp; Initiate
                    Transfer
                  </p>

                  <div
                    className={`rounded-xl border p-4 space-y-2 text-xs ${
                      verification.exactNameMatch
                        ? 'border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/70 dark:bg-emerald-950/40'
                        : 'border-amber-200 dark:border-amber-800/70 bg-amber-50/80 dark:bg-amber-950/45'
                    }`}
                  >
                    <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
                      {verification.exactNameMatch ? (
                        <CheckCircle2
                          className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0"
                          aria-hidden="true"
                        />
                      ) : (
                        <AlertTriangle
                          className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      <span>
                        {verification.exactNameMatch
                          ? 'Verified account name matches saved beneficiary'
                          : 'Verified name differs slightly from saved name — review carefully'}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-slate-600 dark:text-slate-300">
                        HePaid Verified Name
                      </span>
                      <span className="font-bold text-slate-900 dark:text-white">
                        {verification.verifiedAccountName}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-slate-600 dark:text-slate-300">
                        Bank
                      </span>
                      <span className="font-mono text-slate-800 dark:text-slate-200">
                        {verification.bankName} ({verification.bankCode})
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-slate-600 dark:text-slate-300">
                        Account Number
                      </span>
                      <span className="font-mono text-slate-800 dark:text-slate-200">
                        {verification.accountNumberMasked}
                      </span>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="payout-narration"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
                    >
                      Transfer Narration (max 100 chars)
                    </label>
                    <Input
                      id="payout-narration"
                      maxLength={100}
                      value={narration}
                      onChange={(e) => setNarration(e.target.value)}
                    />
                  </div>

                  <label className="flex items-start gap-2.5 rounded-xl border border-slate-200 dark:border-[#263B59] bg-slate-50 dark:bg-[#0B1424] p-3 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmChecked}
                      onChange={(e) => setConfirmChecked(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-[#37537A] dark:bg-[#0B1424] text-[#2DA9F8] focus:ring-[#2DA9F8]"
                    />
                    <span>
                      I confirm the verified beneficiary name{' '}
                      <strong className="text-slate-900 dark:text-white">
                        {verification.verifiedAccountName}
                      </strong>{' '}
                      and authorize initiating a{' '}
                      <strong className="font-mono text-slate-900 dark:text-white">
                        {formatNgnFromMinor(verification.amountMinor)}
                      </strong>{' '}
                      HePaid <strong>Sandbox</strong> transfer from this
                      reserved allocation.
                    </span>
                  </label>

                  <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-100 dark:border-[#1E304A]">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={closePayoutModal}
                      disabled={initiating}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      disabled={!confirmChecked}
                      isLoading={initiating}
                      loadingLabel="Initiating sandbox transfer..."
                      onClick={() => void handleInitiatePayout()}
                    >
                      <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                      <span>Confirm &amp; Initiate Sandbox Payout</span>
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
