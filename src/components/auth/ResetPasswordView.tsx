import * as React from 'react';
import { CheckCircle2, Eye, EyeOff, XCircle } from 'lucide-react';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import {
  extractFieldErrors,
  resetPasswordSchema,
} from '../../lib/validation/auth.ts';
import { AuthShell } from '../layout/PaySplitShell.tsx';
import {
  AlertBanner,
  Button,
  FieldError,
  Input,
  Label,
} from '../ui/primitives.tsx';

export function ResetPasswordView({
  token,
  portalMode = 'customer',
  onNavigate,
}: {
  token: string | null;
  portalMode?: 'customer' | 'admin';
  onNavigate: (path: string) => void;
}) {
  const [resolvedPortal, setResolvedPortal] = React.useState<
    'customer' | 'admin'
  >(portalMode);
  const isAdminPortal = resolvedPortal === 'admin';
  const loginPath = isAdminPortal ? '/admin/login' : '/login';
  const forgotPath = isAdminPortal
    ? '/admin/forgot-password'
    : '/forgot-password';

  const [password, setPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);

  const [fieldErrors, setFieldErrors] = React.useState<
    Record<string, string[]>
  >({});
  const [formError, setFormError] = React.useState<string | null>(null);
  const [tokenInvalidError, setTokenInvalidError] = React.useState<
    string | null
  >(
    !token || token.trim().length < 16
      ? 'This password reset link is missing or malformed. Please request a fresh reset link.'
      : null,
  );
  const [completed, setCompleted] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setFormError(null);
    setFieldErrors({});

    const parsed = resetPasswordSchema.safeParse({
      token,
      password,
      confirmPassword,
    });
    if (!parsed.success) {
      setFieldErrors(extractFieldErrors(parsed.error));
      return;
    }

    setSubmitting(true);
    try {
      const response = await authApi.resetPassword(parsed.data);
      if (
        response.portalScope === 'admin' ||
        response.portalScope === 'customer'
      ) {
        setResolvedPortal(response.portalScope);
      }
      setCompleted(true);
    } catch (err) {
      if (err instanceof ApiRequestError) {
        if (
          err.code === 'RESET_TOKEN_INVALID' ||
          err.code === 'RESET_TOKEN_EXPIRED' ||
          err.status === 410
        ) {
          setTokenInvalidError(err.message);
        } else {
          setFormError(err.message);
          if (err.fieldErrors) setFieldErrors(err.fieldErrors);
        }
      } else {
        setFormError('Unable to update password. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthShell
      portalMode={resolvedPortal}
      title={
        isAdminPortal ? 'Set New Administrator Password' : 'Set New Password'
      }
      subtitle={
        isAdminPortal
          ? 'Choose a strong password for your PaySplit Administrator account. Only existing administrator sessions will be signed out.'
          : 'Choose a strong password for your PaySplit customer account. All existing customer sessions will be signed out.'
      }
      onNavigate={onNavigate}
    >
      {tokenInvalidError ? (
        <div className="space-y-5">
          <div className="flex items-start gap-3">
            <XCircle
              className="mt-0.5 h-6 w-6 shrink-0 text-red-600 dark:text-red-400"
              aria-hidden="true"
            />
            <div>
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                Reset link unavailable
              </h3>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                {tokenInvalidError}
              </p>
            </div>
          </div>
          <Button className="w-full" onClick={() => onNavigate(forgotPath)}>
            Request a New Reset Link
          </Button>
        </div>
      ) : completed ? (
        <div className="space-y-5">
          <div className="flex items-start gap-3">
            <CheckCircle2
              className="mt-0.5 h-6 w-6 shrink-0 text-emerald-600 dark:text-emerald-400"
              aria-hidden="true"
            />
            <div>
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                Password updated
              </h3>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                {isAdminPortal
                  ? 'Your administrator password has been reset and previous administrator sessions have been revoked. Sign in to the Administrator Console with your new password.'
                  : 'Your password has been reset and previous sessions have been revoked. Sign in with your new password.'}
              </p>
            </div>
          </div>
          <Button className="w-full" onClick={() => onNavigate(loginPath)}>
            {isAdminPortal
              ? 'Continue to Admin Sign In'
              : 'Continue to Sign In'}
          </Button>
        </div>
      ) : (
        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}

          <div>
            <Label htmlFor="reset-new-password">New Password</Label>
            <div className="relative mt-1.5">
              <Input
                id="reset-new-password"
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
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer"
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
            <FieldError messages={fieldErrors['password']} />
          </div>

          <div>
            <Label htmlFor="reset-confirm-password">Confirm New Password</Label>
            <Input
              id="reset-confirm-password"
              name="confirmPassword"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              hasError={Boolean(fieldErrors['confirmPassword'])}
              placeholder="Re-enter your new password"
              className="mt-1.5"
              required
            />
            <FieldError messages={fieldErrors['confirmPassword']} />
          </div>

          <Button
            type="submit"
            className="w-full"
            isLoading={submitting}
            loadingLabel="Updating password..."
          >
            Confirm
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
