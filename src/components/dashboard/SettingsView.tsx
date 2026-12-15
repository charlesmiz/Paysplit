import * as React from 'react';
import {
  ArrowRight,
  Building2,
  Check,
  ChevronRight,
  Copy,
  HelpCircle,
  KeyRound,
  Mail,
  Moon,
  ShieldCheck,
  Sun,
  Wallet,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { useTheme } from '../../context/ThemeContext.tsx';
import {
  ApiRequestError,
  authApi,
  financeApi,
} from '../../lib/api-client.ts';
import {
  extractFieldErrors,
  profileUpdateSchema,
} from '../../lib/validation/auth.ts';
import {
  getCountryByCode,
  SUPPORTED_COUNTRIES,
} from '../../shared/constants/countries.ts';
import type {
  SalaryProfileDTO,
  WalletDTO,
} from '../../shared/types/domain.ts';
import {
  formatNgnFromMinor,
  formatShortDate,
} from '../../shared/utilities/format.ts';
import { SalaryAccountModal } from '../finance/SalaryAccountModal.tsx';
import {
  AlertBanner,
  Button,
  FieldError,
  IceCard,
  Input,
  Label,
  Select,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';
import { getWalletPastelTheme } from '../ui/walletTheme.tsx';

/**
 * Figma P42: Profile & Settings
 * - Left column: IceCard profile summary, Dedicated HePaid Salary Account, pastel My Wallets, Here to help card
 * - Right column: Personal Details form, Salary Income Source form, Access & Account Security
 */
export function SettingsView({
  onNavigate,
}: {
  onNavigate: (path: string) => void;
}) {
  const { authContext, setAuthContext } = useAuth();
  const { theme, setTheme } = useTheme();

  const [firstName, setFirstName] = React.useState(
    authContext?.profile.firstName ?? '',
  );
  const [lastName, setLastName] = React.useState(
    authContext?.profile.lastName ?? '',
  );
  const [countryCode, setCountryCode] = React.useState(
    authContext?.profile.countryCode ?? '',
  );
  const [phoneNumber, setPhoneNumber] = React.useState(
    authContext?.profile.phoneNumber ?? '',
  );

  React.useEffect(() => {
    if (!authContext) return;
    setFirstName(authContext.profile.firstName);
    setLastName(authContext.profile.lastName);
    setCountryCode(authContext.profile.countryCode ?? '');
    setPhoneNumber(authContext.profile.phoneNumber ?? '');
  }, [
    authContext?.profile.firstName,
    authContext?.profile.lastName,
    authContext?.profile.countryCode,
    authContext?.profile.phoneNumber,
  ]);

  const [fieldErrors, setFieldErrors] = React.useState<
    Record<string, string[]>
  >({});
  const [statusMessage, setStatusMessage] = React.useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);
  const [saving, setSaving] = React.useState(false);

  // Salary income source state (Figma P42)
  const [salaryProfile, setSalaryProfile] =
    React.useState<SalaryProfileDTO | null>(null);
  const [employerName, setEmployerName] = React.useState('');
  const [expectedMonthlySalaryNgn, setExpectedMonthlySalaryNgn] =
    React.useState('');
  const [paydayDayOfMonth, setPaydayDayOfMonth] = React.useState('');
  const [salaryLoading, setSalaryLoading] = React.useState(true);
  const [salarySaving, setSalarySaving] = React.useState(false);
  const [salaryMessage, setSalaryMessage] = React.useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  // Wallets summary (Figma P42)
  const [wallets, setWallets] = React.useState<WalletDTO[]>([]);
  const [walletsLoading, setWalletsLoading] = React.useState(true);

  // Modals & clipboard
  const [salaryAccountModalOpen, setSalaryAccountModalOpen] =
    React.useState(false);
  const [copiedId, setCopiedId] = React.useState(false);
  const [copiedAccount, setCopiedAccount] = React.useState(false);

  React.useEffect(() => {
    let mounted = true;
    (async () => {
      setSalaryLoading(true);
      setWalletsLoading(true);
      try {
        const [profileRes, walletsRes] = await Promise.all([
          financeApi.getSalaryProfile(),
          financeApi.listWallets(),
        ]);
        if (!mounted) return;
        setSalaryProfile(profileRes.data);
        setEmployerName(profileRes.data.employerName ?? '');
        setExpectedMonthlySalaryNgn(
          profileRes.data.expectedMonthlySalaryMinor
            ? String(profileRes.data.expectedMonthlySalaryMinor / 100)
            : '',
        );
        setPaydayDayOfMonth(
          profileRes.data.paydayDayOfMonth
            ? String(profileRes.data.paydayDayOfMonth)
            : '',
        );
        setWallets(walletsRes.data);
      } catch {
        // Non-fatal: individual sections will render empty state
      } finally {
        if (mounted) {
          setSalaryLoading(false);
          setWalletsLoading(false);
        }
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  if (!authContext) return null;

  const selectedCountry = getCountryByCode(countryCode) ?? null;
  const savedCountry = getCountryByCode(authContext.profile.countryCode) ?? null;
  const initials =
    `${authContext.profile.firstName.charAt(0)}${authContext.profile.lastName.charAt(0)}`.toUpperCase();
  const shortAccountId = `PS-${authContext.profile.id.slice(0, 8).toUpperCase()}`;

  const copyText = async (text: string, which: 'id' | 'account') => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'id') {
        setCopiedId(true);
        setTimeout(() => setCopiedId(false), 2000);
      } else {
        setCopiedAccount(true);
        setTimeout(() => setCopiedAccount(false), 2000);
      }
    } catch {
      // Clipboard restricted
    }
  };

  const handleSavePersonal = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMessage(null);
    setFieldErrors({});

    const parsed = profileUpdateSchema.safeParse({
      firstName,
      lastName,
      countryCode: countryCode || undefined,
      phoneNumber: phoneNumber.trim() ? phoneNumber : undefined,
    });

    if (!parsed.success) {
      setFieldErrors(extractFieldErrors(parsed.error));
      return;
    }

    setSaving(true);
    try {
      const response = await authApi.updateProfile(parsed.data);
      setAuthContext(response.data);
      setStatusMessage({
        tone: 'success',
        text: 'Your personal profile details have been updated.',
      });
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setStatusMessage({ tone: 'error', text: err.message });
        if (err.fieldErrors) setFieldErrors(err.fieldErrors);
      } else {
        setStatusMessage({
          tone: 'error',
          text: 'Could not update profile settings. Please try again.',
        });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSalaryProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSalaryMessage(null);

    const parsedSalary = expectedMonthlySalaryNgn.trim()
      ? Number(expectedMonthlySalaryNgn)
      : null;
    const parsedPayday = paydayDayOfMonth.trim()
      ? Number(paydayDayOfMonth)
      : null;

    if (
      parsedSalary !== null &&
      (!Number.isFinite(parsedSalary) || parsedSalary <= 0)
    ) {
      setSalaryMessage({
        tone: 'error',
        text: 'Expected monthly salary must be a positive amount in NGN.',
      });
      return;
    }

    if (
      parsedPayday !== null &&
      (!Number.isInteger(parsedPayday) || parsedPayday < 1 || parsedPayday > 31)
    ) {
      setSalaryMessage({
        tone: 'error',
        text: 'Payday day of month must be an integer between 1 and 31.',
      });
      return;
    }

    setSalarySaving(true);
    try {
      const res = await financeApi.saveSalaryProfile({
        employerName: employerName.trim() || undefined,
        expectedMonthlySalaryNgn: parsedSalary,
        paydayDayOfMonth: parsedPayday,
      });
      setSalaryProfile(res.data);
      setSalaryMessage({
        tone: 'success',
        text: 'Salary income source settings saved. Your dashboard and split estimates will use this baseline.',
      });
    } catch (err) {
      setSalaryMessage({
        tone: 'error',
        text:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to save salary income source.',
      });
    } finally {
      setSalarySaving(false);
    }
  };

  return (
    <div className="space-y-6">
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
          <span className="font-medium text-slate-800 dark:text-slate-200">
            Settings
          </span>
        </nav>
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
          Profile &amp; Settings
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
          Manage your identity details, dedicated HePaid salary collection
          account, and expected monthly salary schedule.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column (Figma P42): IceCard Profile + Salary Account + Pastel Wallets + Appearance + Here to Help */}
        <div className="lg:col-span-4 space-y-6">
          {/* Profile Card */}
          <IceCard className="p-6">
            <div className="flex items-center gap-3.5">
              <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-[#0B1E3D] dark:bg-[#38BDF8] text-lg font-bold text-white dark:text-[#030F1D]">
                {initials}
              </div>
              <div className="min-w-0">
                <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white truncate">
                  {authContext.profile.firstName} {authContext.profile.lastName}
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-300 truncate">
                  {authContext.profile.email}
                </p>
                <p className="mt-1 text-xs font-semibold text-[#0B6FB5] dark:text-[#55BCFB]">
                  {authContext.kyc.overallStatus === 'APPROVED'
                    ? `${authContext.kyc.tier.replace('_', ' ').toUpperCase()} · Verified`
                    : `KYC: ${authContext.kyc.overallStatus.replace(/_/g, ' ')}`}
                </p>
              </div>
            </div>

            <dl className="mt-5 pt-4 border-t border-[#CBE4FF]/80 dark:border-[#1E3A5F] space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-600 dark:text-slate-400">
                  Account ID
                </dt>
                <dd className="flex items-center gap-1.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                  <span>{shortAccountId}</span>
                  <button
                    type="button"
                    onClick={() => void copyText(shortAccountId, 'id')}
                    className="rounded p-1 text-slate-500 dark:text-slate-300 hover:bg-white dark:hover:bg-[#19304E] hover:text-[#0F84D4] dark:hover:text-[#55BCFB] cursor-pointer"
                    aria-label="Copy Account ID"
                  >
                    {copiedId ? (
                      <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-600 dark:text-slate-400">
                  Operating Country
                </dt>
                <dd className="font-medium text-slate-900 dark:text-slate-100">
                  {savedCountry
                    ? `${savedCountry.name} (${savedCountry.currency})`
                    : 'Not set yet'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-600 dark:text-slate-400">
                  Member Since
                </dt>
                <dd className="font-mono text-slate-900 dark:text-slate-100">
                  {formatShortDate(authContext.profile.createdAt)}
                </dd>
              </div>
            </dl>

            {authContext.kyc.overallStatus !== 'APPROVED' && (
              <Button
                variant="primary"
                size="sm"
                className="mt-4 w-full"
                onClick={() => onNavigate('/onboarding')}
              >
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                <span>Complete Identity &amp; Liveness KYC</span>
              </Button>
            )}
          </IceCard>

          {/* Dedicated Salary Collection Account Card (HePaid) */}
          <Surface className="p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Building2
                  className="h-4 w-4 text-[#0F84D4] dark:text-[#55BCFB]"
                  aria-hidden="true"
                />
                <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                  Salary Collection Account
                </h2>
              </div>
              <span className="rounded-full bg-[#EDF6FF] dark:bg-[#132944] px-2.5 py-0.5 text-[11px] font-semibold capitalize text-[#0B6FB5] dark:text-[#7DD3FC]">
                {authContext.salaryAccount.status.replace(/_/g, ' ')}
              </span>
            </div>

            {authContext.salaryAccount.status === 'active' &&
            authContext.salaryAccount.accountNumber ? (
              <dl className="rounded-xl border border-[#CBE4FF] dark:border-[#1E446E] bg-[#F5FAFF] dark:bg-[#102138] p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Account Number
                  </dt>
                  <dd className="flex items-center gap-1.5 font-mono text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                    <span>{authContext.salaryAccount.accountNumber}</span>
                    <button
                      type="button"
                      onClick={() =>
                        void copyText(
                          authContext.salaryAccount.accountNumber ?? '',
                          'account',
                        )
                      }
                      className="rounded p-1 text-slate-500 dark:text-slate-300 hover:bg-white dark:hover:bg-[#19304E] hover:text-[#0F84D4] dark:hover:text-[#55BCFB] cursor-pointer"
                      aria-label="Copy salary account number"
                    >
                      {copiedAccount ? (
                        <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Account Name
                  </dt>
                  <dd className="font-medium text-slate-900 dark:text-slate-100 text-right">
                    {authContext.salaryAccount.accountName}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Bank Name
                  </dt>
                  <dd className="font-medium text-slate-900 dark:text-slate-100 text-right">
                    {authContext.salaryAccount.bankName}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                {authContext.kyc.overallStatus === 'APPROVED'
                  ? 'Your Nigerian KYC is approved. Provision your dedicated HePaid NGN salary collection account to receive inflows directly from your employer.'
                  : 'Complete Nigerian KYC (BVN or NIN + Biometric Liveness + Face Match) to unlock your dedicated HePaid salary collection account.'}
              </p>
            )}

            <Button
              variant={
                authContext.salaryAccount.status === 'active'
                  ? 'outline'
                  : 'primary'
              }
              size="sm"
              className="w-full"
              onClick={() => setSalaryAccountModalOpen(true)}
            >
              {authContext.salaryAccount.status === 'active'
                ? 'View Account Details & Inflows'
                : 'Provision Salary Account'}
            </Button>
          </Surface>

          {/* Pastel My Wallets Summary Card (Figma P42) */}
          <Surface className="p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Wallet
                  className="h-4 w-4 text-[#0F84D4] dark:text-[#55BCFB]"
                  aria-hidden="true"
                />
                <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                  My Wallets
                </h2>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('/destinations')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-[#0F84D4] hover:text-[#0B6FB5] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
              >
                <span>Manage</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            {walletsLoading ? (
              <div className="space-y-2.5">
                <Skeleton className="h-12 w-full rounded-xl" />
                <Skeleton className="h-12 w-full rounded-xl" />
              </div>
            ) : wallets.length === 0 ? (
              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                No destination wallets created yet. Create savings, rent, or
                bills wallets under Destinations.
              </p>
            ) : (
              <div className="space-y-2.5">
                {wallets.slice(0, 4).map((w) => {
                  const theme = getWalletPastelTheme(w.accentColor);
                  return (
                    <button
                      key={w.id}
                      type="button"
                      onClick={() => onNavigate(`/destinations?wallet=${w.id}`)}
                      className={`w-full rounded-xl border p-3 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${theme.surface}`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className="h-2.5 w-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: w.accentColor }}
                        />
                        <div className="min-w-0">
                          <p className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                            {w.name}
                          </p>
                          <p className="text-[11px] text-slate-600 dark:text-slate-300">
                            {w.category}
                          </p>
                        </div>
                      </div>
                      <span className="font-mono text-xs font-bold text-slate-900 dark:text-white tabular-nums whitespace-nowrap">
                        {formatNgnFromMinor(w.balanceMinor)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </Surface>

          {/* Appearance Theme Preference */}
          <Surface className="p-6 space-y-3">
            <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
              Appearance
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Choose how PaySplit looks on this browser. Saved automatically.
            </p>
            <div className="grid grid-cols-2 gap-2 rounded-xl bg-slate-100 dark:bg-[#0B1424] p-1">
              <button
                type="button"
                onClick={() => setTheme('light')}
                aria-pressed={theme === 'light'}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition-colors cursor-pointer ${
                  theme === 'light'
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Sun className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" />
                <span>Light</span>
              </button>
              <button
                type="button"
                onClick={() => setTheme('dark')}
                aria-pressed={theme === 'dark'}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition-colors cursor-pointer ${
                  theme === 'dark'
                    ? 'bg-[#1B2E4B] text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Moon className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
                <span>Dark</span>
              </button>
            </div>
          </Surface>

          {/* Figma P42: Here to help card */}
          <Surface className="p-6 space-y-3">
            <div className="flex items-center gap-2">
              <HelpCircle
                className="h-4 w-4 text-[#0F84D4] dark:text-[#55BCFB]"
                aria-hidden="true"
              />
              <h2 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                Here to help
              </h2>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Need assistance with Nigerian BVN/NIN verification, HePaid salary
              inflows, or split rule execution? Reach our compliance and
              operations team directly.
            </p>
            <div className="rounded-xl border border-slate-200 dark:border-[#22344D] bg-slate-50 dark:bg-[#0B1424] px-3.5 py-2.5 text-xs flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 font-medium text-slate-700 dark:text-slate-200">
                <Mail className="h-3.5 w-3.5 text-slate-400" />
                <span>support@paysplit.ng</span>
              </span>
              <span className="text-[11px] text-slate-600 dark:text-slate-400">
                Mon–Fri, WAT
              </span>
            </div>
          </Surface>
        </div>

        {/* Right Column (Figma P42): Personal Details + Salary Income Source + Security & Eligibility */}
        <div className="lg:col-span-8 space-y-6">
          {/* Personal Details Form */}
          <Surface className="p-6 sm:p-8">
            <h2 className="font-display text-base font-bold text-slate-900 dark:text-white pb-4 border-b border-slate-200 dark:border-[#22344D]">
              Personal Details
            </h2>

            <form
              onSubmit={handleSavePersonal}
              noValidate
              className="mt-6 space-y-5"
            >
              {statusMessage && (
                <AlertBanner tone={statusMessage.tone}>
                  {statusMessage.text}
                </AlertBanner>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <Label htmlFor="settings-first-name">First name</Label>
                  <Input
                    id="settings-first-name"
                    value={firstName}
                    onChange={(e) => setFirstName(e.target.value)}
                    hasError={Boolean(fieldErrors['firstName'])}
                    className="mt-1.5"
                    required
                  />
                  <FieldError messages={fieldErrors['firstName']} />
                </div>

                <div>
                  <Label htmlFor="settings-last-name">Last name</Label>
                  <Input
                    id="settings-last-name"
                    value={lastName}
                    onChange={(e) => setLastName(e.target.value)}
                    hasError={Boolean(fieldErrors['lastName'])}
                    className="mt-1.5"
                    required
                  />
                  <FieldError messages={fieldErrors['lastName']} />
                </div>
              </div>

              <div>
                <Label htmlFor="settings-email">Email address</Label>
                <Input
                  id="settings-email"
                  value={authContext.profile.email}
                  disabled
                  className="mt-1.5"
                />
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                  Verified on{' '}
                  <span className="font-mono tabular-nums">
                    {authContext.profile.emailVerifiedAt
                      ? formatShortDate(authContext.profile.emailVerifiedAt)
                      : 'Not verified'}
                  </span>
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <Label htmlFor="settings-country">Country</Label>
                  <Select
                    id="settings-country"
                    value={countryCode}
                    onChange={(e) => {
                      setCountryCode(e.target.value);
                      setFieldErrors({});
                    }}
                    hasError={Boolean(fieldErrors['countryCode'])}
                    className="mt-1.5"
                  >
                    {!countryCode && (
                      <option value="">Select your operating country</option>
                    )}
                    {SUPPORTED_COUNTRIES.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.name} ({c.dialCode})
                      </option>
                    ))}
                  </Select>
                  <FieldError messages={fieldErrors['countryCode']} />
                </div>

                <div>
                  <Label htmlFor="settings-phone">Phone number</Label>
                  <Input
                    id="settings-phone"
                    type="tel"
                    value={phoneNumber}
                    onChange={(e) => setPhoneNumber(e.target.value)}
                    hasError={Boolean(fieldErrors['phoneNumber'])}
                    placeholder={
                      selectedCountry?.exampleLocal ?? 'Enter mobile number'
                    }
                    className="mt-1.5 font-mono tabular-nums"
                  />
                  <FieldError messages={fieldErrors['phoneNumber']} />
                </div>
              </div>

              <div className="pt-4 border-t border-slate-200 dark:border-[#22344D] flex flex-wrap items-center justify-between gap-3">
                {authContext.kyc.overallStatus !== 'APPROVED' && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onNavigate('/onboarding/kyc')}
                  >
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Continue to Identity Verification</span>
                  </Button>
                )}
                <Button
                  type="submit"
                  isLoading={saving}
                  loadingLabel="Saving changes..."
                >
                  Save Personal Details
                </Button>
              </div>
            </form>
          </Surface>

          {/* Salary Income Source Form (Figma P42) */}
          <Surface className="p-6 sm:p-8">
            <div className="pb-4 border-b border-slate-200 dark:border-[#22344D]">
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Salary Income Source
              </h2>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                Set your expected monthly salary and payday so PaySplit can
                project split rule allocations and upcoming split dates.
              </p>
            </div>

            {salaryLoading ? (
              <div className="mt-6 space-y-4">
                <Skeleton className="h-10 w-full" />
                <div className="grid grid-cols-2 gap-4">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              </div>
            ) : (
              <form
                onSubmit={handleSaveSalaryProfile}
                noValidate
                className="mt-6 space-y-5"
              >
                {salaryMessage && (
                  <AlertBanner tone={salaryMessage.tone}>
                    {salaryMessage.text}
                  </AlertBanner>
                )}

                <div>
                  <Label htmlFor="salary-employer">
                    Employer / Income Source
                  </Label>
                  <Input
                    id="salary-employer"
                    value={employerName}
                    onChange={(e) => setEmployerName(e.target.value)}
                    placeholder="e.g. Acme Nigeria Limited"
                    className="mt-1.5"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <Label htmlFor="salary-monthly-ngn">
                      Expected Monthly Salary (NGN)
                    </Label>
                    <Input
                      id="salary-monthly-ngn"
                      type="number"
                      min="0"
                      step="100"
                      value={expectedMonthlySalaryNgn}
                      onChange={(e) =>
                        setExpectedMonthlySalaryNgn(e.target.value)
                      }
                      placeholder="e.g. 500000"
                      className="mt-1.5 font-mono tabular-nums"
                    />
                  </div>

                  <div>
                    <Label htmlFor="salary-payday">
                      Expected Payday (Day of Month, 1–31)
                    </Label>
                    <Input
                      id="salary-payday"
                      type="number"
                      min="1"
                      max="31"
                      value={paydayDayOfMonth}
                      onChange={(e) => setPaydayDayOfMonth(e.target.value)}
                      placeholder="e.g. 25"
                      className="mt-1.5 font-mono tabular-nums"
                    />
                  </div>
                </div>

                {salaryProfile?.updatedAt && (
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Last updated{' '}
                    <span className="font-mono">
                      {formatShortDate(salaryProfile.updatedAt)}
                    </span>
                  </p>
                )}

                <div className="pt-4 border-t border-slate-200 dark:border-[#22344D] flex justify-end">
                  <Button
                    type="submit"
                    isLoading={salarySaving}
                    loadingLabel="Saving salary schedule..."
                  >
                    Save Salary Schedule
                  </Button>
                </div>
              </form>
            )}
          </Surface>

          {/* Access, Eligibility & Account Security */}
          <Surface className="p-6 sm:p-8 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200 dark:border-[#22344D]">
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Access, Security &amp; Financial Eligibility
              </h2>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onNavigate('/forgot-password')}
              >
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reset Password</span>
              </Button>
            </div>

            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
              <div className="rounded-xl border border-slate-200/80 dark:border-[#22344D] bg-[#F8FAFC] dark:bg-[#0B1424] p-3.5">
                <dt className="text-xs text-slate-600 dark:text-slate-400">
                  Authorisation Role
                </dt>
                <dd className="mt-1 font-semibold text-slate-900 dark:text-slate-100 capitalize">
                  {authContext.role.replace('_', ' ')}
                </dd>
              </div>
              <div className="rounded-xl border border-slate-200/80 dark:border-[#22344D] bg-[#F8FAFC] dark:bg-[#0B1424] p-3.5">
                <dt className="text-xs text-slate-600 dark:text-slate-400">
                  Account Status
                </dt>
                <dd className="mt-1 font-semibold text-slate-900 dark:text-slate-100 capitalize">
                  {authContext.profile.accountStatus.replace(/_/g, ' ')}
                </dd>
              </div>
              <div className="rounded-xl border border-slate-200/80 dark:border-[#22344D] bg-[#F8FAFC] dark:bg-[#0B1424] p-3.5">
                <dt className="text-xs text-slate-600 dark:text-slate-400">
                  Receive Salary Inflows
                </dt>
                <dd className="mt-1 font-semibold text-slate-900 dark:text-slate-100">
                  {authContext.financialEligibility.canReceiveSalary
                    ? 'Active'
                    : 'Pending Activation'}
                </dd>
              </div>
              <div className="rounded-xl border border-slate-200/80 dark:border-[#22344D] bg-[#F8FAFC] dark:bg-[#0B1424] p-3.5">
                <dt className="text-xs text-slate-600 dark:text-slate-400">
                  Automated Split Execution
                </dt>
                <dd className="mt-1 font-semibold text-slate-900 dark:text-slate-100">
                  {authContext.financialEligibility.canExecuteSplits
                    ? 'Permitted'
                    : 'Restricted'}
                </dd>
              </div>
            </dl>

            {authContext.financialEligibility.blockers.length > 0 && (
              <div className="rounded-xl border border-amber-200 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/45 p-4">
                <p className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                  Remaining Eligibility Gates
                </p>
                <ul className="mt-2 space-y-1 text-xs text-amber-800 dark:text-amber-100">
                  {authContext.financialEligibility.blockers.map((blocker) => (
                    <li key={blocker} className="capitalize">
                      · {blocker.replace(/_/g, ' ')}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Surface>
        </div>
      </div>

      <SalaryAccountModal
        open={salaryAccountModalOpen}
        onClose={() => setSalaryAccountModalOpen(false)}
        onNavigate={onNavigate}
      />
    </div>
  );
}
