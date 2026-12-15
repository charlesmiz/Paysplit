import * as React from 'react';
import { ArrowRight } from 'lucide-react';
import type {
  CashFlowMonthPointDTO,
  SalaryPartitionSliceDTO,
} from '../../shared/types/domain.ts';
import { formatNgnFromMinor } from '../../shared/utilities/format.ts';

/**
 * Maps a wallet accent hex color to its Figma pastel card tint (P35 / P27 / P59).
 */
export function getWalletPastelTheme(accentColor?: string | null): {
  surface: string;
  badge: string;
  barTrack: string;
} {
  const c = (accentColor ?? '').toLowerCase();
  if (
    c.includes('10b981') ||
    c.includes('059669') ||
    c.includes('16a34a') ||
    c.includes('14b8a6')
  ) {
    return {
      surface:
        'bg-[#EAFBF0] border-[#C9F2D7] hover:border-[#9BE3B5] dark:bg-emerald-950/45 dark:border-emerald-800/75 dark:hover:border-emerald-600/80',
      badge:
        'bg-white/85 text-emerald-800 border-emerald-200/70 dark:bg-emerald-900/60 dark:text-emerald-200 dark:border-emerald-700/70',
      barTrack: 'bg-emerald-950/10 dark:bg-emerald-200/15',
    };
  }
  if (
    c.includes('f97316') ||
    c.includes('ea580c') ||
    c.includes('f59e0b') ||
    c.includes('d97706') ||
    c.includes('ef4444')
  ) {
    return {
      surface:
        'bg-[#FFF1EC] border-[#FFD9CC] hover:border-[#F8BBA6] dark:bg-orange-950/40 dark:border-orange-800/70 dark:hover:border-orange-600/80',
      badge:
        'bg-white/85 text-orange-800 border-orange-200/70 dark:bg-orange-900/60 dark:text-orange-200 dark:border-orange-700/70',
      barTrack: 'bg-orange-950/10 dark:bg-orange-200/15',
    };
  }
  if (
    c.includes('8b5cf6') ||
    c.includes('7c3aed') ||
    c.includes('6366f1') ||
    c.includes('a855f7') ||
    c.includes('ec4899')
  ) {
    return {
      surface:
        'bg-[#F3ECFF] border-[#E0D1FF] hover:border-[#CBB2FF] dark:bg-violet-950/45 dark:border-violet-800/70 dark:hover:border-violet-600/80',
      badge:
        'bg-white/85 text-violet-800 border-violet-200/70 dark:bg-violet-900/60 dark:text-violet-200 dark:border-violet-700/70',
      barTrack: 'bg-violet-950/10 dark:bg-violet-200/15',
    };
  }
  return {
    surface:
      'bg-[#EAF5FF] border-[#CBE4FF] hover:border-[#9ECFFF] dark:bg-sky-950/45 dark:border-sky-800/75 dark:hover:border-sky-600/80',
    badge:
      'bg-white/85 text-[#0B6FB5] border-[#CBE4FF] dark:bg-sky-900/60 dark:text-sky-200 dark:border-sky-700/70',
    barTrack: 'bg-sky-950/10 dark:bg-sky-200/15',
  };
}

/**
 * Interactive Figma Cash Flow Chart (P27 & P43) with hover tooltip & 6M/3M toggle.
 */
export function CashFlowBarChart({
  series,
  totalConfirmedInflowMinor,
  heightClass = 'h-48',
}: {
  series: CashFlowMonthPointDTO[];
  totalConfirmedInflowMinor: number;
  heightClass?: string;
}) {
  const [range, setRange] = React.useState<'6m' | '3m'>('6m');
  const [hoveredIdx, setHoveredIdx] = React.useState<number | null>(null);

  const visibleSeries = React.useMemo(() => {
    if (range === '3m' && series.length > 3) {
      return series.slice(-3);
    }
    return series;
  }, [series, range]);

  const maxMinor = Math.max(
    1,
    ...visibleSeries.map((p) =>
      Math.max(p.confirmedInflowMinor, p.allocatedOutflowMinor),
    ),
  );

  if (totalConfirmedInflowMinor === 0) {
    return (
      <div
        className={`mt-5 flex ${heightClass} flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 dark:border-[#263B59] bg-[#F8FAFC] dark:bg-[#0B1424] p-6 text-center`}
      >
        <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
          No confirmed salary inflows recorded yet
        </p>
        <p className="mt-1 max-w-sm text-xs text-slate-600 dark:text-slate-400">
          Monthly cash flow bars appear automatically as soon as HePaid confirms
          a deposit into your dedicated salary collection account.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-4 text-xs text-slate-600 dark:text-slate-300">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#2DA9F8]" />
            <span>Confirmed Inflow</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#0F172A] dark:bg-slate-200" />
            <span>Allocated Outflow</span>
          </span>
        </div>

        <div className="inline-flex items-center rounded-lg bg-slate-100 dark:bg-[#152338] p-0.5 text-[11px] font-semibold">
          <button
            type="button"
            onClick={() => setRange('6m')}
            className={`rounded-md px-2.5 py-1 transition-colors cursor-pointer ${
              range === '6m'
                ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            6M
          </button>
          <button
            type="button"
            onClick={() => setRange('3m')}
            className={`rounded-md px-2.5 py-1 transition-colors cursor-pointer ${
              range === '3m'
                ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-2xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            3M
          </button>
        </div>
      </div>

      <div
        className={`relative grid gap-3 items-end pt-10 ${heightClass}`}
        style={{
          gridTemplateColumns: `repeat(${Math.max(1, visibleSeries.length)}, minmax(0, 1fr))`,
        }}
      >
        {visibleSeries.map((pt, idx) => {
          const inflowPct =
            pt.confirmedInflowMinor > 0
              ? Math.max(
                  6,
                  Math.round((pt.confirmedInflowMinor / maxMinor) * 100),
                )
              : 0;
          const outPct =
            pt.allocatedOutflowMinor > 0
              ? Math.max(
                  6,
                  Math.round((pt.allocatedOutflowMinor / maxMinor) * 100),
                )
              : 0;
          const isHovered = hoveredIdx === idx;

          return (
            <div
              key={pt.monthKey}
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx(null)}
              onFocus={() => setHoveredIdx(idx)}
              onBlur={() => setHoveredIdx(null)}
              tabIndex={0}
              className="relative flex flex-col items-center h-full justify-end gap-2 outline-none group"
            >
              {isHovered && (
                <div className="pointer-events-none absolute -top-2 left-1/2 -translate-x-1/2 z-20 whitespace-nowrap rounded-xl border border-slate-200 dark:border-[#345078] bg-[#0B1E3D] px-3 py-2 text-[11px] text-white shadow-lg">
                  <p className="font-semibold text-sky-200 mb-0.5">
                    {pt.monthLabel}
                  </p>
                  <p className="font-mono tabular-nums">
                    In: {formatNgnFromMinor(pt.confirmedInflowMinor)}
                  </p>
                  <p className="font-mono tabular-nums text-slate-300">
                    Split: {formatNgnFromMinor(pt.allocatedOutflowMinor)}
                  </p>
                </div>
              )}

              <div className="flex items-end gap-1.5 h-36 w-full justify-center">
                <div
                  className="w-5 sm:w-6 rounded-t-md bg-[#2DA9F8] transition-all duration-200 group-hover:bg-[#1897EB] dark:group-hover:bg-[#55BCFB]"
                  style={{
                    height: inflowPct > 0 ? `${inflowPct}%` : '4px',
                  }}
                />
                <div
                  className="w-5 sm:w-6 rounded-t-md bg-[#0F172A] dark:bg-slate-200 transition-all duration-200 group-hover:bg-slate-700 dark:group-hover:bg-white"
                  style={{
                    height: outPct > 0 ? `${outPct}%` : '4px',
                  }}
                />
              </div>
              <span className="text-xs font-medium text-slate-600 dark:text-slate-400 group-hover:text-slate-900 dark:group-hover:text-slate-100">
                {pt.monthLabel}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Figma P27 / P43 Circular SVG Donut for Estimated Salary Partition
 * with centered "Salary Remaining" readout and "Edit rule >" CTA.
 */
export function SalaryPartitionDonut({
  slices,
  isEstimate,
  overcommitted,
  overcommitmentMinor,
  onEditRules,
}: {
  slices: SalaryPartitionSliceDTO[];
  isEstimate: boolean;
  overcommitted?: boolean;
  overcommitmentMinor?: number;
  onEditRules?: () => void;
}) {
  if (!isEstimate || slices.length === 0) {
    return (
      <div className="mt-5 rounded-xl border border-dashed border-slate-200 dark:border-[#263B59] bg-[#F8FAFC] dark:bg-[#0B1424] p-6 text-center">
        <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
          No estimated salary baseline configured
        </p>
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
          Set your expected monthly salary or add split rules to preview how
          each salary inflow will partition automatically.
        </p>
        {onEditRules && (
          <button
            type="button"
            onClick={onEditRules}
            className="mt-4 inline-flex items-center gap-1 text-xs font-semibold text-[#0F84D4] hover:text-[#0B6FB5] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
          >
            <span>Configure Split Rules</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  const remainderSlice = slices.find(
    (s) =>
      s.category.toLowerCase().includes('remain') ||
      s.category.toLowerCase().includes('unalloc') ||
      s.label.toLowerCase().includes('remain') ||
      s.label.toLowerCase().includes('spendable'),
  );
  const totalMinor = slices.reduce((acc, s) => acc + s.amountMinor, 0);
  const centerMinor = remainderSlice ? remainderSlice.amountMinor : totalMinor;
  const centerLabel = remainderSlice ? 'Salary Remaining' : 'Estimated Baseline';

  const radius = 56;
  const circumference = 2 * Math.PI * radius;
  let accumulatedPct = 0;

  return (
    <div className="mt-5 space-y-5">
      {overcommitted && overcommitmentMinor && overcommitmentMinor > 0 && (
        <p className="rounded-xl border border-amber-200 dark:border-amber-800/80 bg-amber-50 dark:bg-amber-950/55 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-100">
          Active rules exceed expected salary by{' '}
          <span className="font-mono font-semibold">
            {formatNgnFromMinor(overcommitmentMinor)}
          </span>
          . Lower-priority rules stop on shortfall.
        </p>
      )}

      {/* Circular Donut Ring */}
      <div className="relative mx-auto flex h-40 w-40 items-center justify-center">
        <svg
          className="h-40 w-40 -rotate-90"
          viewBox="0 0 144 144"
          role="img"
          aria-label="Estimated salary partition breakdown"
        >
          <circle
            cx="72"
            cy="72"
            r={radius}
            fill="none"
            className="stroke-[#EEF3F8] dark:stroke-[#1E304A]"
            strokeWidth="16"
          />
          {slices.map((slice) => {
            const pct = Math.max(0, Math.min(100, slice.percentage));
            const segmentLen = (pct / 100) * circumference;
            const dashOffset = -(accumulatedPct / 100) * circumference;
            accumulatedPct += pct;
            if (pct <= 0) return null;
            return (
              <circle
                key={slice.category}
                cx="72"
                cy="72"
                r={radius}
                fill="none"
                stroke={slice.color}
                strokeWidth="16"
                strokeDasharray={`${segmentLen} ${circumference}`}
                strokeDashoffset={dashOffset}
              />
            );
          })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-4">
          <span className="text-[10px] font-medium text-slate-600 dark:text-slate-400 leading-tight">
            {centerLabel}
          </span>
          <span className="mt-0.5 font-display text-sm font-bold text-slate-900 dark:text-slate-100 tabular-nums leading-tight">
            {formatNgnFromMinor(centerMinor)}
          </span>
        </div>
      </div>

      {/* Legend Rows */}
      <div className="space-y-2.5">
        {slices.map((slice) => (
          <div
            key={slice.category}
            className="flex items-center justify-between text-xs gap-2"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span
                className="h-2.5 w-2.5 rounded-full shrink-0"
                style={{ backgroundColor: slice.color }}
              />
              <span className="font-medium text-slate-700 dark:text-slate-300 truncate">
                {slice.label}
              </span>
            </div>
            <div className="text-right font-mono tabular-nums shrink-0">
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                {formatNgnFromMinor(slice.amountMinor)}
              </span>
              <span className="ml-1.5 text-slate-500 dark:text-slate-400">
                ({slice.percentage}%)
              </span>
            </div>
          </div>
        ))}
      </div>

      {onEditRules && (
        <div className="pt-1 flex justify-end">
          <button
            type="button"
            onClick={onEditRules}
            className="inline-flex items-center gap-1 text-xs font-semibold text-[#0F84D4] hover:text-[#0B6FB5] dark:text-[#55BCFB] dark:hover:text-[#7DD3FC] cursor-pointer"
          >
            <span>Edit rule</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
