import * as React from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  ChevronRight,
  ShieldCheck,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import {
  extractFieldErrors,
  profileBasicsSchema,
} from '../../lib/validation/auth.ts';
import {
  getCountryByCode,
  SUPPORTED_COUNTRIES,
} from '../../shared/constants/countries.ts';
import { SalaryAccountModal } from '../finance/SalaryAccountModal.tsx';
import {
  AlertBanner,
  Button,
  FieldError,
  Input,
  Label,
  Select,
  Surface,
} from '../ui/primitives.tsx';
import { NigerianKycFlow } from './NigerianKycFlow.tsx';

/**
 * Figma P12-P16: Complete KYC 2-Column Workspace
 * Left ice-blue vertical stepper (Profile Basics -> Identity Verification -> Biometrics Liveness)
 * Right crisp white step panel with Previous / Skip step navigation.
 */
export function OnboardingView({
  onNavigate,
  isKycDirectRoute = false,
}: {
  onNavigate: (path: string) => void;
  isKycDirectRoute?: boolean;
}) {
  const { authContext, setAuthContext } = useAuth();

  const [countryCode, setCountryCode] = React.useState(
    authContext?.profile.countryCode ?? 'NG',
  );
  const [phoneNumber, setPhoneNumber] = React.useState(
    authContext?.profile.phoneNumber ?? '',
  );
  const [editingProfileBasics, setEditingProfileBasics] = React.useState(false);
  const [fieldErrors, setFieldErrors] = React.useState<
    Record<string, string[]>
  >({});
  const [formError, setFormError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [skipping, setSkipping] = React.useState(false);
  const [salaryAccountModalOpen, setSalaryAccountModalOpen] =
    React.useState(false);

  React.useEffect(() => {
    if (authContext?.profile.countryCode) {
      setCountryCode(authContext.profile.countryCode);
    }
    if (authContext?.profile.phoneNumber) {
      setPhoneNumber(authContext.profile.phoneNumber);
    }
  }, [authContext?.profile.countryCode, authContext?.profile.phoneNumber]);

  if (!authContext) return null;

  const selectedCountry =
    getCountryByCode(countryCode) ?? SUPPORTED_COUNTRIES[0];
  const { onboarding, kyc, salaryAccount } = authContext;

  const showProfileBasicsForm =
    !onboarding.profileBasicsCompleted || editingProfileBasics;

  const identityDone = kyc.identityStatus === 'APPROVED';
  const livenessDone =
    kyc.livenessStatus === 'APPROVED' && kyc.faceMatchStatus === 'APPROVED';
  const kycFullyApproved = kyc.overallStatus === 'APPROVED';
  const salaryAccountDone = salaryAccount.status === 'active';

  const stepperItems = [
    {
      id: 'basics',
      title: 'Profile Basics',
      description: 'Country of residence & primary mobile number',
      done: onboarding.profileBasicsCompleted,
      active: showProfileBasicsForm,
    },
    {
      id: 'identity',
      title: 'Identity Verification',
      description: 'BVN, NIN, or International Passport verification',
      done: identityDone,
      active: !showProfileBasicsForm && !identityDone,
    },
    {
      id: 'liveness',
      title: 'Biometrics Liveness',
      description: 'Active anti-spoofing & ID photo face match',
      done: livenessDone,
      active: !showProfileBasicsForm && identityDone && !livenessDone,
    },
    {
      id: 'salary_account',
      title: 'Dedicated Salary Account',
      description: 'HePaid NGN collection account provisioning',
      done: salaryAccountDone,
      active: kycFullyApproved && !salaryAccountDone,
    },
  ];

  const handleSaveBasics = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFieldErrors({});

    const parsed = profileBasicsSchema.safeParse({
      countryCode,
      phoneNumber,
    });
    if (!parsed.success) {
      setFieldErrors(extractFieldErrors(parsed.error));
      return;
    }

    setSaving(true);
    try {
      const response = await authApi.saveProfileBasics(parsed.data);
      setAuthContext(response.data);
      setEditingProfileBasics(false);
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setFormError(err.message);
        if (err.fieldErrors) setFieldErrors(err.fieldErrors);
      } else {
        setFormError('Could not save profile basics. Please try again.');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSkip = async () => {
    setFormError(null);
    setSkipping(true);
    try {
      const response = await authApi.skipProfileBasics();
      setAuthContext(response.data);
      onNavigate('/dashboard');
    } catch (err) {
      setFormError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to skip right now. Please try again.',
      );
    } finally {
      setSkipping(false);
    }
  };

  return (
    <div className="space-y-6">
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
            Onboarding
          </span>
        </p>
        <h1 className="mt-1 font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
          Complete KYC
        </h1>
      </div>

      {/* Figma P12-P15 Two-Column Split Container */}
      <div className="grid grid-cols-1 lg:grid-cols-12 overflow-hidden rounded-2xl border border-[#E5ECF3] dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-sm">
        {/* Left Ice-Blue Stepper Panel */}
        <aside className="paysplit-ice-card lg:col-span-4 border-b lg:border-b-0 lg:border-r border-[#DCEBFF] dark:border-[#22344D] p-6 sm:p-8 flex flex-col justify-between gap-8">
          <div>
            {/* Stacked ID Verification Illustration Badge */}
            <div className="inline-flex h-12 w-12 items-center justify-center rounded-2xl bg-white dark:bg-[#132944] border border-[#CBE4FF] dark:border-[#1E446E] text-[#1897EB] dark:text-[#55BCFB] shadow-xs">
              <ShieldCheck className="h-6 w-6" aria-hidden="true" />
            </div>
            <h2 className="mt-4 font-display text-lg font-bold text-slate-900 dark:text-white">
              Identity Verification
            </h2>
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Verify your Nigerian identity once to unlock your dedicated HePaid
              salary collection account and automated split execution.
            </p>

            {/* Vertical Stepper */}
            <ol className="mt-7 space-y-5">
              {stepperItems.map((step, idx) => (
                <li key={step.id} className="relative flex items-start gap-3.5">
                  {idx < stepperItems.length - 1 && (
                    <span
                      aria-hidden="true"
                      className={`absolute left-[13px] top-7 h-7 w-[1.5px] ${
                        step.done
                          ? 'bg-slate-900 dark:bg-emerald-500'
                          : 'bg-[#CBE4FF] dark:bg-[#263B59]'
                      }`}
                    />
                  )}
                  <span
                    className={`relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                      step.done
                        ? 'bg-slate-900 dark:bg-emerald-500 text-white dark:text-[#04140D]'
                        : step.active
                          ? 'bg-[#2DA9F8] text-white ring-4 ring-[#2DA9F8]/20'
                          : 'border border-[#C5DFF9] dark:border-[#2C4566] bg-white dark:bg-[#0B1424] text-slate-400 dark:text-slate-500'
                    }`}
                  >
                    {step.done ? (
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      idx + 1
                    )}
                  </span>
                  <div className="min-w-0 pt-0.5">
                    <p
                      className={`text-sm font-semibold leading-snug ${
                        step.done || step.active
                          ? 'text-slate-900 dark:text-white'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {step.title}
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                      {step.description}
                    </p>
                  </div>
                </li>
              ))}
            </ol>
          </div>

          <div className="border-t border-[#D6E8FA] dark:border-[#22344D] pt-5 space-y-2 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            <p className="font-semibold text-slate-800 dark:text-slate-100">
              Encrypted &amp; card-free verification
            </p>
            <p>
              Raw BVN, NIN, and biometric images are never stored in PaySplit’s
              database, and we never ask you to link a debit card.
            </p>
          </div>
        </aside>

        {/* Right Crisp White Step Content */}
        <div className="lg:col-span-8 p-6 sm:p-8 flex flex-col">
          {/* Top Navigation Controls (< Previous | Skip step >) */}
          <div className="mb-6 flex items-center justify-between gap-4 border-b border-slate-100 dark:border-[#1E304A] pb-4 text-xs font-medium">
            <button
              type="button"
              onClick={() => onNavigate('/dashboard')}
              className="inline-flex items-center gap-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Previous</span>
            </button>

            {!onboarding.profileBasicsCompleted ? (
              <button
                type="button"
                disabled={skipping}
                onClick={() => void handleSkip()}
                className="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400 hover:text-[#1897EB] dark:hover:text-[#55BCFB] transition-colors cursor-pointer"
              >
                <span>{skipping ? 'Opening dashboard...' : 'Skip step'}</span>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onNavigate('/dashboard')}
                className="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400 hover:text-[#1897EB] dark:hover:text-[#55BCFB] transition-colors cursor-pointer"
              >
                <span>Finish later</span>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          {showProfileBasicsForm ? (
            /* Figma P12: Profile Basics */
            <div className="max-w-lg space-y-6">
              <div>
                <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
                  {editingProfileBasics
                    ? 'Update Operating Country & Mobile Number'
                    : 'Profile Basics'}
                </h2>
                <p className="mt-1 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
                  Select your operating country and confirm your primary mobile
                  phone number to configure identity verification eligibility.
                </p>
              </div>

              {isKycDirectRoute && !onboarding.profileBasicsCompleted && (
                <AlertBanner
                  tone="info"
                  title="Complete Profile Basics before KYC"
                >
                  Save your operating country and mobile number first so
                  PaySplit can route you to the right identity verification
                  flow.
                </AlertBanner>
              )}

              <form
                onSubmit={handleSaveBasics}
                noValidate
                className="space-y-5"
              >
                {formError && (
                  <AlertBanner
                    tone="error"
                    title="Could not save profile basics"
                  >
                    {formError}
                  </AlertBanner>
                )}

                <div>
                  <Label htmlFor="onboarding-country">
                    Country of Residence
                  </Label>
                  <Select
                    id="onboarding-country"
                    name="countryCode"
                    value={countryCode}
                    onChange={(e) => {
                      setCountryCode(e.target.value);
                      setFieldErrors({});
                    }}
                    hasError={Boolean(fieldErrors['countryCode'])}
                    className="mt-1.5"
                  >
                    {SUPPORTED_COUNTRIES.map((country) => (
                      <option key={country.code} value={country.code}>
                        {country.name} ({country.dialCode}) — {country.currency}
                        {country.isPrimaryLaunchMarket
                          ? ' (Primary Launch Market)'
                          : ''}
                      </option>
                    ))}
                  </Select>
                  <FieldError messages={fieldErrors['countryCode']} />
                </div>

                <div>
                  <Label htmlFor="onboarding-phone">Phone Number</Label>
                  <div className="mt-1.5 flex items-stretch gap-2">
                    <div className="flex items-center rounded-xl border border-slate-200 dark:border-[#263B59] bg-slate-50 dark:bg-[#0B1424] px-3.5 text-sm font-mono font-semibold text-slate-700 dark:text-slate-200 tabular-nums shrink-0">
                      {selectedCountry.dialCode}
                    </div>
                    <Input
                      id="onboarding-phone"
                      name="phoneNumber"
                      type="tel"
                      autoComplete="tel-national"
                      value={phoneNumber}
                      onChange={(e) => setPhoneNumber(e.target.value)}
                      hasError={Boolean(fieldErrors['phoneNumber'])}
                      placeholder={selectedCountry.exampleLocal}
                      className="font-mono tabular-nums"
                      required
                    />
                  </div>
                  <FieldError messages={fieldErrors['phoneNumber']} />
                  <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                    {selectedCountry.localHint}
                  </p>
                </div>

                <div className="pt-2 flex flex-wrap items-center gap-3">
                  {editingProfileBasics && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setEditingProfileBasics(false)}
                    >
                      Cancel
                    </Button>
                  )}
                  <Button
                    type="submit"
                    className={editingProfileBasics ? 'flex-1' : 'w-full'}
                    isLoading={saving}
                    loadingLabel="Saving profile..."
                  >
                    <span>
                      {editingProfileBasics
                        ? 'Save & Return to KYC'
                        : 'Continue'}
                    </span>
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </div>
              </form>
            </div>
          ) : (
            <div className="space-y-6">
              <NigerianKycFlow
                embedded
                onNavigate={onNavigate}
                onOpenSalaryAccount={() => setSalaryAccountModalOpen(true)}
                onEditProfileBasics={() => setEditingProfileBasics(true)}
              />

              {/* Dedicated HePaid Salary Account Provisioning Card (Post-KYC) */}
              {kycFullyApproved && (
                <Surface className="paysplit-ice-card p-5 sm:p-6">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="flex items-start gap-3">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white dark:bg-[#132944] border border-[#CBE4FF] dark:border-[#1E446E] text-[#1897EB] dark:text-[#55BCFB]">
                        <Building2 className="h-5 w-5" aria-hidden="true" />
                      </div>
                      <div>
                        <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                          Dedicated Salary Collection Account (HePaid)
                        </h3>
                        <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                          {salaryAccountDone
                            ? `Active NGN NUBAN: ${salaryAccount.accountNumber} (${salaryAccount.bankName}). Share this account with your employer payroll team.`
                            : 'KYC approved. Provision your dedicated HePaid NGN salary collection account now.'}
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <Button
                        size="sm"
                        onClick={() => setSalaryAccountModalOpen(true)}
                      >
                        {salaryAccountDone
                          ? 'View Account Details'
                          : 'Provision Account'}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => onNavigate('/setup')}
                      >
                        Setup Checklist
                      </Button>
                    </div>
                  </div>
                </Surface>
              )}
            </div>
          )}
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
