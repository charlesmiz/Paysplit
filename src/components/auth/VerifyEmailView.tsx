import * as React from 'react';
import { ArrowRight, CheckCircle2, Mail, RefreshCw, XCircle } from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import { AuthShell } from '../layout/PaySplitShell.tsx';
import { AlertBanner, Button, Input, Label } from '../ui/primitives.tsx';

export function VerifyEmailView({
  token,
  onNavigate,
}: {
  token: string | null;
  onNavigate: (path: string) => void;
}) {
  const {
    authContext,
    setAuthContext,
    previewVerificationPath,
    setPreviewVerificationPath,
    logout,
  } = useAuth();

  const [callbackState, setCallbackState] = React.useState<
    'idle' | 'verifying' | 'verified' | 'invalid' | 'expired'
  >(token ? 'verifying' : 'idle');
  const [callbackMessage, setCallbackMessage] = React.useState<string | null>(
    null,
  );

  const [resendEmail, setResendEmail] = React.useState(
    authContext?.profile.email ?? '',
  );
  const [resending, setResending] = React.useState(false);
  const [resendFeedback, setResendFeedback] = React.useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  React.useEffect(() => {
    if (authContext?.profile.email && !resendEmail) {
      setResendEmail(authContext.profile.email);
    }
  }, [authContext?.profile.email, resendEmail]);

  React.useEffect(() => {
    if (!token) {
      setCallbackState('idle');
      return;
    }

    let cancelled = false;
    setCallbackState('verifying');
    setCallbackMessage(null);

    authApi
      .verifyEmail(token)
      .then((res) => {
        if (cancelled) return;
        setAuthContext(res.data);
        setPreviewVerificationPath(null);
        setCallbackState('verified');
        setCallbackMessage(
          res.status === 'already_verified'
            ? 'Your email address is already verified. You can proceed with profile setup.'
            : 'Your email address has been verified. Redirecting to Profile Basics...',
        );
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiRequestError) {
          if (err.code === 'TOKEN_EXPIRED' || err.status === 410) {
            setCallbackState('expired');
          } else {
            setCallbackState('invalid');
          }
          setCallbackMessage(err.message);
        } else {
          setCallbackState('invalid');
          setCallbackMessage('We could not verify this link. Request a new one below.');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token, setAuthContext, setPreviewVerificationPath]);

  const handleResend = async (e: React.FormEvent) => {
    e.preventDefault();
    setResendFeedback(null);
    setResending(true);
    try {
      const res = await authApi.resendVerification(
        resendEmail || authContext?.profile.email,
      );
      if (res.previewVerificationPath) {
        setPreviewVerificationPath(res.previewVerificationPath);
      }
      setResendFeedback({
        tone: 'success',
        text: 'A fresh verification email has been issued. Check your inbox (and spam folder).',
      });
    } catch (err) {
      setResendFeedback({
        tone: 'error',
        text:
          err instanceof ApiRequestError
            ? err.message
            : 'Could not resend verification email. Please wait and try again.',
      });
    } finally {
      setResending(false);
    }
  };

  // Callback Mode (user followed ?token=... link)
  if (token) {
    return (
      <AuthShell
        title="Email verification"
        subtitle="Confirming ownership of your email address before unlocking profile setup."
        onNavigate={onNavigate}
      >
        {callbackState === 'verifying' && (
          <div className="py-8 text-center space-y-3">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-blue-50 text-blue-600">
              <RefreshCw className="h-5 w-5 animate-spin" aria-hidden="true" />
            </div>
            <p className="text-sm font-medium text-slate-800">
              Validating your verification link...
            </p>
          </div>
        )}

        {callbackState === 'verified' && (
          <div className="space-y-5">
            <div className="flex items-start gap-3">
              <CheckCircle2
                className="mt-0.5 h-6 w-6 shrink-0 text-emerald-600"
                aria-hidden="true"
              />
              <div>
                <h3 className="font-display text-base font-bold text-slate-900">
                  Email verified successfully
                </h3>
                <p className="mt-1 text-sm text-slate-600 leading-relaxed">
                  {callbackMessage}
                </p>
              </div>
            </div>

            <AlertBanner tone="info">
              Email verification activates your account sign-in only. Identity
              verification (KYC) is still required before financial features are
              enabled.
            </AlertBanner>

            <Button
              className="w-full"
              onClick={() => onNavigate('/onboarding')}
            >
              <span>Continue to Profile Basics</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        )}

        {(callbackState === 'invalid' || callbackState === 'expired') && (
          <div className="space-y-5">
            <div className="flex items-start gap-3">
              <XCircle
                className="mt-0.5 h-6 w-6 shrink-0 text-red-600"
                aria-hidden="true"
              />
              <div>
                <h3 className="font-display text-base font-bold text-slate-900">
                  {callbackState === 'expired'
                    ? 'Verification link expired'
                    : 'Invalid verification link'}
                </h3>
                <p className="mt-1 text-sm text-slate-600 leading-relaxed">
                  {callbackMessage}
                </p>
              </div>
            </div>

            <form onSubmit={handleResend} className="space-y-3 border-t border-slate-200 pt-5">
              {resendFeedback && (
                <AlertBanner tone={resendFeedback.tone}>
                  {resendFeedback.text}
                </AlertBanner>
              )}
              <div>
                <Label htmlFor="resend-verify-email">Email address</Label>
                <Input
                  id="resend-verify-email"
                  type="email"
                  value={resendEmail}
                  onChange={(e) => setResendEmail(e.target.value)}
                  placeholder="name@company.com"
                  className="mt-1.5"
                  required
                />
              </div>
              <Button
                type="submit"
                className="w-full"
                isLoading={resending}
                loadingLabel="Sending new link..."
              >
                Request new verification link
              </Button>
            </form>
          </div>
        )}
      </AuthShell>
    );
  }

  // Waiting-for-verification state
  return (
    <AuthShell
      title="Check your email"
      subtitle="Verify your email address before continuing to Profile Basics."
      onNavigate={onNavigate}
      footer={
        authContext ? (
          <button
            type="button"
            onClick={async () => {
              await logout();
              onNavigate('/login');
            }}
            className="text-sm font-medium text-slate-500 hover:text-slate-800 cursor-pointer"
          >
            Sign out and use a different email
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onNavigate('/login')}
            className="text-sm font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
          >
            Return to sign in
          </button>
        )
      }
    >
      <div className="space-y-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-600">
            <Mail className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <p className="text-sm font-semibold text-slate-900">
              Verification link sent
            </p>
            <p className="mt-1 text-sm text-slate-600 leading-relaxed">
              We sent a one-time confirmation link to{' '}
              <span className="font-semibold text-slate-900">
                {authContext?.profile.email ?? 'your email address'}
              </span>
              . Unverified accounts cannot complete profile setup.
            </p>
          </div>
        </div>

        {previewVerificationPath && (
          <AlertBanner
            tone="info"
            title="Preview environment delivery"
          >
            <p className="text-xs leading-relaxed">
              Outbound SMTP is not configured in this preview environment. You
              can test the server-side verification callback directly:
            </p>
            <Button
              size="sm"
              className="mt-3"
              onClick={() => onNavigate(previewVerificationPath)}
            >
              Open verification link
            </Button>
          </AlertBanner>
        )}

        {resendFeedback && (
          <AlertBanner tone={resendFeedback.tone}>
            {resendFeedback.text}
          </AlertBanner>
        )}

        <form onSubmit={handleResend} className="space-y-3 border-t border-slate-200 pt-5">
          {!authContext && (
            <div>
              <Label htmlFor="pending-resend-email">Email address</Label>
              <Input
                id="pending-resend-email"
                type="email"
                value={resendEmail}
                onChange={(e) => setResendEmail(e.target.value)}
                placeholder="name@company.com"
                className="mt-1.5"
                required
              />
            </div>
          )}
          <Button
            type="submit"
            variant="secondary"
            className="w-full"
            isLoading={resending}
            loadingLabel="Sending..."
          >
            Resend verification email
          </Button>
          <p className="text-xs text-slate-500 text-center">
            Limited to 3 resend attempts every 15 minutes to protect your
            account.
          </p>
        </form>
      </div>
    </AuthShell>
  );
}
