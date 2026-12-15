import * as React from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import { extractFieldErrors, loginSchema } from '../../lib/validation/auth.ts';
import { AuthShell } from '../layout/PaySplitShell.tsx';
import {
  AlertBanner,
  Button,
  FieldError,
  Input,
  Label,
} from '../ui/primitives.tsx';

export function isSafeInternalRedirect(
  target: string | null | undefined,
): target is string {
  if (!target) return false;
  return /^\/(?!\/)/.test(target) && !target.startsWith('/admin');
}

export function LoginView({
  onNavigate,
  notice,
  redirectTo,
}: {
  onNavigate: (path: string) => void;
  notice?: string | null;
  redirectTo?: string | null;
}) {
  const { setAuthContext, signInWithGoogleAccount } = useAuth();
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);

  const [fieldErrors, setFieldErrors] = React.useState<
    Record<string, string[]>
  >({});
  const [formError, setFormError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [googleLoading, setGoogleLoading] = React.useState(false);

  const routeAfterAuth = (ctx: {
    onboarding: {
      emailVerified: boolean;
      profileBasicsCompleted: boolean;
      profileBasicsSkipped: boolean;
    };
  }) => {
    if (!ctx.onboarding.emailVerified) {
      onNavigate('/verify-email');
      return;
    }
    if (isSafeInternalRedirect(redirectTo)) {
      onNavigate(redirectTo);
      return;
    }
    if (
      !ctx.onboarding.profileBasicsCompleted &&
      !ctx.onboarding.profileBasicsSkipped
    ) {
      onNavigate('/onboarding');
      return;
    }
    onNavigate('/dashboard');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFieldErrors({});

    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) {
      setFieldErrors(extractFieldErrors(parsed.error));
      return;
    }

    setSubmitting(true);
    try {
      const response = await authApi.login({
        email: parsed.data.email,
        password: parsed.data.password,
      });
      setAuthContext(response.data);
      routeAfterAuth(response.data);
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setFormError(err.message);
        if (err.fieldErrors) setFieldErrors(err.fieldErrors);
      } else {
        setFormError('Unable to sign in right now. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogleLogin = async () => {
    setFormError(null);
    setGoogleLoading(true);
    try {
      const ctx = await signInWithGoogleAccount(false);
      routeAfterAuth(ctx);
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
      title="Welcome back!"
      subtitle="Sign in to your PaySplit salary allocation workspace."
      onNavigate={onNavigate}
      footer={
        <p className="text-slate-600 dark:text-slate-300">
          Don&apos;t have an account?{' '}
          <button
            type="button"
            onClick={() => onNavigate('/register')}
            className="font-semibold text-[#0F84D4] hover:text-[#0B6FB5] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
          >
            Sign up
          </button>
        </p>
      }
    >
      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        {notice && <AlertBanner tone="success">{notice}</AlertBanner>}
        {formError && (
          <AlertBanner tone="error" title="Sign-in failed">
            {formError}
          </AlertBanner>
        )}

        <div>
          <Label htmlFor="login-email">Email Address</Label>
          <Input
            id="login-email"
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
          <div className="flex items-center justify-between">
            <Label htmlFor="login-password">Password</Label>
            <button
              type="button"
              onClick={() => onNavigate('/forgot-password')}
              className="text-xs font-semibold text-[#0F84D4] hover:text-[#0B6FB5] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
            >
              Forgot password?
            </button>
          </div>
          <div className="relative mt-1.5">
            <Input
              id="login-password"
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              hasError={Boolean(fieldErrors['password'])}
              placeholder="Enter your password"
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

        <Button
          type="submit"
          className="w-full"
          isLoading={submitting}
          loadingLabel="Signing in..."
        >
          Confirm
        </Button>

        <div className="relative py-1">
          <div className="absolute inset-0 flex items-center">
            <span className="w-full border-t border-slate-200 dark:border-[#22344D]" />
          </div>
          <div className="relative flex justify-center text-xs">
            <span className="bg-white dark:bg-[#0F1A2B] px-3 text-slate-500 dark:text-slate-400">
              or
            </span>
          </div>
        </div>

        <Button
          type="button"
          variant="outline"
          className="w-full"
          onClick={handleGoogleLogin}
          isLoading={googleLoading}
          loadingLabel="Connecting Google..."
        >
          Continue with Google
        </Button>
      </form>
    </AuthShell>
  );
}
