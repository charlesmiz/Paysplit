import * as React from 'react';
import {
  Bell,
  Check,
  ChevronDown,
  Copy,
  LogOut,
  Menu,
  User,
  X,
} from 'lucide-react';
import { ThemeToggleButton } from '../../context/ThemeContext.tsx';
import type { AuthenticatedContextDTO } from '../../shared/types/domain.ts';
import { cn } from '../../shared/utilities/cn.ts';
import { LandingBackdrop } from '../landing/LandingPageView.tsx';
import { Button, ModalWaveHeader } from '../ui/primitives.tsx';

/**
 * Figma Brand Mark: Circular icon with crisp white diagonal slash.
 * Uses #2DA9F8 in navigation/landing and #0F172A black inside centered auth modals (P05/P07/P09).
 */
export function PaySplitMark({
  variant = 'brand',
  size = 'md',
}: {
  variant?: 'brand' | 'dark';
  size?: 'sm' | 'md' | 'lg';
}) {
  const dims =
    size === 'sm' ? 'h-7 w-7' : size === 'lg' ? 'h-11 w-11' : 'h-8 w-8';
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full',
        dims,
        variant === 'dark'
          ? 'bg-slate-950 text-white dark:bg-[#2DA9F8] dark:text-[#030F1D]'
          : 'bg-[#2DA9F8] text-white',
      )}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 32 32"
        className="h-[62%] w-[62%]"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <path
          d="M19.5 6.5L12.5 25.5"
          stroke="currentColor"
          strokeWidth="3.2"
          strokeLinecap="round"
        />
        <path
          d="M9.5 11.5L14.2 11.5"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeOpacity="0.85"
        />
        <path
          d="M17.8 20.5L22.5 20.5"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeOpacity="0.85"
        />
      </svg>
    </span>
  );
}

export function PaySplitLogo({
  inverted = false,
  onClick,
}: {
  inverted?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex items-center gap-2.5 text-left whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2DA9F8] rounded-lg',
        inverted ? 'text-white' : 'text-slate-900 dark:text-white',
      )}
    >
      <PaySplitMark variant="brand" size="md" />
      <span className="font-display text-lg font-bold tracking-tight">
        Paysplit
      </span>
    </button>
  );
}

/**
 * Figma-aligned AuthShell:
 * - Customer mode (P04-P10): Centered crisp white modal floating over blurred dark P03 landing backdrop
 *   with top-right X close button returning to '/', top-center black circular PaySplit mark.
 * - Admin mode (P55): Crisp minimal white centered administrator login with top-left Paysplit logo.
 */
export function AuthShell({
  title,
  subtitle,
  children,
  footer,
  onNavigate,
  portalMode = 'customer',
}: {
  title: string;
  subtitle: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  onNavigate: (path: string) => void;
  portalMode?: 'customer' | 'admin';
}) {
  if (portalMode === 'admin') {
    return (
      <div className="min-h-screen bg-[#F7F9FC] dark:bg-[#070E1A] flex flex-col justify-between">
        <header className="border-b border-slate-200/80 dark:border-[#1E304A] bg-white dark:bg-[#0F1A2B]">
          <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
            <PaySplitLogo onClick={() => onNavigate('/admin/login')} />
            <div className="flex items-center gap-3">
              <ThemeToggleButton />
              <button
                type="button"
                onClick={() => onNavigate('/login')}
                className="text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-[#0F84D4] dark:hover:text-[#55BCFB] transition-colors cursor-pointer whitespace-nowrap"
              >
                Customer Sign In
              </button>
            </div>
          </div>
        </header>

        <main className="flex-1 flex items-center justify-center px-4 py-10">
          <div className="w-full max-w-[440px]">
            <div className="text-center mb-7">
              <div className="mb-4 flex justify-center">
                <PaySplitMark variant="dark" size="lg" />
              </div>
              <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
                {title}
              </h1>
              <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                {subtitle}
              </p>
            </div>

            <div className="rounded-2xl border border-[#E5ECF3] dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] p-6 sm:p-8 shadow-sm">
              {children}
            </div>

            {footer && (
              <div className="mt-6 text-center text-sm">{footer}</div>
            )}
          </div>
        </main>

        <footer className="py-5 text-center text-xs text-slate-500 dark:text-slate-400">
          PaySplit Administrator Portal · Restricted Operations Access
        </footer>
      </div>
    );
  }

  return (
    <div className="relative min-h-screen flex flex-col items-center justify-center px-4 py-8 overflow-y-auto">
      <LandingBackdrop />
      <div
        className="fixed inset-0 bg-[#030914]/60 backdrop-blur-[6px]"
        aria-hidden="true"
      />

      <div className="relative z-10 w-full max-w-[440px] rounded-2xl border border-slate-200/90 dark:border-[#263B59] bg-white dark:bg-[#0F1A2B] p-7 sm:p-8 shadow-2xl">
        <div className="absolute right-4 top-4 flex items-center gap-2">
          <ThemeToggleButton className="h-8 w-8" />
          <button
            type="button"
            onClick={() => onNavigate('/')}
            aria-label="Return to PaySplit landing page"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 dark:border-[#263B59] text-slate-500 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#192B47] hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="text-center mb-6">
          <div className="mb-3.5 flex justify-center">
            <PaySplitMark variant="dark" size="lg" />
          </div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            {title}
          </h1>
          <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
            {subtitle}
          </p>
        </div>

        {children}

        {footer && (
          <div className="mt-6 border-t border-slate-100 dark:border-[#22344D] pt-5 text-center text-sm">
            {footer}
          </div>
        )}
      </div>

      <div className="relative z-10 mt-5 flex items-center gap-4 text-xs text-slate-200">
        <button
          type="button"
          onClick={() => onNavigate('/')}
          className="hover:text-white transition-colors cursor-pointer"
        >
          Back to Home
        </button>
        <span aria-hidden="true">&middot;</span>
        <button
          type="button"
          onClick={() => onNavigate('/admin/login')}
          className="hover:text-white transition-colors cursor-pointer"
        >
          Administrator Portal
        </button>
      </div>
    </div>
  );
}

/**
 * Figma-aligned Customer Workspace Shell (P27, P29, P31, P32, P35, P39, P42, P43, P45)
 * Crisp white horizontal top bar with #2DA9F8 bottom-border active indicator,
 * Account Details modal (P29), and Sign Out confirmation modal (P31).
 */
export function CustomerShell({
  authContext,
  currentPath,
  onNavigate,
  onLogout,
  children,
}: {
  authContext: AuthenticatedContextDTO;
  currentPath: string;
  onNavigate: (path: string) => void;
  onLogout: () => Promise<void>;
  children: React.ReactNode;
}) {
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);
  const [accountModalOpen, setAccountModalOpen] = React.useState(false);
  const [signOutModalOpen, setSignOutModalOpen] = React.useState(false);
  const [signingOut, setSigningOut] = React.useState(false);
  const [copiedAccount, setCopiedAccount] = React.useState(false);

  const navItems = [
    { path: '/dashboard', label: 'Dashboard' },
    { path: '/transactions', label: 'Transactions' },
    { path: '/destinations', label: 'Destinations' },
    { path: '/split-rules', label: 'Split Rules' },
    { path: '/analytics', label: 'Analytics' },
  ];

  const initials =
    `${authContext.profile.firstName.charAt(0)}${authContext.profile.lastName.charAt(0)}`.toUpperCase();

  const handleCopyAccount = async () => {
    if (!authContext.salaryAccount.accountNumber) return;
    try {
      await navigator.clipboard.writeText(
        authContext.salaryAccount.accountNumber,
      );
      setCopiedAccount(true);
      setTimeout(() => setCopiedAccount(false), 2000);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  const handleConfirmLogout = async () => {
    setSigningOut(true);
    try {
      await onLogout();
    } finally {
      setSigningOut(false);
      setSignOutModalOpen(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F7F9FC] dark:bg-[#070E1A] flex flex-col">
      <header className="sticky top-0 z-30 border-b border-[#E5ECF3] dark:border-[#1E304A] bg-white dark:bg-[#0F1A2B]">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-6 px-4 sm:px-6 lg:px-8">
          <PaySplitLogo onClick={() => onNavigate('/dashboard')} />

          <nav
            className="hidden md:flex h-full items-center gap-6"
            aria-label="Primary Customer Navigation"
          >
            {navItems.map((item) => {
              const active =
                currentPath === item.path ||
                (item.path === '/destinations' &&
                  (currentPath.startsWith('/destinations/') ||
                    currentPath.startsWith('/wallets/') ||
                    currentPath.startsWith('/beneficiaries/')));
              return (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => onNavigate(item.path)}
                  className={cn(
                    'relative inline-flex h-full items-center px-1 text-sm transition-colors cursor-pointer whitespace-nowrap shrink-0',
                    active
                      ? 'font-semibold text-slate-900 dark:text-white'
                      : 'font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white',
                  )}
                >
                  <span>{item.label}</span>
                  {active && (
                    <span
                      className="absolute inset-x-0 bottom-0 h-[2.5px] rounded-t-full bg-[#2DA9F8]"
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-2.5 shrink-0">
            <ThemeToggleButton />

            <button
              type="button"
              onClick={() =>
                onNavigate(
                  authContext.kyc.overallStatus === 'APPROVED'
                    ? '/setup'
                    : '/onboarding',
                )
              }
              aria-label="Onboarding and verification checklist"
              title="Onboarding & Verification Status"
              className="relative inline-flex h-9 w-9 items-center justify-center rounded-full border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#132238] text-slate-600 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1B2E4B] hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
            >
              <Bell className="h-4 w-4" aria-hidden="true" />
              {!authContext.financialEligibility.isEligible && (
                <span className="sr-only">Action needed</span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setAccountModalOpen(true)}
              className="inline-flex items-center gap-2 rounded-full border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#132238] py-1 pl-1.5 pr-3 text-sm font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-[#1B2E4B] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-slate-900 dark:bg-[#38BDF8] text-xs font-bold text-white dark:text-[#030F1D]">
                {initials}
              </span>
              <span className="hidden sm:inline max-w-[110px] truncate">
                {authContext.profile.firstName}
              </span>
              <ChevronDown
                className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400"
                aria-hidden="true"
              />
            </button>

            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-label="Toggle mobile navigation"
              className="md:hidden inline-flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 dark:border-[#263B59] text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              {mobileMenuOpen ? (
                <X className="h-5 w-5" />
              ) : (
                <Menu className="h-5 w-5" />
              )}
            </button>
          </div>
        </div>

        {mobileMenuOpen && (
          <div className="md:hidden border-t border-slate-200 dark:border-[#1E304A] bg-white dark:bg-[#0F1A2B] px-4 py-3 space-y-1">
            {navItems.map((item) => {
              const active = currentPath === item.path;
              return (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => {
                    onNavigate(item.path);
                    setMobileMenuOpen(false);
                  }}
                  className={cn(
                    'flex w-full items-center rounded-xl px-3 py-2 text-sm font-medium cursor-pointer',
                    active
                      ? 'bg-[#EDF6FF] dark:bg-[#132944] text-[#0B6FB5] dark:text-[#7DD3FC] font-semibold'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#152338]',
                  )}
                >
                  {item.label}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => {
                onNavigate('/onboarding');
                setMobileMenuOpen(false);
              }}
              className="flex w-full items-center rounded-xl px-3 py-2 text-sm font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#152338] cursor-pointer"
            >
              Onboarding &amp; KYC
            </button>
            <button
              type="button"
              onClick={() => {
                onNavigate('/setup');
                setMobileMenuOpen(false);
              }}
              className="flex w-full items-center rounded-xl px-3 py-2 text-sm font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#152338] cursor-pointer"
            >
              Setup Checklist
            </button>
            <button
              type="button"
              onClick={() => {
                onNavigate('/settings');
                setMobileMenuOpen(false);
              }}
              className="flex w-full items-center rounded-xl px-3 py-2 text-sm font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#152338] cursor-pointer"
            >
              Profile &amp; Settings
            </button>
          </div>
        )}
      </header>

      <main className="flex-1 mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        {children}
      </main>

      {/* Figma P29: Account Details & Profile Modal */}
      {accountModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[3px]"
          onClick={() => setAccountModalOpen(false)}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Account Details"
          >
            <ModalWaveHeader
              title="Account Details"
              subtitle="Profile summary and dedicated HePaid salary collection account."
              onClose={() => setAccountModalOpen(false)}
            />

            <div className="p-6 space-y-5">
              <div className="flex items-center gap-3.5">
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-slate-900 dark:bg-[#38BDF8] text-base font-bold text-white dark:text-[#030F1D]">
                  {initials}
                </div>
                <div className="min-w-0">
                  <p className="font-display text-base font-bold text-slate-900 dark:text-slate-100 truncate">
                    {authContext.profile.firstName}{' '}
                    {authContext.profile.lastName}
                  </p>
                  <p className="text-xs text-slate-600 dark:text-slate-400 truncate">
                    {authContext.profile.email} &middot;{' '}
                    {authContext.kyc.tier.replace('_', ' ')}
                  </p>
                </div>
              </div>

              <div className="paysplit-ice-card rounded-xl p-4 space-y-3">
                <p className="text-xs font-semibold text-slate-700 dark:text-sky-200">
                  Dedicated Salary Collection Account
                </p>

                {authContext.salaryAccount.status === 'active' &&
                authContext.salaryAccount.accountNumber ? (
                  <dl className="space-y-2.5 text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-slate-600 dark:text-slate-400">
                        Account Number
                      </dt>
                      <dd className="flex items-center gap-2 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                        <span>{authContext.salaryAccount.accountNumber}</span>
                        <button
                          type="button"
                          onClick={() => void handleCopyAccount()}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#132238] text-slate-600 dark:text-slate-300 hover:text-[#0F84D4] dark:hover:text-[#55BCFB] cursor-pointer"
                          aria-label="Copy account number"
                        >
                          {copiedAccount ? (
                            <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-slate-600 dark:text-slate-400">
                        Account Name
                      </dt>
                      <dd className="font-medium text-slate-900 dark:text-slate-100 text-right">
                        {authContext.salaryAccount.accountName}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-slate-600 dark:text-slate-400">
                        Bank Name
                      </dt>
                      <dd className="font-medium text-slate-900 dark:text-slate-100 text-right">
                        {authContext.salaryAccount.bankName}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    {authContext.kyc.overallStatus === 'APPROVED'
                      ? 'Your KYC is approved. Open Dashboard or Settings to provision your dedicated HePaid NGN salary collection account.'
                      : 'Complete Nigerian KYC (BVN or NIN + Biometric Liveness + Face Match) to unlock your dedicated salary collection account.'}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <Button
                  variant="outline"
                  onClick={() => {
                    setAccountModalOpen(false);
                    onNavigate('/settings');
                  }}
                >
                  <User className="h-4 w-4" aria-hidden="true" />
                  <span>View Profile</span>
                </Button>
                <Button
                  variant="outline"
                  className="border-red-200 dark:border-red-900/70 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 hover:text-red-700 dark:hover:text-red-300"
                  onClick={() => {
                    setAccountModalOpen(false);
                    setSignOutModalOpen(true);
                  }}
                >
                  <LogOut className="h-4 w-4" aria-hidden="true" />
                  <span>Log Out</span>
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Figma P31: Sign Out Confirmation Modal */}
      {signOutModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[3px]"
          onClick={() => setSignOutModalOpen(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Sign out confirmation"
          >
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-slate-100">
              Sign out of PaySplit?
            </h2>
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              Your active session on this browser will be revoked. You can sign
              back in anytime with your credentials.
            </p>
            <div className="mt-6 flex items-center justify-end gap-3">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setSignOutModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                variant="destructive"
                isLoading={signingOut}
                loadingLabel="Signing out..."
                onClick={() => void handleConfirmLogout()}
              >
                Sign out
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Figma-aligned Administrator Console Shell (P56-P63)
 * Crisp white horizontal top bar with #2DA9F8 active underline indicator:
 * Overview | Payouts | Manage Users | Settings
 */
export function AdminShell({
  authContext,
  activeSection = 'overview',
  onSelectSection,
  onNavigate,
  onLogout,
  children,
}: {
  authContext: AuthenticatedContextDTO;
  activeSection?: 'overview' | 'payouts' | 'users' | 'settings';
  onSelectSection?: (
    section: 'overview' | 'payouts' | 'users' | 'settings',
  ) => void;
  onNavigate: (path: string) => void;
  onLogout: () => Promise<void>;
  children: React.ReactNode;
}) {
  const [signingOut, setSigningOut] = React.useState(false);

  const navItems: Array<{
    id: 'overview' | 'payouts' | 'users' | 'settings';
    label: string;
  }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'payouts', label: 'Payouts' },
    { id: 'users', label: 'Manage Users' },
    { id: 'settings', label: 'Settings' },
  ];

  const initials =
    `${authContext.profile.firstName.charAt(0)}${authContext.profile.lastName.charAt(0)}`.toUpperCase();

  return (
    <div className="min-h-screen bg-[#F7F9FC] dark:bg-[#070E1A] flex flex-col">
      <header className="sticky top-0 z-30 border-b border-[#E5ECF3] dark:border-[#1E304A] bg-white dark:bg-[#0F1A2B]">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-6 px-4 sm:px-6 lg:px-8">
          <PaySplitLogo
            onClick={() => {
              onSelectSection?.('overview');
              onNavigate('/admin/dashboard');
            }}
          />

          <nav
            className="hidden md:flex h-full items-center gap-6"
            aria-label="Administrator Navigation"
          >
            {navItems.map((item) => {
              const active = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectSection?.(item.id)}
                  className={cn(
                    'relative inline-flex h-full items-center px-1 text-sm transition-colors cursor-pointer whitespace-nowrap shrink-0',
                    active
                      ? 'font-semibold text-slate-900 dark:text-white'
                      : 'font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white',
                  )}
                >
                  <span>{item.label}</span>
                  {active && (
                    <span
                      className="absolute inset-x-0 bottom-0 h-[2.5px] rounded-t-full bg-[#2DA9F8]"
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <ThemeToggleButton />
            <div className="hidden sm:flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-full bg-slate-900 dark:bg-[#38BDF8] text-xs font-bold text-white dark:text-[#030F1D]">
                {initials}
              </span>
              <div className="text-left">
                <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 leading-tight">
                  {authContext.profile.firstName} {authContext.profile.lastName}
                </p>
                <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-tight">
                  {authContext.role === 'super_admin'
                    ? 'Super Admin'
                    : 'Administrator'}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={signingOut}
              onClick={async () => {
                setSigningOut(true);
                try {
                  await onLogout();
                } finally {
                  setSigningOut(false);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#132238] px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1B2E4B] hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer whitespace-nowrap"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{signingOut ? 'Signing out...' : 'Sign out'}</span>
            </button>
          </div>
        </div>

        <div className="md:hidden border-t border-slate-100 dark:border-[#1E304A] px-4 py-2 flex items-center gap-1 overflow-x-auto">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectSection?.(item.id)}
              className={cn(
                'rounded-xl px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer',
                activeSection === item.id
                  ? 'bg-[#EDF6FF] dark:bg-[#132944] text-[#0B6FB5] dark:text-[#7DD3FC] font-semibold'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#152338]',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>

      <main className="flex-1 mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        {children}
      </main>
    </div>
  );
}
