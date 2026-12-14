import * as React from 'react';
import {
  AlertTriangle,
  Calculator,
  CheckCircle2,
  Clock,
  Lock,
  Pause,
  Play,
  Plus,
  ShieldAlert,
  Split,
  Trash2,
  X,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type {
  AllocationExecutionsOverviewDTO,
  AllocationMethod,
  AllocationPreviewResponseDTO,
  AllocationSkipReason,
  BeneficiaryDTO,
  ExecuteSplitInflowCandidateDTO,
  SalaryProfileDTO,
  SplitDestinationType,
  SplitRuleDTO,
  WalletDTO,
} from '../../shared/types/domain.ts';
import {
  formatDateTime,
  formatNgnFromMinor,
  formatShortDate,
} from '../../shared/utilities/format.ts';
import {
  formatMinorToEditableNaira,
  parseNairaToMinorSafe,
} from '../../shared/utilities/money.ts';
import { ExecuteSplitModal } from './ExecuteSplitModal.tsx';
import {
  AlertBanner,
  Button,
  Input,
  Label,
  Select,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

function formatSkipReasonLabel(reason: AllocationSkipReason | null): string {
  switch (reason) {
    case 'RULE_PAUSED':
      return 'Rule paused';
    case 'INVALID_DESTINATION':
      return 'Destination unavailable';
    case 'WALLET_ARCHIVED':
      return 'Wallet archived';
    case 'BENEFICIARY_PAUSED':
      return 'Beneficiary paused';
    case 'INVALID_ALLOCATION_VALUE':
      return 'Invalid rule value';
    case 'ZERO_COMPUTED_AMOUNT':
      return 'Computed amount is ₦0.00';
    case 'INSUFFICIENT_REMAINING_FUNDS':
      return 'Insufficient remaining funds (shortfall)';
    case 'STOPPED_AFTER_SHORTFALL':
      return 'Stopped after higher-priority shortfall';
    default:
      return '—';
  }
}

/**
 * Figma p39 (Split Rules Page) + p41 (Create Split Rule Modal)
 */
export function SplitRulesView({
  onNavigate,
}: {
  onNavigate: (path: string) => void;
}) {
  const { authContext } = useAuth();
  const [rules, setRules] = React.useState<SplitRuleDTO[]>([]);
  const [wallets, setWallets] = React.useState<WalletDTO[]>([]);
  const [beneficiaries, setBeneficiaries] = React.useState<BeneficiaryDTO[]>(
    [],
  );
  const [salaryProfile, setSalaryProfile] =
    React.useState<SalaryProfileDTO | null>(null);
  const [executionsOverview, setExecutionsOverview] =
    React.useState<AllocationExecutionsOverviewDTO | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [statusFilter, setStatusFilter] = React.useState<
    'all' | 'active' | 'paused'
  >('all');

  // Batch 3B Execution Modal state
  const [executeInflowTarget, setExecuteInflowTarget] =
    React.useState<ExecuteSplitInflowCandidateDTO | null>(null);
  const [inspectExecutionId, setInspectExecutionId] = React.useState<
    string | null
  >(null);

  // Create Split Rule Modal state (Figma p41)
  const [modalOpen, setModalOpen] = React.useState(false);
  const [name, setName] = React.useState('');
  const [priority, setPriority] = React.useState('1');
  const [destinationType, setDestinationType] =
    React.useState<SplitDestinationType>('wallet');
  const [walletId, setWalletId] = React.useState('');
  const [beneficiaryId, setBeneficiaryId] = React.useState('');
  const [allocationMethod, setAllocationMethod] =
    React.useState<AllocationMethod>('percentage');
  const [allocationValueInput, setAllocationValueInput] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [modalError, setModalError] = React.useState<string | null>(null);

  // Allocation preview simulator state (Batch 3A — read-only calculation)
  const [previewAmountInput, setPreviewAmountInput] = React.useState('');
  const [preview, setPreview] =
    React.useState<AllocationPreviewResponseDTO | null>(null);
  const [previewLoading, setPreviewLoading] = React.useState(false);
  const [previewError, setPreviewError] = React.useState<string | null>(null);

  const runPreview = React.useCallback(
    async (explicitMinor?: number) => {
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const res = await financeApi.previewAllocation(
          explicitMinor !== undefined
            ? { netInflowMinor: explicitMinor, currency: 'NGN' }
            : { currency: 'NGN' },
        );
        setPreview(res.data);
      } catch (err) {
        setPreview(null);
        setPreviewError(
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to calculate allocation preview.',
        );
      } finally {
        setPreviewLoading(false);
      }
    },
    [],
  );

  const loadAll = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [rulesRes, wRes, bRes, spRes, execRes] = await Promise.all([
        financeApi.listSplitRules(),
        financeApi.listWallets(),
        financeApi.listBeneficiaries(),
        financeApi.getSalaryProfile(),
        financeApi.listAllocationExecutions().catch(() => null),
      ]);
      setRules(rulesRes.data);
      setWallets(wRes.data);
      setBeneficiaries(bRes.data);
      setSalaryProfile(spRes.data);
      if (execRes) {
        setExecutionsOverview(execRes.data);
      }
      if (wRes.data.length > 0 && !walletId) {
        setWalletId(wRes.data[0].id);
      }
      if (bRes.data.length > 0 && !beneficiaryId) {
        setBeneficiaryId(bRes.data[0].id);
      }
      const expectedMinor = spRes.data.expectedMonthlySalaryMinor;
      if (expectedMinor && expectedMinor > 0) {
        setPreviewAmountInput((prev) =>
          prev ? prev : formatMinorToEditableNaira(expectedMinor),
        );
        await runPreview();
      } else {
        setPreview(null);
      }
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load split rules.',
      );
    } finally {
      setLoading(false);
    }
  }, [walletId, beneficiaryId, runPreview]);

  React.useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handlePreviewSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPreviewError(null);
    const trimmed = previewAmountInput.trim();
    if (!trimmed) {
      await runPreview();
      return;
    }
    const parsed = parseNairaToMinorSafe(trimmed);
    if (!parsed.ok) {
      setPreviewError(parsed.message);
      return;
    }
    await runPreview(parsed.minor);
  };

  const baselineMinor =
    preview?.netInflowMinor ?? salaryProfile?.expectedMonthlySalaryMinor ?? 0;
  const activeRules = rules.filter((r) => r.status === 'active');
  const totalAllocatedMinor = preview?.summary.totalAllocatedMinor ?? 0;
  const spendRemainderMinor = preview?.summary.unallocatedRemainderMinor ?? 0;
  const allocationPct =
    baselineMinor > 0 && preview
      ? Math.min(
          100,
          Number(
            (BigInt(preview.summary.totalAllocatedMinor) * 100n) /
              BigInt(baselineMinor),
          ),
        )
      : 0;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    const valNum = Number(allocationValueInput);
    if (!name.trim()) {
      setModalError('Enter a rule name.');
      return;
    }
    if (!Number.isFinite(valNum) || valNum <= 0) {
      setModalError('Enter a positive allocation value.');
      return;
    }
    if (destinationType === 'wallet' && !walletId) {
      setModalError('Create or select a destination wallet first.');
      return;
    }
    if (destinationType === 'beneficiary' && !beneficiaryId) {
      setModalError('Add or select a beneficiary first.');
      return;
    }

    setSaving(true);
    try {
      await financeApi.createSplitRule({
        name: name.trim(),
        priority: Math.max(1, Number(priority) || 1),
        destinationType,
        walletId: destinationType === 'wallet' ? walletId : null,
        beneficiaryId: destinationType === 'beneficiary' ? beneficiaryId : null,
        allocationMethod,
        allocationAmountOrPercent: valNum,
      });
      setName('');
      setAllocationValueInput('');
      setModalOpen(false);
      await loadAll();
    } catch (err) {
      setModalError(
        err instanceof ApiRequestError
          ? err.message
          : 'Could not save split rule.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (rule: SplitRuleDTO) => {
    try {
      await financeApi.updateSplitRule(rule.id, {
        status: rule.status === 'active' ? 'paused' : 'active',
      });
      await loadAll();
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to update split rule status.',
      );
    }
  };

  const handleDelete = async (ruleId: string) => {
    try {
      await financeApi.deleteSplitRule(ruleId);
      await loadAll();
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to delete split rule.',
      );
    }
  };

  const filteredRules = rules.filter((r) =>
    statusFilter === 'all' ? true : r.status === statusFilter,
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Split Rules
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Define priority-ordered fixed or percentage rules to partition every
            confirmed salary deposit automatically.
          </p>
        </div>
        <Button
          size="sm"
          onClick={() => {
            setModalError(null);
            setModalOpen(true);
          }}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>Add New Rule</span>
        </Button>
      </div>

      {error && <AlertBanner tone="error">{error}</AlertBanner>}

      {/* Batch 3B: Confirmed Salary Inflows & Manual Internal Split Execution */}
      <Surface className="p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-4">
          <div>
            <div className="flex items-center gap-2">
              <Play className="h-4 w-4 text-emerald-600" aria-hidden="true" />
              <h2 className="font-display text-base font-bold text-slate-900">
                Confirmed Salary Inflows & Allocation Execution
              </h2>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Manually execute internal wallet allocations and beneficiary
              commitments against genuinely confirmed salary inflows. External
              bank payouts are never initiated here.
            </p>
          </div>
          {executionsOverview && (
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5">
                <span className="text-slate-500">Spendable: </span>
                <span className="font-mono font-bold text-emerald-700 tabular-nums">
                  {formatNgnFromMinor(
                    executionsOverview.balances.spendableBalanceMinor,
                  )}
                </span>
              </div>
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-1.5">
                <span className="text-amber-800">Reserved: </span>
                <span className="font-mono font-bold text-amber-900 tabular-nums">
                  {formatNgnFromMinor(
                    executionsOverview.balances
                      .reservedBeneficiaryCommitmentsMinor,
                  )}
                </span>
              </div>
            </div>
          )}
        </div>

        {loading ? (
          <Skeleton className="h-24 w-full rounded-xl" />
        ) : !executionsOverview || executionsOverview.inflows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-5 text-center">
            <p className="text-sm font-semibold text-slate-700">
              No confirmed salary inflows available to execute yet
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Once a real deposit is confirmed on your dedicated salary
              collection account, it will appear here for manual allocation.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
              {executionsOverview.inflows.map((inflow) => (
                <div
                  key={inflow.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm font-bold text-slate-900 tabular-nums">
                        {formatNgnFromMinor(inflow.netAmountMinor)}
                      </span>
                      {inflow.executionStatus === 'completed' ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                          <CheckCircle2
                            className="h-3 w-3"
                            aria-hidden="true"
                          />
                          Allocated
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">
                          <Clock className="h-3 w-3" aria-hidden="true" />
                          Ready to Allocate
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-500 truncate">
                      {inflow.payerName ? `${inflow.payerName} · ` : ''}
                      Ref:{' '}
                      <span className="font-mono">
                        {inflow.providerTransactionRef}
                      </span>{' '}
                      · Confirmed{' '}
                      {formatDateTime(inflow.confirmedAt ?? inflow.createdAt)}
                    </p>
                  </div>
                  <div className="shrink-0">
                    {inflow.executionStatus === 'completed' &&
                    inflow.executionId ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setExecuteInflowTarget(null);
                          setInspectExecutionId(inflow.executionId);
                        }}
                      >
                        View Execution Receipt
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          setInspectExecutionId(null);
                          setExecuteInflowTarget(inflow);
                        }}
                      >
                        <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Execute Allocation</span>
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {executionsOverview.pendingReservations.length > 0 && (
              <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-4 space-y-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-amber-950">
                  <Lock className="h-3.5 w-3.5 text-amber-700" aria-hidden="true" />
                  <span>
                    Pending Beneficiary Commitments (
                    {executionsOverview.pendingReservations.length}) — Reserved
                    &amp; Not Transferred Externally
                  </span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  {executionsOverview.pendingReservations.map((res) => (
                    <div
                      key={res.reservationId}
                      className="flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-white px-3 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 truncate">
                          {res.beneficiaryName}
                        </p>
                        <p className="text-[11px] text-slate-500 truncate">
                          {res.bankName} · {res.accountNumberMasked}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="font-mono font-bold text-amber-900 tabular-nums">
                          {formatNgnFromMinor(res.amountMinor)}
                        </p>
                        <span className="text-[10px] font-semibold text-amber-700">
                          Pending Payout
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Surface>

      {/* Batch 3A Canonical Allocation Preview & Summary Card */}
      <Surface className="p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-slate-100 pb-4">
          <div>
            <div className="flex items-center gap-2">
              <Calculator
                className="h-4 w-4 text-blue-600"
                aria-hidden="true"
              />
              <h2 className="font-display text-base font-bold text-slate-900">
                Salary Allocation Preview
              </h2>
              <span className="inline-flex rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-semibold text-blue-700">
                Preview Only · Not Executed
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Calculates exact kobo allocations in priority order with full-rule
              atomicity. No wallet balances are moved and no external transfers
              are initiated.
            </p>
          </div>

          <form
            onSubmit={handlePreviewSubmit}
            className="flex flex-col sm:flex-row sm:items-end gap-2"
          >
            <div>
              <Label htmlFor="preview-salary-ngn">
                Net Salary Inflow to Preview (₦)
              </Label>
              <Input
                id="preview-salary-ngn"
                type="text"
                inputMode="decimal"
                value={previewAmountInput}
                onChange={(e) => setPreviewAmountInput(e.target.value)}
                placeholder="e.g. 500000.00"
                className="mt-1 font-mono w-full sm:w-48"
              />
            </div>
            <Button
              type="submit"
              size="sm"
              variant="outline"
              isLoading={previewLoading}
              loadingLabel="Calculating..."
            >
              Calculate Preview
            </Button>
          </form>
        </div>

        {previewError && <AlertBanner tone="error">{previewError}</AlertBanner>}

        {preview && !preview.financialEligibility.canExecuteSplits && (
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs text-amber-900">
            <ShieldAlert
              className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
              aria-hidden="true"
            />
            <div>
              <p className="font-semibold">
                Preview available — Financial execution is currently blocked
              </p>
              <p className="mt-0.5 text-amber-800">
                Blockers:{' '}
                <span className="font-mono">
                  {preview.financialEligibility.blockers.join(', ')}
                </span>
                . Complete onboarding and KYC verification to enable live
                execution once released.
              </p>
            </div>
          </div>
        )}

        {preview &&
          (preview.summary.isOvercommitted ||
            preview.summary.shortfallTriggered) && (
            <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50/80 px-4 py-3 text-xs text-rose-900">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
                aria-hidden="true"
              />
              <div>
                <p className="font-semibold">
                  Rules exceed net salary inflow by{' '}
                  <span className="font-mono">
                    {formatNgnFromMinor(preview.summary.overcommitmentMinor)}
                  </span>
                </p>
                <p className="mt-0.5 text-rose-800">
                  Full-rule atomicity applied: the first unfunded priority rule
                  and all lower-priority rules were skipped so{' '}
                  <span className="font-mono font-semibold">
                    {formatNgnFromMinor(
                      preview.summary.unallocatedRemainderMinor,
                    )}
                  </span>{' '}
                  remains unallocated and spendable.
                </p>
              </div>
            </div>
          )}

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5">
          <div>
            <p className="text-xs font-medium text-slate-500">
              {preview?.isEstimate
                ? 'Estimated Net Salary Baseline'
                : 'Preview Net Salary Inflow'}
            </p>
            <p className="mt-1.5 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {baselineMinor > 0
                ? formatNgnFromMinor(baselineMinor)
                : 'Not set'}
            </p>
            {baselineMinor === 0 && (
              <button
                type="button"
                onClick={() => onNavigate('/settings')}
                className="mt-1 text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
              >
                Set salary baseline in Profile & Settings →
              </button>
            )}
          </div>
          <div>
            <p className="text-xs font-medium text-slate-500">
              Planned Wallet Allocations
            </p>
            <p className="mt-1.5 font-display text-2xl font-bold text-blue-700 tabular-nums">
              {formatNgnFromMinor(
                preview?.summary.totalAllocatedToWalletsMinor ?? 0,
              )}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">
              Internal preview · Not moved
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-slate-500">
              Planned Beneficiary Payouts
            </p>
            <p className="mt-1.5 font-display text-2xl font-bold text-teal-700 tabular-nums">
              {formatNgnFromMinor(
                preview?.summary.totalPlannedForBeneficiariesMinor ?? 0,
              )}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">
              Planned external · Not initiated
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-slate-500">
              Unallocated Spendable Remainder
            </p>
            <p className="mt-1.5 font-display text-2xl font-bold text-emerald-700 tabular-nums">
              {formatNgnFromMinor(spendRemainderMinor)}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">
              {activeRules.length} active rule
              {activeRules.length === 1 ? '' : 's'} · Total planned:{' '}
              {formatNgnFromMinor(totalAllocatedMinor)}
            </p>
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between text-xs text-slate-600 mb-1.5">
            <span className="font-medium">Planned Allocation Share</span>
            <span className="font-mono font-semibold">{allocationPct}%</span>
          </div>
          <div className="h-3 w-full rounded-full bg-slate-100 overflow-hidden">
            <div
              className="h-full rounded-full bg-blue-600 transition-all"
              style={{ width: `${allocationPct}%` }}
            />
          </div>
        </div>

        {preview && preview.evaluations.length > 0 && (
          <div className="border-t border-slate-100 pt-4">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-3">
              Priority-Order Preview Breakdown
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3">Priority & Rule</th>
                    <th className="py-2 px-3">Destination</th>
                    <th className="py-2 px-3 text-right">Requested</th>
                    <th className="py-2 px-3 text-right">Planned</th>
                    <th className="py-2 pl-3">Preview Outcome</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {preview.evaluations.map((ev) => (
                    <tr key={ev.ruleId}>
                      <td className="py-2.5 pr-3 font-medium text-slate-900">
                        #{ev.priority} · {ev.ruleName}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">
                        <span>{ev.destinationName}</span>
                        <span className="ml-1.5 text-[10px] text-slate-400">
                          (
                          {ev.executionKind === 'internal_wallet_allocation'
                            ? 'Wallet · Internal'
                            : 'Beneficiary · Not Initiated'}
                          )
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                        {formatNgnFromMinor(ev.requestedAmountMinor)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums text-slate-900">
                        {formatNgnFromMinor(ev.allocatedAmountMinor)}
                      </td>
                      <td className="py-2.5 pl-3">
                        {ev.outcome === 'allocated' ? (
                          <span className="inline-flex rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                            Planned
                          </span>
                        ) : (
                          <span className="inline-flex rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                            Skipped · {formatSkipReasonLabel(ev.skipReason)}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Surface>

      {/* Figma p39 All Salary Rules Table */}
      <Surface className="overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <h2 className="font-display text-base font-bold text-slate-900">
            All Salary Rules
          </h2>
          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
            {(['all', 'active', 'paused'] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setStatusFilter(s)}
                className={`rounded-md px-3 py-1 text-xs font-medium capitalize cursor-pointer ${
                  statusFilter === s
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {s}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-500">
                <th className="py-3 px-6">Rule Name</th>
                <th className="py-3 px-4">Destination</th>
                <th className="py-3 px-4">Method & Value</th>
                <th className="py-3 px-4">Date Created</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-6 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={6} className="p-6">
                    <Skeleton className="h-10 w-full" />
                  </td>
                </tr>
              ) : filteredRules.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-14 px-6 text-center">
                    <Split
                      className="mx-auto h-8 w-8 text-slate-300"
                      aria-hidden="true"
                    />
                    <p className="mt-3 text-sm font-semibold text-slate-700">
                      No split rules yet
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      Create your first split rule to route confirmed salary
                      deposits into wallets or beneficiaries.
                    </p>
                  </td>
                </tr>
              ) : (
                filteredRules.map((rule) => (
                  <tr
                    key={rule.id}
                    className="hover:bg-blue-50/30 transition-colors"
                  >
                    <td className="py-3.5 px-6">
                      <p className="font-semibold text-slate-900">
                        {rule.name}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        Priority #{rule.priority}
                      </p>
                    </td>
                    <td className="py-3.5 px-4">
                      <p className="font-medium text-slate-900">
                        {rule.destinationName}
                      </p>
                      <p className="text-[11px] text-slate-500 capitalize">
                        {rule.destinationType}
                      </p>
                    </td>
                    <td className="py-3.5 px-4 font-mono text-xs font-semibold text-slate-800 tabular-nums">
                      {rule.allocationMethod === 'percentage'
                        ? `${(rule.allocationValue / 100).toFixed(2)}%`
                        : formatNgnFromMinor(rule.allocationValue)}
                    </td>
                    <td className="py-3.5 px-4 text-xs text-slate-500">
                      {formatShortDate(rule.createdAt)}
                    </td>
                    <td className="py-3.5 px-4">
                      <span
                        className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold capitalize ${
                          rule.status === 'active'
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {rule.status}
                      </span>
                    </td>
                    <td className="py-3.5 px-6 text-right">
                      <div className="inline-flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleToggle(rule)}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 cursor-pointer"
                          title={
                            rule.status === 'active'
                              ? 'Pause rule'
                              : 'Resume rule'
                          }
                          aria-label={
                            rule.status === 'active'
                              ? 'Pause rule'
                              : 'Resume rule'
                          }
                        >
                          {rule.status === 'active' ? (
                            <Pause className="h-3.5 w-3.5" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDelete(rule.id)}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-red-200 text-red-600 hover:bg-red-50 cursor-pointer"
                          title="Delete rule"
                          aria-label="Delete rule"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Surface>

      {/* Figma p41: Create Split Rule Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px]"
          onClick={() => setModalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Create Split Rule"
          >
            <div className="flex items-center justify-between">
              <h2 className="font-display text-lg font-bold text-slate-900">
                Create Split Rule
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleCreate} className="mt-5 space-y-4">
              {modalError && <AlertBanner tone="error">{modalError}</AlertBanner>}

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <Label htmlFor="rule-name">Rule Name</Label>
                  <Input
                    id="rule-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Monthly Rent Split"
                    className="mt-1.5"
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="rule-priority">Priority</Label>
                  <Input
                    id="rule-priority"
                    type="number"
                    min="1"
                    max="100"
                    value={priority}
                    onChange={(e) => setPriority(e.target.value)}
                    className="mt-1.5 font-mono"
                  />
                </div>
              </div>

              <div>
                <Label>Destination Type</Label>
                <div className="mt-1.5 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setDestinationType('wallet')}
                    className={`rounded-lg border px-3 py-2 text-xs font-semibold cursor-pointer ${
                      destinationType === 'wallet'
                        ? 'border-blue-600 bg-blue-50 text-blue-700'
                        : 'border-slate-200 text-slate-600'
                    }`}
                  >
                    Move to Wallet
                  </button>
                  <button
                    type="button"
                    onClick={() => setDestinationType('beneficiary')}
                    className={`rounded-lg border px-3 py-2 text-xs font-semibold cursor-pointer ${
                      destinationType === 'beneficiary'
                        ? 'border-blue-600 bg-blue-50 text-blue-700'
                        : 'border-slate-200 text-slate-600'
                    }`}
                  >
                    Send to Beneficiary
                  </button>
                </div>
              </div>

              {destinationType === 'wallet' ? (
                <div>
                  <Label htmlFor="rule-wallet">Select Wallet</Label>
                  {wallets.length === 0 ? (
                    <p className="mt-1.5 text-xs text-amber-700">
                      No wallets available.{' '}
                      <button
                        type="button"
                        onClick={() => onNavigate('/destinations')}
                        className="underline font-semibold cursor-pointer"
                      >
                        Create a wallet first
                      </button>
                    </p>
                  ) : (
                    <Select
                      id="rule-wallet"
                      value={walletId}
                      onChange={(e) => setWalletId(e.target.value)}
                      className="mt-1.5"
                    >
                      {wallets.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name} ({w.category})
                        </option>
                      ))}
                    </Select>
                  )}
                </div>
              ) : (
                <div>
                  <Label htmlFor="rule-ben">Select Beneficiary</Label>
                  {beneficiaries.length === 0 ? (
                    <p className="mt-1.5 text-xs text-amber-700">
                      No beneficiaries saved.{' '}
                      <button
                        type="button"
                        onClick={() => onNavigate('/destinations')}
                        className="underline font-semibold cursor-pointer"
                      >
                        Add a beneficiary first
                      </button>
                    </p>
                  ) : (
                    <Select
                      id="rule-ben"
                      value={beneficiaryId}
                      onChange={(e) => setBeneficiaryId(e.target.value)}
                      className="mt-1.5"
                    >
                      {beneficiaries.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.accountName} · {b.bankName}
                        </option>
                      ))}
                    </Select>
                  )}
                </div>
              )}

              <div>
                <Label>Allocation Method & Value</Label>
                <div className="mt-1.5 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setAllocationMethod('percentage')}
                    className={`rounded-lg border px-3 py-2 text-xs font-semibold cursor-pointer ${
                      allocationMethod === 'percentage'
                        ? 'border-blue-600 bg-blue-50 text-blue-700'
                        : 'border-slate-200 text-slate-600'
                    }`}
                  >
                    Percentage (%)
                  </button>
                  <button
                    type="button"
                    onClick={() => setAllocationMethod('fixed')}
                    className={`rounded-lg border px-3 py-2 text-xs font-semibold cursor-pointer ${
                      allocationMethod === 'fixed'
                        ? 'border-blue-600 bg-blue-50 text-blue-700'
                        : 'border-slate-200 text-slate-600'
                    }`}
                  >
                    Fixed Amount (₦)
                  </button>
                </div>
                <Input
                  type="number"
                  min="0.01"
                  step="any"
                  value={allocationValueInput}
                  onChange={(e) => setAllocationValueInput(e.target.value)}
                  placeholder={
                    allocationMethod === 'percentage'
                      ? 'e.g. 25 (%)'
                      : 'e.g. 50000 (₦)'
                  }
                  className="mt-2 font-mono"
                  required
                />
              </div>

              <div className="pt-2 flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setModalOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  isLoading={saving}
                  loadingLabel="Activating..."
                >
                  Activate Split Rule
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Batch 3B: Manual Split Execution & Immutable Receipt Modal */}
      <ExecuteSplitModal
        open={Boolean(executeInflowTarget || inspectExecutionId)}
        inflow={executeInflowTarget}
        inspectExecutionId={inspectExecutionId}
        canExecuteSplits={
          authContext?.financialEligibility.isEligible ?? false
        }
        eligibilityBlockers={authContext?.financialEligibility.blockers ?? []}
        onClose={() => {
          setExecuteInflowTarget(null);
          setInspectExecutionId(null);
        }}
        onExecuted={() => {
          void loadAll();
        }}
      />
    </div>
  );
}
