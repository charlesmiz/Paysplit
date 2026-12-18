import * as React from 'react';
import { Calendar, ChevronRight, Download } from 'lucide-react';
import { ApiRequestError, financeApi } from '../../lib/api-client.ts';
import type {
  AnalyticsBreakdownItemDTO,
  AnalyticsPeriod,
  CustomerAnalyticsDTO,
} from '../../shared/types/domain.ts';
import { formatNgnFromMinor } from '../../shared/utilities/format.ts';
import {
  AlertBanner,
  Button,
  IceCard,
  Input,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';
import {
  CashFlowBarChart,
  SalaryPartitionDonut,
} from '../ui/walletTheme.tsx';

function BreakdownList({
  items,
  emptyTitle,
  emptyHint,
}: {
  items: AnalyticsBreakdownItemDTO[];
  emptyTitle: string;
  emptyHint: string;
}) {
  if (items.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-slate-200 dark:border-[#263B59] bg-slate-50/70 dark:bg-[#0B1424] p-6 text-center">
        <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
          {emptyTitle}
        </p>
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          {emptyHint}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {items.map((item) => (
        <div
          key={item.id}
          className="rounded-xl border border-slate-200/80 dark:border-[#22344D] bg-slate-50/60 dark:bg-[#0B1424] p-3.5"
        >
          <div className="flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className="h-2.5 w-2.5 rounded-full shrink-0"
                style={{ backgroundColor: item.color }}
              />
              <span className="font-semibold text-slate-900 dark:text-white truncate">
                {item.label}
              </span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 shrink-0">
                ({item.transactionCount}{' '}
                {item.transactionCount === 1 ? 'allocation' : 'allocations'})
              </span>
            </div>
            <div className="text-right shrink-0">
              <span className="font-mono font-bold text-slate-900 dark:text-white tabular-nums">
                {formatNgnFromMinor(item.amountMinor)}
              </span>
              <span className="ml-2 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                {item.percentage.toFixed(1)}%
              </span>
            </div>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-200/80 dark:bg-[#1E304A]">
            <div
              className="h-full rounded-full transition-all"
              style={{
                width: `${Math.max(item.percentage, 3)}%`,
                backgroundColor: item.color,
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Customer Analytics Page (FR-25):
 * - Period selector (3M, 6M, 12M, Custom date range) applied across KPIs, Cash Flow, and Historical Disbursements
 * - Actual Historical Disbursement Breakdown (by Wallet, Beneficiary, Category)
 * - Clearly separated Estimated Future Split Plan (Preview Only)
 */
export function AnalyticsView({
  onNavigate,
}: {
  onNavigate?: (path: string) => void;
}) {
  const [period, setPeriod] = React.useState<AnalyticsPeriod>('6m');
  const [customDateFrom, setCustomDateFrom] = React.useState('');
  const [customDateTo, setCustomDateTo] = React.useState('');
  const [appliedCustomRange, setAppliedCustomRange] = React.useState<{
    dateFrom: string;
    dateTo: string;
  } | null>(null);
  const [breakdownTab, setBreakdownTab] = React.useState<
    'wallet' | 'beneficiary' | 'category'
  >('wallet');

  const [data, setData] = React.useState<CustomerAnalyticsDTO | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [exporting, setExporting] = React.useState(false);

  const loadAnalytics = React.useCallback(
    async (
      targetPeriod: AnalyticsPeriod,
      customRange?: { dateFrom: string; dateTo: string } | null,
    ) => {
      setLoading(true);
      setError(null);
      try {
        const res = await financeApi.getAnalytics(
          targetPeriod === 'custom' && customRange
            ? {
                period: 'custom',
                dateFrom: customRange.dateFrom,
                dateTo: customRange.dateTo,
              }
            : { period: targetPeriod },
        );
        setData(res.data);
      } catch (err) {
        setError(
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to load analytics.',
        );
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  React.useEffect(() => {
    if (period === 'custom') {
      if (appliedCustomRange) {
        void loadAnalytics('custom', appliedCustomRange);
      }
      return;
    }
    void loadAnalytics(period, null);
  }, [period, appliedCustomRange, loadAnalytics]);

  const handleApplyCustomRange = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customDateFrom || !customDateTo) {
      setError('Select both start and end dates for a custom analytics period.');
      return;
    }
    if (customDateFrom > customDateTo) {
      setError('Start date cannot be later than end date.');
      return;
    }
    setError(null);
    setAppliedCustomRange({ dateFrom: customDateFrom, dateTo: customDateTo });
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const csv = await financeApi.exportTransactionsCsv({
        dateFrom: data?.dateFrom,
        dateTo: data?.dateTo,
      });
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `paysplit-analytics-${data?.dateFrom ?? 'period'}-to-${data?.dateTo ?? 'now'}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setError('Unable to export analytics CSV right now.');
    } finally {
      setExporting(false);
    }
  };

  const historical = data?.historicalDisbursements;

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
            Track confirmed salary inflows, actual historical disbursements, and
            savings target attainment across any time period.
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
          <span>Export Period CSV</span>
        </Button>
      </div>

      {/* Period Selector (FR-25) */}
      <Surface className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 mr-1">
            <Calendar className="h-3.5 w-3.5 text-[#0F84D4] dark:text-[#55BCFB]" aria-hidden="true" />
            <span>Period:</span>
          </div>
          <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1">
            {(
              [
                { id: '3m', label: '3M' },
                { id: '6m', label: '6M' },
                { id: '12m', label: '12M' },
                { id: 'custom', label: 'Custom' },
              ] as Array<{ id: AnalyticsPeriod; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setPeriod(opt.id);
                  if (opt.id === 'custom' && !customDateFrom && data) {
                    setCustomDateFrom(data.dateFrom);
                    setCustomDateTo(data.dateTo);
                  }
                }}
                className={`rounded-lg px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                  period === opt.id
                    ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {data && (
            <span className="text-xs font-mono text-slate-500 dark:text-slate-400 ml-1">
              {data.dateFrom} → {data.dateTo}
            </span>
          )}
        </div>

        {period === 'custom' && (
          <form
            onSubmit={handleApplyCustomRange}
            className="flex flex-wrap items-center gap-2 text-xs"
          >
            <Input
              aria-label="Analytics start date"
              type="date"
              value={customDateFrom}
              onChange={(e) => setCustomDateFrom(e.target.value)}
              className="h-8 w-36 text-xs py-1"
              required
            />
            <span className="text-slate-400">to</span>
            <Input
              aria-label="Analytics end date"
              type="date"
              value={customDateTo}
              onChange={(e) => setCustomDateTo(e.target.value)}
              className="h-8 w-36 text-xs py-1"
              required
            />
            <Button type="submit" size="sm" variant="primary">
              Apply Range
            </Button>
          </form>
        )}
      </Surface>

      {error && <AlertBanner tone="error">{error}</AlertBanner>}

      {/* 4 KPI IceCards scoped to selected period */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <IceCard>
          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Confirmed Inflow (Period)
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
            Actual Funds Distributed (Period)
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
            Rule Execution Success (Period)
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

      {/* Cash Flow + Estimated Future Split Plan */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Surface className="lg:col-span-2 p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Salary Allocation &amp; Split Cash Flow (NGN)
              </h2>
              <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                Actual confirmed inflows vs actual distributed amounts in the
                selected period.
              </p>
            </div>
            <span className="inline-flex rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
              Actual Historical Data
            </span>
          </div>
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
              Estimated Future Split Plan
            </h2>
            <span className="inline-flex rounded-full bg-[#EDF6FF] dark:bg-[#132944] px-2.5 py-0.5 text-[11px] font-semibold text-[#0F84D4] dark:text-[#7DD3FC]">
              Preview Only
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
            Projected partition of your expected monthly salary based on active
            rules — not historical disbursements.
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

      {/* Actual Historical Disbursement Breakdown (FR-25) */}
      <Surface className="p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-[#1E304A] pb-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Actual Historical Disbursement Breakdown
              </h2>
              <span className="inline-flex rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                Executed Ledger Records
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
              Confirmed wallet allocations and beneficiary reservations executed
              during {data ? `${data.dateFrom} to ${data.dateTo}` : 'this period'}
              {historical
                ? ` · Total: ${formatNgnFromMinor(historical.totalMinor)} across ${historical.transactionCount} ${historical.transactionCount === 1 ? 'record' : 'records'}`
                : ''}
              .
            </p>
          </div>

          <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-[#152338] p-1">
            {(
              [
                { id: 'wallet', label: 'By Wallet' },
                { id: 'beneficiary', label: 'By Beneficiary' },
                { id: 'category', label: 'By Category' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setBreakdownTab(t.id)}
                className={`rounded-lg px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                  breakdownTab === t.id
                    ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <Skeleton className="h-40 w-full rounded-xl" />
        ) : breakdownTab === 'wallet' ? (
          <BreakdownList
            items={historical?.byWallet ?? []}
            emptyTitle="No wallet disbursements in this period"
            emptyHint="Confirmed salary allocations credited to your internal PaySplit wallets during the selected period will appear here."
          />
        ) : breakdownTab === 'beneficiary' ? (
          <BreakdownList
            items={historical?.byBeneficiary ?? []}
            emptyTitle="No beneficiary disbursements in this period"
            emptyHint="Confirmed beneficiary allocations reserved or paid out during the selected period will appear here."
          />
        ) : (
          <BreakdownList
            items={historical?.byCategory ?? []}
            emptyTitle="No categorized disbursements in this period"
            emptyHint="Once split executions run within this date window, disbursements grouped by wallet/beneficiary category will appear here."
          />
        )}
      </Surface>
    </div>
  );
}
