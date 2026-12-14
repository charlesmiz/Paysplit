import * as React from 'react';
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  UserCheck,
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

export function OnboardingView({
  onNavigate,
}: {
  onNavigate: (path: string) => void;
}) {
  const { authContext, setAuthContext } = useAuth();

  const [countryCode, setCountryCode] = React.useState(
    authContext?.profile.countryCode ?? 'NG',
  );
  const [phoneNumber, setPhoneNumber] = React.useState(
    authContext?.profile.phoneNumber ?? '',
  );
  const [fieldErrors, setFieldErrors] = React.useState<
    Record<string, string[]>
  >({});
  const [formError, setFormError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [skipping, setSkipping] = React.useState(false);
  const [salaryAccountModalOpen, setSalaryAccountModalOpen] =
    React.useState(false);

  if (!authContext) return null;

  const selectedCountry =
    getCountryByCode(countryCode) ?? SUPPORTED_COUNTRIES[0];
  const { onboarding, kyc, salaryAccount } = authContext;

  const identityDone = kyc.identityStatus === 'APPROVED';
  const livenessDone =
    kyc.livenessStatus === 'APPROVED' && kyc.faceMatchStatus === 'APPROVED';
  const kycFullyApproved = kyc.overallStatus === 'APPROVED';
  const salaryAccountDone = salaryAccount.status === 'active';

  const steps = [
    {
      number: '01',
      title: 'Email Verification',
      description: 'Confirm account ownership',
      done: onboarding.emailVerified,
      active: !onboarding.emailVerified,
      statusLabel: onboarding.emailVerified ? 'Completed' : 'In progress',
    },
    {
      number: '02',
      title: 'Profile Basics',
      description: 'Country & verified mobile number',
      done: onboarding.profileBasicsCompleted,
      active: onboarding.emailVerified && !onboarding.profileBasicsCompleted,
      statusLabel: onboarding.profileBasicsCompleted
        ? 'Completed'
        : onboarding.emailVerified
          ? 'In progress'
          : 'Pending previous step',
    },
    {
      number: '03',
      title: 'Identity Verification',
      description: 'Nigerian BVN or NIN check',
      done: identityDone,
      active: onboarding.profileBasicsCompleted && !identityDone,
      statusLabel: identityDone
        ? `Verified (${kyc.identityType ?? 'ID'})`
        : !onboarding.profileBasicsCompleted
          ? 'Pending previous step'
          : kyc.identityStatus === 'PENDING_REVIEW'
            ? 'Pending review'
            : kyc.identityStatus === 'REJECTED'
              ? 'Retry required'
              : kyc.identityStatus === 'ACTION_REQUIRED'
                ? 'Code required'
                : 'Action required',
    },
    {
      number: '04',
      title: 'Biometric Liveness',
      description: 'Live camera anti-spoofing & face match',
      done: livenessDone,
      active:
        onboarding.profileBasicsCompleted && identityDone && !livenessDone,
      statusLabel: livenessDone
        ? 'Approved'
        : !identityDone
          ? 'Pending identity check'
          : kyc.livenessStatus === 'PENDING_REVIEW' ||
              kyc.faceMatchStatus === 'PENDING_REVIEW'
            ? 'Pending review'
            : kyc.livenessStatus === 'REJECTED' ||
                kyc.faceMatchStatus === 'REJECTED'
              ? 'Retry required'
              : 'Ready to capture',
    },
    {
      number: '05',
      title: 'Salary Account',
      description: 'Dedicated HePaid NGN collection NUBAN',
      done: salaryAccountDone,
      active: kycFullyApproved && !salaryAccountDone,
      statusLabel: salaryAccountDone
        ? salaryAccount.accountNumber ?? 'Active'
        : !kycFullyApproved
          ? 'Unlocks after KYC'
          : salaryAccount.status === 'failed'
            ? 'Retry provisioning'
            : 'Ready to provision',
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
    <div className="space-y-8">
      <div>
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
          Account Onboarding &amp; Verification
        </h1>
        <p className="mt-1.5 text-sm text-slate-600 max-w-2xl leading-relaxed">
          Complete each stage in sequence so PaySplit can verify your Nigerian
          identity and provision your dedicated HePaid salary collection
          account.
        </p>
      </div>

      {/* Explicit 5-Stage Onboarding Sequence Stepper */}
      <Surface className="p-6">
        <ol className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-5">
          {steps.map((step) => (
            <li key={step.number} className="flex items-start gap-3">
              <div
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-mono font-semibold ${
                  step.done
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : step.active
                      ? 'bg-blue-600 text-white'
                      : 'bg-slate-100 text-slate-500 border border-slate-200'
                }`}
              >
                {step.done ? (
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                ) : (
                  step.number
                )}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900 leading-snug">
                  {step.title}
                </p>
                <p className="mt-0.5 text-xs text-slate-500 leading-relaxed">
                  {step.description}
                </p>
                <p
                  className={`mt-1 text-xs font-medium ${
                    step.done
                      ? 'text-emerald-700'
                      : step.active
                        ? 'text-blue-700'
                        : 'text-slate-400'
                  }`}
                >
                  {step.statusLabel}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </Surface>

      {/* Main Active Stage */}
      {!onboarding.profileBasicsCompleted ? (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
          <Surface className="lg:col-span-2 p-6 sm:p-8">
            <div className="flex items-center gap-3 pb-5 border-b border-slate-200">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-blue-50 text-blue-600">
                <UserCheck className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <h2 className="font-display text-lg font-bold text-slate-900">
                  Step 2: Profile Basics
                </h2>
                <p className="text-xs text-slate-500">
                  Select your operating country and verify your primary mobile
                  contact number.
                </p>
              </div>
            </div>

            <form
              onSubmit={handleSaveBasics}
              noValidate
              className="mt-6 space-y-5"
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
                <Label htmlFor="onboarding-country">Country of residence</Label>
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
                <p className="mt-1.5 text-xs text-slate-500">
                  Nigeria (NGN) is the initial PaySplit launch market. Your
                  dedicated salary collection account currency follows your
                  verified country.
                </p>
              </div>

              <div>
                <Label htmlFor="onboarding-phone">Mobile phone number</Label>
                <div className="mt-1.5 flex items-stretch gap-2">
                  <div className="flex items-center rounded-lg border border-slate-300 bg-slate-50 px-3.5 text-sm font-mono font-medium text-slate-700 tabular-nums shrink-0">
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
                <p className="mt-1.5 text-xs text-slate-500">
                  {selectedCountry.localHint}
                </p>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-4 border-t border-slate-200">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={handleSkip}
                  isLoading={skipping}
                  loadingLabel="Opening dashboard..."
                >
                  Skip for now
                </Button>
                <Button
                  type="submit"
                  isLoading={saving}
                  loadingLabel="Saving profile..."
                >
                  <span>Save and continue</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </form>
          </Surface>

          <Surface className="p-6 space-y-4">
            <h3 className="font-display text-sm font-bold text-slate-900">
              Important account safeguards
            </h3>
            <div className="space-y-3 text-xs text-slate-600 leading-relaxed">
              <p>
                Completing Profile Basics prepares your account for identity
                verification. It does not approve KYC or enable financial
                execution.
              </p>
              <p>
                If you choose to skip this screen for now, you can inspect your
                dashboard, but your profile setup remains incomplete until
                submitted.
              </p>
              <p className="text-slate-700 font-medium pt-2 border-t border-slate-100">
                PaySplit never asks you to link a debit card or grant direct
                debit access to an external bank account.
              </p>
            </div>
          </Surface>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Step 3 & 4: Live Nigerian Identity Verification (BVN/NIN) & Biometric Liveness */}
          <NigerianKycFlow onNavigate={onNavigate} />

          {/* Step 5: Dedicated HePaid Salary Collection Account (replaces Figma p19 card-linking conflict) */}
          {kycFullyApproved && (
            <Surface className="p-6 sm:p-8">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-3.5">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600">
                    <Building2 className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div>
                    <h2 className="font-display text-lg font-bold text-slate-900">
                      Step 5: Dedicated Salary Collection Account (HePaid)
                    </h2>
                    <p className="mt-1 text-sm text-slate-600 max-w-2xl leading-relaxed">
                      {salaryAccountDone
                        ? `Your dedicated NGN salary collection account (${salaryAccount.accountNumber} · ${salaryAccount.bankName}) is active. Share these details with your employer payroll team.`
                        : 'Your Nigerian identity, liveness, and face match are approved. Provision your dedicated HePaid NGN salary collection account to receive salary inflows directly.'}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button onClick={() => setSalaryAccountModalOpen(true)}>
                    {salaryAccountDone
                      ? 'View Account Details'
                      : 'Provision Salary Account'}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => onNavigate('/dashboard')}
                  >
                    Go to Dashboard
                  </Button>
                </div>
              </div>
            </Surface>
          )}
        </div>
      )}

      <SalaryAccountModal
        open={salaryAccountModalOpen}
        onClose={() => setSalaryAccountModalOpen(false)}
        onNavigate={onNavigate}
      />
    </div>
  );
}
