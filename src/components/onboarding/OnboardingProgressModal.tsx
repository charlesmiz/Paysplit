import * as React from 'react';
import {
  ArrowRight,
  Building2,
  Check,
  ShieldCheck,
  SlidersHorizontal,
  UserCheck,
} from 'lucide-react';
import type {
  AuthenticatedContextDTO,
  CustomerDashboardSummaryDTO,
} from '../../shared/types/domain.ts';
import { Button, ModalWaveHeader } from '../ui/primitives.tsx';

/**
 * Figma P47: Complete Onboarding Progress Modal with real SVG circular progress ring
 * and live completion rows for Signup, KYC, Dedicated Salary Account, and Setup Checklist.
 */
export function OnboardingProgressModal({
  open,
  authContext,
  summary,
  onClose,
  onNavigate,
  onOpenSalaryAccount,
}: {
  open: boolean;
  authContext: AuthenticatedContextDTO;
  summary: CustomerDashboardSummaryDTO | null;
  onClose: () => void;
  onNavigate: (path: string) => void;
  onOpenSalaryAccount: () => void;
}) {
  if (!open) return null;

  const signupDone = authContext.onboarding.emailVerified;
  const kycDone = authContext.kyc.overallStatus === 'APPROVED';
  const salaryAccountDone = authContext.salaryAccount.status === 'active';
  const setupChecklistDone = Boolean(
    summary &&
      summary.expectedMonthlySalaryMinor &&
      summary.wallets.length > 0 &&
      summary.activeSplitRulesCount > 0,
  );

  const items = [
    {
      id: 'signup',
      title: 'Signup Account',
      subtitle: 'Account created and email ownership verified.',
      done: signupDone,
      icon: UserCheck,
      ctaLabel: 'Done',
      disabled: false,
      onClick: () => {},
    },
    {
      id: 'kyc',
      title: 'Complete KYC',
      subtitle: kycDone
        ? `Nigerian ${authContext.kyc.identityType ?? 'ID'} & biometric liveness approved.`
        : 'Verify your Nigerian BVN or NIN and complete biometric liveness.',
      done: kycDone,
      icon: ShieldCheck,
      ctaLabel: 'Start',
      disabled: false,
      onClick: () => {
        onClose();
        onNavigate('/onboarding');
      },
    },
    {
      id: 'salary_account',
      title: 'Dedicated Salary Account',
      subtitle: salaryAccountDone
        ? `${authContext.salaryAccount.bankName ?? 'HePaid'} · ${authContext.salaryAccount.accountNumber}`
        : kycDone
          ? 'Provision your dedicated HePaid NGN collection account.'
          : 'Unlocks immediately after KYC approval.',
      done: salaryAccountDone,
      icon: Building2,
      ctaLabel: 'Provision',
      disabled: !kycDone,
      onClick: () => {
        onClose();
        onOpenSalaryAccount();
      },
    },
    {
      id: 'setup',
      title: 'Setup Checklist',
      subtitle: setupChecklistDone
        ? `${summary?.wallets.length ?? 0} wallet(s) and ${summary?.activeSplitRulesCount ?? 0} active rule(s) ready.`
        : 'Configure monthly salary baseline, wallets, beneficiaries & rules.',
      done: setupChecklistDone,
      icon: SlidersHorizontal,
      ctaLabel: 'Start',
      disabled: false,
      onClick: () => {
        onClose();
        onNavigate('/setup');
      },
    },
  ];

  const completedCount = items.filter((i) => i.done).length;
  const percent = Math.round((completedCount / items.length) * 100);
  const radius = 26;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (percent / 100) * circumference;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 dark:bg-slate-950/75 p-4 backdrop-blur-[4px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Complete Onboarding"
        className="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <ModalWaveHeader
          title="Complete Onboarding"
          subtitle="Finish these verified steps to activate automated salary collection and splitting."
          onClose={onClose}
        />

        <div className="p-6 space-y-5">
          {/* Progress Summary Strip + SVG Donut Ring */}
          <div className="paysplit-ice-card rounded-2xl p-4 flex items-center justify-between gap-4">
            <div>
              <p className="text-xs font-semibold text-[#0F84D4] dark:text-[#55BCFB]">
                Onboarding Progress
              </p>
              <p className="mt-1 font-display text-lg font-bold text-slate-900 dark:text-white">
                {completedCount} of {items.length} milestones complete
              </p>
              <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">
                {percent === 100
                  ? 'Your workspace is fully activated for confirmed salary splits.'
                  : 'Complete remaining steps below to unlock full automation.'}
              </p>
            </div>

            <div className="relative flex h-16 w-16 shrink-0 items-center justify-center">
              <svg
                className="h-16 w-16 -rotate-90"
                viewBox="0 0 64 64"
                aria-hidden="true"
              >
                <circle
                  cx="32"
                  cy="32"
                  r={radius}
                  fill="none"
                  className="stroke-[#D8E9FA] dark:stroke-[#1E3552]"
                  strokeWidth="6"
                />
                <circle
                  cx="32"
                  cy="32"
                  r={radius}
                  fill="none"
                  stroke="#2DA9F8"
                  strokeWidth="6"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                />
              </svg>
              <span className="absolute font-display text-xs font-bold text-slate-900 dark:text-white tabular-nums">
                {percent}%
              </span>
            </div>
          </div>

          {/* Stacked Action Rows */}
          <div className="space-y-3">
            {items.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-[#E5ECF3] dark:border-[#22344D] bg-white dark:bg-[#0B1424] p-3.5"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <span
                      className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                        item.done
                          ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-300'
                          : 'bg-[#EDF6FF] dark:bg-[#132944] text-[#1897EB] dark:text-[#55BCFB]'
                      }`}
                    >
                      {item.done ? (
                        <Check className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Icon className="h-4 w-4" aria-hidden="true" />
                      )}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 dark:text-white">
                        {item.title}
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                        {item.subtitle}
                      </p>
                    </div>
                  </div>

                  {item.done ? (
                    <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-300 shrink-0 px-2">
                      Done
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant={item.disabled ? 'outline' : 'primary'}
                      disabled={item.disabled}
                      onClick={item.onClick}
                      className="h-8 px-3.5 text-xs"
                    >
                      <span>{item.ctaLabel}</span>
                      {!item.disabled && (
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
