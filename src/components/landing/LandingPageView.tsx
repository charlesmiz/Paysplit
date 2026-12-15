import * as React from 'react';
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  Fingerprint,
  GitBranch,
  Lock,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import { ThemeToggleButton } from '../../context/ThemeContext.tsx';
import { PaySplitMark } from '../layout/PaySplitShell.tsx';
import { Button } from '../ui/primitives.tsx';

/**
 * Interactive Dashboard Preview Mockup rendered cleanly on the P03 Hero
 * and used inside the blurred P04-P10 Auth backdrop.
 */
function HeroDashboardShowcase() {
  return (
    <div className="relative mx-auto w-full max-w-[580px]">
      <div className="rounded-2xl border border-white/15 bg-[#0A1D33]/95 p-3 shadow-2xl shadow-black/50">
        {/* Browser Chrome */}
        <div className="flex items-center justify-between border-b border-white/10 px-2 pb-2.5">
          <div className="flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full bg-white/25" />
            <span className="h-2.5 w-2.5 rounded-full bg-white/25" />
            <span className="h-2.5 w-2.5 rounded-full bg-white/25" />
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            app.paysplit.ng/dashboard
          </span>
          <span className="text-[10px] font-medium text-[#55BCFB]">
            NGN · Verified
          </span>
        </div>

        {/* Workspace Preview */}
        <div className="mt-2.5 rounded-xl bg-[#F7F9FC] dark:bg-[#0B1424] p-4 text-slate-900 dark:text-slate-100 transition-colors">
          {/* Dark Hero Strip inside Preview */}
          <div className="paysplit-navy-hero rounded-xl p-4 text-white">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-[11px] text-sky-200/90">
                  Dedicated Salary Account · HePaid NGN
                </p>
                <p className="mt-1 font-display text-lg font-bold tabular-nums">
                  ₦1,250,000.00
                </p>
              </div>
              <span className="rounded-lg bg-[#0F84D4] dark:bg-[#38BDF8] px-3 py-1.5 text-[11px] font-semibold text-white dark:text-[#030F1D]">
                Split Active
              </span>
            </div>
          </div>

          {/* 3 Mini Ice KPI Row */}
          <div className="mt-3 grid grid-cols-3 gap-2.5">
            <div className="paysplit-ice-card rounded-xl p-2.5">
              <p className="text-[10px] text-slate-600 dark:text-slate-300">
                Allocated
              </p>
              <p className="mt-0.5 font-display text-xs font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                ₦825,000
              </p>
            </div>
            <div className="paysplit-ice-card rounded-xl p-2.5">
              <p className="text-[10px] text-slate-600 dark:text-slate-300">
                Wallets
              </p>
              <p className="mt-0.5 font-display text-xs font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                ₦540,000
              </p>
            </div>
            <div className="paysplit-ice-card rounded-xl p-2.5">
              <p className="text-[10px] text-slate-600 dark:text-slate-300">
                Remainder
              </p>
              <p className="mt-0.5 font-display text-xs font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">
                ₦425,000
              </p>
            </div>
          </div>

          {/* Pastel Wallets + Priority Rules Preview */}
          <div className="mt-3 grid grid-cols-2 gap-2.5">
            <div className="rounded-xl bg-[#EAFBF0] dark:bg-emerald-950/45 border border-emerald-200/70 dark:border-emerald-800/70 p-3">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-slate-900 dark:text-slate-100">
                  Rent Vault
                </span>
                <span className="text-[10px] font-mono text-slate-600 dark:text-emerald-200 tabular-nums">
                  72%
                </span>
              </div>
              <p className="mt-1 font-display text-sm font-bold text-slate-900 dark:text-white tabular-nums">
                ₦360,000
              </p>
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/80 dark:bg-emerald-200/15">
                <div className="paysplit-striped-bar h-full w-[72%] rounded-full" />
              </div>
            </div>

            <div className="rounded-xl bg-[#FFF1EC] dark:bg-orange-950/40 border border-orange-200/70 dark:border-orange-800/70 p-3">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-slate-900 dark:text-slate-100">
                  Family Support
                </span>
                <span className="text-[10px] font-mono text-slate-600 dark:text-orange-200 tabular-nums">
                  Rule #2
                </span>
              </div>
              <p className="mt-1 font-display text-sm font-bold text-slate-900 dark:text-white tabular-nums">
                ₦180,000
              </p>
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/80 dark:bg-orange-200/15">
                <div className="paysplit-striped-bar h-full w-[58%] rounded-full" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Lightweight dark landing backdrop rendered behind centered Figma P04-P10 Auth Modals.
 */
export function LandingBackdrop() {
  return (
    <div
      aria-hidden="true"
      className="paysplit-navy-hero pointer-events-none fixed inset-0 overflow-hidden select-none"
    >
      <div className="mx-auto max-w-7xl px-6 py-6 opacity-55 blur-[3px] scale-[1.02]">
        <div className="flex items-center justify-between border-b border-white/10 pb-5">
          <div className="flex items-center gap-2.5 text-white">
            <PaySplitMark variant="brand" size="md" />
            <span className="font-display text-lg font-bold tracking-tight">
              Paysplit
            </span>
          </div>
          <div className="hidden md:flex items-center gap-7 text-sm text-slate-300">
            <span>How It Works</span>
            <span>Wallets &amp; Rules</span>
            <span>Security</span>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-sm text-slate-200">Login</span>
            <span className="rounded-xl bg-[#2DA9F8] px-4 py-2 text-xs font-semibold text-white">
              Get Started
            </span>
          </div>
        </div>

        <div className="mt-16 grid grid-cols-1 lg:grid-cols-12 gap-10 items-center">
          <div className="lg:col-span-6 space-y-5">
            <p className="text-xs font-medium text-[#55BCFB]">
              Automated Nigerian Salary Allocation
            </p>
            <h1 className="font-display text-4xl xl:text-5xl font-bold tracking-tight text-white leading-[1.1]">
              We automate salary partitions that ignite financial clarity.
            </h1>
            <p className="text-base text-slate-300 max-w-lg leading-relaxed">
              Receive your salary into a dedicated PaySplit NGN account and route
              confirmed inflows into savings wallets and beneficiaries with
              double-entry precision.
            </p>
          </div>
          <div className="hidden lg:block lg:col-span-6">
            <HeroDashboardShowcase />
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Figma P03 Public Marketing Landing Page
 */
export function LandingPageView({
  onNavigate,
}: {
  onNavigate: (path: string) => void;
}) {
  return (
    <div className="min-h-screen bg-[#030914] text-white flex flex-col">
      {/* Top Navigation Bar (Strict 3-Zone Contract) */}
      <header className="sticky top-0 z-30 border-b border-white/10 bg-[#030914]/90 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-8 px-4 sm:px-6 lg:px-8">
          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="inline-flex items-center gap-2.5 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2DA9F8] rounded-lg"
          >
            <PaySplitMark variant="brand" size="md" />
            <span className="font-display text-lg font-bold tracking-tight text-white">
              Paysplit
            </span>
          </button>

          <nav
            className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-300"
            aria-label="Landing Navigation"
          >
            <a
              href="#how-it-works"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              How It Works
            </a>
            <a
              href="#capabilities"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Wallets &amp; Rules
            </a>
            <a
              href="#security"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Security
            </a>
            <button
              type="button"
              onClick={() => onNavigate('/admin/login')}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Admin Portal
            </button>
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <ThemeToggleButton variant="on-dark" />
            <button
              type="button"
              onClick={() => onNavigate('/login')}
              className="text-sm font-medium text-slate-200 hover:text-white transition-colors px-2 py-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Login
            </button>
            <Button
              size="sm"
              onClick={() => onNavigate('/register')}
              className="h-9 px-4"
            >
              <span>Get Started</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </header>

      {/* Hero Section (Figma P03 Dark Navy Split) */}
      <section className="paysplit-navy-hero relative border-b border-white/10">
        <div className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8 lg:py-24">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
            <div className="lg:col-span-6 space-y-6">
              <p className="text-sm font-medium text-[#55BCFB] tracking-wide">
                Nigerian Salary Collection &amp; Automated Partitioning
              </p>
              <h1 className="font-display text-4xl sm:text-5xl xl:text-[54px] font-bold tracking-tight text-white leading-[1.08]">
                We automate salary partitions that ignite financial clarity.
              </h1>
              <p className="max-w-xl text-base sm:text-lg text-slate-300 leading-relaxed">
                Receive your monthly salary into your dedicated HePaid NGN
                collection account and split confirmed inflows into purpose-built
                wallets and beneficiaries based on priority rules you control.
              </p>

              <div className="flex flex-wrap items-center gap-3.5 pt-2">
                <Button
                  size="lg"
                  onClick={() => onNavigate('/register')}
                  className="px-7"
                >
                  <span>Create Free Account</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Button>
                <button
                  type="button"
                  onClick={() => onNavigate('/login')}
                  className="inline-flex h-12 items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/5 px-6 text-sm font-medium text-white hover:bg-white/10 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Sign In to Workspace
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-x-6 gap-y-2 pt-4 text-xs text-slate-400">
                <span>Dedicated NGN Virtual Account</span>
                <span aria-hidden="true">&middot;</span>
                <span>Bytid BVN &amp; NIN Biometric KYC</span>
                <span aria-hidden="true">&middot;</span>
                <span>Zero Debit Card Linking Required</span>
              </div>
            </div>

            <div className="lg:col-span-6">
              <HeroDashboardShowcase />
            </div>
          </div>
        </div>
      </section>

      {/* How It Works Section */}
      <section
        id="how-it-works"
        className="bg-white dark:bg-[#0B1424] text-slate-900 dark:text-slate-100 border-b border-slate-200/80 dark:border-[#1E304A]"
      >
        <div className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8 lg:py-20">
          <div className="max-w-2xl">
            <p className="text-xs font-semibold text-[#0F84D4] dark:text-[#55BCFB]">
              How PaySplit Works
            </p>
            <h2 className="mt-2 font-display text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
              Three verified steps from payday to complete allocation.
            </h2>
            <p className="mt-3 text-base text-slate-600 dark:text-slate-300 leading-relaxed">
              PaySplit replaces manual payday transfers with a rule-driven
              allocation engine backed by double-entry ledger accounting.
            </p>
          </div>

          <div className="mt-12 grid grid-cols-1 md:grid-cols-3 gap-8">
            <div className="paysplit-ice-card rounded-2xl p-6">
              <p className="font-mono text-xs font-semibold text-[#0B6FB5] dark:text-[#55BCFB]">
                01. Verify &amp; Provision
              </p>
              <h3 className="mt-3 font-display text-lg font-bold text-slate-900 dark:text-white">
                Dedicated HePaid Salary Account
              </h3>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Complete email confirmation and Nigerian BVN or NIN biometric
                liveness via Bytid to provision your personal NGN collection
                account. Share it with your employer payroll team.
              </p>
            </div>

            <div className="paysplit-ice-card rounded-2xl p-6">
              <p className="font-mono text-xs font-semibold text-[#0B6FB5] dark:text-[#55BCFB]">
                02. Configure Partitions
              </p>
              <h3 className="mt-3 font-display text-lg font-bold text-slate-900 dark:text-white">
                Priority-Ordered Split Rules
              </h3>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Create savings wallets with budget targets and register trusted
                beneficiaries. Assign fixed NGN or percentage split rules ordered
                by priority so essentials are funded first.
              </p>
            </div>

            <div className="paysplit-ice-card rounded-2xl p-6">
              <p className="font-mono text-xs font-semibold text-[#0B6FB5] dark:text-[#55BCFB]">
                03. Execute &amp; Track
              </p>
              <h3 className="mt-3 font-display text-lg font-bold text-slate-900 dark:text-white">
                Confirmed Inflows &amp; Ledger Audit
              </h3>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                When your salary clears via verified webhook settlement, PaySplit
                allocates funds across wallets and reserves beneficiary payouts
                with full downloadable transaction receipts.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Capabilities Asymmetric Grid */}
      <section
        id="capabilities"
        className="bg-[#F7F9FC] dark:bg-[#070E1A] text-slate-900 dark:text-slate-100 border-b border-slate-200/80 dark:border-[#1E304A]"
      >
        <div className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8 lg:py-20">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
            <div className="lg:col-span-7 rounded-2xl border border-[#E5ECF3] dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] p-8 flex flex-col justify-between">
              <div>
                <div className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-[#EDF6FF] dark:bg-[#132944] text-[#0F84D4] dark:text-[#55BCFB]">
                  <GitBranch className="h-5 w-5" aria-hidden="true" />
                </div>
                <h3 className="mt-5 font-display text-2xl font-bold text-slate-900 dark:text-white">
                  Deterministic Allocation Engine with Live Dry-Run Previews
                </h3>
                <p className="mt-3 text-sm text-slate-600 dark:text-slate-300 leading-relaxed max-w-xl">
                  Simulate any salary figure before payday to inspect exact NGN
                  allocations, rule priority order, and unallocated spend
                  remainder. Oversubscribed allocations are strictly prevented so
                  every ledger journal balances to the kobo.
                </p>
              </div>
              <div className="mt-8 grid grid-cols-3 gap-4 border-t border-slate-100 dark:border-[#22344D] pt-6">
                <div>
                  <p className="font-display text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                    100%
                  </p>
                  <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                    Balanced double-entry journals
                  </p>
                </div>
                <div>
                  <p className="font-display text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                    Fixed &amp; %
                  </p>
                  <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                    Flexible split allocation types
                  </p>
                </div>
                <div>
                  <p className="font-display text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                    Idempotent
                  </p>
                  <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                    Duplicate-safe split execution
                  </p>
                </div>
              </div>
            </div>

            <div className="lg:col-span-5 grid grid-cols-1 gap-6">
              <div className="rounded-2xl border border-[#E5ECF3] dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] p-6">
                <div className="flex items-center gap-3">
                  <div className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-[#EAFBF0] dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300">
                    <Wallet className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                    Purpose-Built Savings Wallets
                  </h3>
                </div>
                <p className="mt-2.5 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                  Organize rent, utilities, taxes, and emergency reserves with
                  visual progress bars and per-wallet ledger histories.
                </p>
              </div>

              <div className="rounded-2xl border border-[#E5ECF3] dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] p-6">
                <div className="flex items-center gap-3">
                  <div className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-[#FFF1EC] dark:bg-orange-950/60 text-orange-700 dark:text-orange-300">
                    <Building2 className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                    Beneficiary Reservations &amp; Payouts
                  </h3>
                </div>
                <p className="mt-2.5 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                  Ring-fence funds for family members, landlords, or vendors
                  with masked bank credentials and operator-reconciled payout
                  settlement.
                </p>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Security & Compliance Trust Section */}
      <section
        id="security"
        className="bg-white dark:bg-[#0B1424] text-slate-900 dark:text-slate-100"
      >
        <div className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8 lg:py-20">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-center">
            <div className="lg:col-span-5">
              <p className="text-xs font-semibold text-[#0F84D4] dark:text-[#55BCFB]">
                Security &amp; Nigerian Compliance
              </p>
              <h2 className="mt-2 font-display text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
                Built for regulated salary flows, without storing debit cards.
              </h2>
              <p className="mt-3 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Every financial workflow runs behind distinct verification,
                ownership, and database isolation gates.
              </p>
              <div className="mt-6">
                <Button onClick={() => onNavigate('/register')}>
                  <span>Start Your Verification</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </div>

            <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-5">
              {[
                {
                  icon: Fingerprint,
                  title: 'Bytid BVN/NIN & Active Liveness',
                  desc: 'Server-verified identity and biometric liveness checks with HMAC-hashed identifier storage.',
                },
                {
                  icon: ShieldCheck,
                  title: 'PostgreSQL Row-Level Security',
                  desc: 'Customer records are isolated at the database policy layer under a least-privileged runtime role.',
                },
                {
                  icon: Lock,
                  title: 'No Card Linking or CVV Storage',
                  desc: 'Your salary arrives directly into a dedicated HePaid virtual collection account — never via card debits.',
                },
                {
                  icon: CheckCircle2,
                  title: 'Audit-Ready Ledger & Controls',
                  desc: 'Every inflow, wallet allocation, beneficiary reservation, and payout is recorded with tamper-evident references.',
                },
              ].map((item) => {
                const Icon = item.icon;
                return (
                  <div
                    key={item.title}
                    className="rounded-2xl border border-[#E5ECF3] dark:border-[#22344D] bg-[#F9FBFE] dark:bg-[#0F1A2B] p-5"
                  >
                    <Icon
                      className="h-5 w-5 text-[#0F84D4] dark:text-[#55BCFB]"
                      aria-hidden="true"
                    />
                    <h3 className="mt-3 font-display text-sm font-bold text-slate-900 dark:text-white">
                      {item.title}
                    </h3>
                    <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                      {item.desc}
                    </p>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* Quiet Footer */}
      <footer className="mt-auto border-t border-white/10 bg-[#030914] text-slate-400">
        <div className="mx-auto flex max-w-7xl flex-col sm:flex-row items-center justify-between gap-4 px-4 py-8 sm:px-6 lg:px-8 text-xs">
          <div className="flex items-center gap-2.5 text-white">
            <PaySplitMark variant="brand" size="sm" />
            <span className="font-display font-bold">Paysplit</span>
            <span className="text-slate-500">
              &middot; Automated Salary Allocation
            </span>
          </div>
          <div className="flex items-center gap-6">
            <button
              type="button"
              onClick={() => onNavigate('/login')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Customer Login
            </button>
            <button
              type="button"
              onClick={() => onNavigate('/register')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Create Account
            </button>
            <button
              type="button"
              onClick={() => onNavigate('/admin/login')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Administrator Portal
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
