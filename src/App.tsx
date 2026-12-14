import * as React from 'react';
import { AdminDashboardView } from './components/admin/AdminDashboardView.tsx';
import { AdminLoginView } from './components/admin/AdminLoginView.tsx';
import { ForgotPasswordView } from './components/auth/ForgotPasswordView.tsx';
import { LoginView } from './components/auth/LoginView.tsx';
import { RegisterView } from './components/auth/RegisterView.tsx';
import { ResetPasswordView } from './components/auth/ResetPasswordView.tsx';
import { VerifyEmailView } from './components/auth/VerifyEmailView.tsx';
import { CustomerDashboardView } from './components/dashboard/CustomerDashboardView.tsx';
import { SettingsView } from './components/dashboard/SettingsView.tsx';
import { AnalyticsView } from './components/finance/AnalyticsView.tsx';
import { DestinationsView } from './components/finance/DestinationsView.tsx';
import { SplitRulesView } from './components/finance/SplitRulesView.tsx';
import { TransactionsView } from './components/finance/TransactionsView.tsx';
import {
  AdminShell,
  CustomerShell,
  PaySplitLogo,
} from './components/layout/PaySplitShell.tsx';
import { OnboardingView } from './components/onboarding/OnboardingView.tsx';
import { AlertBanner, Button, Skeleton } from './components/ui/primitives.tsx';
import { AuthProvider, useAuth } from './context/AuthContext.tsx';
import {
  canAccessAdminArea,
  evaluateCustomerRouteAccess,
} from './lib/security/access-control.ts';

function useLocationRoute() {
  const [locationState, setLocationState] = React.useState(() => ({
    pathname: window.location.pathname,
    search: window.location.search,
  }));

  React.useEffect(() => {
    const onPopState = () => {
      setLocationState({
        pathname: window.location.pathname,
        search: window.location.search,
      });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = React.useCallback((target: string, replace = false) => {
    const url = new URL(target, window.location.origin);
    const next = `${url.pathname}${url.search}`;
    if (replace) {
      window.history.replaceState({}, '', next);
    } else {
      window.history.pushState({}, '', next);
    }
    setLocationState({ pathname: url.pathname, search: url.search });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, []);

  return {
    pathname: locationState.pathname,
    searchParams: new URLSearchParams(locationState.search),
    navigate,
  };
}

const CUSTOMER_PROTECTED_PATHS = new Set([
  '/dashboard',
  '/onboarding',
  '/settings',
  '/transactions',
  '/destinations',
  '/split-rules',
  '/analytics',
]);

function PaySplitRouter() {
  const { authContext, loading, logout } = useAuth();
  const { pathname, searchParams, navigate } = useLocationRoute();
  const [adminSection, setAdminSection] = React.useState<
    'overview' | 'payouts' | 'users' | 'settings'
  >('overview');

  // Normalize root path cleanly
  React.useEffect(() => {
    if (loading) return;
    if (pathname === '/' || pathname === '') {
      if (!authContext) {
        navigate('/login', true);
      } else if (canAccessAdminArea(authContext.role)) {
        navigate('/admin/dashboard', true);
      } else if (!authContext.onboarding.emailVerified) {
        navigate('/verify-email', true);
      } else if (
        !authContext.onboarding.profileBasicsCompleted &&
        !authContext.onboarding.profileBasicsSkipped
      ) {
        navigate('/onboarding', true);
      } else {
        navigate('/dashboard', true);
      }
    }
  }, [pathname, loading, authContext, navigate]);

  // Enforce route guards on protected customer routes
  React.useEffect(() => {
    if (loading) return;
    const isCustomerProtected = CUSTOMER_PROTECTED_PATHS.has(pathname);

    if (isCustomerProtected) {
      const decision = evaluateCustomerRouteAccess({
        isAuthenticated: Boolean(authContext),
        emailVerified: Boolean(authContext?.onboarding.emailVerified),
        requestedPath: pathname,
      });
      if (!decision.allowed) {
        navigate(decision.redirectTo, true);
      }
    }

    if (pathname === '/admin/dashboard') {
      if (!authContext) {
        navigate('/admin/login', true);
      }
    }
  }, [pathname, loading, authContext, navigate]);

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F4F8FD] flex flex-col items-center justify-center p-6">
        <div className="w-full max-w-sm space-y-4">
          <div className="flex justify-center">
            <PaySplitLogo />
          </div>
          <Skeleton className="h-3 w-48 mx-auto" />
          <Skeleton className="h-32 w-full rounded-xl" />
        </div>
      </div>
    );
  }

  // ========================================================================
  // Public Authentication Routes
  // ========================================================================
  if (pathname === '/register') {
    return <RegisterView onNavigate={navigate} />;
  }

  if (pathname === '/login') {
    return <LoginView onNavigate={navigate} />;
  }

  if (pathname === '/verify-email') {
    return (
      <VerifyEmailView
        token={searchParams.get('token')}
        onNavigate={navigate}
      />
    );
  }

  if (pathname === '/forgot-password') {
    return <ForgotPasswordView onNavigate={navigate} />;
  }

  if (pathname === '/reset-password') {
    return (
      <ResetPasswordView
        token={searchParams.get('token')}
        onNavigate={navigate}
      />
    );
  }

  // ========================================================================
  // Administrator Portal Routes (/admin/*)
  // ========================================================================
  if (pathname === '/admin/login') {
    return <AdminLoginView onNavigate={navigate} />;
  }

  if (pathname === '/admin/dashboard') {
    if (!authContext) {
      return <AdminLoginView onNavigate={navigate} />;
    }
    if (!canAccessAdminArea(authContext.role)) {
      return (
        <div className="min-h-screen bg-[#F4F8FD] flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-xl border border-slate-200 bg-white p-8 space-y-5">
            <PaySplitLogo onClick={() => navigate('/dashboard')} />
            <AlertBanner tone="error" title="Administrator access required">
              Your account has customer permissions only and is not authorised
              to access the PaySplit Administrator Console.
            </AlertBanner>
            <Button className="w-full" onClick={() => navigate('/dashboard')}>
              Return to Customer Dashboard
            </Button>
          </div>
        </div>
      );
    }

    return (
      <AdminShell
        authContext={authContext}
        activeSection={adminSection}
        onSelectSection={setAdminSection}
        onNavigate={navigate}
        onLogout={async () => {
          await logout();
          navigate('/admin/login', true);
        }}
      >
        <AdminDashboardView
          activeSection={adminSection}
          onSelectSection={setAdminSection}
        />
      </AdminShell>
    );
  }

  // ========================================================================
  // Protected Customer Workspace Routes
  // ========================================================================
  if (
    authContext &&
    authContext.onboarding.emailVerified &&
    CUSTOMER_PROTECTED_PATHS.has(pathname)
  ) {
    return (
      <CustomerShell
        authContext={authContext}
        currentPath={pathname}
        onNavigate={navigate}
        onLogout={async () => {
          await logout();
          navigate('/login', true);
        }}
      >
        {pathname === '/onboarding' ? (
          <OnboardingView onNavigate={navigate} />
        ) : pathname === '/settings' ? (
          <SettingsView onNavigate={navigate} />
        ) : pathname === '/transactions' ? (
          <TransactionsView />
        ) : pathname === '/destinations' ? (
          <DestinationsView
            initialWalletId={searchParams.get('wallet')}
            initialTab={
              searchParams.get('tab') === 'beneficiaries'
                ? 'beneficiaries'
                : 'wallets'
            }
            onNavigate={navigate}
          />
        ) : pathname === '/split-rules' ? (
          <SplitRulesView onNavigate={navigate} />
        ) : pathname === '/analytics' ? (
          <AnalyticsView />
        ) : (
          <CustomerDashboardView onNavigate={navigate} />
        )}
      </CustomerShell>
    );
  }

  return <LoginView onNavigate={navigate} />;
}

export default function App() {
  return (
    <AuthProvider>
      <PaySplitRouter />
    </AuthProvider>
  );
}
