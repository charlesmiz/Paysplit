import * as React from 'react';
import { ArrowLeft, MailCheck } from 'lucide-react';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import {
  extractFieldErrors,
  forgotPasswordSchema,
} from '../../lib/validation/auth.ts';
import { AuthShell } from '../layout/PaySplitShell.tsx';
import {
  AlertBanner,
  Button,
  FieldError,
  Input,
  Label,
} from '../ui/primitives.tsx';

export function ForgotPasswordView({
  portalMode = 'customer',
  onNavigate,
}: {
  portalMode?: 'customer' | 'admin';
  onNavigate: (path: string) => void;
}) {
  const isAdminPortal = portalMode === 'admin';
  const loginPath = isAdminPortal ? '/admin/login' : '/login';

  const [email, setEmail] = React.useState('');
  const [fieldErrors, setFieldErrors] = React.useState<
    Record<string, string[]>
  >({});
  const [formError, setFormError] = React.useState<string | null>(null);
  const [submittedMessage, setSubmittedMessage] = React.useState<string | null>(
    null,
  );
  const [submitting, setSubmitting] = React.useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFieldErrors({});

    const parsed = forgotPasswordSchema.safeParse({
      email,
      adminPortal: isAdminPortal,
    });
    if (!parsed.success) {
      setFieldErrors(extractFieldErrors(parsed.error));
      return;
    }

    setSubmitting(true);
    try {
      const response = await authApi.forgotPassword(
        parsed.data.email,
        isAdminPortal,
      );
      setSubmittedMessage(response.message);
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setFormError(err.message);
        if (err.fieldErrors) setFieldErrors(err.fieldErrors);
      } else {
        setFormError('Could not process your request. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthShell
      portalMode={portalMode}
      title={isAdminPortal ? 'Reset Administrator Password' : 'Reset Password'}
      subtitle={
        isAdminPortal
          ? 'Enter your administrator email address to receive a one-time reset link for the PaySplit Administrator Console. Customer credentials are not affected.'
          : 'Enter the email associated with your PaySplit customer account to receive a one-time reset link.'
      }
      onNavigate={onNavigate}
      footer={
        <button
          type="button"
          onClick={() => onNavigate(loginPath)}
          className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#0F84D4] hover:text-[#0B6FB5] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>
            {isAdminPortal ? 'Back to admin sign in' : 'Back to sign in'}
          </span>
        </button>
      }
    >
      {submittedMessage ? (
        <div className="space-y-4">
          <div className="paysplit-ice-card rounded-xl p-4 flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/70">
              <MailCheck className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Reset instructions sent
              </p>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                {submittedMessage}
              </p>
            </div>
          </div>
          <Button
            variant="outline"
            className="w-full"
            onClick={() => onNavigate(loginPath)}
          >
            {isAdminPortal ? 'Return to Admin Sign In' : 'Return to Sign In'}
          </Button>
        </div>
      ) : (
        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}

          <div>
            <Label htmlFor="forgot-email">
              {isAdminPortal ? 'Administrator Email Address' : 'Email Address'}
            </Label>
            <Input
              id="forgot-email"
              name="email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              hasError={Boolean(fieldErrors['email'])}
              placeholder={
                isAdminPortal ? 'admin@paysplit.ng' : 'name@company.com'
              }
              className="mt-1.5"
              required
            />
            <FieldError messages={fieldErrors['email']} />
          </div>

          <Button
            type="submit"
            className="w-full"
            isLoading={submitting}
            loadingLabel="Sending reset link..."
          >
            Send Reset Link
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
