import * as React from 'react';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type { SalaryProfileDTO } from '../../shared/types/domain.ts';
import {
  AlertBanner,
  Button,
  Input,
  Label,
  ModalWaveHeader,
  Select,
} from '../ui/primitives.tsx';

/**
 * Figma P23: Standalone Salary Setup Modal (Income Source & Payday Baseline)
 */
export function SalarySetupModal({
  open,
  initialProfile,
  onClose,
  onSaved,
}: {
  open: boolean;
  initialProfile: SalaryProfileDTO | null;
  onClose: () => void;
  onSaved?: (profile: SalaryProfileDTO) => void;
}) {
  const [employerName, setEmployerName] = React.useState('');
  const [expectedSalaryNgn, setExpectedSalaryNgn] = React.useState('');
  const [paydayDay, setPaydayDay] = React.useState('25');
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setError(null);
    setEmployerName(initialProfile?.employerName ?? '');
    setExpectedSalaryNgn(
      initialProfile?.expectedMonthlySalaryMinor
        ? String(Math.round(initialProfile.expectedMonthlySalaryMinor / 100))
        : '',
    );
    setPaydayDay(
      initialProfile?.paydayDayOfMonth
        ? String(initialProfile.paydayDayOfMonth)
        : '25',
    );
  }, [open, initialProfile]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsedSalary = expectedSalaryNgn.trim()
      ? Number(expectedSalaryNgn)
      : null;
    if (
      parsedSalary !== null &&
      (!Number.isFinite(parsedSalary) || parsedSalary <= 0)
    ) {
      setError('Enter a valid positive monthly salary amount in NGN.');
      return;
    }

    setSaving(true);
    try {
      const res = await financeApi.saveSalaryProfile({
        employerName: employerName.trim() || undefined,
        expectedMonthlySalaryNgn: parsedSalary,
        paydayDayOfMonth: paydayDay ? Number(paydayDay) : null,
      });
      onSaved?.(res.data);
      onClose();
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Could not save salary income baseline.',
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-slate-950/70 p-4 backdrop-blur-[3px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Salary Income Source"
        className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <ModalWaveHeader
          title="Salary Income Source"
          subtitle="Set your expected monthly salary and payday so PaySplit can preview allocations."
          onClose={onClose}
        />

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          {error && <AlertBanner tone="error">{error}</AlertBanner>}

          <div>
            <Label htmlFor="modal-employer">Employer / Organization</Label>
            <Input
              id="modal-employer"
              value={employerName}
              onChange={(e) => setEmployerName(e.target.value)}
              placeholder="e.g. Paystack Nigeria Ltd"
              className="mt-1.5"
            />
          </div>

          <div>
            <Label htmlFor="modal-salary-amount">
              Expected Monthly Salary (₦)
            </Label>
            <Input
              id="modal-salary-amount"
              type="number"
              min={1}
              step="any"
              value={expectedSalaryNgn}
              onChange={(e) => setExpectedSalaryNgn(e.target.value)}
              placeholder="e.g. 850000"
              className="mt-1.5 font-mono tabular-nums"
            />
          </div>

          <div>
            <Label htmlFor="modal-payday">Expected Payday</Label>
            <Select
              id="modal-payday"
              value={paydayDay}
              onChange={(e) => setPaydayDay(e.target.value)}
              className="mt-1.5"
            >
              {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                <option key={day} value={String(day)}>
                  Day {day} of every month
                </option>
              ))}
            </Select>
          </div>

          <div className="flex items-center justify-end gap-2.5 border-t border-slate-100 dark:border-[#1E304A] pt-4">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              isLoading={saving}
              loadingLabel="Saving..."
            >
              Save Salary Baseline
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
