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
  onNavigate,
}: {
  onNavigate: (path: string) => void;
}) {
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

    const parsed = forgotPasswordSchema.safeParse({ email });
    if (!parsed.success) {
      setFieldErrors(extractFieldErrors(parsed.error));
      return;
    }

    setSubmitting(true);
    try {
      const response = await authApi.forgotPassword(parsed.data.email);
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
      title="Reset your password"
      subtitle="Enter the email address associated with your PaySplit account and we will send a one-time reset link."
      onNavigate={onNavigate}
      footer={
        <button
          type="button"
          onClick={() => onNavigate('/login')}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>Back to sign in</span>
        </button>
      }
    >
      {submittedMessage ? (
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600">
              <MailCheck className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <p className="text-sm font-semibold text-slate-900">
                Reset instructions sent
              </p>
              <p className="mt-1 text-sm text-slate-600 leading-relaxed">
                {submittedMessage}
              </p>
            </div>
          </div>
          <Button
            variant="outline"
            className="w-full"
            onClick={() => onNavigate('/login')}
          >
            Return to sign in
          </Button>
        </div>
      ) : (
        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}

          <div>
            <Label htmlFor="forgot-email">Email address</Label>
            <Input
              id="forgot-email"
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

          <Button
            type="submit"
            className="w-full"
            isLoading={submitting}
            loadingLabel="Sending reset link..."
          >
            Send password reset link
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
