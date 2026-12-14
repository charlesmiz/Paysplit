import * as React from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Building,
  Check,
  Copy,
  Plus,
  Search,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type {
  BeneficiaryDetailDTO,
  BeneficiaryDTO,
  WalletDetailDTO,
  WalletDTO,
} from '../../shared/types/domain.ts';
import {
  BENEFICIARY_CATEGORIES,
  formatNgnFromMinor,
  formatShortDate,
  NIGERIAN_BANKS,
  WALLET_ACCENT_COLORS,
  WALLET_CATEGORIES,
} from '../../shared/utilities/format.ts';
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
 * Figma Destinations Module:
 * - p35: Wallets Tab
 * - p37: Create Wallet Modal
 * - p38: Wallet Detail View
 * - p48: Beneficiary Tab
 * - p50: Add Beneficiary Modal
 * - p51: Beneficiary Detail View
 */
export function DestinationsView({
  initialWalletId,
  initialTab = 'wallets',
  onNavigate,
}: {
  initialWalletId?: string | null;
  initialTab?: 'wallets' | 'beneficiaries';
  onNavigate: (path: string) => void;
}) {
  const [activeTab, setActiveTab] = React.useState<'wallets' | 'beneficiaries'>(
    initialTab,
  );
  const [wallets, setWallets] = React.useState<WalletDTO[]>([]);
  const [beneficiaries, setBeneficiaries] = React.useState<BeneficiaryDTO[]>(
    [],
  );
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [search, setSearch] = React.useState('');

  // Detail drill-down states (p38 / p51)
  const [walletDetail, setWalletDetail] =
    React.useState<WalletDetailDTO | null>(null);
  const [beneficiaryDetail, setBeneficiaryDetail] =
    React.useState<BeneficiaryDetailDTO | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [copiedId, setCopiedId] = React.useState<string | null>(null);

  // Create Wallet Modal (p37)
  const [walletModalOpen, setWalletModalOpen] = React.useState(false);
  const [wName, setWName] = React.useState('');
  const [wCategory, setWCategory] = React.useState<string>(
    WALLET_CATEGORIES[0],
  );
  const [wTarget, setWTarget] = React.useState('');
  const [wNoTarget, setWNoTarget] = React.useState(false);
  const [wColor, setWColor] = React.useState<string>(WALLET_ACCENT_COLORS[0]);
  const [wSaving, setWSaving] = React.useState(false);

  // Add Beneficiary Modal (p50)
  const [benModalOpen, setBenModalOpen] = React.useState(false);
  const [bBankName, setBBankName] = React.useState<string>(
    NIGERIAN_BANKS[0].name,
  );
  const [bAccountNumber, setBAccountNumber] = React.useState('');
  const [bAccountName, setBAccountName] = React.useState('');
  const [bCategory, setBCategory] = React.useState<string>(
    BENEFICIARY_CATEGORIES[0],
  );
  const [bNarration, setBNarration] = React.useState('');
  const [bSaving, setBSaving] = React.useState(false);
  const [modalError, setModalError] = React.useState<string | null>(null);

  const loadAll = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [wRes, bRes] = await Promise.all([
        financeApi.listWallets(),
        financeApi.listBeneficiaries(),
      ]);
      setWallets(wRes.data);
      setBeneficiaries(bRes.data);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load destinations.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openWalletDetail = React.useCallback(async (walletId: string) => {
    setDetailLoading(true);
    setError(null);
    try {
      const res = await financeApi.getWalletDetail(walletId);
      setWalletDetail(res.data);
      setBeneficiaryDetail(null);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load wallet details.',
      );
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const openBeneficiaryDetail = React.useCallback(
    async (beneficiaryId: string) => {
      setDetailLoading(true);
      setError(null);
      try {
        const res = await financeApi.getBeneficiaryDetail(beneficiaryId);
        setBeneficiaryDetail(res.data);
        setWalletDetail(null);
      } catch (err) {
        setError(
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to load beneficiary details.',
        );
      } finally {
        setDetailLoading(false);
      }
    },
    [],
  );

  React.useEffect(() => {
    if (initialWalletId) {
      void openWalletDetail(initialWalletId);
    }
  }, [initialWalletId, openWalletDetail]);

  const handleCreateWallet = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    if (!wName.trim()) {
      setModalError('Enter a wallet name.');
      return;
    }
    const targetNum =
      !wNoTarget && wTarget.trim() ? Number(wTarget.trim()) : null;
    if (targetNum !== null && (!Number.isFinite(targetNum) || targetNum <= 0)) {
      setModalError('Target amount must be greater than zero.');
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
      setWalletModalOpen(false);
      await loadAll();
    } catch (err) {
      setModalError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to create wallet.',
      );
    } finally {
      setWSaving(false);
    }
  };

  const handleCreateBeneficiary = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    const digits = bAccountNumber.replace(/\D/g, '');
    if (digits.length !== 10) {
      setModalError('Account number must be exactly 10 digits (Nigerian NUBAN).');
      return;
    }
    if (!bAccountName.trim()) {
      setModalError('Enter the recipient account name.');
      return;
    }
    const bank = NIGERIAN_BANKS.find((b) => b.name === bBankName);
    setBSaving(true);
    try {
      await financeApi.createBeneficiary({
        bankName: bBankName,
        bankCode: bank?.code,
        accountNumber: digits,
        accountName: bAccountName.trim(),
        category: bCategory,
        defaultNarration: bNarration.trim() || undefined,
      });
      setBAccountNumber('');
      setBAccountName('');
      setBNarration('');
      setBenModalOpen(false);
      await loadAll();
    } catch (err) {
      setModalError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to add beneficiary.',
      );
    } finally {
      setBSaving(false);
    }
  };

  const handleDeleteWallet = async (walletId: string) => {
    try {
      await financeApi.deleteWallet(walletId);
      setWalletDetail(null);
      await loadAll();
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to delete wallet.',
      );
    }
  };

  const handleDeleteBeneficiary = async (id: string) => {
    try {
      await financeApi.deleteBeneficiary(id);
      setBeneficiaryDetail(null);
      await loadAll();
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to delete beneficiary.',
      );
    }
  };

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(key);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  // =========================================================================
  // Figma p38: Wallet Detail View
  // =========================================================================
  if (walletDetail) {
    const w = walletDetail.wallet;
    const goalPct =
      w.targetAmountMinor && w.targetAmountMinor > 0
        ? Math.min(100, Math.round((w.balanceMinor / w.targetAmountMinor) * 100))
        : null;

    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <button
              type="button"
              onClick={() => setWalletDetail(null)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Back to Destinations</span>
            </button>
            <h1 className="font-display text-2xl font-bold text-slate-900 flex items-center gap-2.5">
              <span
                className="h-3.5 w-3.5 rounded-full"
                style={{ backgroundColor: w.accentColor }}
              />
              <span>{w.name}</span>
            </h1>
            <p className="text-xs text-slate-500">
              {w.category} · Created {formatShortDate(w.createdAt)}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => onNavigate('/split-rules')}
            >
              Reconfigure Rule
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="border-red-200 text-red-600 hover:bg-red-50"
              onClick={() => void handleDeleteWallet(w.id)}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Delete</span>
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <Surface className="p-5">
            <p className="text-xs font-medium text-slate-500">
              Available Balance
            </p>
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {formatNgnFromMinor(w.balanceMinor)}
            </p>
          </Surface>
          <Surface className="p-5">
            <p className="text-xs font-medium text-slate-500">
              Total Allocated
            </p>
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {formatNgnFromMinor(walletDetail.totalAllocatedMinor)}
            </p>
          </Surface>
          <Surface className="p-5">
            <p className="text-xs font-medium text-slate-500">
              Total Moved Out
            </p>
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {formatNgnFromMinor(walletDetail.totalMovedOutMinor)}
            </p>
          </Surface>
          <Surface className="p-5">
            <p className="text-xs font-medium text-slate-500">
              Goal Progress Target
            </p>
            <p className="mt-2 font-display text-xl font-bold text-slate-900 tabular-nums">
              {w.targetAmountMinor
                ? formatNgnFromMinor(w.targetAmountMinor)
                : 'No Target'}
            </p>
            {goalPct !== null && (
              <div className="mt-2 h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${goalPct}%`,
                    backgroundColor: w.accentColor,
                  }}
                />
              </div>
            )}
          </Surface>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <Surface className="p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-bold text-slate-900">
                Linked Split Rules
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('/split-rules')}
                className="text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
              >
                Manage
              </button>
            </div>
            {walletDetail.linkedRules.length === 0 ? (
              <p className="text-xs text-slate-500">
                No split rules linked to this wallet yet.
              </p>
            ) : (
              <div className="space-y-3">
                {walletDetail.linkedRules.map((r) => (
                  <div
                    key={r.id}
                    className="rounded-xl border border-slate-200 p-3.5 text-xs"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-900">
                        {r.name}
                      </span>
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 capitalize text-slate-700">
                        {r.status}
                      </span>
                    </div>
                    <p className="mt-1 font-mono text-slate-600">
                      {r.allocationMethod === 'percentage'
                        ? `${(r.allocationValue / 100).toFixed(2)}% of salary`
                        : `${formatNgnFromMinor(r.allocationValue)} fixed`}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </Surface>

          <Surface className="lg:col-span-2 overflow-hidden">
            <div className="border-b border-slate-200 px-6 py-4">
              <h2 className="font-display text-base font-bold text-slate-900">
                Wallet Transaction History
              </h2>
            </div>
            {walletDetail.transactions.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500">
                No wallet allocations or withdrawals recorded yet.
              </div>
            ) : (
              <table className="w-full text-left text-sm">
                <tbody className="divide-y divide-slate-100">
                  {walletDetail.transactions.map((tx) => (
                    <tr key={tx.id}>
                      <td className="py-3 px-6">
                        <p className="font-medium text-slate-900">
                          {tx.category}
                        </p>
                        <p className="font-mono text-xs text-slate-500">
                          {tx.reference}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-500">
                        {formatShortDate(tx.occurredAt)}
                      </td>
                      <td className="py-3 px-6 text-right font-mono font-semibold tabular-nums">
                        {formatNgnFromMinor(tx.amountMinor, {
                          showSign: true,
                          direction: tx.direction,
                        })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Surface>
        </div>
      </div>
    );
  }

  // =========================================================================
  // Figma p51: Beneficiary Detail View
  // =========================================================================
  if (beneficiaryDetail) {
    const b = beneficiaryDetail.beneficiary;
    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <button
              type="button"
              onClick={() => setBeneficiaryDetail(null)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Back to Destinations</span>
            </button>
            <h1 className="font-display text-2xl font-bold text-slate-900">
              {b.accountName}
            </h1>
            <p className="text-xs text-slate-500">
              {b.bankName} · {b.category}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="border-red-200 text-red-600 hover:bg-red-50"
            onClick={() => void handleDeleteBeneficiary(b.id)}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Remove Beneficiary</span>
          </Button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="space-y-4">
            <Surface className="p-5">
              <p className="text-xs font-medium text-slate-500">
                Total Allocated
              </p>
              <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
                {formatNgnFromMinor(beneficiaryDetail.totalAllocatedMinor)}
              </p>
            </Surface>

            <Surface className="p-5 space-y-3">
              <h2 className="font-display text-sm font-bold text-slate-900">
                Bank Account Details
              </h2>
              <dl className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500">Account Number</dt>
                  <dd className="flex items-center gap-1.5 font-mono font-semibold text-slate-900">
                    <span>{b.accountNumber}</span>
                    <button
                      type="button"
                      onClick={() => void copyText(b.id, b.accountNumber)}
                      className="rounded p-1 hover:bg-slate-100 cursor-pointer"
                      aria-label="Copy account number"
                    >
                      {copiedId === b.id ? (
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="h-3.5 w-3.5 text-slate-500" />
                      )}
                    </button>
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500">Account Name</dt>
                  <dd className="font-semibold text-slate-900">
                    {b.accountName}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500">Bank Name</dt>
                  <dd className="font-medium text-slate-800">{b.bankName}</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500">Category</dt>
                  <dd className="font-medium text-slate-800">{b.category}</dd>
                </div>
                {b.defaultNarration && (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-slate-500">Narration</dt>
                    <dd className="text-slate-700">{b.defaultNarration}</dd>
                  </div>
                )}
              </dl>
            </Surface>
          </div>

          <Surface className="lg:col-span-2 overflow-hidden">
            <div className="border-b border-slate-200 px-6 py-4">
              <h2 className="font-display text-base font-bold text-slate-900">
                Transfer History
              </h2>
            </div>
            {beneficiaryDetail.transactions.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500">
                No payouts sent to this beneficiary yet.
              </div>
            ) : (
              <table className="w-full text-left text-sm">
                <tbody className="divide-y divide-slate-100">
                  {beneficiaryDetail.transactions.map((tx) => (
                    <tr key={tx.id}>
                      <td className="py-3 px-6 font-mono text-xs text-slate-700">
                        {tx.reference}
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-500">
                        {formatShortDate(tx.occurredAt)}
                      </td>
                      <td className="py-3 px-6 text-right font-mono font-semibold tabular-nums">
                        {formatNgnFromMinor(tx.amountMinor)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Surface>
        </div>
      </div>
    );
  }

  const filteredBeneficiaries = beneficiaries.filter((b) => {
    if (!search.trim()) return true;
    const q = search.trim().toLowerCase();
    return (
      b.accountName.toLowerCase().includes(q) ||
      b.bankName.toLowerCase().includes(q) ||
      b.category.toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      {/* Header + Wallets / Beneficiary Toggle (Figma p35 & p48) */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Destinations
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Manage internal savings wallets and external Nigerian bank
            beneficiaries for your salary splits.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="inline-flex rounded-xl bg-slate-200/70 p-1">
            <button
              type="button"
              onClick={() => setActiveTab('wallets')}
              className={`rounded-lg px-4 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                activeTab === 'wallets'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Wallets ({wallets.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('beneficiaries')}
              className={`rounded-lg px-4 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                activeTab === 'beneficiaries'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Beneficiaries ({beneficiaries.length})
            </button>
          </div>

          {activeTab === 'wallets' ? (
            <Button
              size="sm"
              onClick={() => {
                setModalError(null);
                setWalletModalOpen(true);
              }}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Create Wallet</span>
            </Button>
          ) : (
            <Button
              size="sm"
              onClick={() => {
                setModalError(null);
                setBenModalOpen(true);
              }}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Add Beneficiary</span>
            </Button>
          )}
        </div>
      </div>

      {error && <AlertBanner tone="error">{error}</AlertBanner>}

      {detailLoading && <Skeleton className="h-24 w-full rounded-xl" />}

      {activeTab === 'wallets' ? (
        loading ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <Skeleton className="h-44 rounded-xl" />
            <Skeleton className="h-44 rounded-xl" />
            <Skeleton className="h-44 rounded-xl" />
          </div>
        ) : wallets.length === 0 ? (
          <Surface className="p-12 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-blue-50 text-blue-600">
              <Wallet className="h-6 w-6" aria-hidden="true" />
            </div>
            <h2 className="mt-4 font-display text-lg font-bold text-slate-900">
              No wallets created yet
            </h2>
            <p className="mt-1 text-sm text-slate-600 max-w-md mx-auto">
              Create dedicated internal wallets for rent, emergency funds, or
              savings goals and link them to automated split rules.
            </p>
            <Button
              className="mt-5"
              onClick={() => {
                setModalError(null);
                setWalletModalOpen(true);
              }}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Create Your First Wallet</span>
            </Button>
          </Surface>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {wallets.map((w) => {
              const pct =
                w.targetAmountMinor && w.targetAmountMinor > 0
                  ? Math.min(
                      100,
                      Math.round((w.balanceMinor / w.targetAmountMinor) * 100),
                    )
                  : null;
              return (
                <Surface
                  key={w.id}
                  className="p-6 flex flex-col justify-between hover:border-blue-300 transition-colors"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <span
                        className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-white"
                        style={{ backgroundColor: w.accentColor }}
                      >
                        <Wallet className="h-4 w-4" aria-hidden="true" />
                      </span>
                      <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                        {w.category}
                      </span>
                    </div>

                    <h3 className="mt-4 font-display text-lg font-bold text-slate-900">
                      {w.name}
                    </h3>
                    <p className="mt-1 font-display text-2xl font-bold text-slate-900 tabular-nums">
                      {formatNgnFromMinor(w.balanceMinor)}
                    </p>

                    {w.targetAmountMinor ? (
                      <div className="mt-4">
                        <div className="flex items-center justify-between text-xs text-slate-500">
                          <span>Goal Progress</span>
                          <span className="font-mono font-semibold text-slate-700">
                            {pct ?? 0}%
                          </span>
                        </div>
                        <div className="mt-1.5 h-2 w-full rounded-full bg-slate-100 overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${pct ?? 0}%`,
                              backgroundColor: w.accentColor,
                            }}
                          />
                        </div>
                        <p className="mt-1 text-[11px] text-slate-500">
                          Target: {formatNgnFromMinor(w.targetAmountMinor)}
                        </p>
                      </div>
                    ) : (
                      <p className="mt-3 text-xs text-slate-500">
                        No target amount set · {w.linkedRulesCount} linked rule
                        {w.linkedRulesCount === 1 ? '' : 's'}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => void openWalletDetail(w.id)}
                    className="mt-5 pt-3.5 border-t border-slate-100 inline-flex items-center justify-between text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
                  >
                    <span>View wallet</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </Surface>
              );
            })}
          </div>
        )
      ) : (
        /* Figma p48: Beneficiary Table Tab */
        <Surface className="overflow-hidden">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 p-4 sm:px-6">
            <div className="relative flex-1 max-w-sm">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400"
                aria-hidden="true"
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search beneficiaries by name, bank, or category..."
                className="h-9 pl-9 text-xs"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-500">
                  <th className="py-3 px-6">Recipient / Entity</th>
                  <th className="py-3 px-4">Bank Name</th>
                  <th className="py-3 px-4">Account Number</th>
                  <th className="py-3 px-4">Category</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-6 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={6} className="p-6">
                      <Skeleton className="h-10 w-full" />
                    </td>
                  </tr>
                ) : filteredBeneficiaries.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-14 px-6 text-center">
                      <Building
                        className="mx-auto h-8 w-8 text-slate-300"
                        aria-hidden="true"
                      />
                      <p className="mt-3 text-sm font-semibold text-slate-700">
                        No saved beneficiaries yet
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        Add Nigerian bank recipients to route part of your
                        salary automatically.
                      </p>
                    </td>
                  </tr>
                ) : (
                  filteredBeneficiaries.map((b) => (
                    <tr
                      key={b.id}
                      className="hover:bg-blue-50/30 transition-colors"
                    >
                      <td className="py-3.5 px-6 font-semibold text-slate-900">
                        {b.accountName}
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-700">
                        {b.bankName}
                      </td>
                      <td className="py-3.5 px-4 font-mono text-xs text-slate-600 tabular-nums">
                        {b.accountNumberMasked}
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-600">
                        {b.category}
                      </td>
                      <td className="py-3.5 px-4">
                        <span
                          className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold capitalize ${
                            b.status === 'active'
                              ? 'bg-emerald-50 text-emerald-700'
                              : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {b.status}
                        </span>
                      </td>
                      <td className="py-3.5 px-6 text-right">
                        <div className="inline-flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() => void openBeneficiaryDetail(b.id)}
                            className="text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
                          >
                            View
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteBeneficiary(b.id)}
                            className="text-xs font-semibold text-red-600 hover:text-red-700 cursor-pointer"
                          >
                            Delete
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
      )}

      {/* Figma p37: Create New Wallet Modal */}
      {walletModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px]"
          onClick={() => setWalletModalOpen(false)}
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
                onClick={() => setWalletModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreateWallet} className="mt-5 space-y-4">
              {modalError && <AlertBanner tone="error">{modalError}</AlertBanner>}
              <div>
                <Label htmlFor="dest-w-name">Wallet Name</Label>
                <Input
                  id="dest-w-name"
                  value={wName}
                  onChange={(e) => setWName(e.target.value)}
                  placeholder="e.g. Dec Trip Fund"
                  className="mt-1.5"
                  required
                />
              </div>
              <div>
                <Label htmlFor="dest-w-cat">Select Category</Label>
                <Select
                  id="dest-w-cat"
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
                <Label htmlFor="dest-w-target">Budget Target Amount (₦)</Label>
                <Input
                  id="dest-w-target"
                  type="number"
                  min="0"
                  step="100"
                  disabled={wNoTarget}
                  value={wTarget}
                  onChange={(e) => setWTarget(e.target.value)}
                  placeholder="1000000"
                  className="mt-1.5 font-mono"
                />
                <label className="mt-2 inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={wNoTarget}
                    onChange={(e) => setWNoTarget(e.target.checked)}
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
                      className={`h-7 w-7 rounded-full cursor-pointer ${
                        wColor === color
                          ? 'ring-2 ring-offset-2 ring-slate-900'
                          : ''
                      }`}
                      style={{ backgroundColor: color }}
                      aria-label={`Color ${color}`}
                    />
                  ))}
                </div>
              </div>
              <div className="pt-2 flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setWalletModalOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  isLoading={wSaving}
                  loadingLabel="Saving..."
                >
                  Save Wallet
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Figma p50: Add Beneficiary Modal */}
      {benModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px]"
          onClick={() => setBenModalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Add Beneficiary"
          >
            <div className="flex items-center justify-between">
              <h2 className="font-display text-lg font-bold text-slate-900">
                Add Beneficiary
              </h2>
              <button
                type="button"
                onClick={() => setBenModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreateBeneficiary} className="mt-5 space-y-4">
              {modalError && <AlertBanner tone="error">{modalError}</AlertBanner>}
              <div>
                <Label htmlFor="ben-bank">Bank Name</Label>
                <Select
                  id="ben-bank"
                  value={bBankName}
                  onChange={(e) => setBBankName(e.target.value)}
                  className="mt-1.5"
                >
                  {NIGERIAN_BANKS.map((bank) => (
                    <option key={bank.code} value={bank.name}>
                      {bank.name}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="ben-acct-num">Account Number (10 Digits)</Label>
                <Input
                  id="ben-acct-num"
                  value={bAccountNumber}
                  onChange={(e) =>
                    setBAccountNumber(
                      e.target.value.replace(/\D/g, '').slice(0, 10),
                    )
                  }
                  placeholder="0123456789"
                  inputMode="numeric"
                  className="mt-1.5 font-mono tabular-nums"
                  required
                />
              </div>
              <div>
                <Label htmlFor="ben-acct-name">Recipient Account Name</Label>
                <Input
                  id="ben-acct-name"
                  value={bAccountName}
                  onChange={(e) => setBAccountName(e.target.value)}
                  placeholder="e.g. Funke Adebayo"
                  className="mt-1.5"
                  required
                />
              </div>
              <div>
                <Label htmlFor="ben-cat">Select Category</Label>
                <Select
                  id="ben-cat"
                  value={bCategory}
                  onChange={(e) => setBCategory(e.target.value)}
                  className="mt-1.5"
                >
                  {BENEFICIARY_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="ben-narration">
                  Payment Narration / Reference Note (Optional)
                </Label>
                <Input
                  id="ben-narration"
                  value={bNarration}
                  onChange={(e) => setBNarration(e.target.value)}
                  placeholder="e.g. Monthly Family Support"
                  className="mt-1.5"
                />
              </div>
              <div className="pt-2 flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setBenModalOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  isLoading={bSaving}
                  loadingLabel="Saving..."
                >
                  Save Beneficiary
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
