import type { ExternalPayoutProvider } from './payout-provider.interface.ts';
import { HePaidPayoutProvider } from './providers/hepaid-payout.provider.ts';

let customProviderOverride: ExternalPayoutProvider | null = null;
const defaultProvider = new HePaidPayoutProvider();

export function getExternalPayoutProvider(): ExternalPayoutProvider {
  return customProviderOverride ?? defaultProvider;
}

export function setExternalPayoutProviderForTests(
  provider: ExternalPayoutProvider,
): void {
  customProviderOverride = provider;
}

export function resetExternalPayoutProviderForTests(): void {
  customProviderOverride = null;
}
