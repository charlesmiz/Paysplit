import * as React from 'react';
import { Check, Eye, EyeOff } from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import { extractFieldErrors, registerSchema } from '../../lib/validation/auth.ts';
import { AuthShell } from '../layout/PaySplitShell.tsx';
import {
  AlertBanner,
  Button,
  FieldError,
  Input,
  Label,
} from '../ui/primitives.tsx';

export function RegisterView({
  onNavigate,
}: {
  onNavigate: (path: string) => void;
}) {
  const { setAuthContext, setPreviewVerificationPath, signInWithGoogleAccount } =
    useAuth();

  const [firstName, setFirstName] = React.useState('');
  const [lastName, setLastName] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);

  const [fieldErrors, setFieldErrors] = React.useState<
    Record<string, string[]>
  >({});
  const [formError, setFormError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [googleLoading, setGoogleLoading] = React.useState(false);

  const passwordChecks = [
    { label: '10+ characters', ok: password.length >= 10 },
    { label: 'Uppercase letter', ok: /[A-Z]/.test(password) },
    { label: 'Lowercase letter', ok: /[a-z]/.test(password) },
    { label: 'Number', ok: /[0-9]/.test(password) },
    { label: 'Special character', ok: /[^A-Za-z0-9]/.test(password) },
  ];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFieldErrors({});

    const parsed = registerSchema.safeParse({
      firstName,
      lastName,
      email,
      password,
      confirmPassword,
    });

    if (!parsed.success) {
      setFieldErrors(extractFieldErrors(parsed.error));
      return;
    }

    setSubmitting(true);
    try {
      const response = await authApi.register(parsed.data);
      setAuthContext(response.data);
      setPreviewVerificationPath(response.previewVerificationPath ?? null);
      onNavigate('/verify-email');
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setFormError(err.message);
        if (err.fieldErrors) {
          setFieldErrors(err.fieldErrors);
        }
      } else {
        setFormError('Registration failed. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogleSignUp = async () => {
    setFormError(null);
    setGoogleLoading(true);
    try {
      const ctx = await signInWithGoogleAccount(false);
      if (!ctx.onboarding.emailVerified) {
        onNavigate('/verify-email');
      } else if (!ctx.onboarding.profileBasicsCompleted) {
        onNavigate('/onboarding');
      } else {
        onNavigate('/dashboard');
      }
    } catch (err) {
      setFormError(
        err instanceof Error
          ? err.message
          : 'Google sign-in could not be completed.',
      );
    } finally {
      setGoogleLoading(false);
    }
  };

  return (
    <AuthShell
      title="Create your PaySplit account"
      subtitle="Start by verifying your email, then complete your profile setup to prepare for identity verification."
      onNavigate={onNavigate}
      footer={
        <p className="text-slate-600">
          Already have an account?{' '}
          <button
            type="button"
            onClick={() => onNavigate('/login')}
            className="font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
          >
            Sign in
          </button>
        </p>
      }
    >
      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        {formError && (
          <AlertBanner tone="error" title="Could not create account">
            {formError}
          </AlertBanner>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <Label htmlFor="register-first-name">First name</Label>
            <Input
              id="register-first-name"
              name="firstName"
              autoComplete="given-name"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              hasError={Boolean(fieldErrors['firstName'])}
              placeholder="e.g. Chinedu"
              className="mt-1.5"
              required
            />
            <FieldError messages={fieldErrors['firstName']} />
          </div>

          <div>
            <Label htmlFor="register-last-name">Last name</Label>
            <Input
              id="register-last-name"
              name="lastName"
              autoComplete="family-name"
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              hasError={Boolean(fieldErrors['lastName'])}
              placeholder="e.g. Okafor"
              className="mt-1.5"
              required
            />
            <FieldError messages={fieldErrors['lastName']} />
          </div>
        </div>

        <div>
          <Label htmlFor="register-email">Work or personal email</Label>
          <Input
            id="register-email"
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            hasError={Boolean(fieldErrors['email'])}
            placeholder="name@company.com"
            className="mt-1.5"
            required
          />
          <FieldError messages={fieldErrors['email']} />
        </div>

        <div>
          <Label htmlFor="register-password">Password</Label>
          <div className="relative mt-1.5">
            <Input
              id="register-password"
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              hasError={Boolean(fieldErrors['password'])}
              placeholder="Minimum 10 characters"
              className="pr-10"
              required
            />
            <button
              type="button"
              onClick={() => setShowPassword((prev) => !prev)}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
            >
              {showPassword ? (
                <EyeOff className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Eye className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </div>
          <FieldError messages={fieldErrors['password']} />

          <ul
            className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1 text-xs"
            aria-label="Password requirements"
          >
            {passwordChecks.map((rule) => (
              <li
                key={rule.label}
                className={`flex items-center gap-1.5 ${
                  rule.ok ? 'text-emerald-700 font-medium' : 'text-slate-500'
                }`}
              >
                <Check
                  className={`h-3.5 w-3.5 shrink-0 ${
                    rule.ok ? 'text-emerald-600' : 'text-slate-300'
                  }`}
                  aria-hidden="true"
                />
                <span>{rule.label}</span>
              </li>
            ))}
          </ul>
        </div>

        <div>
          <Label htmlFor="register-confirm-password">Confirm password</Label>
          <Input
            id="register-confirm-password"
            name="confirmPassword"
            type={showPassword ? 'text' : 'password'}
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            hasError={Boolean(fieldErrors['confirmPassword'])}
            placeholder="Re-enter your password"
            className="mt-1.5"
            required
          />
          <FieldError messages={fieldErrors['confirmPassword']} />
        </div>

        <Button
          type="submit"
          className="w-full"
          isLoading={submitting}
          loadingLabel="Creating account..."
        >
          Create account
        </Button>

        <div className="relative py-2">
          <div className="absolute inset-0 flex items-center">
            <span className="w-full border-t border-slate-200" />
          </div>
          <div className="relative flex justify-center text-xs">
            <span className="bg-white px-3 text-slate-400">or</span>
          </div>
        </div>

        <Button
          type="button"
          variant="outline"
          className="w-full"
          onClick={handleGoogleSignUp}
          isLoading={googleLoading}
          loadingLabel="Connecting Google..."
        >
          Continue with Google
        </Button>
      </form>
    </AuthShell>
  );
}
