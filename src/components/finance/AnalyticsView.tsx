import * as React from 'react';
import { Download } from 'lucide-react';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type { CustomerAnalyticsDTO } from '../../shared/types/domain.ts';
import { formatNgnFromMinor } from '../../shared/utilities/format.ts';
import {
  AlertBanner,
  Button,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

/**
 * Figma p43: Customer Analytics Page
 * Uses NGN (₦) formatting and strictly real database metrics (resolving Figma p43 `$` placeholder conflict).
 */
export function AnalyticsView() {
  const [data, setData] = React.useState<CustomerAnalyticsDTO | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [exporting, setExporting] = React.useState(false);

  React.useEffect(() => {
    let mounted = true;
    (async () => {
      setLoading(true);
      try {
        const res = await financeApi.getAnalytics();
        if (mounted) setData(res.data);
      } catch (err) {
        if (mounted) {
          setError(
            err instanceof ApiRequestError
              ? err.message
              : 'Unable to load analytics.',
          );
        }
      } finally {
        if (mounted) setLoading(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const handleExport = async () => {
    setExporting(true);
    try {
      const csv = await financeApi.exportTransactionsCsv();
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'paysplit-analytics-statement.csv';
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  const maxMinor = Math.max(
    1,
    ...(data?.cashFlowSeries ?? []).map((p) =>
      Math.max(p.confirmedInflowMinor, p.allocatedOutflowMinor),
    ),
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Analytics
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Real-time view of confirmed salary inflows, distribution volume, and
            savings target attainment.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          isLoading={exporting}
          loadingLabel="Exporting..."
          onClick={() => void handleExport()}
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          <span>Export CSV</span>
        </Button>
      </div>

      {error && <AlertBanner tone="error">{error}</AlertBanner>}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Surface className="p-5">
          <p className="text-xs font-medium text-slate-500">
            Total Confirmed Inflow
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-28" />
          ) : (
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {formatNgnFromMinor(data?.totalConfirmedInflowMinor ?? 0)}
            </p>
          )}
        </Surface>
        <Surface className="p-5">
          <p className="text-xs font-medium text-slate-500">
            Total Funds Distributed
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-28" />
          ) : (
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {formatNgnFromMinor(data?.totalFundsDistributedMinor ?? 0)}
            </p>
          )}
        </Surface>
        <Surface className="p-5">
          <p className="text-xs font-medium text-slate-500">
            Rule Execution Success
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-20" />
          ) : (
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {data?.ruleExecutionSuccessRate != null
                ? `${data.ruleExecutionSuccessRate}%`
                : '—'}
            </p>
          )}
        </Surface>
        <Surface className="p-5">
          <p className="text-xs font-medium text-slate-500">
            Wallet Target Attainment
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-20" />
          ) : (
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {data?.monthlyTargetAttainmentRate != null
                ? `${data.monthlyTargetAttainmentRate}%`
                : '—'}
            </p>
          )}
        </Surface>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Surface className="lg:col-span-2 p-6">
          <h2 className="font-display text-base font-bold text-slate-900">
            Salary Allocation & Split Cash Flow (NGN)
          </h2>
          {loading ? (
            <Skeleton className="mt-6 h-56 w-full rounded-xl" />
          ) : (data?.totalConfirmedInflowMinor ?? 0) === 0 ? (
            <div className="mt-6 flex h-56 items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50 p-6 text-center text-xs text-slate-500">
              No confirmed inflows yet. Cash flow history populates
              automatically as HePaid confirms incoming salary transfers.
            </div>
          ) : (
            <div className="mt-6 grid grid-cols-6 gap-4 items-end h-56 pt-4">
              {(data?.cashFlowSeries ?? []).map((pt) => {
                const inPct = Math.max(
                  4,
                  Math.round((pt.confirmedInflowMinor / maxMinor) * 100),
                );
                const outPct =
                  pt.allocatedOutflowMinor > 0
                    ? Math.max(
                        4,
                        Math.round((pt.allocatedOutflowMinor / maxMinor) * 100),
                      )
                    : 0;
                return (
                  <div
                    key={pt.monthKey}
                    className="flex flex-col items-center h-full justify-end gap-2"
                  >
                    <div className="flex items-end gap-1.5 h-44 w-full justify-center">
                      <div
                        className="w-6 rounded-t-md bg-blue-600"
                        style={{
                          height:
                            pt.confirmedInflowMinor > 0 ? `${inPct}%` : '4px',
                        }}
                        title={`Inflow: ${formatNgnFromMinor(pt.confirmedInflowMinor)}`}
                      />
                      <div
                        className="w-6 rounded-t-md bg-teal-500"
                        style={{
                          height: outPct > 0 ? `${outPct}%` : '4px',
                        }}
                        title={`Distributed: ${formatNgnFromMinor(pt.allocatedOutflowMinor)}`}
                      />
                    </div>
                    <span className="text-xs font-medium text-slate-500">
                      {pt.monthLabel}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </Surface>

        <Surface className="p-6">
          <h2 className="font-display text-base font-bold text-slate-900">
            Estimated Salary Partition
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Preview estimate from expected monthly salary — not transferred or
            executed
          </p>
          {loading ? (
            <Skeleton className="mt-6 h-40 w-full rounded-xl" />
          ) : !data?.plannedAllocationIsEstimate ||
            (data?.partitionSlices.length ?? 0) === 0 ? (
            <div className="mt-6 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-6 text-center text-xs text-slate-500">
              Add split rules and an expected monthly salary baseline to preview
              your estimated salary partition.
            </div>
          ) : (
            <div className="mt-6 space-y-4">
              <div className="flex h-4 w-full overflow-hidden rounded-full bg-slate-100">
                {data?.partitionSlices.map((s) => (
                  <div
                    key={s.category}
                    style={{
                      width: `${s.percentage}%`,
                      backgroundColor: s.color,
                    }}
                  />
                ))}
              </div>
              <div className="space-y-3">
                {data?.partitionSlices.map((s) => (
                  <div
                    key={s.category}
                    className="flex items-center justify-between text-xs"
                  >
                    <span className="flex items-center gap-2 font-medium text-slate-700">
                      <span
                        className="h-2.5 w-2.5 rounded-full"
                        style={{ backgroundColor: s.color }}
                      />
                      {s.label}
                    </span>
                    <span className="font-mono font-semibold text-slate-900 tabular-nums">
                      {formatNgnFromMinor(s.amountMinor)} ({s.percentage}%)
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Surface>
      </div>
    </div>
  );
}
