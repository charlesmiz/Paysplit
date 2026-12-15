import * as React from 'react';
import {
  AlertTriangle,
  Calculator,
  CheckCircle2,
  ChevronRight,
  Clock,
  Edit3,
  Lock,
  Pause,
  Play,
  Plus,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Split,
  Trash2,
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
import { SalarySetupModal } from '../onboarding/SalarySetupModal.tsx';
import { ExecuteSplitModal } from './ExecuteSplitModal.tsx';
import {
  AlertBanner,
  Button,
  IceCard,
  Input,
  Label,
  ModalWaveHeader,
  PaginationBar,
  Select,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

const PAGE_SIZE = 10;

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
 * Figma P39–P41 (Split Rules Page, Multi-Segment Preview Bar, Create/Edit Split Rule Modal)
 * Preserves 100% of Batch 3A Dry-Run Preview & Batch 3B Manual Execution flows.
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

  // Rules filter + search + pagination
  const [statusFilter, setStatusFilter] = React.useState<
    'all' | 'active' | 'paused'
  >('all');
  const [ruleSearch, setRuleSearch] = React.useState('');
  const [page, setPage] = React.useState(1);

  // Standalone Salary Setup Modal (P23)
  const [salaryModalOpen, setSalaryModalOpen] = React.useState(false);

  // Batch 3B Execution Modal state
  const [executeInflowTarget, setExecuteInflowTarget] =
    React.useState<ExecuteSplitInflowCandidateDTO | null>(null);
  const [inspectExecutionId, setInspectExecutionId] = React.useState<
    string | null
  >(null);

  // Create / Edit Split Rule Modal state (Figma P41)
  const [modalOpen, setModalOpen] = React.useState(false);
  const [editingRule, setEditingRule] = React.useState<SplitRuleDTO | null>(
    null,
  );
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

  const runPreview = React.useCallback(async (explicitMinor?: number) => {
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
  }, []);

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
  const walletAllocatedMinor =
    preview?.summary.totalAllocatedToWalletsMinor ?? 0;
  const beneficiaryAllocatedMinor =
    preview?.summary.totalPlannedForBeneficiariesMinor ?? 0;
  const spendRemainderMinor = preview?.summary.unallocatedRemainderMinor ?? 0;

  const walletSharePct =
    baselineMinor > 0 && preview
      ? Math.min(
          100,
          Math.round((walletAllocatedMinor / baselineMinor) * 100),
        )
      : 0;
  const benSharePct =
    baselineMinor > 0 && preview
      ? Math.min(
          100 - walletSharePct,
          Math.round((beneficiaryAllocatedMinor / baselineMinor) * 100),
        )
      : 0;
  const allocationPct = Math.min(100, walletSharePct + benSharePct);

  const openCreateModal = () => {
    setEditingRule(null);
    setModalError(null);
    setName('');
    setPriority(String(rules.length + 1));
    setDestinationType('wallet');
    if (wallets.length > 0) setWalletId(wallets[0].id);
    if (beneficiaries.length > 0) setBeneficiaryId(beneficiaries[0].id);
    setAllocationMethod('percentage');
    setAllocationValueInput('');
    setModalOpen(true);
  };

  const openEditModal = (rule: SplitRuleDTO) => {
    setEditingRule(rule);
    setModalError(null);
    setName(rule.name);
    setPriority(String(rule.priority));
    setDestinationType(rule.destinationType);
    if (rule.walletId) setWalletId(rule.walletId);
    if (rule.beneficiaryId) setBeneficiaryId(rule.beneficiaryId);
    setAllocationMethod(rule.allocationMethod);
    setAllocationValueInput(
      rule.allocationMethod === 'percentage'
        ? String(rule.allocationValue / 100)
        : String(rule.allocationValue / 100),
    );
    setModalOpen(true);
  };

  const handleSaveRule = async (e: React.FormEvent) => {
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
    if (!editingRule) {
      if (destinationType === 'wallet' && !walletId) {
        setModalError('Create or select a destination wallet first.');
        return;
      }
      if (destinationType === 'beneficiary' && !beneficiaryId) {
        setModalError('Add or select a beneficiary first.');
        return;
      }
    }

    setSaving(true);
    try {
      if (editingRule) {
        await financeApi.updateSplitRule(editingRule.id, {
          name: name.trim(),
          priority: Math.max(1, Number(priority) || 1),
          allocationMethod,
          allocationAmountOrPercent: valNum,
        });
      } else {
        await financeApi.createSplitRule({
          name: name.trim(),
          priority: Math.max(1, Number(priority) || 1),
          destinationType,
          walletId: destinationType === 'wallet' ? walletId : null,
          beneficiaryId:
            destinationType === 'beneficiary' ? beneficiaryId : null,
          allocationMethod,
          allocationAmountOrPercent: valNum,
        });
      }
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

  const filteredRules = rules.filter((r) => {
    const matchesStatus =
      statusFilter === 'all' ? true : r.status === statusFilter;
    if (!matchesStatus) return false;
    if (!ruleSearch.trim()) return true;
    const q = ruleSearch.trim().toLowerCase();
    return (
      r.name.toLowerCase().includes(q) ||
      r.destinationName.toLowerCase().includes(q)
    );
  });

  const totalPages = Math.max(1, Math.ceil(filteredRules.length / PAGE_SIZE));
  const pagedRules = filteredRules.slice(
    (page - 1) * PAGE_SIZE,
    page * PAGE_SIZE,
  );

  return (
    <div className="space-y-6">
      {/* Breadcrumb + Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <nav
            aria-label="Breadcrumb"
            className="mb-1.5 flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"
          >
            <button
              type="button"
              onClick={() => onNavigate('/dashboard')}
              className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              Dashboard
            </button>
            <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
            <span className="font-medium text-slate-800 dark:text-slate-200">Split Rules</span>
          </nav>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Split Rules
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Define priority-ordered fixed or percentage rules to partition every
            confirmed salary deposit automatically.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setSalaryModalOpen(true)}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Edit Salary Baseline</span>
          </Button>
          <Button size="sm" onClick={openCreateModal}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>Add New Rule</span>
          </Button>
        </div>
      </div>

      {error && <AlertBanner tone="error">{error}</AlertBanner>}

      {/* Batch 3B: Confirmed Salary Inflows & Manual Internal Split Execution */}
      <Surface className="p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-[#1E304A] pb-4">
          <div>
            <div className="flex items-center gap-2">
              <Play className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Confirmed Salary Inflows &amp; Allocation Execution
              </h2>
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Manually execute internal wallet allocations and beneficiary
              commitments against genuinely confirmed salary inflows. External
              bank payouts are never initiated here.
            </p>
          </div>
          {executionsOverview && (
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <div className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] px-3 py-1.5">
                <span className="text-slate-500 dark:text-slate-400">Spendable: </span>
                <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                  {formatNgnFromMinor(
                    executionsOverview.balances.spendableBalanceMinor,
                  )}
                </span>
              </div>
              <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/40 px-3 py-1.5">
                <span className="text-amber-800 dark:text-amber-300">Reserved: </span>
                <span className="font-mono font-bold text-amber-900 dark:text-amber-200 tabular-nums">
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
          <div className="rounded-xl border border-dashed border-slate-200 dark:border-[#263B59] bg-[#F8FAFC] dark:bg-[#0B1424] p-5 text-center">
            <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
              No confirmed salary inflows available to execute yet
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Once a real deposit is confirmed on your dedicated salary
              collection account, it will appear here for manual allocation.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="divide-y divide-slate-100 dark:divide-[#1E304A] rounded-xl border border-slate-200 dark:border-[#22344D]">
              {executionsOverview.inflows.map((inflow) => (
                <div
                  key={inflow.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm font-bold text-slate-900 dark:text-white tabular-nums">
                        {formatNgnFromMinor(inflow.netAmountMinor)}
                      </span>
                      {inflow.executionStatus === 'completed' ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2
                            className="h-3 w-3"
                            aria-hidden="true"
                          />
                          Allocated
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-[#EDF6FF] dark:bg-[#132944] px-2 py-0.5 text-[10px] font-semibold text-[#0F84D4] dark:text-[#7DD3FC]">
                          <Clock className="h-3 w-3" aria-hidden="true" />
                          Ready to Allocate
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 truncate">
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
              <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/40 dark:bg-amber-950/30 p-4 space-y-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-amber-950 dark:text-amber-200">
                  <Lock
                    className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300"
                    aria-hidden="true"
                  />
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
                      className="flex items-center justify-between gap-2 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-white dark:bg-[#0F1A2B] px-3.5 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 dark:text-white truncate">
                          {res.beneficiaryName}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {res.bankName} · {res.accountNumberMasked}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="font-mono font-bold text-amber-900 dark:text-amber-300 tabular-nums">
                          {formatNgnFromMinor(res.amountMinor)}
                        </p>
                        <span className="text-[10px] font-semibold text-amber-700 dark:text-amber-300">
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

      {/* Batch 3A Canonical Allocation Preview & Multi-Segment Bar (Figma P39) */}
      <Surface className="p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-slate-100 dark:border-[#1E304A] pb-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Calculator
                className="h-4 w-4 text-[#1897EB] dark:text-[#55BCFB]"
                aria-hidden="true"
              />
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Salary Allocation Preview
              </h2>
              <span className="inline-flex rounded-full bg-[#EDF6FF] dark:bg-[#132944] px-2.5 py-0.5 text-[11px] font-semibold text-[#0F84D4] dark:text-[#7DD3FC]">
                Preview Only · Not Executed
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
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
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/80 dark:bg-amber-950/45 px-4 py-3 text-xs text-amber-900 dark:text-amber-200">
            <ShieldAlert
              className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300"
              aria-hidden="true"
            />
            <div>
              <p className="font-semibold">
                Preview available — Financial execution is currently blocked
              </p>
              <p className="mt-0.5 text-amber-800 dark:text-amber-200/90">
                Blockers:{' '}
                <span className="font-mono">
                  {preview.financialEligibility.blockers.join(', ')}
                </span>
                . Complete onboarding and KYC verification to enable live
                execution.
              </p>
            </div>
          </div>
        )}

        {preview &&
          (preview.summary.isOvercommitted ||
            preview.summary.shortfallTriggered) && (
            <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 dark:border-rose-800/70 bg-rose-50/80 dark:bg-rose-950/45 px-4 py-3 text-xs text-rose-900 dark:text-rose-200">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-rose-700 dark:text-rose-400"
                aria-hidden="true"
              />
              <div>
                <p className="font-semibold">
                  Rules exceed net salary inflow by{' '}
                  <span className="font-mono">
                    {formatNgnFromMinor(preview.summary.overcommitmentMinor)}
                  </span>
                </p>
                <p className="mt-0.5 text-rose-800 dark:text-rose-200/90">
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

        {/* 4 IceCard KPIs */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          <IceCard>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
              {preview?.isEstimate
                ? 'Estimated Net Salary Baseline'
                : 'Preview Net Salary Inflow'}
            </p>
            <p className="mt-1.5 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {baselineMinor > 0
                ? formatNgnFromMinor(baselineMinor)
                : 'Not set'}
            </p>
            {baselineMinor === 0 && (
              <button
                type="button"
                onClick={() => setSalaryModalOpen(true)}
                className="mt-1 text-xs font-semibold text-[#0F84D4] dark:text-[#55BCFB] hover:underline cursor-pointer"
              >
                Set salary baseline →
              </button>
            )}
          </IceCard>

          <IceCard>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
              Planned Wallet Allocations
            </p>
            <p className="mt-1.5 font-display text-2xl font-bold text-[#0F84D4] dark:text-[#55BCFB] tabular-nums">
              {formatNgnFromMinor(walletAllocatedMinor)}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-300">
              Internal preview · Not moved
            </p>
          </IceCard>

          <IceCard>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
              Planned Beneficiary Payouts
            </p>
            <p className="mt-1.5 font-display text-2xl font-bold text-teal-700 dark:text-teal-300 tabular-nums">
              {formatNgnFromMinor(beneficiaryAllocatedMinor)}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-300">
              Planned external · Not initiated
            </p>
          </IceCard>

          <IceCard>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
              Unallocated Spendable Remainder
            </p>
            <p className="mt-1.5 font-display text-2xl font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
              {formatNgnFromMinor(spendRemainderMinor)}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-300">
              {activeRules.length} active rule
              {activeRules.length === 1 ? '' : 's'} · Total:{' '}
              {formatNgnFromMinor(totalAllocatedMinor)}
            </p>
          </IceCard>
        </div>

        {/* Multi-segment color-coded allocation progress bar (Figma P39) */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
            <span className="font-semibold text-slate-800 dark:text-slate-100">
              Planned Allocation Share
            </span>
            <span className="font-mono font-semibold text-slate-900 dark:text-white">
              {allocationPct}% allocated · {Math.max(0, 100 - allocationPct)}%
              spendable
            </span>
          </div>
          <div className="flex h-3.5 w-full overflow-hidden rounded-full bg-slate-200/80 dark:bg-[#1E304A]">
            {walletSharePct > 0 && (
              <div
                className="h-full bg-[#2DA9F8] transition-all"
                style={{ width: `${walletSharePct}%` }}
                title={`Wallets: ${walletSharePct}%`}
              />
            )}
            {benSharePct > 0 && (
              <div
                className="h-full bg-[#0F766E] dark:bg-teal-400 transition-all"
                style={{ width: `${benSharePct}%` }}
                title={`Beneficiaries: ${benSharePct}%`}
              />
            )}
          </div>
          <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-600 dark:text-slate-300">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-[#2DA9F8]" />
              Wallets ({walletSharePct}%)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-[#0F766E] dark:bg-teal-400" />
              Beneficiaries ({benSharePct}%)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-slate-300 dark:bg-slate-600" />
              Spendable Remainder ({Math.max(0, 100 - allocationPct)}%)
            </span>
          </div>
        </div>

        {preview && preview.evaluations.length > 0 && (
          <div className="border-t border-slate-100 dark:border-[#1E304A] pt-4">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-3">
              Priority-Order Preview Breakdown
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-[#22344D] text-slate-500 dark:text-slate-400">
                    <th className="py-2 pr-3">Priority &amp; Rule</th>
                    <th className="py-2 px-3">Destination</th>
                    <th className="py-2 px-3 text-right">Requested</th>
                    <th className="py-2 px-3 text-right">Planned</th>
                    <th className="py-2 pl-3">Preview Outcome</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A]">
                  {preview.evaluations.map((ev) => (
                    <tr key={ev.ruleId}>
                      <td className="py-2.5 pr-3 font-medium text-slate-900 dark:text-white">
                        #{ev.priority} · {ev.ruleName}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">
                        <span>{ev.destinationName}</span>
                        <span className="ml-1.5 text-[10px] text-slate-400 dark:text-slate-500">
                          (
                          {ev.executionKind === 'internal_wallet_allocation'
                            ? 'Wallet · Internal'
                            : 'Beneficiary · Not Initiated'}
                          )
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {formatNgnFromMinor(ev.requestedAmountMinor)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
                        {formatNgnFromMinor(ev.allocatedAmountMinor)}
                      </td>
                      <td className="py-2.5 pl-3">
                        {ev.outcome === 'allocated' ? (
                          <span className="inline-flex rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                            Planned
                          </span>
                        ) : (
                          <span className="inline-flex rounded-full bg-amber-50 dark:bg-amber-950/55 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200">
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

      {/* Figma P39 All Salary Rules Table (with Allocated This Month + Edit Rule + Search + Pagination) */}
      <Surface className="overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-[#22344D] px-6 py-4">
          <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
            All Salary Rules
          </h2>

          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 dark:text-slate-500"
                aria-hidden="true"
              />
              <Input
                aria-label="Search split rules"
                value={ruleSearch}
                onChange={(e) => {
                  setRuleSearch(e.target.value);
                  setPage(1);
                }}
                placeholder="Search rule or destination..."
                className="h-8 pl-8 text-xs w-full sm:w-52"
              />
            </div>

            <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1">
              {(['all', 'active', 'paused'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => {
                    setStatusFilter(s);
                    setPage(1);
                  }}
                  className={`rounded-lg px-3 py-1 text-xs font-semibold capitalize cursor-pointer ${
                    statusFilter === s
                      ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/70 dark:bg-[#0B1424] text-xs font-semibold text-slate-500 dark:text-slate-400">
                <th className="py-3 px-6">Rule Name</th>
                <th className="py-3 px-4">Destination</th>
                <th className="py-3 px-4">Method &amp; Value</th>
                <th className="py-3 px-4 text-right">Allocated This Month</th>
                <th className="py-3 px-4">Date Created</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-6 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A]">
              {loading ? (
                <tr>
                  <td colSpan={7} className="p-6">
                    <Skeleton className="h-10 w-full" />
                  </td>
                </tr>
              ) : pagedRules.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-14 px-6 text-center">
                    <Split
                      className="mx-auto h-8 w-8 text-slate-300 dark:text-slate-600"
                      aria-hidden="true"
                    />
                    <p className="mt-3 text-sm font-semibold text-slate-700 dark:text-slate-200">
                      No split rules found
                    </p>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      Create your first split rule to route confirmed salary
                      deposits into wallets or beneficiaries.
                    </p>
                  </td>
                </tr>
              ) : (
                pagedRules.map((rule) => (
                  <tr
                    key={rule.id}
                    className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D] transition-colors"
                  >
                    <td className="py-3.5 px-6">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        {rule.name}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Priority #{rule.priority}
                      </p>
                    </td>
                    <td className="py-3.5 px-4">
                      <p className="font-medium text-slate-900 dark:text-white">
                        {rule.destinationName}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 capitalize">
                        {rule.destinationType}
                      </p>
                    </td>
                    <td className="py-3.5 px-4 font-mono text-xs font-semibold text-slate-800 dark:text-slate-200 tabular-nums">
                      {rule.allocationMethod === 'percentage'
                        ? `${(rule.allocationValue / 100).toFixed(2)}%`
                        : formatNgnFromMinor(rule.allocationValue)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs font-semibold text-slate-900 dark:text-white tabular-nums whitespace-nowrap">
                      {formatNgnFromMinor(rule.allocatedThisMonthMinor ?? 0)}
                    </td>
                    <td className="py-3.5 px-4 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatShortDate(rule.createdAt)}
                    </td>
                    <td className="py-3.5 px-4">
                      <span
                        className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold capitalize ${
                          rule.status === 'active'
                            ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {rule.status}
                      </span>
                    </td>
                    <td className="py-3.5 px-6 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => openEditModal(rule)}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 dark:border-[#263B59] text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#192B47] hover:text-[#1897EB] dark:hover:text-[#55BCFB] cursor-pointer"
                          title="Edit rule"
                          aria-label={`Edit rule ${rule.name}`}
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleToggle(rule)}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 dark:border-[#263B59] text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#192B47] cursor-pointer"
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
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-red-200 dark:border-red-900/70 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 cursor-pointer"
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

        <PaginationBar
          currentPage={page}
          totalPages={totalPages}
          totalItems={filteredRules.length}
          pageSize={PAGE_SIZE}
          onPageChange={setPage}
        />
      </Surface>

      {/* Figma P41: Create / Edit Split Rule Modal with ModalWaveHeader */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
          onClick={() => setModalOpen(false)}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label={editingRule ? 'Edit Split Rule' : 'Create Split Rule'}
          >
            <ModalWaveHeader
              title={editingRule ? 'Edit Split Rule' : 'Create Split Rule'}
              subtitle={
                editingRule
                  ? `Adjust priority, method, or allocation value for ${editingRule.destinationName}.`
                  : 'Route a percentage or fixed amount from every confirmed salary inflow.'
              }
              onClose={() => setModalOpen(false)}
            />

            <form onSubmit={handleSaveRule} className="p-6 space-y-4">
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

              {!editingRule ? (
                <>
                  <div>
                    <Label>Destination Type</Label>
                    <div className="mt-1.5 grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setDestinationType('wallet')}
                        className={`rounded-xl border px-3 py-2 text-xs font-semibold cursor-pointer ${
                          destinationType === 'wallet'
                            ? 'border-[#2DA9F8] bg-[#EDF6FF] dark:bg-[#132944] text-[#0F84D4] dark:text-[#7DD3FC]'
                            : 'border-slate-200 dark:border-[#263B59] text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Move to Wallet
                      </button>
                      <button
                        type="button"
                        onClick={() => setDestinationType('beneficiary')}
                        className={`rounded-xl border px-3 py-2 text-xs font-semibold cursor-pointer ${
                          destinationType === 'beneficiary'
                            ? 'border-[#2DA9F8] bg-[#EDF6FF] dark:bg-[#132944] text-[#0F84D4] dark:text-[#7DD3FC]'
                            : 'border-slate-200 dark:border-[#263B59] text-slate-600 dark:text-slate-300'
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
                        <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-300">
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
                              {w.name} ({w.category} · bal:{' '}
                              {formatNgnFromMinor(w.balanceMinor)})
                            </option>
                          ))}
                        </Select>
                      )}
                    </div>
                  ) : (
                    <div>
                      <Label htmlFor="rule-ben">Select Beneficiary</Label>
                      {beneficiaries.length === 0 ? (
                        <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-300">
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
                              {b.accountName} · {b.bankName} (
                              {b.accountNumberMasked})
                            </option>
                          ))}
                        </Select>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] px-3.5 py-2.5 text-xs">
                  <span className="text-slate-500 dark:text-slate-400">Destination: </span>
                  <span className="font-semibold text-slate-900 dark:text-white">
                    {editingRule.destinationName}
                  </span>{' '}
                  <span className="text-slate-500 dark:text-slate-400 capitalize">
                    ({editingRule.destinationType})
                  </span>
                </div>
              )}

              <div>
                <Label>Allocation Method &amp; Value</Label>
                <div className="mt-1.5 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setAllocationMethod('percentage')}
                    className={`rounded-xl border px-3 py-2 text-xs font-semibold cursor-pointer ${
                      allocationMethod === 'percentage'
                        ? 'border-[#2DA9F8] bg-[#EDF6FF] dark:bg-[#132944] text-[#0F84D4] dark:text-[#7DD3FC]'
                        : 'border-slate-200 dark:border-[#263B59] text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    Percentage (%)
                  </button>
                  <button
                    type="button"
                    onClick={() => setAllocationMethod('fixed')}
                    className={`rounded-xl border px-3 py-2 text-xs font-semibold cursor-pointer ${
                      allocationMethod === 'fixed'
                        ? 'border-[#2DA9F8] bg-[#EDF6FF] dark:bg-[#132944] text-[#0F84D4] dark:text-[#7DD3FC]'
                        : 'border-slate-200 dark:border-[#263B59] text-slate-600 dark:text-slate-300'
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

              <div className="pt-3 border-t border-slate-100 dark:border-[#1E304A] flex justify-end gap-2">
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
                  loadingLabel="Saving..."
                >
                  {editingRule ? 'Save Rule Changes' : 'Activate Split Rule'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Standalone Salary Setup Modal (P23) */}
      <SalarySetupModal
        open={salaryModalOpen}
        initialProfile={salaryProfile}
        onClose={() => setSalaryModalOpen(false)}
        onSaved={(updated) => {
          setSalaryProfile(updated);
          if (updated.expectedMonthlySalaryMinor) {
            setPreviewAmountInput(
              formatMinorToEditableNaira(updated.expectedMonthlySalaryMinor),
            );
          }
          void loadAll();
        }}
      />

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
