import * as React from 'react';
import {
  ArrowRight,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Lock,
  LogOut,
  Menu,
  ShieldCheck,
  User,
  X,
} from 'lucide-react';
import type { AuthenticatedContextDTO } from '../../shared/types/domain.ts';
import { cn } from '../../shared/utilities/cn.ts';
import { Button } from '../ui/primitives.tsx';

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
        'inline-flex items-center gap-2.5 text-left whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded-md',
        inverted ? 'text-white' : 'text-slate-900',
      )}
    >
      <span
        className={cn(
          'flex h-8 w-8 items-center justify-center rounded-lg font-display font-bold text-sm tracking-tight',
          inverted ? 'bg-blue-500 text-white' : 'bg-blue-600 text-white',
        )}
        aria-hidden="true"
      >
        PS
      </span>
      <span className="font-display text-lg font-bold tracking-tight">
        PaySplit
      </span>
    </button>
  );
}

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
  return (
    <div className="min-h-screen bg-[#F4F8FD] flex flex-col lg:flex-row">
      <aside className="hidden lg:flex lg:w-[44%] xl:w-[42%] flex-col justify-between bg-[#0B1E3D] text-white p-12 xl:p-14">
        <div>
          <PaySplitLogo
            inverted
            onClick={() =>
              onNavigate(portalMode === 'admin' ? '/admin/login' : '/login')
            }
          />
          <div className="mt-16 max-w-md">
            <p className="text-sm font-medium text-blue-200">
              {portalMode === 'admin'
                ? 'PaySplit Operations & Compliance'
                : 'Automated Salary Allocation'}
            </p>
            <h1 className="mt-3 font-display text-3xl xl:text-4xl font-bold tracking-tight text-white leading-[1.15]">
              {portalMode === 'admin'
                ? 'Dedicated administrator access and compliance oversight.'
                : 'Route every salary into wallets and beneficiaries automatically.'}
            </h1>
            <p className="mt-4 text-sm leading-relaxed text-blue-100/80">
              {portalMode === 'admin'
                ? 'Review customer onboarding progress, verification readiness, confirmed salary inflows, and role-governed account controls.'
                : 'Receive your salary into a dedicated PaySplit collection account and split confirmed inflows according to rules you control.'}
            </p>
          </div>
        </div>

        <div className="space-y-4 border-t border-white/10 pt-8 max-w-md">
          <div className="flex items-start gap-3">
            <CheckCircle2
              className="mt-0.5 h-4 w-4 shrink-0 text-blue-300"
              aria-hidden="true"
            />
            <div>
              <p className="text-sm font-semibold text-white">
                Dedicated Salary Collection Account
              </p>
              <p className="text-xs text-blue-100/75 mt-0.5 leading-relaxed">
                Provisioned via HePaid once your Nigerian identity & biometric
                verification is approved. PaySplit never asks to debit an
                external bank card.
              </p>
            </div>
          </div>
          <div className="flex items-start gap-3">
            <Lock
              className="mt-0.5 h-4 w-4 shrink-0 text-blue-300"
              aria-hidden="true"
            />
            <div>
              <p className="text-sm font-semibold text-white">
                Staged Verification & Ownership Controls
              </p>
              <p className="text-xs text-blue-100/75 mt-0.5 leading-relaxed">
                Email confirmation, profile basics, and identity verification
                each run as distinct security gates before financial activation.
              </p>
            </div>
          </div>
        </div>
      </aside>

      <main className="flex-1 flex flex-col justify-between px-5 py-8 sm:px-10 lg:px-16">
        <div className="flex items-center justify-between lg:justify-end">
          <div className="lg:hidden">
            <PaySplitLogo
              onClick={() =>
                onNavigate(portalMode === 'admin' ? '/admin/login' : '/login')
              }
            />
          </div>
          <button
            type="button"
            onClick={() =>
              onNavigate(portalMode === 'admin' ? '/login' : '/admin/login')
            }
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-blue-700 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <span>
              {portalMode === 'admin'
                ? 'Customer Sign In'
                : 'Administrator Portal'}
            </span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="mx-auto w-full max-w-[440px] py-8">
          <div className="mb-7">
            <h2 className="font-display text-2xl font-bold tracking-tight text-slate-900">
              {title}
            </h2>
            <p className="mt-1.5 text-sm text-slate-600 leading-relaxed">
              {subtitle}
            </p>
          </div>

          <div className="rounded-xl border border-slate-200/90 bg-white p-6 sm:p-8">
            {children}
          </div>

          {footer && <div className="mt-6 text-center text-sm">{footer}</div>}
        </div>

        <footer className="text-center lg:text-right text-xs text-slate-400">
          PaySplit Financial Technology · Nigerian Salary Collection & Splitting
        </footer>
      </main>
    </div>
  );
}

/**
 * Figma-aligned Customer Workspace Shell (Figma p27, p29, p31, p32, p35, p39, p42, p43, p45)
 * Horizontal top bar with Dashboard | Transactions | Destinations | Split Rules | Analytics,
 * Account Details popover modal (p29), and Sign Out confirmation modal (p31).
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
      await navigator.clipboard.writeText(authContext.salaryAccount.accountNumber);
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
    <div className="min-h-screen bg-[#F4F7FB] flex flex-col">
      {/* Top Horizontal Navigation Bar (Figma p27/p45) */}
      <header className="sticky top-0 z-30 border-b border-slate-200/90 bg-white">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-8 min-w-0">
            <PaySplitLogo onClick={() => onNavigate('/dashboard')} />
            <nav
              className="hidden md:flex items-center gap-1"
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
                      'rounded-lg px-3.5 py-2 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap',
                      active
                        ? 'bg-blue-50 text-blue-700 font-semibold'
                        : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900',
                    )}
                  >
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            {authContext.kyc.overallStatus !== 'APPROVED' && (
              <button
                type="button"
                onClick={() => onNavigate('/onboarding')}
                className="hidden lg:inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100 transition-colors cursor-pointer whitespace-nowrap"
              >
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Complete KYC</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => onNavigate('/onboarding')}
              aria-label="Onboarding and verification status"
              className="relative inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 hover:text-slate-900 transition-colors cursor-pointer"
            >
              <Bell className="h-4 w-4" aria-hidden="true" />
              {!authContext.financialEligibility.isEligible && (
                <span className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-amber-500" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setAccountModalOpen(true)}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#0B1E3D] text-xs font-bold text-white">
                {initials}
              </span>
              <span className="hidden sm:inline max-w-[110px] truncate">
                {authContext.profile.firstName}
              </span>
              <ChevronDown
                className="h-3.5 w-3.5 text-slate-400"
                aria-hidden="true"
              />
            </button>

            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-label="Toggle mobile navigation"
              className="md:hidden inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 text-slate-700 cursor-pointer"
            >
              {mobileMenuOpen ? (
                <X className="h-5 w-5" />
              ) : (
                <Menu className="h-5 w-5" />
              )}
            </button>
          </div>
        </div>

        {/* Mobile Nav Drawer */}
        {mobileMenuOpen && (
          <div className="md:hidden border-t border-slate-200 bg-white px-4 py-3 space-y-1">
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
                    'flex w-full items-center rounded-lg px-3 py-2 text-sm font-medium',
                    active ? 'bg-blue-50 text-blue-700' : 'text-slate-700',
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
              className="flex w-full items-center rounded-lg px-3 py-2 text-sm font-medium text-slate-700"
            >
              Onboarding & KYC
            </button>
            <button
              type="button"
              onClick={() => {
                onNavigate('/settings');
                setMobileMenuOpen(false);
              }}
              className="flex w-full items-center rounded-lg px-3 py-2 text-sm font-medium text-slate-700"
            >
              Profile & Settings
            </button>
          </div>
        )}
      </header>

      <main className="flex-1 mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        {children}
      </main>

      {/* Figma p29: Account Details & Profile Popover Modal */}
      {accountModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px]"
          onClick={() => setAccountModalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Account Details"
          >
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#0B1E3D] text-base font-bold text-white">
                  {initials}
                </div>
                <div>
                  <h2 className="font-display text-lg font-bold text-slate-900">
                    {authContext.profile.firstName} {authContext.profile.lastName}
                  </h2>
                  <p className="text-xs text-slate-500">
                    {authContext.kyc.tier.replace('_', ' ').toUpperCase()} ·{' '}
                    {authContext.profile.email}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAccountModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 cursor-pointer"
                aria-label="Close modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Dedicated Salary Collection Account
              </p>

              {authContext.salaryAccount.status === 'active' &&
              authContext.salaryAccount.accountNumber ? (
                <dl className="space-y-2.5 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-slate-500">Account Number</dt>
                    <dd className="flex items-center gap-2 font-mono font-semibold text-slate-900 tabular-nums">
                      <span>{authContext.salaryAccount.accountNumber}</span>
                      <button
                        type="button"
                        onClick={() => void handleCopyAccount()}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 hover:text-blue-600 cursor-pointer"
                        aria-label="Copy account number"
                      >
                        {copiedAccount ? (
                          <Check className="h-3.5 w-3.5 text-emerald-600" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-slate-500">Account Name</dt>
                    <dd className="font-medium text-slate-900 text-right">
                      {authContext.salaryAccount.accountName}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-slate-500">Bank Name</dt>
                    <dd className="font-medium text-slate-900 text-right">
                      {authContext.salaryAccount.bankName}
                    </dd>
                  </div>
                </dl>
              ) : (
                <div className="text-xs text-slate-600 leading-relaxed">
                  {authContext.kyc.overallStatus === 'APPROVED'
                    ? 'Your KYC is approved. Open Profile & Settings or Dashboard to provision your dedicated HePaid NGN salary collection account.'
                    : 'Complete Nigerian KYC (BVN or NIN + Biometric Liveness + Face Match) to unlock your dedicated salary collection account.'}
                </div>
              )}
            </div>

            <div className="mt-5 grid grid-cols-2 gap-3">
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
                className="border-red-200 text-red-600 hover:bg-red-50 hover:text-red-700"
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
      )}

      {/* Figma p31: Sign Out Confirmation Modal */}
      {signOutModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px]"
          onClick={() => setSignOutModalOpen(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Sign out confirmation"
          >
            <h2 className="font-display text-lg font-bold text-slate-900">
              Sign out of PaySplit?
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              Your active session on this browser will be revoked. You can sign
              back in anytime with your email and password.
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
                className="bg-red-600 hover:bg-red-700 text-white"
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
 * Figma-aligned Administrator Console Shell (Figma p56, p57, p58-62, p63, p64)
 * Top horizontal navigation: Overview | Manage Users | Settings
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

  return (
    <div className="min-h-screen bg-[#F4F7FB] flex flex-col">
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-[#0B1E3D] text-white">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-8">
            <PaySplitLogo
              inverted
              onClick={() => {
                onSelectSection?.('overview');
                onNavigate('/admin/dashboard');
              }}
            />
            <nav
              className="hidden md:flex items-center gap-1"
              aria-label="Administrator Navigation"
            >
              {navItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectSection?.(item.id)}
                  className={cn(
                    'rounded-lg px-3.5 py-2 text-sm font-medium transition-colors cursor-pointer',
                    activeSection === item.id
                      ? 'bg-white/15 text-white font-semibold'
                      : 'text-blue-100/80 hover:bg-white/10 hover:text-white',
                  )}
                >
                  {item.label}
                </button>
              ))}
            </nav>
          </div>

          <div className="flex items-center gap-4">
            <div className="hidden sm:block text-right">
              <p className="text-xs font-semibold text-white">
                {authContext.profile.firstName} {authContext.profile.lastName}
              </p>
              <p className="text-[11px] text-blue-200/80">
                {authContext.role === 'super_admin'
                  ? 'Super Admin'
                  : 'Administrator'}
              </p>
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
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 px-3 py-1.5 text-xs font-medium text-blue-100 hover:bg-white/10 hover:text-white transition-colors cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{signingOut ? 'Signing out...' : 'Sign out'}</span>
            </button>
          </div>
        </div>
        <div className="md:hidden border-t border-white/10 px-4 py-2 flex items-center gap-1 overflow-x-auto">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectSection?.(item.id)}
              className={cn(
                'rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer',
                activeSection === item.id
                  ? 'bg-white/15 text-white font-semibold'
                  : 'text-blue-100/80 hover:bg-white/10 hover:text-white',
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
