import * as React from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Briefcase,
  Check,
  GitBranch,
  Users,
  Wallet,
} from 'lucide-react';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type {
  AllocationMethod,
  BeneficiaryDTO,
  SalaryProfileDTO,
  SplitDestinationType,
  SplitRuleDTO,
  WalletDTO,
} from '../../shared/types/domain.ts';
import { formatNgnFromMinor } from '../../shared/utilities/format.ts';
import {
  AlertBanner,
  Button,
  Input,
  Label,
  ModalWaveHeader,
  Select,
  Skeleton,
} from '../ui/primitives.tsx';

const NIGERIAN_BANKS = [
  'Access Bank',
  'First Bank of Nigeria',
  'Guaranty Trust Bank (GTBank)',
  'United Bank for Africa (UBA)',
  'Zenith Bank',
  'Fidelity Bank',
  'First City Monument Bank (FCMB)',
  'Kuda Bank',
  'Moniepoint MFB',
  'OPay',
  'Providus Bank',
  'Stanbic IBTC Bank',
  'Sterling Bank',
  'Union Bank',
  'Wema Bank',
];

const WALLET_COLORS = [
  { hex: '#10B981', label: 'Mint Green' },
  { hex: '#F97316', label: 'Warm Peach' },
  { hex: '#8B5CF6', label: 'Soft Violet' },
  { hex: '#2DA9F8', label: 'PaySplit Blue' },
];

/**
 * Figma P18, P20, P21, P22: 4-Step Resumable Setup Checklist Wizard
 * (P19 Link Debit Card is intentionally excluded — PaySplit uses HePaid dedicated salary accounts.)
 */
export function SetupChecklistWizard({
  onNavigate,
}: {
  onNavigate: (path: string) => void;
}) {
  const [loading, setLoading] = React.useState(true);
  const [step, setStep] = React.useState<1 | 2 | 3 | 4>(1);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  // Loaded existing records (prevents duplicates on resume)
  const [salaryProfile, setSalaryProfile] =
    React.useState<SalaryProfileDTO | null>(null);
  const [wallets, setWallets] = React.useState<WalletDTO[]>([]);
  const [beneficiaries, setBeneficiaries] = React.useState<BeneficiaryDTO[]>(
    [],
  );
  const [rules, setRules] = React.useState<SplitRuleDTO[]>([]);

  // Step 1 (P18): Income
  const [employerName, setEmployerName] = React.useState('');
  const [monthlySalaryNgn, setMonthlySalaryNgn] = React.useState('');
  const [paydayDay, setPaydayDay] = React.useState('25');

  // Step 2 (P20): Wallet
  const [walletName, setWalletName] = React.useState('');
  const [walletCategory, setWalletCategory] = React.useState('Rent & Housing');
  const [walletTargetNgn, setWalletTargetNgn] = React.useState('');
  const [noTargetAmount, setNoTargetAmount] = React.useState(false);
  const [walletColor, setWalletColor] = React.useState('#10B981');

  // Step 3 (P21): Beneficiary
  const [bankName, setBankName] = React.useState(NIGERIAN_BANKS[0]);
  const [accountNumber, setAccountNumber] = React.useState('');
  const [accountName, setAccountName] = React.useState('');
  const [beneficiaryCategory, setBeneficiaryCategory] =
    React.useState('Family & Dependents');
  const [defaultNarration, setDefaultNarration] = React.useState('');

  // Step 4 (P22): Split Rule
  const [ruleName, setRuleName] = React.useState('');
  const [rulePriority, setRulePriority] = React.useState('1');
  const [ruleDestType, setRuleDestType] =
    React.useState<SplitDestinationType>('wallet');
  const [ruleWalletId, setRuleWalletId] = React.useState('');
  const [ruleBeneficiaryId, setRuleBeneficiaryId] = React.useState('');
  const [ruleMethod, setRuleMethod] = React.useState<AllocationMethod>('fixed');
  const [ruleValue, setRuleValue] = React.useState('');

  const loadAll = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [spRes, wRes, bRes, rRes] = await Promise.all([
        financeApi.getSalaryProfile(),
        financeApi.listWallets(),
        financeApi.listBeneficiaries(),
        financeApi.listSplitRules(),
      ]);
      setSalaryProfile(spRes.data);
      setWallets(wRes.data);
      setBeneficiaries(bRes.data);
      setRules(rRes.data);

      setEmployerName(spRes.data.employerName ?? '');
      setMonthlySalaryNgn(
        spRes.data.expectedMonthlySalaryMinor
          ? String(Math.round(spRes.data.expectedMonthlySalaryMinor / 100))
          : '',
      );
      setPaydayDay(
        spRes.data.paydayDayOfMonth
          ? String(spRes.data.paydayDayOfMonth)
          : '25',
      );
      if (wRes.data.length > 0) {
        setRuleWalletId(wRes.data[0].id);
      }
      if (bRes.data.length > 0) {
        setRuleBeneficiaryId(bRes.data[0].id);
      }
      setRulePriority(String(rRes.data.length + 1));

      // Resume at the earliest incomplete step
      const hasIncome = Boolean(spRes.data.expectedMonthlySalaryMinor);
      const hasWallet = wRes.data.length > 0;
      const hasBeneficiary = bRes.data.length > 0;
      const hasRule = rRes.data.length > 0;
      if (!hasIncome) setStep(1);
      else if (!hasWallet) setStep(2);
      else if (!hasBeneficiary) setStep(3);
      else if (!hasRule) setStep(4);
      else setStep(4);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load your setup checklist right now.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const incomeDone = Boolean(salaryProfile?.expectedMonthlySalaryMinor);
  const walletsDone = wallets.length > 0;
  const beneficiariesDone = beneficiaries.length > 0;
  const rulesDone = rules.length > 0;

  const stepsMeta = [
    { id: 1 as const, label: 'Income', sub: 'Salary Info', icon: Briefcase, done: incomeDone },
    { id: 2 as const, label: 'Wallets', sub: 'Savings Vault', icon: Wallet, done: walletsDone },
    { id: 3 as const, label: 'Recipients', sub: 'Beneficiary', icon: Users, done: beneficiariesDone },
    { id: 4 as const, label: 'Rules', sub: 'Split Strategy', icon: GitBranch, done: rulesDone },
  ];

  const handleSaveIncome = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsedAmount = monthlySalaryNgn.trim()
      ? Number(monthlySalaryNgn)
      : null;
    if (
      parsedAmount !== null &&
      (!Number.isFinite(parsedAmount) || parsedAmount <= 0)
    ) {
      setError('Enter a valid positive monthly salary amount in NGN.');
      return;
    }
    const parsedDay = paydayDay ? Number(paydayDay) : null;
    setSaving(true);
    try {
      const res = await financeApi.saveSalaryProfile({
        employerName: employerName.trim() || undefined,
        expectedMonthlySalaryNgn: parsedAmount,
        paydayDayOfMonth: parsedDay,
      });
      setSalaryProfile(res.data);
      setStep(2);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Could not save salary income baseline.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleSaveWallet = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!walletName.trim()) {
      if (wallets.length > 0) {
        setStep(3);
        return;
      }
      setError('Enter a wallet name (e.g. Rent Vault) or select Skip.');
      return;
    }
    const targetVal =
      noTargetAmount || !walletTargetNgn.trim()
        ? null
        : Number(walletTargetNgn);
    if (targetVal !== null && (!Number.isFinite(targetVal) || targetVal <= 0)) {
      setError('Budget target must be a positive number in NGN.');
      return;
    }

    setSaving(true);
    try {
      const res = await financeApi.createWallet({
        name: walletName.trim(),
        category: walletCategory,
        targetAmountNgn: targetVal,
        accentColor: walletColor,
      });
      const updated = [...wallets, res.data];
      setWallets(updated);
      if (!ruleWalletId) setRuleWalletId(res.data.id);
      setWalletName('');
      setWalletTargetNgn('');
      setStep(3);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Could not create savings wallet.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleSaveBeneficiary = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!accountNumber.trim() && !accountName.trim()) {
      if (beneficiaries.length > 0) {
        setStep(4);
        return;
      }
      setError(
        'Enter beneficiary account details or choose Skip to continue to Split Rules.',
      );
      return;
    }
    if (!/^\d{10}$/.test(accountNumber.trim())) {
      setError('Nigerian bank account number must be exactly 10 digits.');
      return;
    }
    if (!accountName.trim()) {
      setError('Enter the recipient account holder name.');
      return;
    }

    setSaving(true);
    try {
      const res = await financeApi.createBeneficiary({
        bankName,
        accountNumber: accountNumber.trim(),
        accountName: accountName.trim(),
        category: beneficiaryCategory,
        defaultNarration: defaultNarration.trim() || undefined,
      });
      const updated = [...beneficiaries, res.data];
      setBeneficiaries(updated);
      if (!ruleBeneficiaryId) setRuleBeneficiaryId(res.data.id);
      setAccountNumber('');
      setAccountName('');
      setDefaultNarration('');
      setStep(4);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Could not save beneficiary.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!ruleName.trim() && !ruleValue.trim() && rules.length > 0) {
      onNavigate('/dashboard');
      return;
    }
    const numericValue = Number(ruleValue);
    if (!ruleName.trim()) {
      setError('Provide a rule name (e.g. Monthly Rent Reserve).');
      return;
    }
    if (!Number.isFinite(numericValue) || numericValue <= 0) {
      setError('Provide a valid positive allocation amount or percentage.');
      return;
    }
    if (ruleMethod === 'percentage' && numericValue > 100) {
      setError('Percentage allocation cannot exceed 100%.');
      return;
    }
    const destId =
      ruleDestType === 'wallet' ? ruleWalletId : ruleBeneficiaryId;
    if (!destId) {
      setError(
        ruleDestType === 'wallet'
          ? 'Create or select a destination wallet first.'
          : 'Create or select a beneficiary first.',
      );
      return;
    }

    setSaving(true);
    try {
      const res = await financeApi.createSplitRule({
        name: ruleName.trim(),
        priority: Math.max(1, Number(rulePriority) || 1),
        destinationType: ruleDestType,
        walletId: ruleDestType === 'wallet' ? destId : null,
        beneficiaryId: ruleDestType === 'beneficiary' ? destId : null,
        allocationMethod: ruleMethod,
        allocationAmountOrPercent: numericValue,
      });
      setRules((prev) => [...prev, res.data]);
      onNavigate('/dashboard');
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Could not create split rule.',
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            <button
              type="button"
              onClick={() => onNavigate('/dashboard')}
              className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              Dashboard
            </button>{' '}
            /{' '}
            <span className="text-slate-800 dark:text-slate-200 font-medium">
              Setup Checklist
            </span>
          </p>
          <h1 className="mt-1 font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Configure Your Salary Partitions
          </h1>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => onNavigate('/dashboard')}
        >
          Back to Dashboard
        </Button>
      </div>

      <div className="mx-auto max-w-2xl overflow-hidden rounded-2xl border border-[#E5ECF3] dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-sm">
        <ModalWaveHeader
          title="Setup Checklist"
          subtitle="Complete 4 quick steps to prepare your salary baseline, savings wallets, beneficiaries, and automated split rules."
        />

        {/* 4-Step Horizontal Icon Stepper */}
        <div className="border-b border-slate-100 dark:border-[#1E304A] bg-white dark:bg-[#0F1A2B] px-6 py-4">
          <ol className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {stepsMeta.map((item) => {
              const Icon = item.icon;
              const isCurrent = step === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      setStep(item.id);
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-xl border p-2.5 text-left transition-colors cursor-pointer ${
                      isCurrent
                        ? 'border-[#2DA9F8] bg-[#EDF6FF] dark:bg-[#132944]'
                        : item.done
                          ? 'border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/50 dark:bg-emerald-950/35 hover:bg-emerald-50 dark:hover:bg-emerald-950/55'
                          : 'border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] hover:bg-slate-50 dark:hover:bg-[#152338]'
                    }`}
                  >
                    <span
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                        item.done
                          ? 'bg-slate-900 dark:bg-emerald-500 text-white dark:text-[#04140D]'
                          : isCurrent
                            ? 'bg-[#2DA9F8] text-white'
                            : 'bg-slate-100 dark:bg-[#192B47] text-slate-500 dark:text-slate-300'
                      }`}
                    >
                      {item.done ? (
                        <Check className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Icon className="h-4 w-4" aria-hidden="true" />
                      )}
                    </span>
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                        {item.label}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {item.sub}
                      </p>
                    </div>
                  </button>
                </li>
              );
            })}
          </ol>
        </div>

        <div className="p-6 sm:p-8">
          {loading ? (
            <div className="space-y-4">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-2/3" />
            </div>
          ) : (
            <>
              {error && (
                <AlertBanner tone="error" className="mb-5">
                  {error}
                </AlertBanner>
              )}

              {/* STEP 1 (P18): Salary Income Source */}
              {step === 1 && (
                <form onSubmit={handleSaveIncome} className="space-y-5">
                  <div>
                    <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                      1. Salary Income Source
                    </h2>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                      Tell PaySplit your expected monthly salary baseline so we
                      can preview allocations before your next HePaid deposit
                      clears.
                    </p>
                  </div>

                  <div>
                    <Label htmlFor="wizard-employer">
                      Employer or Income Source
                    </Label>
                    <Input
                      id="wizard-employer"
                      value={employerName}
                      onChange={(e) => setEmployerName(e.target.value)}
                      placeholder="e.g. Paystack Nigeria Ltd"
                      className="mt-1.5"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <Label htmlFor="wizard-salary">
                        Expected Monthly Salary (₦)
                      </Label>
                      <Input
                        id="wizard-salary"
                        type="number"
                        min={1}
                        step="any"
                        value={monthlySalaryNgn}
                        onChange={(e) => setMonthlySalaryNgn(e.target.value)}
                        placeholder="e.g. 850000"
                        className="mt-1.5 font-mono tabular-nums"
                      />
                    </div>
                    <div>
                      <Label htmlFor="wizard-payday">
                        Expected Payday (Day of Month)
                      </Label>
                      <Select
                        id="wizard-payday"
                        value={paydayDay}
                        onChange={(e) => setPaydayDay(e.target.value)}
                        className="mt-1.5"
                      >
                        {Array.from({ length: 31 }, (_, i) => i + 1).map(
                          (day) => (
                            <option key={day} value={String(day)}>
                              Day {day} of every month
                            </option>
                          ),
                        )}
                      </Select>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3 border-t border-slate-100 dark:border-[#1E304A] pt-5">
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => setStep(2)}
                    >
                      Skip
                    </Button>
                    <Button
                      type="submit"
                      isLoading={saving}
                      loadingLabel="Saving..."
                    >
                      <span>Next: Savings Wallet</span>
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </div>
                </form>
              )}

              {/* STEP 2 (P20): Create First Savings Wallet */}
              {step === 2 && (
                <form onSubmit={handleSaveWallet} className="space-y-5">
                  <div>
                    <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                      2. Create a Savings Wallet
                    </h2>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                      Wallets hold automated salary allocations for rent, bills,
                      taxes, or emergency savings.
                    </p>
                  </div>

                  {wallets.length > 0 && (
                    <div className="paysplit-ice-card rounded-xl p-4 text-xs text-slate-700 dark:text-slate-300 space-y-1.5">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        {wallets.length} wallet{wallets.length > 1 ? 's' : ''}{' '}
                        already configured:
                      </p>
                      <p className="text-slate-600 dark:text-slate-300">
                        {wallets.map((w) => w.name).join(' · ')}. Add another
                        below or continue to Recipients.
                      </p>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <Label htmlFor="wizard-wallet-name">Wallet Name</Label>
                      <Input
                        id="wizard-wallet-name"
                        value={walletName}
                        onChange={(e) => setWalletName(e.target.value)}
                        placeholder="e.g. Rent Vault"
                        className="mt-1.5"
                      />
                    </div>
                    <div>
                      <Label htmlFor="wizard-wallet-cat">Category</Label>
                      <Select
                        id="wizard-wallet-cat"
                        value={walletCategory}
                        onChange={(e) => setWalletCategory(e.target.value)}
                        className="mt-1.5"
                      >
                        <option value="Rent & Housing">Rent &amp; Housing</option>
                        <option value="Emergency Fund">Emergency Fund</option>
                        <option value="Utilities & Bills">
                          Utilities &amp; Bills
                        </option>
                        <option value="Investments">Investments</option>
                        <option value="Education">Education</option>
                        <option value="General Savings">General Savings</option>
                      </Select>
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between">
                      <Label htmlFor="wizard-wallet-target">
                        Budget Target Amount (₦)
                      </Label>
                      <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={noTargetAmount}
                          onChange={(e) => setNoTargetAmount(e.target.checked)}
                          className="rounded border-slate-300 dark:border-[#37537A] dark:bg-[#0B1424] text-[#2DA9F8] focus:ring-[#2DA9F8]"
                        />
                        <span>No Targeted Amount</span>
                      </label>
                    </div>
                    <Input
                      id="wizard-wallet-target"
                      type="number"
                      min={1}
                      step="any"
                      disabled={noTargetAmount}
                      value={noTargetAmount ? '' : walletTargetNgn}
                      onChange={(e) => setWalletTargetNgn(e.target.value)}
                      placeholder={
                        noTargetAmount ? 'Open-ended savings' : 'e.g. 1200000'
                      }
                      className="mt-1.5 font-mono tabular-nums"
                    />
                  </div>

                  <div>
                    <Label>Accent Color</Label>
                    <div className="mt-2 flex flex-wrap gap-2.5">
                      {WALLET_COLORS.map((c) => (
                        <button
                          key={c.hex}
                          type="button"
                          onClick={() => setWalletColor(c.hex)}
                          className={`inline-flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium cursor-pointer transition-colors ${
                            walletColor === c.hex
                              ? 'border-slate-900 dark:border-[#55BCFB] bg-slate-900 dark:bg-[#132944] text-white'
                              : 'border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#152338]'
                          }`}
                        >
                          <span
                            className="h-3 w-3 rounded-full"
                            style={{ backgroundColor: c.hex }}
                          />
                          <span>{c.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3 border-t border-slate-100 dark:border-[#1E304A] pt-5">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setStep(1)}
                    >
                      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                      <span>Go Back</span>
                    </Button>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => setStep(3)}
                      >
                        Skip
                      </Button>
                      <Button
                        type="submit"
                        isLoading={saving}
                        loadingLabel="Creating..."
                      >
                        <span>
                          {walletName.trim()
                            ? 'Create & Continue'
                            : wallets.length > 0
                              ? 'Continue'
                              : 'Next'}
                        </span>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                </form>
              )}

              {/* STEP 3 (P21): Add First Beneficiary */}
              {step === 3 && (
                <form onSubmit={handleSaveBeneficiary} className="space-y-5">
                  <div>
                    <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                      3. Add a Beneficiary Recipient
                    </h2>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                      Register a Nigerian bank account for family support,
                      landlords, or recurring transfers. Account numbers are
                      masked throughout the interface.
                    </p>
                  </div>

                  {beneficiaries.length > 0 && (
                    <div className="paysplit-ice-card rounded-xl p-4 text-xs text-slate-700 dark:text-slate-300 space-y-1">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        {beneficiaries.length} beneficiar
                        {beneficiaries.length > 1 ? 'ies' : 'y'} already saved:
                      </p>
                      <p className="text-slate-600 dark:text-slate-300">
                        {beneficiaries
                          .map(
                            (b) =>
                              `${b.accountName} (${b.accountNumberMasked})`,
                          )
                          .join(' · ')}
                      </p>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <Label htmlFor="wizard-ben-bank">Bank Name</Label>
                      <Select
                        id="wizard-ben-bank"
                        value={bankName}
                        onChange={(e) => setBankName(e.target.value)}
                        className="mt-1.5"
                      >
                        {NIGERIAN_BANKS.map((bank) => (
                          <option key={bank} value={bank}>
                            {bank}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div>
                      <Label htmlFor="wizard-ben-acct">
                        Account Number (10 digits)
                      </Label>
                      <Input
                        id="wizard-ben-acct"
                        inputMode="numeric"
                        maxLength={10}
                        value={accountNumber}
                        onChange={(e) =>
                          setAccountNumber(
                            e.target.value.replace(/\D/g, '').slice(0, 10),
                          )
                        }
                        placeholder="0123456789"
                        className="mt-1.5 font-mono tabular-nums"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <Label htmlFor="wizard-ben-name">
                        Account Holder Name
                      </Label>
                      <Input
                        id="wizard-ben-name"
                        value={accountName}
                        onChange={(e) => setAccountName(e.target.value)}
                        placeholder="Enter exact recipient name"
                        className="mt-1.5"
                      />
                    </div>
                    <div>
                      <Label htmlFor="wizard-ben-cat">Category</Label>
                      <Select
                        id="wizard-ben-cat"
                        value={beneficiaryCategory}
                        onChange={(e) => setBeneficiaryCategory(e.target.value)}
                        className="mt-1.5"
                      >
                        <option value="Family & Dependents">
                          Family &amp; Dependents
                        </option>
                        <option value="Landlord / Rent">Landlord / Rent</option>
                        <option value="Vendor / Utility">
                          Vendor / Utility
                        </option>
                        <option value="Personal External Account">
                          Personal External Account
                        </option>
                      </Select>
                    </div>
                  </div>

                  <div>
                    <Label htmlFor="wizard-ben-narration">
                      Default Narration (Optional)
                    </Label>
                    <Input
                      id="wizard-ben-narration"
                      value={defaultNarration}
                      onChange={(e) => setDefaultNarration(e.target.value)}
                      placeholder="e.g. Monthly upkeep allowance"
                      className="mt-1.5"
                    />
                  </div>

                  <div className="flex items-center justify-between gap-3 border-t border-slate-100 dark:border-[#1E304A] pt-5">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setStep(2)}
                    >
                      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                      <span>Go Back</span>
                    </Button>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => setStep(4)}
                      >
                        Skip
                      </Button>
                      <Button
                        type="submit"
                        isLoading={saving}
                        loadingLabel="Saving..."
                      >
                        <span>
                          {accountNumber.trim()
                            ? 'Save & Continue'
                            : beneficiaries.length > 0
                              ? 'Continue'
                              : 'Next'}
                        </span>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                </form>
              )}

              {/* STEP 4 (P22): First Split Rule */}
              {step === 4 && (
                <form onSubmit={handleSaveRule} className="space-y-5">
                  <div>
                    <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                      4. Configure Your First Split Rule
                    </h2>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                      Rules execute in ascending priority order whenever a
                      confirmed HePaid salary inflow is partitioned.
                    </p>
                  </div>

                  {rules.length > 0 && (
                    <div className="paysplit-ice-card rounded-xl p-4 text-xs text-slate-700 dark:text-slate-300 space-y-1">
                      <p className="font-semibold text-slate-900 dark:text-white">
                        {rules.length} split rule{rules.length > 1 ? 's' : ''}{' '}
                        already configured.
                      </p>
                      <p className="text-slate-600 dark:text-slate-300">
                        Add another rule below or launch your dashboard now.
                      </p>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="sm:col-span-2">
                      <Label htmlFor="wizard-rule-name">Rule Name</Label>
                      <Input
                        id="wizard-rule-name"
                        value={ruleName}
                        onChange={(e) => setRuleName(e.target.value)}
                        placeholder="e.g. Monthly Rent Reserve"
                        className="mt-1.5"
                      />
                    </div>
                    <div>
                      <Label htmlFor="wizard-rule-priority">Priority</Label>
                      <Input
                        id="wizard-rule-priority"
                        type="number"
                        min={1}
                        max={100}
                        value={rulePriority}
                        onChange={(e) => setRulePriority(e.target.value)}
                        className="mt-1.5 font-mono tabular-nums"
                      />
                    </div>
                  </div>

                  <div>
                    <Label>Destination Type</Label>
                    <div className="mt-1.5 grid grid-cols-2 gap-2.5">
                      {(
                        [
                          { id: 'wallet', label: 'Move to Wallet' },
                          { id: 'beneficiary', label: 'Send to Beneficiary' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setRuleDestType(opt.id)}
                          className={`rounded-xl border px-3.5 py-2.5 text-xs font-semibold cursor-pointer transition-colors ${
                            ruleDestType === opt.id
                              ? 'border-[#2DA9F8] bg-[#EDF6FF] dark:bg-[#132944] text-[#0F84D4] dark:text-[#7DD3FC]'
                              : 'border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#152338]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <Label htmlFor="wizard-rule-dest">
                      {ruleDestType === 'wallet'
                        ? 'Select Destination Wallet'
                        : 'Select Beneficiary'}
                    </Label>
                    {ruleDestType === 'wallet' ? (
                      wallets.length === 0 ? (
                        <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-300">
                          No wallets found yet. Go back to Step 2 to create a
                          wallet.
                        </p>
                      ) : (
                        <Select
                          id="wizard-rule-dest"
                          value={ruleWalletId}
                          onChange={(e) => setRuleWalletId(e.target.value)}
                          className="mt-1.5"
                        >
                          {wallets.map((w) => (
                            <option key={w.id} value={w.id}>
                              {w.name} (bal:{' '}
                              {formatNgnFromMinor(w.balanceMinor)})
                            </option>
                          ))}
                        </Select>
                      )
                    ) : beneficiaries.length === 0 ? (
                      <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-300">
                        No beneficiaries saved yet. Go back to Step 3 to add
                        one.
                      </p>
                    ) : (
                      <Select
                        id="wizard-rule-dest"
                        value={ruleBeneficiaryId}
                        onChange={(e) => setRuleBeneficiaryId(e.target.value)}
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

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <Label htmlFor="wizard-rule-method">
                        Allocation Method
                      </Label>
                      <Select
                        id="wizard-rule-method"
                        value={ruleMethod}
                        onChange={(e) =>
                          setRuleMethod(e.target.value as AllocationMethod)
                        }
                        className="mt-1.5"
                      >
                        <option value="fixed">Fixed Amount (₦)</option>
                        <option value="percentage">Percentage (%)</option>
                      </Select>
                    </div>
                    <div>
                      <Label htmlFor="wizard-rule-val">
                        {ruleMethod === 'fixed'
                          ? 'Amount (₦)'
                          : 'Percentage (%)'}
                      </Label>
                      <Input
                        id="wizard-rule-val"
                        type="number"
                        min={0.01}
                        max={ruleMethod === 'percentage' ? 100 : undefined}
                        step="any"
                        value={ruleValue}
                        onChange={(e) => setRuleValue(e.target.value)}
                        placeholder={
                          ruleMethod === 'fixed' ? 'e.g. 150000' : 'e.g. 20'
                        }
                        className="mt-1.5 font-mono tabular-nums"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 dark:border-[#1E304A] pt-5">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setStep(3)}
                    >
                      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                      <span>Go Back</span>
                    </Button>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => onNavigate('/dashboard')}
                      >
                        Launch Dashboard
                      </Button>
                      <Button
                        type="submit"
                        isLoading={saving}
                        loadingLabel="Saving rule..."
                      >
                        <span>
                          {ruleName.trim()
                            ? 'Complete Setup & Launch Dashboard'
                            : 'Launch Dashboard'}
                        </span>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                </form>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
