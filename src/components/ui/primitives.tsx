import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { AlertCircle, CheckCircle2, Info, Loader2 } from 'lucide-react';
import { cn } from '../../shared/utilities/cn.ts';

// ============================================================================
// Button (Figma #2DA9F8 Brand Accent + Crisp Secondary/Outline Variants)
// ============================================================================

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 rounded-xl text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2DA9F8] focus-visible:ring-offset-2 dark:focus-visible:ring-offset-[#0F1A2B] disabled:pointer-events-none disabled:opacity-50 cursor-pointer',
  {
    variants: {
      variant: {
        primary:
          'bg-[#0F84D4] text-white hover:bg-[#0B6FB5] active:bg-[#085B96] dark:bg-[#38BDF8] dark:text-[#030F1D] dark:font-semibold dark:hover:bg-[#55BCFB] dark:active:bg-[#2DA9F8]',
        secondary:
          'bg-[#EDF6FF] text-[#0B6FB5] hover:bg-[#DCEEFF] border border-[#CBE4FF] dark:bg-[#132944] dark:text-[#7DD3FC] dark:border-[#1E446E] dark:hover:bg-[#193557]',
        outline:
          'bg-white text-slate-800 border border-slate-200 hover:bg-slate-50 hover:border-slate-300 dark:bg-[#122036] dark:text-slate-100 dark:border-[#263B59] dark:hover:bg-[#192B47] dark:hover:border-[#345078]',
        ghost:
          'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-[#152338] dark:hover:text-white',
        destructive:
          'bg-red-600 text-white hover:bg-red-700 active:bg-red-800 dark:bg-red-600 dark:text-white dark:hover:bg-red-500',
      },
      size: {
        sm: 'h-9 px-3.5 text-xs',
        md: 'h-11 px-5 text-sm',
        lg: 'h-12 px-6 text-sm',
      },
    },
    defaultVariants: {
      variant: 'primary',
      size: 'md',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  isLoading?: boolean;
  loadingLabel?: string;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant,
      size,
      isLoading = false,
      loadingLabel,
      disabled,
      children,
      ...props
    },
    ref,
  ) => (
    <button
      ref={ref}
      disabled={disabled || isLoading}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    >
      {isLoading ? (
        <>
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>{loadingLabel ?? 'Please wait...'}</span>
        </>
      ) : (
        children
      )}
    </button>
  ),
);
Button.displayName = 'Button';

// ============================================================================
// Label
// ============================================================================

export const Label = React.forwardRef<
  HTMLLabelElement,
  React.LabelHTMLAttributes<HTMLLabelElement>
>(({ className, ...props }, ref) => (
  <label
    ref={ref}
    className={cn(
      'block text-xs font-semibold text-slate-700 dark:text-slate-200 leading-5',
      className,
    )}
    {...props}
  />
));
Label.displayName = 'Label';

// ============================================================================
// Input
// ============================================================================

export interface InputProps
  extends React.InputHTMLAttributes<HTMLInputElement> {
  hasError?: boolean;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, hasError, ...props }, ref) => (
    <input
      ref={ref}
      aria-invalid={hasError ? 'true' : undefined}
      className={cn(
        'flex h-11 w-full rounded-xl border bg-white dark:bg-[#0B1424] px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2DA9F8] focus-visible:border-[#2DA9F8] disabled:cursor-not-allowed disabled:bg-slate-50 dark:disabled:bg-[#101C30] disabled:text-slate-500 dark:disabled:text-slate-400',
        hasError
          ? 'border-red-500 dark:border-red-500/80 focus-visible:ring-red-500 focus-visible:border-red-500'
          : 'border-slate-200 dark:border-[#263B59] hover:border-slate-300 dark:hover:border-[#37537A]',
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = 'Input';

// ============================================================================
// Select
// ============================================================================

export interface SelectProps
  extends React.SelectHTMLAttributes<HTMLSelectElement> {
  hasError?: boolean;
}

export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(
  ({ className, hasError, children, ...props }, ref) => (
    <select
      ref={ref}
      aria-invalid={hasError ? 'true' : undefined}
      className={cn(
        'flex h-11 w-full rounded-xl border bg-white dark:bg-[#0B1424] px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2DA9F8] focus-visible:border-[#2DA9F8] disabled:cursor-not-allowed disabled:bg-slate-50 dark:disabled:bg-[#101C30] disabled:text-slate-500 dark:disabled:text-slate-400',
        hasError
          ? 'border-red-500 dark:border-red-500/80 focus-visible:ring-red-500'
          : 'border-slate-200 dark:border-[#263B59] hover:border-slate-300 dark:hover:border-[#37537A]',
        className,
      )}
      {...props}
    >
      {children}
    </select>
  ),
);
Select.displayName = 'Select';

// ============================================================================
// FieldError
// ============================================================================

export function FieldError({
  id,
  messages,
}: {
  id?: string;
  messages?: string[];
}) {
  if (!messages || messages.length === 0) return null;
  return (
    <p
      id={id}
      role="alert"
      className="mt-1.5 text-xs font-medium text-red-600 dark:text-red-400"
    >
      {messages[0]}
    </p>
  );
}

// ============================================================================
// Surface Card (Single-elevation, hairline border)
// ============================================================================

export function Surface({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        'rounded-2xl border border-[#E5ECF3] dark:border-[#22344D] bg-white dark:bg-[#0F1A2B]',
        className,
      )}
    >
      {children}
    </div>
  );
}

// ============================================================================
// IceCard (Figma Ice-Blue Gradient KPI & Highlight Card)
// ============================================================================

export function IceCard({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn('paysplit-ice-card rounded-2xl p-5', className)}>
      {children}
    </div>
  );
}

// ============================================================================
// ModalWaveHeader (Figma P18-P23, P34, P37, P41, P50 Soft Wave Top Bar)
// ============================================================================

export function ModalWaveHeader({
  title,
  subtitle,
  onClose,
}: {
  title: string;
  subtitle?: string;
  onClose?: () => void;
}) {
  return (
    <div className="paysplit-wave-header relative overflow-hidden rounded-t-2xl border-b border-[#E5ECF3] dark:border-[#22344D] px-6 pt-6 pb-5">
      <svg
        className="pointer-events-none absolute inset-x-0 bottom-0 h-14 w-full opacity-55"
        viewBox="0 0 600 80"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <path
          d="M0 44 C 130 14, 240 68, 390 36 C 485 16, 545 48, 600 28 L 600 80 L 0 80 Z"
          className="fill-[#DCEEFF]/45 dark:fill-[#2DA9F8]/15"
        />
      </svg>
      <div className="relative flex items-start justify-between gap-4">
        <div>
          <h2 className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100">
            {title}
          </h2>
          {subtitle && (
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {subtitle}
            </p>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-slate-200/80 dark:border-[#263B59] bg-white/90 dark:bg-[#152338] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1E3250] hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
          >
            <span className="text-base leading-none" aria-hidden="true">
              &times;
            </span>
          </button>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// PaginationBar (Figma Dark Circular Active Page Number)
// ============================================================================

export function PaginationBar({
  currentPage,
  totalPages,
  totalItems,
  pageSize,
  onPageChange,
}: {
  currentPage: number;
  totalPages: number;
  totalItems: number;
  pageSize: number;
  onPageChange: (page: number) => void;
}) {
  if (totalItems === 0) return null;
  const start = (currentPage - 1) * pageSize + 1;
  const end = Math.min(currentPage * pageSize, totalItems);

  const pages: number[] = [];
  for (let i = 1; i <= totalPages; i += 1) {
    if (
      i === 1 ||
      i === totalPages ||
      (i >= currentPage - 1 && i <= currentPage + 1)
    ) {
      pages.push(i);
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 dark:border-[#22344D] px-5 py-3.5 text-xs text-slate-600 dark:text-slate-400">
      <p className="tabular-nums">
        Showing{' '}
        <span className="font-semibold text-slate-800 dark:text-slate-200">
          {start}
        </span>
        –
        <span className="font-semibold text-slate-800 dark:text-slate-200">
          {end}
        </span>{' '}
        of{' '}
        <span className="font-semibold text-slate-800 dark:text-slate-200">
          {totalItems}
        </span>
      </p>
      {totalPages > 1 && (
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => onPageChange(currentPage - 1)}
            className="h-8 rounded-lg border border-slate-200 dark:border-[#263B59] px-2.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#152338] disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
          >
            Prev
          </button>
          {pages.map((p, idx) => {
            const prev = pages[idx - 1];
            return (
              <React.Fragment key={p}>
                {prev !== undefined && p - prev > 1 && (
                  <span className="px-1 text-slate-400 dark:text-slate-500">
                    ...
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => onPageChange(p)}
                  aria-current={p === currentPage ? 'page' : undefined}
                  className={cn(
                    'flex h-8 w-8 items-center justify-center rounded-full text-xs font-semibold tabular-nums transition-colors cursor-pointer',
                    p === currentPage
                      ? 'bg-slate-900 text-white dark:bg-[#38BDF8] dark:text-[#030F1D]'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#152338]',
                  )}
                >
                  {p}
                </button>
              </React.Fragment>
            );
          })}
          <button
            type="button"
            disabled={currentPage >= totalPages}
            onClick={() => onPageChange(currentPage + 1)}
            className="h-8 rounded-lg border border-slate-200 dark:border-[#263B59] px-2.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#152338] disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
          >
            Next
          </button>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// Alert Banner (Semantic color + icon + clear text, no thick left border)
// ============================================================================

export function AlertBanner({
  tone = 'info',
  title,
  children,
  className,
}: {
  tone?: 'info' | 'success' | 'warning' | 'error';
  title?: string;
  children: React.ReactNode;
  className?: string;
}) {
  const styles = {
    info: 'bg-[#EDF6FF] border-[#C5E2FF] text-slate-900 dark:bg-[#0F243E] dark:border-[#1E446E] dark:text-sky-100',
    success:
      'bg-emerald-50/85 border-emerald-200 text-emerald-950 dark:bg-emerald-950/55 dark:border-emerald-800/80 dark:text-emerald-100',
    warning:
      'bg-amber-50/90 border-amber-200 text-amber-950 dark:bg-amber-950/55 dark:border-amber-800/80 dark:text-amber-100',
    error:
      'bg-red-50/90 border-red-200 text-red-950 dark:bg-red-950/55 dark:border-red-800/80 dark:text-red-100',
  }[tone];

  const Icon =
    tone === 'success'
      ? CheckCircle2
      : tone === 'error' || tone === 'warning'
        ? AlertCircle
        : Info;

  const iconColor = {
    info: 'text-[#0F84D4] dark:text-sky-400',
    success: 'text-emerald-600 dark:text-emerald-400',
    warning: 'text-amber-600 dark:text-amber-400',
    error: 'text-red-600 dark:text-red-400',
  }[tone];

  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn(
        'flex items-start gap-3 rounded-xl border px-4 py-3 text-sm leading-relaxed',
        styles,
        className,
      )}
    >
      <Icon
        className={cn('mt-0.5 h-4 w-4 shrink-0', iconColor)}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        {title && <p className="font-semibold mb-0.5">{title}</p>}
        <div>{children}</div>
      </div>
    </div>
  );
}

// ============================================================================
// Skeleton
// ============================================================================

export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'animate-pulse rounded-lg bg-slate-200/75 dark:bg-slate-800/80',
        className,
      )}
    />
  );
}
