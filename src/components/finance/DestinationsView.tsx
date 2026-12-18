import * as React from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Building,
  CheckCircle2,
  ChevronRight,
  Edit3,
  Pause,
  Play,
  Plus,
  Search,
  Split,
  Trash2,
  Wallet,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type {
  BeneficiaryDetailDTO,
  BeneficiaryDTO,
  LedgerTransactionDTO,
  PayoutBankOptionDTO,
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
import { TransactionDetailModal } from './TransactionDetailModal.tsx';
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
import { getWalletPastelTheme } from '../ui/walletTheme.tsx';

const PAGE_SIZE = 8;

/**
 * Figma Destinations Module:
 * - P35: Wallets Tab (pastel cards with striped progress bar + All Wallet Activity table)
 * - P37: Create / Edit Wallet Modal (with ModalWaveHeader & safe delete modal)
 * - P38: Wallet Detail View (breadcrumb, 4 IceCards, linked rules, clickable ledger)
 * - P48: Beneficiary Tab (search, status filter, checkboxes, masked accounts, pagination)
 * - P50: Add / Edit Beneficiary Modal (with ModalWaveHeader)
 * - P51: Beneficiary Detail View (STRICTLY masked accountNumberMasked, linked rules, clickable history)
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
  const { authContext } = useAuth();
  const [activeTab, setActiveTab] = React.useState<'wallets' | 'beneficiaries'>(
    initialTab,
  );
  const [wallets, setWallets] = React.useState<WalletDTO[]>([]);
  const [beneficiaries, setBeneficiaries] = React.useState<BeneficiaryDTO[]>(
    [],
  );
  const [walletTransactions, setWalletTransactions] = React.useState<
    LedgerTransactionDTO[]
  >([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  // Filters & pagination
  const [walletActivityFilter, setWalletActivityFilter] = React.useState<
    'all' | 'credit' | 'debit'
  >('all');
  const [walletActivityPage, setWalletActivityPage] = React.useState(1);

  const [benSearch, setBenSearch] = React.useState('');
  const [benStatusFilter, setBenStatusFilter] = React.useState<
    'all' | 'active' | 'paused'
  >('all');
  const [benPage, setBenPage] = React.useState(1);
  const [selectedBenIds, setSelectedBenIds] = React.useState<Set<string>>(
    new Set(),
  );

  // Detail drill-down states (P38 / P51)
  const [walletDetail, setWalletDetail] =
    React.useState<WalletDetailDTO | null>(null);
  const [beneficiaryDetail, setBeneficiaryDetail] =
    React.useState<BeneficiaryDetailDTO | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [selectedTx, setSelectedTx] =
    React.useState<LedgerTransactionDTO | null>(null);

  // Create / Edit Wallet Modal (P37)
  const [walletModalOpen, setWalletModalOpen] = React.useState(false);
  const [editingWallet, setEditingWallet] = React.useState<WalletDTO | null>(
    null,
  );
  const [wName, setWName] = React.useState('');
  const [wCategory, setWCategory] = React.useState<string>(
    WALLET_CATEGORIES[0],
  );
  const [wDescription, setWDescription] = React.useState('');
  const [wTarget, setWTarget] = React.useState('');
  const [wNoTarget, setWNoTarget] = React.useState(false);
  const [wColor, setWColor] = React.useState<string>(WALLET_ACCENT_COLORS[0]);
  const [wSaving, setWSaving] = React.useState(false);

  // Safe Delete Wallet Confirmation Modal
  const [deleteWalletTarget, setDeleteWalletTarget] =
    React.useState<WalletDTO | null>(null);
  const [deletingWallet, setDeletingWallet] = React.useState(false);

  // Add / Edit Beneficiary Modal (P50 + FR-12 bank lookup)
  const [benModalOpen, setBenModalOpen] = React.useState(false);
  const [editingBen, setEditingBen] = React.useState<BeneficiaryDTO | null>(
    null,
  );
  const [bankOptions, setBankOptions] = React.useState<PayoutBankOptionDTO[]>(
    NIGERIAN_BANKS.map((b) => ({ name: b.name, code: b.code, logoUrl: null })),
  );
  const [bankProviderConfigured, setBankProviderConfigured] =
    React.useState(false);
  const [bBankCode, setBBankCode] = React.useState<string>(
    NIGERIAN_BANKS[0].code,
  );
  const [bBankName, setBBankName] = React.useState<string>(
    NIGERIAN_BANKS[0].name,
  );
  const [bAccountNumber, setBAccountNumber] = React.useState('');
  const [bAccountName, setBAccountName] = React.useState('');
  const [bVerifyingBank, setBVerifyingBank] = React.useState(false);
  const [bBankVerifyNotice, setBBankVerifyNotice] = React.useState<{
    tone: 'success' | 'info' | 'warning';
    text: string;
  } | null>(null);
  const [bCategory, setBCategory] = React.useState<string>(
    BENEFICIARY_CATEGORIES[0],
  );
  const [bNarration, setBNarration] = React.useState('');
  const [bSaving, setBSaving] = React.useState(false);
  const [modalError, setModalError] = React.useState<string | null>(null);

  // Move Wallet -> Salary Account Modal (FR-11: two-step confirmation + stable idempotencyKey)
  const [withdrawModalOpen, setWithdrawModalOpen] = React.useState(false);
  const [withdrawStep, setWithdrawStep] = React.useState<'input' | 'confirm'>(
    'input',
  );
  const [withdrawAmountNgn, setWithdrawAmountNgn] = React.useState('');
  const [withdrawNarration, setWithdrawNarration] = React.useState('');
  const [withdrawIdempotencyKey, setWithdrawIdempotencyKey] = React.useState<
    string | null
  >(null);
  const [withdrawSaving, setWithdrawSaving] = React.useState(false);
  const [withdrawError, setWithdrawError] = React.useState<string | null>(null);
  const [detailNotice, setDetailNotice] = React.useState<string | null>(null);

  const loadAll = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [wRes, bRes, wTxRes] = await Promise.all([
        financeApi.listWallets(),
        financeApi.listBeneficiaries(),
        financeApi
          .listTransactions({ destinationType: 'wallet' })
          .catch(() => ({ data: [] as LedgerTransactionDTO[] })),
      ]);
      setWallets(wRes.data);
      setBeneficiaries(bRes.data);
      setWalletTransactions(wTxRes.data);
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

  React.useEffect(() => {
    financeApi
      .listBanks()
      .then((res) => {
        if (res.data.banks.length > 0) {
          setBankOptions(res.data.banks);
        }
        setBankProviderConfigured(res.data.providerConfigured);
      })
      .catch(() => {
        // Fallback static Nigerian bank list remains in place
      });
  }, []);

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

  const openCreateWalletModal = () => {
    setEditingWallet(null);
    setModalError(null);
    setWName('');
    setWCategory(WALLET_CATEGORIES[0]);
    setWDescription('');
    setWTarget('');
    setWNoTarget(false);
    setWColor(WALLET_ACCENT_COLORS[0]);
    setWalletModalOpen(true);
  };

  const openEditWalletModal = (w: WalletDTO) => {
    setEditingWallet(w);
    setModalError(null);
    setWName(w.name);
    setWCategory(w.category);
    setWDescription(w.description ?? '');
    if (w.targetAmountMinor && w.targetAmountMinor > 0) {
      setWTarget(String(Math.round(w.targetAmountMinor / 100)));
      setWNoTarget(false);
    } else {
      setWTarget('');
      setWNoTarget(true);
    }
    setWColor(w.accentColor || WALLET_ACCENT_COLORS[0]);
    setWalletModalOpen(true);
  };

  const submitWalletForm = async (redirectToRule: boolean) => {
    setModalError(null);
    if (!wName.trim()) {
      setModalError('Enter a wallet name.');
      return;
    }
    const trimmedDescription = wDescription.trim();
    if (trimmedDescription.length > 200) {
      setModalError('Wallet description must be 200 characters or fewer.');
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
      if (editingWallet) {
        await financeApi.updateWallet(editingWallet.id, {
          name: wName.trim(),
          category: wCategory,
          description: trimmedDescription.length > 0 ? trimmedDescription : null,
          targetAmountNgn: targetNum,
          accentColor: wColor,
        });
        setWalletModalOpen(false);
        await loadAll();
        if (walletDetail && walletDetail.wallet.id === editingWallet.id) {
          await openWalletDetail(editingWallet.id);
        }
      } else {
        const created = await financeApi.createWallet({
          name: wName.trim(),
          category: wCategory,
          description: trimmedDescription.length > 0 ? trimmedDescription : null,
          targetAmountNgn: targetNum,
          accentColor: wColor,
        });
        setWalletModalOpen(false);
        if (redirectToRule) {
          onNavigate(
            `/split-rules?createFor=wallet&destinationId=${encodeURIComponent(created.data.id)}`,
          );
          return;
        }
        await loadAll();
      }
    } catch (err) {
      setModalError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to save wallet.',
      );
    } finally {
      setWSaving(false);
    }
  };

  const handleSaveWallet = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitWalletForm(false);
  };

  const handleReviewWithdrawToSalaryAccount = (e: React.FormEvent) => {
    e.preventDefault();
    if (!walletDetail) return;
    setWithdrawError(null);
    const amountNum = Number(withdrawAmountNgn.trim());
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      setWithdrawError('Enter a valid amount greater than zero.');
      return;
    }
    const requestedMinor = Math.round(amountNum * 100);
    if (requestedMinor > walletDetail.wallet.balanceMinor) {
      setWithdrawError(
        `Amount exceeds the available balance in ${walletDetail.wallet.name} (${formatNgnFromMinor(walletDetail.wallet.balanceMinor)}).`,
      );
      return;
    }
    const generatedKey =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `wdr-${crypto.randomUUID()}`
        : `wdr-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    setWithdrawIdempotencyKey(generatedKey);
    setWithdrawStep('confirm');
  };

  const handleConfirmWithdrawToSalaryAccount = async () => {
    if (!walletDetail || withdrawSaving) return;
    setWithdrawError(null);
    const amountNum = Number(withdrawAmountNgn.trim());
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      setWithdrawError('Enter a valid amount greater than zero.');
      setWithdrawStep('input');
      return;
    }
    const keyToSend =
      withdrawIdempotencyKey ??
      `wdr-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    if (!withdrawIdempotencyKey) {
      setWithdrawIdempotencyKey(keyToSend);
    }

    setWithdrawSaving(true);
    try {
      const res = await financeApi.withdrawFromWallet(walletDetail.wallet.id, {
        amountNgn: amountNum,
        narration: withdrawNarration.trim() || undefined,
        idempotencyKey: keyToSend,
      });
      setWithdrawModalOpen(false);
      setWithdrawStep('input');
      setWithdrawIdempotencyKey(null);
      setWithdrawAmountNgn('');
      setWithdrawNarration('');
      setDetailNotice(
        `Internal transfer completed: moved ${formatNgnFromMinor(res.data.amountMinor)} from ${walletDetail.wallet.name} back to your spendable PaySplit salary collection balance (Ref: ${res.data.reference}).`,
      );
      await Promise.all([loadAll(), openWalletDetail(walletDetail.wallet.id)]);
    } catch (err) {
      setWithdrawError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to move funds to salary account.',
      );
    } finally {
      setWithdrawSaving(false);
    }
  };

  const confirmDeleteWallet = async () => {
    if (!deleteWalletTarget) return;
    setDeletingWallet(true);
    setError(null);
    try {
      await financeApi.deleteWallet(deleteWalletTarget.id);
      setDeleteWalletTarget(null);
      setWalletDetail(null);
      await loadAll();
    } catch (err) {
      setDeleteWalletTarget(null);
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to delete wallet.',
      );
    } finally {
      setDeletingWallet(false);
    }
  };

  const openCreateBeneficiaryModal = () => {
    setEditingBen(null);
    setModalError(null);
    setBBankVerifyNotice(null);
    const firstBank = bankOptions[0] ?? NIGERIAN_BANKS[0];
    setBBankCode(firstBank.code);
    setBBankName(firstBank.name);
    setBAccountNumber('');
    setBAccountName('');
    setBCategory(BENEFICIARY_CATEGORIES[0]);
    setBNarration('');
    setBenModalOpen(true);
  };

  const openEditBeneficiaryModal = (b: BeneficiaryDTO) => {
    setEditingBen(b);
    setModalError(null);
    setBBankVerifyNotice(null);
    const matchedBank = bankOptions.find(
      (opt) =>
        (b.bankCode && opt.code === b.bankCode) ||
        opt.name.toLowerCase() === b.bankName.toLowerCase(),
    );
    setBBankCode(matchedBank?.code ?? b.bankCode ?? bankOptions[0]?.code ?? '');
    setBBankName(matchedBank?.name ?? b.bankName);
    setBAccountNumber('');
    setBAccountName(b.accountName);
    setBCategory(b.category);
    setBNarration(b.defaultNarration ?? '');
    setBenModalOpen(true);
  };

  const handleVerifyBeneficiaryBank = async () => {
    setModalError(null);
    setBBankVerifyNotice(null);
    const digits = bAccountNumber.replace(/\D/g, '');
    if (digits.length !== 10) {
      setModalError('Enter a 10-digit Nigerian NUBAN before verifying.');
      return;
    }
    if (!bBankCode) {
      setModalError('Select a bank before verifying.');
      return;
    }
    setBVerifyingBank(true);
    try {
      const res = await financeApi.verifyBeneficiaryBankAccount({
        bankCode: bBankCode,
        bankName: bBankName,
        accountNumber: digits,
      });
      setBAccountName(res.data.accountName);
      setBBankVerifyNotice({
        tone: 'success',
        text: `Verified with bank: ${res.data.accountName} (${res.data.accountNumberMasked}).`,
      });
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 503) {
        setBBankVerifyNotice({
          tone: 'info',
          text: 'Live bank name lookup is currently unavailable in this environment. You can enter the exact account holder name manually below.',
        });
      } else {
        setBBankVerifyNotice({
          tone: 'warning',
          text:
            err instanceof ApiRequestError
              ? err.message
              : 'Could not verify account name right now. Please confirm details manually.',
        });
      }
    } finally {
      setBVerifyingBank(false);
    }
  };

  const submitBeneficiaryForm = async (redirectToRule: boolean) => {
    setModalError(null);
    const digits = bAccountNumber.replace(/\D/g, '');
    if (!editingBen && digits.length !== 10) {
      setModalError(
        'Account number must be exactly 10 digits (Nigerian NUBAN).',
      );
      return;
    }
    if (editingBen && digits.length > 0 && digits.length !== 10) {
      setModalError(
        'If updating account number, enter all 10 digits (Nigerian NUBAN).',
      );
      return;
    }
    if (!bAccountName.trim()) {
      setModalError('Enter the recipient account holder name.');
      return;
    }
    const matchedBank = bankOptions.find(
      (b) => b.code === bBankCode || b.name === bBankName,
    );
    setBSaving(true);
    try {
      if (editingBen) {
        await financeApi.updateBeneficiary(editingBen.id, {
          bankName: matchedBank?.name ?? bBankName,
          bankCode: matchedBank?.code ?? (bBankCode || undefined),
          accountNumber: digits.length === 10 ? digits : undefined,
          accountName: bAccountName.trim(),
          category: bCategory,
          defaultNarration: bNarration.trim() || null,
        });
        setBenModalOpen(false);
        await loadAll();
        if (
          beneficiaryDetail &&
          beneficiaryDetail.beneficiary.id === editingBen.id
        ) {
          await openBeneficiaryDetail(editingBen.id);
        }
      } else {
        const created = await financeApi.createBeneficiary({
          bankName: matchedBank?.name ?? bBankName,
          bankCode: matchedBank?.code ?? (bBankCode || undefined),
          accountNumber: digits,
          accountName: bAccountName.trim(),
          category: bCategory,
          defaultNarration: bNarration.trim() || undefined,
        });
        setBenModalOpen(false);
        if (redirectToRule) {
          onNavigate(
            `/split-rules?createFor=beneficiary&destinationId=${encodeURIComponent(created.data.id)}`,
          );
          return;
        }
        await loadAll();
      }
    } catch (err) {
      setModalError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to save beneficiary.',
      );
    } finally {
      setBSaving(false);
    }
  };

  const handleSaveBeneficiary = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitBeneficiaryForm(false);
  };

  const handleToggleBeneficiaryStatus = async (b: BeneficiaryDTO) => {
    setError(null);
    try {
      await financeApi.updateBeneficiary(b.id, {
        status: b.status === 'active' ? 'paused' : 'active',
      });
      await loadAll();
      if (beneficiaryDetail && beneficiaryDetail.beneficiary.id === b.id) {
        await openBeneficiaryDetail(b.id);
      }
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to update beneficiary status.',
      );
    }
  };

  const handleDeleteBeneficiary = async (id: string) => {
    setError(null);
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

  // Filtered Wallet Activity (P35)
  const filteredWalletActivity = walletTransactions.filter((tx) => {
    if (walletActivityFilter === 'all') return true;
    return tx.direction === walletActivityFilter;
  });
  const walletActivityTotalPages = Math.max(
    1,
    Math.ceil(filteredWalletActivity.length / PAGE_SIZE),
  );
  const pagedWalletActivity = filteredWalletActivity.slice(
    (walletActivityPage - 1) * PAGE_SIZE,
    walletActivityPage * PAGE_SIZE,
  );

  // Filtered Beneficiaries (P48)
  const filteredBeneficiaries = beneficiaries.filter((b) => {
    const matchesStatus =
      benStatusFilter === 'all' ? true : b.status === benStatusFilter;
    if (!matchesStatus) return false;
    if (!benSearch.trim()) return true;
    const q = benSearch.trim().toLowerCase();
    return (
      b.accountName.toLowerCase().includes(q) ||
      b.bankName.toLowerCase().includes(q) ||
      b.category.toLowerCase().includes(q)
    );
  });
  const benTotalPages = Math.max(
    1,
    Math.ceil(filteredBeneficiaries.length / PAGE_SIZE),
  );
  const pagedBeneficiaries = filteredBeneficiaries.slice(
    (benPage - 1) * PAGE_SIZE,
    benPage * PAGE_SIZE,
  );

  const allBensOnPageSelected =
    pagedBeneficiaries.length > 0 &&
    pagedBeneficiaries.every((b) => selectedBenIds.has(b.id));

  const toggleAllBensOnPage = () => {
    setSelectedBenIds((prev) => {
      const next = new Set(prev);
      if (allBensOnPageSelected) {
        for (const b of pagedBeneficiaries) next.delete(b.id);
      } else {
        for (const b of pagedBeneficiaries) next.add(b.id);
      }
      return next;
    });
  };

  const toggleBenRow = (id: string) => {
    setSelectedBenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // =========================================================================
  // Modals shared across list + detail views
  // =========================================================================
  const renderModals = () => (
    <>
      <TransactionDetailModal
        transaction={selectedTx}
        onClose={() => setSelectedTx(null)}
      />

      {/* Figma P37: Create / Edit Wallet Modal */}
      {walletModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
          onClick={() => setWalletModalOpen(false)}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label={editingWallet ? 'Edit Wallet' : 'Create New Wallet'}
          >
            <ModalWaveHeader
              title={editingWallet ? 'Edit Wallet' : 'Create New Wallet'}
              subtitle={
                editingWallet
                  ? 'Update wallet name, savings category, target amount, or accent color.'
                  : 'Create an internal PaySplit wallet for automated salary allocations.'
              }
              onClose={() => setWalletModalOpen(false)}
            />
            <form onSubmit={handleSaveWallet} className="p-6 space-y-4">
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
                <div className="flex items-center justify-between">
                  <Label htmlFor="dest-w-desc">
                    Description <span className="text-slate-400 font-normal">(optional)</span>
                  </Label>
                  <span className="text-[11px] font-mono text-slate-400 dark:text-slate-500">
                    {wDescription.length}/200
                  </span>
                </div>
                <textarea
                  id="dest-w-desc"
                  rows={2}
                  maxLength={200}
                  value={wDescription}
                  onChange={(e) => setWDescription(e.target.value)}
                  placeholder="Add a short note about what this wallet is for..."
                  className="mt-1.5 w-full rounded-xl border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] px-3.5 py-2 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-[#2DA9F8] focus:outline-none focus:ring-2 focus:ring-[#2DA9F8]/20 resize-none"
                />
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
                      aria-label={`Color ${color}`}
                    />
                  ))}
                </div>
              </div>
              <div className="pt-3 border-t border-slate-100 dark:border-[#1E304A] flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setWalletModalOpen(false)}
                >
                  Cancel
                </Button>
                {!editingWallet && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    isLoading={wSaving}
                    loadingLabel="Saving..."
                    onClick={() => void submitWalletForm(true)}
                  >
                    <Split className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Save &amp; Create Rule</span>
                  </Button>
                )}
                <Button
                  type="submit"
                  size="sm"
                  isLoading={wSaving}
                  loadingLabel="Saving..."
                >
                  {editingWallet ? 'Save Changes' : 'Save Wallet'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Safe Delete Wallet Confirmation Modal */}
      {deleteWalletTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
          onClick={() => setDeleteWalletTarget(null)}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Delete Wallet Confirmation"
          >
            <ModalWaveHeader
              title="Delete Wallet"
              subtitle={`Review impact before removing "${deleteWalletTarget.name}".`}
              onClose={() => setDeleteWalletTarget(null)}
            />
            <div className="p-6 space-y-4">
              {deleteWalletTarget.balanceMinor > 0 ? (
                <AlertBanner tone="warning" title="Wallet has an active balance">
                  This wallet currently holds{' '}
                  <span className="font-mono font-semibold">
                    {formatNgnFromMinor(deleteWalletTarget.balanceMinor)}
                  </span>
                  . Funded wallets cannot be deleted while funds remain in the
                  ledger.
                </AlertBanner>
              ) : (
                <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                  Are you sure you want to delete{' '}
                  <span className="font-semibold text-slate-900 dark:text-white">
                    {deleteWalletTarget.name}
                  </span>
                  ? Its current balance is{' '}
                  <span className="font-mono font-semibold">₦0.00</span>. Any
                  split rules referencing it should be updated or removed first.
                </p>
              )}
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-[#1E304A]">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setDeleteWalletTarget(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={deleteWalletTarget.balanceMinor > 0}
                  isLoading={deletingWallet}
                  loadingLabel="Deleting..."
                  onClick={() => void confirmDeleteWallet()}
                >
                  Confirm Delete
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Figma P50: Add / Edit Beneficiary Modal */}
      {benModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
          onClick={() => setBenModalOpen(false)}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label={editingBen ? 'Edit Beneficiary' : 'Add Beneficiary'}
          >
            <ModalWaveHeader
              title={editingBen ? 'Edit Beneficiary' : 'Add Beneficiary'}
              subtitle="Enter the recipient's Nigerian bank details and exact account holder name."
              onClose={() => setBenModalOpen(false)}
            />
            <form onSubmit={handleSaveBeneficiary} className="p-6 space-y-4">
              {modalError && <AlertBanner tone="error">{modalError}</AlertBanner>}
              <div>
                <Label htmlFor="ben-bank">Bank Name</Label>
                <Select
                  id="ben-bank"
                  value={bBankCode}
                  onChange={(e) => {
                    const selected = bankOptions.find(
                      (opt) => opt.code === e.target.value,
                    );
                    setBBankCode(e.target.value);
                    if (selected) setBBankName(selected.name);
                    setBBankVerifyNotice(null);
                  }}
                  className="mt-1.5"
                >
                  {bankOptions.map((bank) => (
                    <option key={`${bank.code}-${bank.name}`} value={bank.code}>
                      {bank.name}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="ben-acct-num">
                  {editingBen
                    ? `New Account Number (leave blank to keep ${editingBen.accountNumberMasked})`
                    : 'Account Number (10 Digits)'}
                </Label>
                <div className="mt-1.5 flex items-center gap-2">
                  <Input
                    id="ben-acct-num"
                    value={bAccountNumber}
                    onChange={(e) => {
                      setBAccountNumber(
                        e.target.value.replace(/\D/g, '').slice(0, 10),
                      );
                      setBBankVerifyNotice(null);
                    }}
                    placeholder={
                      editingBen ? editingBen.accountNumberMasked : '0123456789'
                    }
                    inputMode="numeric"
                    className="font-mono tabular-nums"
                    required={!editingBen}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    disabled={bAccountNumber.replace(/\D/g, '').length !== 10}
                    isLoading={bVerifyingBank}
                    loadingLabel="Checking..."
                    onClick={() => void handleVerifyBeneficiaryBank()}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Verify</span>
                  </Button>
                </div>
                {bBankVerifyNotice && (
                  <div className="mt-2">
                    <AlertBanner tone={bBankVerifyNotice.tone}>
                      {bBankVerifyNotice.text}
                    </AlertBanner>
                  </div>
                )}
              </div>
              <div>
                <Label htmlFor="ben-acct-name">Account Holder Name</Label>
                <Input
                  id="ben-acct-name"
                  value={bAccountName}
                  onChange={(e) => setBAccountName(e.target.value)}
                  placeholder="e.g. Funke Adebayo"
                  className="mt-1.5"
                  required
                />
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  {bankProviderConfigured
                    ? 'Click Verify to auto-resolve the recipient name from the bank, or confirm it manually.'
                    : 'Account name is also verified with the destination bank prior to external payout release.'}
                </p>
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
              <div className="pt-3 border-t border-slate-100 dark:border-[#1E304A] flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setBenModalOpen(false)}
                >
                  Cancel
                </Button>
                {!editingBen && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    isLoading={bSaving}
                    loadingLabel="Saving..."
                    onClick={() => void submitBeneficiaryForm(true)}
                  >
                    <Split className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Save &amp; Create Rule</span>
                  </Button>
                )}
                <Button
                  type="submit"
                  size="sm"
                  isLoading={bSaving}
                  loadingLabel="Saving..."
                >
                  {editingBen ? 'Save Changes' : 'Save Beneficiary'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* FR-11: Move Funds from Wallet -> Spendable Salary Account Modal (Two-Step Confirmation) */}
      {withdrawModalOpen && walletDetail && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
          onClick={() => {
            if (!withdrawSaving) {
              setWithdrawModalOpen(false);
              setWithdrawStep('input');
              setWithdrawIdempotencyKey(null);
            }
          }}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label={
              withdrawStep === 'confirm'
                ? 'Confirm Internal Transfer to Salary Account'
                : 'Move Funds to Salary Account'
            }
          >
            <ModalWaveHeader
              title={
                withdrawStep === 'confirm'
                  ? 'Confirm Internal Transfer'
                  : 'Move to Salary Account'
              }
              subtitle={
                withdrawStep === 'confirm'
                  ? 'Review the details below before committing this internal PaySplit ledger reallocation.'
                  : `Move funds internally from "${walletDetail.wallet.name}" back to your spendable PaySplit salary balance.`
              }
              onClose={() => {
                if (!withdrawSaving) {
                  setWithdrawModalOpen(false);
                  setWithdrawStep('input');
                  setWithdrawIdempotencyKey(null);
                }
              }}
            />

            {withdrawStep === 'input' ? (
              <form
                onSubmit={handleReviewWithdrawToSalaryAccount}
                className="p-6 space-y-4"
              >
                {withdrawError && (
                  <AlertBanner tone="error">{withdrawError}</AlertBanner>
                )}
                <div className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] px-4 py-3 text-xs flex items-center justify-between">
                  <span className="text-slate-600 dark:text-slate-400">
                    Available in {walletDetail.wallet.name}
                  </span>
                  <span className="font-mono font-bold text-slate-900 dark:text-white">
                    {formatNgnFromMinor(walletDetail.wallet.balanceMinor)}
                  </span>
                </div>
                <div>
                  <div className="flex items-center justify-between">
                    <Label htmlFor="withdraw-amount-ngn">Amount (₦)</Label>
                    {walletDetail.wallet.balanceMinor > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setWithdrawAmountNgn(
                            (walletDetail.wallet.balanceMinor / 100).toFixed(2),
                          )
                        }
                        className="text-[11px] font-semibold text-[#1897EB] hover:underline cursor-pointer"
                      >
                        Move Full Balance
                      </button>
                    )}
                  </div>
                  <Input
                    id="withdraw-amount-ngn"
                    type="number"
                    min="0.01"
                    step="0.01"
                    max={(walletDetail.wallet.balanceMinor / 100).toFixed(2)}
                    value={withdrawAmountNgn}
                    onChange={(e) => setWithdrawAmountNgn(e.target.value)}
                    placeholder="e.g. 25000"
                    className="mt-1.5 font-mono"
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="withdraw-narration">
                    Narration (Optional)
                  </Label>
                  <Input
                    id="withdraw-narration"
                    value={withdrawNarration}
                    onChange={(e) => setWithdrawNarration(e.target.value)}
                    placeholder="e.g. Reallocate funds back to salary balance"
                    className="mt-1.5"
                  />
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Internal PaySplit ledger reallocation only — no external bank
                  withdrawal or provider payout is initiated. Applicable fee:{' '}
                  <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                    ₦0.00
                  </span>
                  .
                </p>
                <div className="pt-3 border-t border-slate-100 dark:border-[#1E304A] flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setWithdrawModalOpen(false);
                      setWithdrawStep('input');
                      setWithdrawIdempotencyKey(null);
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={walletDetail.wallet.balanceMinor <= 0}
                  >
                    Review Internal Transfer
                  </Button>
                </div>
              </form>
            ) : (
              <div className="p-6 space-y-4">
                {withdrawError && (
                  <AlertBanner tone="error">{withdrawError}</AlertBanner>
                )}

                <div className="rounded-xl border border-[#CBE6FC] dark:border-[#1F3A5F] bg-[#F4FAFF] dark:bg-[#0B172B] p-4 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-slate-500 dark:text-slate-400">
                      Source Wallet
                    </span>
                    <span className="font-semibold text-slate-900 dark:text-white text-right">
                      {walletDetail.wallet.name}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-slate-500 dark:text-slate-400">
                      Destination Salary Account
                    </span>
                    <span className="font-semibold text-slate-900 dark:text-white text-right">
                      {authContext?.salaryAccount?.bankName
                        ? `${authContext.salaryAccount.bankName}`
                        : 'PaySplit Salary Collection Account'}
                      {authContext?.salaryAccount?.accountNumber
                        ? ` · ${authContext.salaryAccount.accountNumber}`
                        : ''}
                    </span>
                  </div>
                  {authContext?.salaryAccount?.accountName && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-slate-500 dark:text-slate-400">
                        Account Name
                      </span>
                      <span className="font-medium text-slate-800 dark:text-slate-200 text-right">
                        {authContext.salaryAccount.accountName}
                      </span>
                    </div>
                  )}
                  <div className="border-t border-[#CBE6FC]/80 dark:border-[#1F3A5F] pt-2.5 flex items-center justify-between gap-3">
                    <span className="text-slate-500 dark:text-slate-400">
                      Transfer Amount
                    </span>
                    <span className="font-mono text-sm font-bold text-slate-900 dark:text-white tabular-nums">
                      {formatNgnFromMinor(
                        Math.round(Number(withdrawAmountNgn.trim() || 0) * 100),
                      )}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-slate-500 dark:text-slate-400">
                      Applicable Fee
                    </span>
                    <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                      ₦0.00
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-slate-500 dark:text-slate-400">
                      Remaining Wallet Balance
                    </span>
                    <span className="font-mono font-semibold text-slate-800 dark:text-slate-200 tabular-nums">
                      {formatNgnFromMinor(
                        Math.max(
                          0,
                          walletDetail.wallet.balanceMinor -
                            Math.round(
                              Number(withdrawAmountNgn.trim() || 0) * 100,
                            ),
                        ),
                      )}
                    </span>
                  </div>
                  {withdrawNarration.trim() && (
                    <div className="flex items-start justify-between gap-3">
                      <span className="text-slate-500 dark:text-slate-400 shrink-0">
                        Narration
                      </span>
                      <span className="text-slate-800 dark:text-slate-200 text-right break-words">
                        {withdrawNarration.trim()}
                      </span>
                    </div>
                  )}
                </div>

                <AlertBanner tone="info" title="Internal PaySplit Ledger Movement">
                  This action reallocates funds internally from your{' '}
                  <strong>{walletDetail.wallet.name}</strong> wallet back to
                  your spendable PaySplit salary collection balance. It is not
                  an external bank withdrawal and does not initiate an external
                  provider payout.
                </AlertBanner>

                <div className="pt-3 border-t border-slate-100 dark:border-[#1E304A] flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={withdrawSaving}
                    onClick={() => {
                      setWithdrawError(null);
                      setWithdrawStep('input');
                    }}
                  >
                    Back to Edit
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleConfirmWithdrawToSalaryAccount}
                    isLoading={withdrawSaving}
                    loadingLabel="Confirming Transfer..."
                  >
                    Confirm &amp; Move Funds
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );

  // =========================================================================
  // Figma P38: Wallet Detail View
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
          <div className="space-y-1.5">
            <nav
              aria-label="Breadcrumb"
              className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"
            >
              <button
                type="button"
                onClick={() => onNavigate('/dashboard')}
                className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                Dashboard
              </button>
              <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
              <button
                type="button"
                onClick={() => setWalletDetail(null)}
                className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                Destinations
              </button>
              <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
              <span className="font-medium text-slate-800 dark:text-slate-200">{w.name}</span>
            </nav>

            <h1 className="font-display text-2xl font-bold text-slate-900 dark:text-white flex items-center gap-2.5">
              <span
                className="h-3.5 w-3.5 rounded-full"
                style={{ backgroundColor: w.accentColor }}
              />
              <span>{w.name}</span>
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {w.category} · Created {formatShortDate(w.createdAt)}
            </p>
            {w.description && (
              <p className="text-sm text-slate-600 dark:text-slate-300 max-w-2xl">
                {w.description}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setWalletDetail(null)}
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Back</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={w.balanceMinor <= 0}
              onClick={() => {
                setWithdrawError(null);
                setWithdrawStep('input');
                setWithdrawIdempotencyKey(null);
                setWithdrawAmountNgn('');
                setWithdrawNarration('');
                setWithdrawModalOpen(true);
              }}
            >
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Move to Salary Account</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => openEditWalletModal(w)}
            >
              <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Edit Wallet</span>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                const existingRule = walletDetail.linkedRules[0];
                if (existingRule) {
                  onNavigate(
                    `/split-rules?editRuleId=${encodeURIComponent(existingRule.id)}`,
                  );
                } else {
                  onNavigate(
                    `/split-rules?createFor=wallet&destinationId=${encodeURIComponent(w.id)}`,
                  );
                }
              }}
            >
              {walletDetail.linkedRules.length > 0
                ? 'Reconfigure Rule'
                : 'Create Split Rule'}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="border-red-200 dark:border-red-900/70 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50"
              onClick={() => setDeleteWalletTarget(w)}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Delete</span>
            </Button>
          </div>
        </div>

        {detailNotice && (
          <AlertBanner tone="success">{detailNotice}</AlertBanner>
        )}
        {error && <AlertBanner tone="error">{error}</AlertBanner>}

        {/* 4 IceCard KPIs */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <IceCard>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
              Available Balance
            </p>
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {formatNgnFromMinor(w.balanceMinor)}
            </p>
          </IceCard>
          <IceCard>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
              Total Allocated
            </p>
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {formatNgnFromMinor(walletDetail.totalAllocatedMinor)}
            </p>
          </IceCard>
          <IceCard>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
              Total Moved Out
            </p>
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {formatNgnFromMinor(walletDetail.totalMovedOutMinor)}
            </p>
          </IceCard>
          <IceCard>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
              Goal Progress Target
            </p>
            <p className="mt-2 font-display text-xl font-bold text-slate-900 dark:text-white tabular-nums">
              {w.targetAmountMinor
                ? formatNgnFromMinor(w.targetAmountMinor)
                : 'No Target'}
            </p>
            {goalPct !== null && (
              <div className="mt-2.5">
                <div className="h-2 w-full rounded-full bg-white/80 dark:bg-[#0B1424] overflow-hidden">
                  <div
                    className="h-full rounded-full paysplit-striped-bar"
                    style={{ width: `${Math.max(goalPct, 4)}%` }}
                  />
                </div>
                <p className="mt-1 text-[11px] font-mono text-slate-600 dark:text-slate-300">
                  {goalPct}% attained
                </p>
              </div>
            )}
          </IceCard>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <Surface className="p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Linked Split Rules
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('/split-rules')}
                className="text-xs font-semibold text-[#1897EB] hover:text-[#0F84D4] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
              >
                Manage
              </button>
            </div>
            {walletDetail.linkedRules.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                No split rules linked to this wallet yet.
              </p>
            ) : (
              <div className="space-y-3">
                {walletDetail.linkedRules.map((r) => (
                  <div
                    key={r.id}
                    className="rounded-xl border border-slate-200 dark:border-[#22344D] p-3.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900 dark:text-white">
                        {r.name}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 capitalize font-semibold ${
                          r.status === 'active'
                            ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {r.status}
                      </span>
                    </div>
                    <p className="mt-1 font-mono text-slate-600 dark:text-slate-300">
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
            <div className="border-b border-slate-200 dark:border-[#22344D] px-6 py-4">
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Wallet Transaction History
              </h2>
            </div>
            {walletDetail.transactions.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
                No wallet allocations or withdrawals recorded yet.
              </div>
            ) : (
              <table className="w-full text-left text-sm">
                <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A]">
                  {walletDetail.transactions.map((tx) => (
                    <tr
                      key={tx.id}
                      onClick={() => setSelectedTx(tx)}
                      className="hover:bg-[#EDF6FF]/50 dark:hover:bg-[#15253D] transition-colors cursor-pointer"
                    >
                      <td className="py-3.5 px-6">
                        <p className="font-semibold text-slate-900 dark:text-white">
                          {tx.category}
                        </p>
                        <p className="font-mono text-xs text-slate-500 dark:text-slate-400">
                          {tx.reference}
                        </p>
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatShortDate(tx.occurredAt)}
                      </td>
                      <td
                        className={`py-3.5 px-6 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                          tx.direction === 'credit'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-slate-900 dark:text-slate-100'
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
            )}
          </Surface>
        </div>

        {renderModals()}
      </div>
    );
  }

  // =========================================================================
  // Figma P51: Beneficiary Detail View (STRICTLY MASKED ACCOUNT NUMBER)
  // =========================================================================
  if (beneficiaryDetail) {
    const b = beneficiaryDetail.beneficiary;
    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <nav
              aria-label="Breadcrumb"
              className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"
            >
              <button
                type="button"
                onClick={() => onNavigate('/dashboard')}
                className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                Dashboard
              </button>
              <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
              <button
                type="button"
                onClick={() => setBeneficiaryDetail(null)}
                className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                Destinations
              </button>
              <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
              <span className="font-medium text-slate-800 dark:text-slate-200">
                {b.accountName}
              </span>
            </nav>

            <h1 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
              {b.accountName}
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {b.bankName} · {b.category} ·{' '}
              <span className="capitalize font-semibold">{b.status}</span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setBeneficiaryDetail(null)}
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Back</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => openEditBeneficiaryModal(b)}
            >
              <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Edit</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleToggleBeneficiaryStatus(b)}
            >
              {b.status === 'active' ? (
                <>
                  <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Pause</span>
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Resume</span>
                </>
              )}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="border-red-200 dark:border-red-900/70 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50"
              onClick={() => void handleDeleteBeneficiary(b.id)}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Remove</span>
            </Button>
          </div>
        </div>

        {error && <AlertBanner tone="error">{error}</AlertBanner>}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="space-y-4">
            <IceCard>
              <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                Total Allocated
              </p>
              <p className="mt-2 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                {formatNgnFromMinor(beneficiaryDetail.totalAllocatedMinor)}
              </p>
            </IceCard>

            <Surface className="p-5 space-y-3">
              <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                Bank Account Details
              </h2>
              <dl className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Account Number</dt>
                  <dd className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                    {b.accountNumberMasked}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Account Name</dt>
                  <dd className="font-semibold text-slate-900 dark:text-white">
                    {b.accountName}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Bank Name</dt>
                  <dd className="font-medium text-slate-800 dark:text-slate-200">{b.bankName}</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Category</dt>
                  <dd className="font-medium text-slate-800 dark:text-slate-200">{b.category}</dd>
                </div>
                {b.defaultNarration && (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-slate-500 dark:text-slate-400">Narration</dt>
                    <dd className="text-slate-700 dark:text-slate-300">{b.defaultNarration}</dd>
                  </div>
                )}
              </dl>
            </Surface>

            {/* Figma P51: Linked Split Rules Card */}
            <Surface className="p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                  Linked Split Rules
                </h2>
                <button
                  type="button"
                  onClick={() => {
                    const existingRule = beneficiaryDetail.linkedRules[0];
                    if (existingRule) {
                      onNavigate(
                        `/split-rules?editRuleId=${encodeURIComponent(existingRule.id)}`,
                      );
                    } else {
                      onNavigate(
                        `/split-rules?createFor=beneficiary&destinationId=${encodeURIComponent(b.id)}`,
                      );
                    }
                  }}
                  className="text-xs font-semibold text-[#1897EB] hover:text-[#0F84D4] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
                >
                  {beneficiaryDetail.linkedRules.length > 0
                    ? 'Reconfigure Rule'
                    : 'Create Split Rule'}
                </button>
              </div>
              {beneficiaryDetail.linkedRules.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  No split rules currently route to this beneficiary.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {beneficiaryDetail.linkedRules.map((r) => (
                    <div
                      key={r.id}
                      className="rounded-xl border border-slate-200 dark:border-[#22344D] p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 dark:text-white">
                          {r.name}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 capitalize font-semibold ${
                            r.status === 'active'
                              ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {r.status}
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-slate-600 dark:text-slate-300">
                        Priority #{r.priority} ·{' '}
                        {r.allocationMethod === 'percentage'
                          ? `${(r.allocationValue / 100).toFixed(2)}% of salary`
                          : `${formatNgnFromMinor(r.allocationValue)} fixed`}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </Surface>
          </div>

          <Surface className="lg:col-span-2 overflow-hidden">
            <div className="border-b border-slate-200 dark:border-[#22344D] px-6 py-4">
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Transfer &amp; Reservation History
              </h2>
            </div>
            {beneficiaryDetail.transactions.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
                No payouts or reservations recorded for this beneficiary yet.
              </div>
            ) : (
              <table className="w-full text-left text-sm">
                <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A]">
                  {beneficiaryDetail.transactions.map((tx) => (
                    <tr
                      key={tx.id}
                      onClick={() => setSelectedTx(tx)}
                      className="hover:bg-[#EDF6FF]/50 dark:hover:bg-[#15253D] transition-colors cursor-pointer"
                    >
                      <td className="py-3.5 px-6 font-mono text-xs text-slate-700 dark:text-slate-300">
                        {tx.reference}
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatShortDate(tx.occurredAt)}
                      </td>
                      <td className="py-3.5 px-6 text-right font-mono font-semibold text-slate-900 dark:text-white tabular-nums whitespace-nowrap">
                        {formatNgnFromMinor(tx.amountMinor)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Surface>
        </div>

        {renderModals()}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Breadcrumb + Header + Wallets / Beneficiary Toggle (Figma P35 & P48) */}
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
            <span className="font-medium text-slate-800 dark:text-slate-200">Destinations</span>
          </nav>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Destinations
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Manage internal savings wallets and external Nigerian bank
            beneficiaries for your salary splits.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="inline-flex rounded-xl bg-slate-200/75 dark:bg-[#152338] p-1">
            <button
              type="button"
              onClick={() => setActiveTab('wallets')}
              className={`rounded-lg px-4 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                activeTab === 'wallets'
                  ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Wallets ({wallets.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('beneficiaries')}
              className={`rounded-lg px-4 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                activeTab === 'beneficiaries'
                  ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Beneficiaries ({beneficiaries.length})
            </button>
          </div>

          {activeTab === 'wallets' ? (
            <Button size="sm" onClick={openCreateWalletModal}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Create Wallet</span>
            </Button>
          ) : (
            <Button size="sm" onClick={openCreateBeneficiaryModal}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Add Beneficiary</span>
            </Button>
          )}
        </div>
      </div>

      {error && <AlertBanner tone="error">{error}</AlertBanner>}

      {detailLoading && <Skeleton className="h-24 w-full rounded-xl" />}

      {activeTab === 'wallets' ? (
        <div className="space-y-6">
          {loading ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
              <Skeleton className="h-48 rounded-2xl" />
              <Skeleton className="h-48 rounded-2xl" />
              <Skeleton className="h-48 rounded-2xl" />
            </div>
          ) : wallets.length === 0 ? (
            <Surface className="p-12 text-center">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-[#EDF6FF] dark:bg-[#132944] text-[#1897EB] dark:text-[#55BCFB]">
                <Wallet className="h-6 w-6" aria-hidden="true" />
              </div>
              <h2 className="mt-4 font-display text-lg font-bold text-slate-900 dark:text-white">
                No wallets created yet
              </h2>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto">
                Create dedicated internal wallets for rent, emergency funds, or
                savings goals and link them to automated split rules.
              </p>
              <Button className="mt-5" onClick={openCreateWalletModal}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>Create Your First Wallet</span>
              </Button>
            </Surface>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
              {wallets.map((w) => {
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
                    className={`rounded-2xl border p-6 flex flex-col justify-between transition-colors ${theme.surface}`}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <span
                          className="inline-flex h-9 w-9 items-center justify-center rounded-xl text-white"
                          style={{ backgroundColor: w.accentColor }}
                        >
                          <Wallet className="h-4 w-4" aria-hidden="true" />
                        </span>
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${theme.badge}`}
                          >
                            {w.category}
                          </span>
                          <button
                            type="button"
                            onClick={() => openEditWalletModal(w)}
                            aria-label={`Edit ${w.name}`}
                            title="Edit wallet"
                            className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-white/75 dark:bg-[#0F1A2B]/80 text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-[#192B47] hover:text-slate-900 dark:hover:text-white cursor-pointer"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <h3 className="mt-4 font-display text-lg font-bold text-slate-900 dark:text-white">
                        {w.name}
                      </h3>
                      {w.description && (
                        <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 line-clamp-2">
                          {w.description}
                        </p>
                      )}
                      <p className="mt-1 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                        {formatNgnFromMinor(w.balanceMinor)}
                      </p>

                      {w.targetAmountMinor ? (
                        <div className="mt-4">
                          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
                            <span>Goal Progress</span>
                            <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                              {pct ?? 0}%
                            </span>
                          </div>
                          <div
                            className={`mt-1.5 h-2.5 w-full rounded-full overflow-hidden ${theme.barTrack}`}
                          >
                            <div
                              className="h-full rounded-full paysplit-striped-bar"
                              style={{ width: `${Math.max(pct ?? 0, 4)}%` }}
                            />
                          </div>
                          <p className="mt-1.5 text-[11px] text-slate-600 dark:text-slate-300">
                            Target: {formatNgnFromMinor(w.targetAmountMinor)} ·{' '}
                            {w.linkedRulesCount} rule
                            {w.linkedRulesCount === 1 ? '' : 's'}
                          </p>
                        </div>
                      ) : (
                        <p className="mt-3 text-xs text-slate-600 dark:text-slate-300">
                          No fixed target · {w.linkedRulesCount} linked rule
                          {w.linkedRulesCount === 1 ? '' : 's'}
                        </p>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => void openWalletDetail(w.id)}
                      className="mt-5 pt-3.5 border-t border-slate-900/10 dark:border-white/15 inline-flex items-center justify-between text-xs font-semibold text-slate-900 dark:text-white hover:text-[#0F84D4] dark:hover:text-[#55BCFB] cursor-pointer"
                    >
                      <span>View wallet</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Figma P35: All Wallet Activity Table */}
          <Surface className="overflow-hidden">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-[#22344D] px-6 py-4">
              <div>
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  All Wallet Activity
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Confirmed salary split allocations credited to your internal
                  wallets
                </p>
              </div>
              <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'credit', label: 'Money in' },
                    { id: 'debit', label: 'Money out' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setWalletActivityFilter(item.id);
                      setWalletActivityPage(1);
                    }}
                    className={`rounded-lg px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                      walletActivityFilter === item.id
                        ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/70 dark:bg-[#0B1424] text-xs font-semibold text-slate-500 dark:text-slate-400">
                    <th className="py-3 px-6">Wallet / Reference</th>
                    <th className="py-3 px-4">Category</th>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-6 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1E304A]">
                  {loading ? (
                    <tr>
                      <td colSpan={5} className="p-6">
                        <Skeleton className="h-10 w-full" />
                      </td>
                    </tr>
                  ) : pagedWalletActivity.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="py-10 px-6 text-center text-xs text-slate-500 dark:text-slate-400"
                      >
                        No wallet activity recorded yet. Allocations appear here
                        when confirmed salary splits run.
                      </td>
                    </tr>
                  ) : (
                    pagedWalletActivity.map((tx) => (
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
                          <span className="inline-flex rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-0.5 text-[11px] font-semibold capitalize text-emerald-700 dark:text-emerald-300">
                            {tx.status}
                          </span>
                        </td>
                        <td
                          className={`py-3.5 px-6 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                            tx.direction === 'credit'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {formatNgnFromMinor(tx.amountMinor, {
                            showSign: true,
                            direction: tx.direction,
                          })}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <PaginationBar
              currentPage={walletActivityPage}
              totalPages={walletActivityTotalPages}
              totalItems={filteredWalletActivity.length}
              pageSize={PAGE_SIZE}
              onPageChange={setWalletActivityPage}
            />
          </Surface>
        </div>
      ) : (
        /* Figma P48: Beneficiary Table Tab */
        <Surface className="overflow-hidden">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-[#22344D] p-4 sm:px-6">
            <div className="relative flex-1 max-w-sm">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 dark:text-slate-500"
                aria-hidden="true"
              />
              <Input
                value={benSearch}
                onChange={(e) => {
                  setBenSearch(e.target.value);
                  setBenPage(1);
                }}
                placeholder="Search beneficiaries by name, bank, or category..."
                className="h-9 pl-9 text-xs"
              />
            </div>

            <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1">
              {(['all', 'active', 'paused'] as const).map((status) => (
                <button
                  key={status}
                  type="button"
                  onClick={() => {
                    setBenStatusFilter(status);
                    setBenPage(1);
                  }}
                  className={`rounded-lg px-3 py-1 text-xs font-semibold capitalize cursor-pointer transition-colors ${
                    benStatusFilter === status
                      ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {status}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-[#22344D] bg-slate-50/70 dark:bg-[#0B1424] text-xs font-semibold text-slate-500 dark:text-slate-400">
                  <th className="py-3 pl-5 pr-2 w-10">
                    <input
                      type="checkbox"
                      aria-label="Select all beneficiaries on page"
                      checked={allBensOnPageSelected}
                      onChange={toggleAllBensOnPage}
                      className="h-4 w-4 rounded border-slate-300 dark:border-[#37537A] dark:bg-[#0B1424] text-[#2DA9F8] focus:ring-[#2DA9F8] cursor-pointer"
                    />
                  </th>
                  <th className="py-3 px-4">Recipient / Entity</th>
                  <th className="py-3 px-4">Bank Name</th>
                  <th className="py-3 px-4">Account Number</th>
                  <th className="py-3 px-4">Category</th>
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
                ) : pagedBeneficiaries.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-14 px-6 text-center">
                      <Building
                        className="mx-auto h-8 w-8 text-slate-300 dark:text-slate-600"
                        aria-hidden="true"
                      />
                      <p className="mt-3 text-sm font-semibold text-slate-700 dark:text-slate-200">
                        No saved beneficiaries found
                      </p>
                      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        Add Nigerian bank recipients to route part of your
                        salary automatically.
                      </p>
                    </td>
                  </tr>
                ) : (
                  pagedBeneficiaries.map((b) => (
                    <tr
                      key={b.id}
                      className="hover:bg-[#EDF6FF]/40 dark:hover:bg-[#15253D] transition-colors"
                    >
                      <td className="py-3.5 pl-5 pr-2">
                        <input
                          type="checkbox"
                          aria-label={`Select ${b.accountName}`}
                          checked={selectedBenIds.has(b.id)}
                          onChange={() => toggleBenRow(b.id)}
                          className="h-4 w-4 rounded border-slate-300 dark:border-[#37537A] dark:bg-[#0B1424] text-[#2DA9F8] focus:ring-[#2DA9F8] cursor-pointer"
                        />
                      </td>
                      <td className="py-3.5 px-4 font-semibold text-slate-900 dark:text-white">
                        <button
                          type="button"
                          onClick={() => void openBeneficiaryDetail(b.id)}
                          className="hover:text-[#1897EB] dark:hover:text-[#55BCFB] text-left cursor-pointer"
                        >
                          {b.accountName}
                        </button>
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-700 dark:text-slate-300">
                        {b.bankName}
                      </td>
                      <td className="py-3.5 px-4 font-mono text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                        {b.accountNumberMasked}
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-600 dark:text-slate-300">
                        {b.category}
                      </td>
                      <td className="py-3.5 px-4">
                        <span
                          className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold capitalize ${
                            b.status === 'active'
                              ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {b.status}
                        </span>
                      </td>
                      <td className="py-3.5 px-6 text-right">
                        <div className="inline-flex items-center gap-2.5">
                          <button
                            type="button"
                            onClick={() => void openBeneficiaryDetail(b.id)}
                            className="text-xs font-semibold text-[#1897EB] hover:text-[#0F84D4] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
                          >
                            View
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditBeneficiaryModal(b)}
                            className="text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void handleToggleBeneficiaryStatus(b)
                            }
                            className="text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                          >
                            {b.status === 'active' ? 'Pause' : 'Resume'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteBeneficiary(b.id)}
                            className="text-xs font-semibold text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 cursor-pointer"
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

          <PaginationBar
            currentPage={benPage}
            totalPages={benTotalPages}
            totalItems={filteredBeneficiaries.length}
            pageSize={PAGE_SIZE}
            onPageChange={setBenPage}
          />
        </Surface>
      )}

      {renderModals()}
    </div>
  );
}
