import * as React from 'react';
import { Moon, Sun } from 'lucide-react';
import { cn } from '../shared/utilities/cn.ts';

export type ThemeMode = 'light' | 'dark';

const STORAGE_KEY = 'paysplit-theme';

interface ThemeContextValue {
  theme: ThemeMode;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
}

const ThemeContext = React.createContext<ThemeContextValue | null>(null);

function resolveInitialTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'light';
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === 'dark' || stored === 'light') {
      return stored;
    }
    if (document.documentElement.classList.contains('dark')) {
      return 'dark';
    }
    if (
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
    ) {
      return 'dark';
    }
  } catch {
    // Storage unavailable in restricted browser contexts
  }
  return 'light';
}

function applyThemeToDocument(theme: ThemeMode) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.style.colorScheme = theme;
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = React.useState<ThemeMode>(resolveInitialTheme);

  React.useEffect(() => {
    applyThemeToDocument(theme);
    try {
      window.localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      // Ignore storage errors
    }
  }, [theme]);

  const setTheme = React.useCallback((next: ThemeMode) => {
    setThemeState(next);
  }, []);

  const toggleTheme = React.useCallback(() => {
    setThemeState((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const value = React.useMemo(
    () => ({ theme, setTheme, toggleTheme }),
    [theme, setTheme, toggleTheme],
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = React.useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used inside ThemeProvider');
  }
  return ctx;
}

export function ThemeToggleButton({
  variant = 'default',
  showLabel = false,
  className,
}: {
  variant?: 'default' | 'on-dark';
  showLabel?: boolean;
  className?: string;
}) {
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === 'dark';
  const nextLabel = isDark ? 'Switch to light mode' : 'Switch to dark mode';

  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={nextLabel}
      aria-pressed={isDark}
      title={nextLabel}
      className={cn(
        'inline-flex items-center justify-center gap-2 rounded-full border text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2DA9F8] focus-visible:ring-offset-2 cursor-pointer whitespace-nowrap shrink-0',
        showLabel ? 'h-9 px-3.5' : 'h-9 w-9',
        variant === 'on-dark'
          ? 'border-white/20 bg-white/10 text-slate-100 hover:bg-white/20 hover:text-white focus-visible:ring-offset-[#071626]'
          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900 dark:border-slate-700/80 dark:bg-[#132238] dark:text-slate-200 dark:hover:bg-[#1B2E4B] dark:hover:text-white dark:focus-visible:ring-offset-[#0F1A2B]',
        className,
      )}
    >
      {isDark ? (
        <Sun className="h-4 w-4 text-amber-300" aria-hidden="true" />
      ) : (
        <Moon
          className={cn(
            'h-4 w-4',
            variant === 'on-dark' ? 'text-sky-200' : 'text-slate-600',
          )}
          aria-hidden="true"
        />
      )}
      {showLabel && <span>{isDark ? 'Light' : 'Dark'}</span>}
    </button>
  );
}
