import { describe, expect, it } from 'vitest';
import { HePaidSalaryCollectionProvider } from '../src/modules/salary-accounts/providers/hepaid.provider.ts';

const hasLiveHePaidSandboxConfig = Boolean(
  process.env['HEPAID_API_KEY']?.trim() &&
    process.env['HEPAID_BASE_URL']?.trim(),
);

describe.skipIf(!hasLiveHePaidSandboxConfig)(
  'Live HePaid Sandbox Smoke Tests (Requires HEPAID_BASE_URL + HEPAID_API_KEY)',
  { timeout: 25_000 },
  () => {
    it('authenticates against GET /v1/product in Test mode with a Secret key', async () => {
      const provider = new HePaidSalaryCollectionProvider();
      const product = await provider.verifyProductAuth();

      expect(product.productId).toBeTruthy();
      expect(product.organizationId).toBeTruthy();
      expect(product.keyKind).toBe('Secret');
    });

    it('lists virtual accounts via GET /v1/virtual-accounts', async () => {
      const provider = new HePaidSalaryCollectionProvider();
      const accounts = await provider.listCollectionAccounts({
        page: 1,
        pageSize: 5,
      });

      expect(Array.isArray(accounts)).toBe(true);
    });

    it('fetches paginated virtual account transactions via GET /v1/virtual-accounts/{reference}/transactions when an existing account is present', async () => {
      const provider = new HePaidSalaryCollectionProvider();
      const accounts = await provider.listCollectionAccounts({
        page: 1,
        pageSize: 1,
      });

      if (accounts.length === 0) {
        // Read-only test: never creates a new HePaid virtual account
        expect(accounts).toEqual([]);
        return;
      }

      const page = await provider.listVirtualAccountTransactionsPage(
        accounts[0].providerReference,
        { page: 1, pageSize: 10 },
      );

      expect(Array.isArray(page.items)).toBe(true);
      expect(page.page).toBe(1);
      expect(typeof page.hasNextPage).toBe('boolean');
    });
  },
);
