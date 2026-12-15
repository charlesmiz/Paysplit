import * as React from 'react';
import { ArrowRight, Check, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { Button } from '../ui/primitives.tsx';

/**
 * Figma P11: Celebratory Welcome Modal shown immediately after email verification
 * with radial sunburst behind dark-to-blue gradient check badge and 2-step preview.
 */
export function WelcomeModal({
  firstName,
  onContinueToKyc,
  onGoToDashboard,
}: {
  firstName: string;
  onContinueToKyc: () => void;
  onGoToDashboard: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#030914]/70 p-4 backdrop-blur-md">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="welcome-modal-title"
        className="w-full max-w-[460px] overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
      >
        <div className="paysplit-sunburst px-6 pt-9 pb-5 text-center">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-gradient-to-br from-[#0F172A] via-[#134E8E] to-[#2DA9F8] shadow-lg shadow-[#2DA9F8]/25">
            <Check className="h-8 w-8 text-white stroke-[2.5]" aria-hidden="true" />
          </div>

          <h2
            id="welcome-modal-title"
            className="mt-5 font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-white"
          >
            Welcome to PaySplit{firstName ? `, ${firstName}` : ''}
          </h2>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 leading-relaxed max-w-sm mx-auto">
            Your email address is verified. Complete two quick milestones to
            activate your dedicated salary account and automated split rules.
          </p>
        </div>

        <div className="px-6 pb-6 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="paysplit-ice-card rounded-xl p-4">
              <div className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-white dark:bg-[#132944] text-[#1897EB] dark:text-[#55BCFB] border border-[#DCEBFF] dark:border-[#1E446E]">
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              </div>
              <p className="mt-3 text-[11px] font-semibold text-[#0F84D4] dark:text-[#55BCFB]">
                Step 1
              </p>
              <p className="mt-0.5 text-sm font-bold text-slate-900 dark:text-white">
                Profile &amp; KYC
              </p>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Nigerian BVN/NIN verification and biometric liveness check.
              </p>
            </div>

            <div className="paysplit-ice-card rounded-xl p-4">
              <div className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-white dark:bg-[#132944] text-[#1897EB] dark:text-[#55BCFB] border border-[#DCEBFF] dark:border-[#1E446E]">
                <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
              </div>
              <p className="mt-3 text-[11px] font-semibold text-[#0F84D4] dark:text-[#55BCFB]">
                Step 2
              </p>
              <p className="mt-0.5 text-sm font-bold text-slate-900 dark:text-white">
                Setup Checklist
              </p>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Salary income baseline, savings wallets, beneficiaries &amp;
                rules.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <Button variant="outline" onClick={onGoToDashboard}>
              Go to Dashboard
            </Button>
            <Button onClick={onContinueToKyc}>
              <span>Continue to KYC</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
