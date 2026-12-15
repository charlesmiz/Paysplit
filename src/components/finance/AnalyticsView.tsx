import * as React from 'react';
import { ChevronRight, Download } from 'lucide-react';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type { CustomerAnalyticsDTO } from '../../shared/types/domain.ts';
import { formatNgnFromMinor } from '../../shared/utilities/format.ts';
import {
  AlertBanner,
  Button,
  IceCard,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';
import {
  CashFlowBarChart,
  SalaryPartitionDonut,
} from '../ui/walletTheme.tsx';

/**
 * Figma P43: Customer Analytics Page
 * Uses NGN (₦) formatting, 4 IceCard KPIs, interactive Cash Flow chart,
 * and circular SVG Estimated Salary Partition donut.
 */
export function AnalyticsView({
  onNavigate,
}: {
  onNavigate?: (path: string) => void;
}) {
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

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          {onNavigate && (
            <nav
              aria-label="Breadcrumb"
              className="mb-1.5 flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"
            >
              <button
                type="button"
                onClick={() => onNavigate('/dashboard')}
                className="hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                Dashboard
              </button>
              <ChevronRight className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
              <span className="font-medium text-slate-800 dark:text-slate-200">
                Analytics
              </span>
            </nav>
          )}
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Analytics
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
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

      {/* 4 Figma IceCard KPIs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Total Confirmed Inflow
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-28" />
          ) : (
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {formatNgnFromMinor(data?.totalConfirmedInflowMinor ?? 0)}
            </p>
          )}
        </IceCard>

        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Total Funds Distributed
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-28" />
          ) : (
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {formatNgnFromMinor(data?.totalFundsDistributedMinor ?? 0)}
            </p>
          )}
        </IceCard>

        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Rule Execution Success
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-20" />
          ) : (
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {data?.ruleExecutionSuccessRate != null
                ? `${data.ruleExecutionSuccessRate}%`
                : '—'}
            </p>
          )}
        </IceCard>

        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Wallet Target Attainment
          </p>
          {loading ? (
            <Skeleton className="mt-2 h-7 w-20" />
          ) : (
            <p className="mt-2 font-display text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
              {data?.monthlyTargetAttainmentRate != null
                ? `${data.monthlyTargetAttainmentRate}%`
                : '—'}
            </p>
          )}
        </IceCard>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Surface className="lg:col-span-2 p-6">
          <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
            Salary Allocation &amp; Split Cash Flow (NGN)
          </h2>
          <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
            Hover or focus any month to inspect exact confirmed inflow and
            distributed amounts.
          </p>
          {loading ? (
            <Skeleton className="mt-6 h-56 w-full rounded-xl" />
          ) : (
            <CashFlowBarChart
              series={data?.cashFlowSeries ?? []}
              totalConfirmedInflowMinor={data?.totalConfirmedInflowMinor ?? 0}
              heightClass="h-56"
            />
          )}
        </Surface>

        <Surface className="p-6">
          <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
            Estimated Salary Partition
          </h2>
          <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
            Preview estimate from expected monthly salary — not transferred or
            executed
          </p>
          {loading ? (
            <Skeleton className="mt-6 h-48 w-full rounded-xl" />
          ) : (
            <SalaryPartitionDonut
              slices={data?.partitionSlices ?? []}
              isEstimate={Boolean(data?.plannedAllocationIsEstimate)}
              onEditRules={
                onNavigate ? () => onNavigate('/split-rules') : undefined
              }
            />
          )}
        </Surface>
      </div>
    </div>
  );
}
