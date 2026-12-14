export function formatNgnFromMinor(
  minor: number,
  options: { showSign?: boolean; direction?: 'credit' | 'debit' } = {},
): string {
  const naira = minor / 100;
  const formatted = new Intl.NumberFormat('en-NG', {
    style: 'currency',
    currency: 'NGN',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(naira));

  if (options.showSign && options.direction) {
    return options.direction === 'credit' ? `+${formatted}` : `-${formatted}`;
  }
  return minor < 0 ? `-${formatted}` : formatted;
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-NG', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function getGreetingByHour(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good Morning';
  if (hour < 17) return 'Good Afternoon';
  return 'Good Evening';
}

export function maskAccountForDisplay(accountNumber: string | null): string {
  if (!accountNumber) return 'Not provisioned';
  if (accountNumber.length <= 4) return accountNumber;
  return `******${accountNumber.slice(-4)}`;
}

export const NIGERIAN_BANKS = [
  { name: 'Access Bank', code: '044' },
  { name: 'Citibank Nigeria', code: '023' },
  { name: 'Ecobank Nigeria', code: '050' },
  { name: 'Fidelity Bank', code: '070' },
  { name: 'First Bank of Nigeria', code: '011' },
  { name: 'First City Monument Bank (FCMB)', code: '214' },
  { name: 'Globus Bank', code: '00103' },
  { name: 'Guaranty Trust Bank (GTBank)', code: '058' },
  { name: 'Keystone Bank', code: '082' },
  { name: 'Kuda Bank', code: '50211' },
  { name: 'Moniepoint MFB', code: '50515' },
  { name: 'OPay Digital Services', code: '999992' },
  { name: 'PalmPay', code: '999991' },
  { name: 'Polaris Bank', code: '076' },
  { name: 'Providus Bank', code: '101' },
  { name: 'Stanbic IBTC Bank', code: '221' },
  { name: 'Standard Chartered Bank', code: '068' },
  { name: 'Sterling Bank', code: '232' },
  { name: 'Union Bank of Nigeria', code: '032' },
  { name: 'United Bank for Africa (UBA)', code: '033' },
  { name: 'Wema Bank', code: '035' },
  { name: 'Zenith Bank', code: '057' },
] as const;

export const WALLET_CATEGORIES = [
  'Savings',
  'Rent & Housing',
  'Emergency Fund',
  'Travel',
  'Education',
  'Investments',
  'Bills & Utilities',
  'Family Support',
] as const;

export const WALLET_ACCENT_COLORS = [
  '#2563EB',
  '#0D9488',
  '#7C3AED',
  '#EA580C',
  '#DB2777',
  '#0284C7',
] as const;

export const BENEFICIARY_CATEGORIES = [
  'Family',
  'Landlord / Rent',
  'Utilities & Bills',
  'Education',
  'Savings / Cooperative',
  'Business / Vendor',
  'Other',
] as const;
