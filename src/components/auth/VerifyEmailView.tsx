import * as React from 'react';
import { Mail, RefreshCw, XCircle } from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import { AuthShell } from '../layout/PaySplitShell.tsx';
import { WelcomeModal } from '../onboarding/WelcomeModal.tsx';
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
  const [verifiedFirstName, setVerifiedFirstName] = React.useState<string>(
    authContext?.profile.firstName ?? '',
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
    if (authContext?.profile.firstName && !verifiedFirstName) {
      setVerifiedFirstName(authContext.profile.firstName);
    }
  }, [authContext?.profile.email, authContext?.profile.firstName, resendEmail, verifiedFirstName]);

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
        setVerifiedFirstName(res.data.profile.firstName ?? '');
        setPreviewVerificationPath(null);
        setCallbackState('verified');
        setCallbackMessage(
          res.status === 'already_verified'
            ? 'Your email address is already verified.'
            : 'Your email address has been verified.',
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
          setCallbackMessage(
            'We could not verify this link. Request a new one below.',
          );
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
        text: 'A fresh verification link has been issued. Check your inbox (and spam folder).',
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
    if (callbackState === 'verified') {
      return (
        <div className="min-h-screen bg-[#030914]">
          <WelcomeModal
            firstName={verifiedFirstName}
            onContinueToKyc={() => onNavigate('/onboarding')}
            onGoToDashboard={() => onNavigate('/dashboard')}
          />
        </div>
      );
    }

    return (
      <AuthShell
        title="Verify Your Email"
        subtitle="Confirming ownership of your email address before unlocking profile setup."
        onNavigate={onNavigate}
      >
        {callbackState === 'verifying' && (
          <div className="py-8 text-center space-y-3">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[#EDF6FF] dark:bg-[#132944] text-[#0F84D4] dark:text-[#55BCFB]">
              <RefreshCw className="h-5 w-5 animate-spin" aria-hidden="true" />
            </div>
            <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
              Validating your verification link...
            </p>
          </div>
        )}

        {(callbackState === 'invalid' || callbackState === 'expired') && (
          <div className="space-y-5">
            <div className="flex items-start gap-3">
              <XCircle
                className="mt-0.5 h-6 w-6 shrink-0 text-red-600 dark:text-red-400"
                aria-hidden="true"
              />
              <div>
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                  {callbackState === 'expired'
                    ? 'Verification link expired'
                    : 'Invalid verification link'}
                </h3>
                <p className="mt-1 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                  {callbackMessage}
                </p>
              </div>
            </div>

            <form
              onSubmit={handleResend}
              className="space-y-3 border-t border-slate-100 dark:border-[#22344D] pt-5"
            >
              {resendFeedback && (
                <AlertBanner tone={resendFeedback.tone}>
                  {resendFeedback.text}
                </AlertBanner>
              )}
              <div>
                <Label htmlFor="resend-verify-email">Email Address</Label>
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
                Request New Verification Link
              </Button>
            </form>
          </div>
        )}
      </AuthShell>
    );
  }

  // Waiting-for-verification state (Figma P09 adapted for real token-link verification)
  return (
    <AuthShell
      title="Verify Your Email"
      subtitle="Open the one-time confirmation link we sent to your inbox to activate your account."
      onNavigate={onNavigate}
      footer={
        authContext ? (
          <button
            type="button"
            onClick={async () => {
              await logout();
              onNavigate('/login');
            }}
            className="text-sm font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
          >
            Sign out and use a different email
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onNavigate('/login')}
            className="text-sm font-semibold text-[#0F84D4] hover:text-[#0B6FB5] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
          >
            Return to sign in
          </button>
        )
      }
    >
      <div className="space-y-5">
        <div className="paysplit-ice-card rounded-xl p-4 flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white dark:bg-[#152842] text-[#0F84D4] dark:text-[#55BCFB] border border-[#DCEBFF] dark:border-[#24446B]">
            <Mail className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Confirmation link sent
            </p>
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Check{' '}
              <span className="font-semibold text-slate-900 dark:text-white">
                {authContext?.profile.email ?? 'your email address'}
              </span>{' '}
              and click the verification link. Unverified accounts cannot access
              profile setup or KYC.
            </p>
          </div>
        </div>

        {previewVerificationPath && (
          <AlertBanner tone="info" title="Development preview delivery">
            <p className="text-xs leading-relaxed">
              Email preview mode is active in this environment. You can complete
              server-side token verification directly:
            </p>
            <Button
              size="sm"
              className="mt-3"
              onClick={() => onNavigate(previewVerificationPath)}
            >
              Open Verification Link
            </Button>
          </AlertBanner>
        )}

        {resendFeedback && (
          <AlertBanner tone={resendFeedback.tone}>
            {resendFeedback.text}
          </AlertBanner>
        )}

        <form
          onSubmit={handleResend}
          className="space-y-3 border-t border-slate-100 dark:border-[#22344D] pt-5"
        >
          {!authContext && (
            <div>
              <Label htmlFor="pending-resend-email">Email Address</Label>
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
            Resend Verification Link
          </Button>
          <p className="text-xs text-slate-600 dark:text-slate-400 text-center">
            Limited to 3 resend attempts every 15 minutes to protect your
            account.
          </p>
        </form>
      </div>
    </AuthShell>
  );
}
