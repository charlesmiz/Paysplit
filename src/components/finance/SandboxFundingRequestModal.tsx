import * as React from 'react';
import { FlaskConical } from 'lucide-react';
import { ApiRequestError, sandboxFundingApi } from '../../lib/api-client.ts';
import type { SandboxFundingRequestDTO } from '../../shared/types/domain.ts';
import {
  AlertBanner,
  Button,
  Input,
  Label,
  ModalWaveHeader,
} from '../ui/primitives.tsx';

const QUICK_AMOUNTS_NGN = [50_000, 150_000, 250_000, 500_000];

export function SandboxFundingRequestModal({
  open,
  salaryAccountLabel,
  canReceiveSimulatedCredit = true,
  creditIneligibilityReason = null,
  onClose,
  onSubmitted,
}: {
  open: boolean;
  salaryAccountLabel: string | null;
  canReceiveSimulatedCredit?: boolean;
  creditIneligibilityReason?: string | null;
  onClose: () => void;
  onSubmitted: (created: SandboxFundingRequestDTO) => void;
}) {
  const [amountNgn, setAmountNgn] = React.useState('250000');
  const [reason, setReason] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setError(null);
    }
  }, [open]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const parsedAmount = Number(amountNgn.replace(/,/g, '').trim());
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setError('Enter a valid positive amount in NGN.');
      return;
    }
    if (parsedAmount > 500_000_000) {
      setError('Requested amount exceeds the sandbox maximum ceiling (₦500,000,000).');
      return;
    }
    const cleanReason = reason.trim();
    if (cleanReason.length < 3) {
      setError('Enter a short reason for this sandbox funding request (at least 3 characters).');
      return;
    }

    setSubmitting(true);
    try {
      const res = await sandboxFundingApi.createRequest({
        amountNgn: parsedAmount,
        reason: cleanReason,
      });
      setReason('');
      setAmountNgn('250000');
      onSubmitted(res.data);
      onClose();
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to submit your sandbox funding request right now.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Request Sandbox Funding"
      >
        <ModalWaveHeader
          title="Request Sandbox Funding"
          subtitle="Submit a simulated salary deposit request for administrator review."
          onClose={onClose}
        />

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/35 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
            <FlaskConical
              className="h-4 w-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-300"
              aria-hidden="true"
            />
            <div className="leading-relaxed">
              <p className="font-semibold">
                Simulated Pay-In — Not an actual HePaid payment
              </p>
              <p className="mt-0.5 text-amber-800/90 dark:text-amber-200/85">
                {salaryAccountLabel ? (
                  <>
                    Credits are posted to{' '}
                    <span className="font-mono font-semibold">
                      {salaryAccountLabel}
                    </span>{' '}
                    only after an administrator approves your request. Split
                    rules are never auto-executed.
                  </>
                ) : (
                  <>
                    Your request will be saved as Pending for administrator
                    review. Approved KYC is required before crediting; if no
                    dedicated salary account is active yet, an internal Sandbox
                    Test Salary Account will be activated automatically upon
                    admin approval. Split rules are never auto-executed.
                  </>
                )}
              </p>
            </div>
          </div>

          {!canReceiveSimulatedCredit && creditIneligibilityReason && (
            <AlertBanner tone="info" title="Credit Prerequisites Pending">
              {creditIneligibilityReason}
            </AlertBanner>
          )}

          {error && <AlertBanner tone="error">{error}</AlertBanner>}

          <div>
            <Label htmlFor="sandbox-funding-amount">Requested Amount (₦)</Label>
            <Input
              id="sandbox-funding-amount"
              type="number"
              min="1"
              max="500000000"
              step="any"
              value={amountNgn}
              onChange={(e) => setAmountNgn(e.target.value)}
              placeholder="250000"
              className="mt-1.5 font-mono"
              required
            />
            <div className="mt-2 flex flex-wrap gap-1.5">
              {QUICK_AMOUNTS_NGN.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setAmountNgn(String(preset))}
                  className="rounded-lg border border-slate-200 dark:border-[#263B59] bg-slate-50 dark:bg-[#132238] px-2.5 py-1 text-[11px] font-mono font-medium text-slate-700 dark:text-slate-200 hover:border-[#2DA9F8] hover:text-[#0F84D4] dark:hover:text-[#55BCFB] cursor-pointer"
                >
                  ₦{preset.toLocaleString('en-NG')}
                </button>
              ))}
            </div>
          </div>

          <div>
            <Label htmlFor="sandbox-funding-reason">Reason for Request</Label>
            <textarea
              id="sandbox-funding-reason"
              rows={3}
              maxLength={300}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Monthly sandbox salary deposit to test wallet and beneficiary split rules"
              required
              className="mt-1.5 w-full rounded-xl border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-[#2DA9F8] focus:outline-none focus:ring-2 focus:ring-[#2DA9F8]/20"
            />
            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 text-right">
              {reason.trim().length}/300
            </p>
          </div>

          <div className="pt-3 border-t border-slate-100 dark:border-[#1E304A] flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onClose}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              isLoading={submitting}
              loadingLabel="Submitting..."
            >
              Submit Funding Request
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
