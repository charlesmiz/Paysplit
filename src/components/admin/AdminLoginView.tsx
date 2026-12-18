import * as React from 'react';
import { Shield } from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, authApi } from '../../lib/api-client.ts';
import {
  extractFieldErrors,
  loginSchema,
  registerSchema,
} from '../../lib/validation/auth.ts';
import { AuthShell } from '../layout/PaySplitShell.tsx';
import {
  AlertBanner,
  Button,
  FieldError,
  Input,
  Label,
  Skeleton,
} from '../ui/primitives.tsx';

/**
 * Figma P55: Minimal crisp white Admin Login view
 * Preserves 100% of hardened first-admin bootstrap & Google admin authentication.
 */
export function AdminLoginView({
  onNavigate,
}: {
  onNavigate: (path: string) => void;
}) {
  const { setAuthContext, signInWithGoogleAccount } = useAuth();

  const [checkingBootstrap, setCheckingBootstrap] = React.useState(true);
  const [needsBootstrap, setNeedsBootstrap] = React.useState(false);
  const [requiresSecret, setRequiresSecret] = React.useState(true);

  const [firstName, setFirstName] = React.useState('');
  const [lastName, setLastName] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [bootstrapSecret, setBootstrapSecret] = React.useState('');

  const [fieldErrors, setFieldErrors] = React.useState<
    Record<string, string[]>
  >({});
  const [formError, setFormError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [googleLoading, setGoogleLoading] = React.useState(false);

  React.useEffect(() => {
    authApi
      .getAdminBootstrapStatus()
      .then((res) => {
        setNeedsBootstrap(!res.hasAdmin);
        setRequiresSecret(Boolean(res.requiresSecret));
      })
      .catch(() => {
        setNeedsBootstrap(false);
      })
      .finally(() => {
        setCheckingBootstrap(false);
      });
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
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
        adminPortal: true,
      });
      setAuthContext(response.data);
      onNavigate('/admin/dashboard');
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setFormError(err.message);
        if (err.fieldErrors) setFieldErrors(err.fieldErrors);
      } else {
        setFormError('Administrator sign-in failed.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleBootstrap = async (e: React.FormEvent) => {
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
      const response = await authApi.bootstrapAdmin({
        ...parsed.data,
        ...(bootstrapSecret.trim()
          ? { bootstrapSecret: bootstrapSecret.trim() }
          : {}),
      });
      setAuthContext(response.data);
      onNavigate('/admin/dashboard');
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setFormError(err.message);
        if (err.fieldErrors) setFieldErrors(err.fieldErrors);
      } else {
        setFormError('Could not initialize administrator account.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogleAdminSignIn = async () => {
    setFormError(null);
    setGoogleLoading(true);
    try {
      await signInWithGoogleAccount(true);
      onNavigate('/admin/dashboard');
    } catch (err) {
      setFormError(
        err instanceof Error
          ? err.message
          : 'Google administrator sign-in was denied.',
      );
    } finally {
      setGoogleLoading(false);
    }
  };

  return (
    <AuthShell
      portalMode="admin"
      title={needsBootstrap ? 'Initialize Administrator' : 'Welcome back!'}
      subtitle={
        needsBootstrap
          ? 'No administrator account exists yet. Complete this one-time setup to claim the Super Administrator role. This form locks permanently after creation.'
          : 'Sign in with an authorised PaySplit administrator account to access operations and payouts.'
      }
      onNavigate={onNavigate}
    >
      {checkingBootstrap ? (
        <div className="space-y-4">
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      ) : needsBootstrap ? (
        <form onSubmit={handleBootstrap} noValidate className="space-y-4">
          <AlertBanner tone="info" title="Protected administrator bootstrap">
            Requires both the server-allowlisted administrator email and the
            32+ character server bootstrap secret. This one-time setup locks
            permanently after creation.
          </AlertBanner>

          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}

          {requiresSecret && (
            <div>
              <Label htmlFor="admin-boot-secret">
                Server bootstrap secret
              </Label>
              <Input
                id="admin-boot-secret"
                type="password"
                value={bootstrapSecret}
                onChange={(e) => setBootstrapSecret(e.target.value)}
                placeholder="Enter 32+ character bootstrap secret"
                className="mt-1.5"
                required
              />
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <Label htmlFor="admin-boot-first">First name</Label>
              <Input
                id="admin-boot-first"
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
                hasError={Boolean(fieldErrors['firstName'])}
                className="mt-1.5"
                required
              />
              <FieldError messages={fieldErrors['firstName']} />
            </div>
            <div>
              <Label htmlFor="admin-boot-last">Last name</Label>
              <Input
                id="admin-boot-last"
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
            <Label htmlFor="admin-boot-email">Administrator email</Label>
            <Input
              id="admin-boot-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              hasError={Boolean(fieldErrors['email'])}
              placeholder="ops@paysplit.app"
              className="mt-1.5"
              required
            />
            <FieldError messages={fieldErrors['email']} />
          </div>

          <div>
            <Label htmlFor="admin-boot-password">Password</Label>
            <Input
              id="admin-boot-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              hasError={Boolean(fieldErrors['password'])}
              placeholder="Minimum 10 characters with symbols"
              className="mt-1.5"
              required
            />
            <FieldError messages={fieldErrors['password']} />
          </div>

          <div>
            <Label htmlFor="admin-boot-confirm">Confirm password</Label>
            <Input
              id="admin-boot-confirm"
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              hasError={Boolean(fieldErrors['confirmPassword'])}
              className="mt-1.5"
              required
            />
            <FieldError messages={fieldErrors['confirmPassword']} />
          </div>

          <Button
            type="submit"
            className="w-full"
            isLoading={submitting}
            loadingLabel="Creating administrator..."
          >
            <Shield className="h-4 w-4" aria-hidden="true" />
            <span>Claim Administrator Account</span>
          </Button>
        </form>
      ) : (
        <form onSubmit={handleLogin} noValidate className="space-y-4">
          {formError && (
            <AlertBanner tone="error" title="Access denied">
              {formError}
            </AlertBanner>
          )}

          <div>
            <Label htmlFor="admin-login-email">Email Address</Label>
            <Input
              id="admin-login-email"
              type="email"
              autoComplete="email"
              placeholder="admin@paysplit.ng"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              hasError={Boolean(fieldErrors['email'])}
              className="mt-1.5"
              required
            />
            <FieldError messages={fieldErrors['email']} />
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="admin-login-password">Password</Label>
              <button
                type="button"
                onClick={() => onNavigate('/admin/forgot-password')}
                className="text-xs font-semibold text-[#0F84D4] hover:text-[#0B6FB5] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
              >
                Forgot password?
              </button>
            </div>
            <Input
              id="admin-login-password"
              type="password"
              autoComplete="current-password"
              placeholder="Enter administrator password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              hasError={Boolean(fieldErrors['password'])}
              className="mt-1.5"
              required
            />
            <FieldError messages={fieldErrors['password']} />
          </div>

          <Button
            type="submit"
            className="w-full"
            isLoading={submitting}
            loadingLabel="Verifying credentials..."
          >
            Confirm &amp; Sign In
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
            onClick={handleGoogleAdminSignIn}
            isLoading={googleLoading}
            loadingLabel="Verifying Google account..."
          >
            Continue with Google
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
