import { HePaidSalaryCollectionProvider } from './providers/hepaid.provider.ts';
import type { SalaryCollectionProvider } from './salary-provider.interface.ts';

let activeSalaryProvider: SalaryCollectionProvider =
  new HePaidSalaryCollectionProvider();

export function getSalaryCollectionProvider(): SalaryCollectionProvider {
  return activeSalaryProvider;
}

/**
 * Allows automated tests to inject a deterministic SalaryCollectionProvider
 * without altering production fail-closed behavior.
 */
export function setSalaryCollectionProvider(
  provider: SalaryCollectionProvider,
): void {
  activeSalaryProvider = provider;
}

export function resetSalaryCollectionProvider(): void {
  activeSalaryProvider = new HePaidSalaryCollectionProvider();
}
