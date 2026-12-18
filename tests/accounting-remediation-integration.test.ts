import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import {
  withActorDbContext,
  withSystemAuthDbContext,
} from '../src/db/index.ts';
import {
  allocationExecutions,
  kycVerifications,
  ledgerAccounts,
  ledgerJournals,
  ledgerTransactions,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  userRoles,
} from '../src/db/schema.ts';
import { executeSalaryAllocationForCustomer } from '../src/modules/allocations/allocation.service.ts';
import {
  computeAccountScopedBalances,
  computeSystemAccountBalanceInTx,
  ensureSystemLedgerAccount,
} from '../src/modules/finance/ledger.service.ts';
import {
  computeHePaidWebhookSignature,
  HePaidSalaryCollectionProvider,
} from '../src/modules/salary-accounts/providers/hepaid.provider.ts';
import { recordConfirmedSalaryCredit } from '../src/modules/salary-accounts/payment-recording.service.ts';
import { reconcileSalaryAccountForCustomer } from '../src/modules/salary-accounts/reconciliation.service.ts';
import {
  resetSalaryCollectionProvider,
  setSalaryCollectionProvider,
} from '../src/modules/salary-accounts/salary-provider.registry.ts';
import { createIsolatedMigratedPgliteDb } from './helpers/pglite-test-db.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const WEBHOOK_SECRET = `whsec_acct_rem_${runSuffix}`;

afterEach(() => {
  resetSalaryCollectionProvider();
});

async function registerEligibleCustomer(
  prefix: string,
  opts?: {
    role?: 'customer' | 'admin';
    providerMode?: 'Test' | 'Live';
    providerProductId?: string | null;
  },
) {
  const email = `${prefix}_${runSuffix}@acct-rem.paysplit.test`;
  const password = 'AcctRemPassword!2026';

  const reg = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName: 'Chidinma',
      lastName: 'Eze',
      email,
      password,
      confirmPassword: password,
    });
  expect(reg.status).toBe(201);

  const profileId = reg.body.data.profile.id as string;
  const sessionToken = reg.body.sessionToken as string;

  const verifyToken = new URL(
    reg.body.previewVerificationPath,
    'http://localhost:3000',
  ).searchParams.get('token')!;
  const vRes = await request(app)
    .post('/api/v1/auth/verify-email')
    .set('X-Requested-With', 'PaySplitClient')
    .send({ token: verifyToken });
  expect(vRes.status).toBe(200);

  const providerMode = opts?.providerMode ?? 'Test';
  const providerProductId =
    opts?.providerProductId !== undefined
      ? opts.providerProductId
      : 'prod_hepaid_test_01';

  const salaryAccount = await withSystemAuthDbContext(async (tx) => {
    if (opts?.role === 'admin') {
      await tx
        .update(userRoles)
        .set({ role: 'admin' })
        .where(eq(userRoles.profileId, profileId));
    }

    await tx
      .update(profiles)
      .set({
        countryCode: '+234',
        phoneNumber: '8091112233',
        accountStatus: 'active',
      })
      .where(eq(profiles.id, profileId));

    await tx
      .update(onboardingProgress)
      .set({
        profileBasicsCompleted: true,
        currentStep: 'completed',
        completedAt: new Date(),
      })
      .where(eq(onboardingProgress.profileId, profileId));

    await tx
      .insert(kycVerifications)
      .values({
        profileId,
        status: 'approved',
        overallStatus: 'APPROVED',
        identityType: 'BVN',
        identityStatus: 'APPROVED',
        identityMaskedValue: '*******4321',
        livenessStatus: 'APPROVED',
        faceMatchStatus: 'APPROVED',
        identityVerifiedAt: new Date(),
        livenessVerifiedAt: new Date(),
        faceMatchVerifiedAt: new Date(),
        reviewedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: kycVerifications.profileId,
        set: {
          status: 'approved',
          overallStatus: 'APPROVED',
          identityStatus: 'APPROVED',
          livenessStatus: 'APPROVED',
          faceMatchStatus: 'APPROVED',
          reviewedAt: new Date(),
        },
      });

    const [acct] = await tx
      .insert(salaryCollectionAccounts)
      .values({
        profileId,
        providerName: 'hepaid',
        providerReference: `va-ref-${prefix}-${runSuffix}`,
        providerAccountId: `hp_va_${prefix}_${runSuffix}`,
        providerCustomerId: `hp_cust_${prefix}_${runSuffix}`,
        providerProductId,
        providerMode,
        bankName: 'Wema Bank',
        bankCode: '035',
        accountNumber: `92${Math.floor(10000000 + Math.random() * 89999999)}`,
        accountName: 'Chidinma Eze',
        currency: 'NGN',
        status: 'active',
        provisionedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: salaryCollectionAccounts.profileId,
        set: {
          providerName: 'hepaid',
          providerReference: `va-ref-${prefix}-${runSuffix}`,
          providerAccountId: `hp_va_${prefix}_${runSuffix}`,
          providerProductId,
          providerMode,
          status: 'active',
          bankName: 'Wema Bank',
          accountName: 'Chidinma Eze',
          provisionedAt: new Date(),
        },
      })
      .returning();

    return acct;
  });

  return { profileId, sessionToken, email, salaryAccount };
}

function signWebhookPayload(payload: Record<string, unknown>) {
  const raw = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  return {
    raw,
    headers: {
      'HePaid-Signature': computeHePaidWebhookSignature(raw, WEBHOOK_SECRET, ts),
      'HePaid-Event-Id': String(payload['id']),
      'HePaid-Event-Type': String(payload['type']),
    },
  };
}

async function assertEveryJournalInDatabaseIsBalanced() {
  const { journals, legs } = await withSystemAuthDbContext(async (tx) => {
    const jRows = await tx.select().from(ledgerJournals);
    const lRows = await tx.select().from(ledgerTransactions);
    return { journals: jRows, legs: lRows };
  });

  expect(journals.length).toBeGreaterThan(0);

  const legsByJournal = new Map<string, typeof legs>();
  for (const leg of legs) {
    const arr = legsByJournal.get(leg.journalGroupId) ?? [];
    arr.push(leg);
    legsByJournal.set(leg.journalGroupId, arr);
  }

  for (const j of journals) {
    const jLegs = legsByJournal.get(j.id) ?? [];
    expect(jLegs.length).toBeGreaterThanOrEqual(2);

    let debits = 0;
    let credits = 0;
    for (const leg of jLegs) {
      expect(leg.currency).toBe(j.currency);
      expect(leg.status).toBe(j.status);
      if (leg.direction === 'debit') debits += Number(leg.amountMinor);
      else credits += Number(leg.amountMinor);
    }
    expect(debits).toBeGreaterThan(0);
    expect(debits).toBe(credits);
  }
}

describe('Accounting Remediation — Unified Dual-Scope Double-Entry Ledger Integrity', () => {
  it('1-3, 6-7: posts balanced 2-leg salary inflow, balanced wallet/beneficiary allocations, reconciles holdings to clearing asset, and hides system accounts/legs from customers across RLS & APIs', async () => {
    const cust = await registerEligibleCustomer('full_flow', {
      providerMode: 'Test',
      providerProductId: 'prod_hepaid_test_01',
    });
    const admin = await registerEligibleCustomer('admin_viewer', {
      role: 'admin',
      providerMode: 'Test',
      providerProductId: 'prod_hepaid_test_01',
    });

    // Record confirmed salary inflow: gross ₦1,000,000 (100_000_000), fee ₦500 (50_000), net ₦999,500 (99_950_000)
    const txRef = `HP-SAL-FULL-${runSuffix}`;
    const recorded = await recordConfirmedSalaryCredit(cust.salaryAccount, {
      sourceChannel: 'polling',
      providerName: 'hepaid',
      providerEventId: `evt_${txRef}`,
      providerTransactionId: `txid_${txRef}`,
      providerTransactionRef: txRef,
      providerMode: 'Test',
      providerProductId: 'prod_hepaid_test_01',
      grossAmountMinor: 100_000_000,
      providerFeeMinor: 50_000,
      netAmountMinor: 99_950_000,
      feeBearer: 'Organization',
      currency: 'NGN',
      payerName: 'PaySplit Payroll Corp',
      payerAccountMasked: '******7890',
      payerBankName: 'GTBank',
      senderBankCode: '058',
      senderSessionId: `sess_${txRef}`,
      narration: 'December Salary',
      confirmedAt: new Date(),
    });
    expect(recorded.outcome).toBe('recorded');
    if (recorded.outcome !== 'recorded') throw new Error('expected recorded');

    // Requirement 1: Inspect the exact persisted salary inflow journal (1 header + 2 balanced legs)
    const inflowJournalData = await withSystemAuthDbContext(async (tx) => {
      const [journal] = await tx
        .select()
        .from(ledgerJournals)
        .where(eq(ledgerJournals.inflowId, recorded.inflowId));
      const legs = await tx
        .select()
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.journalGroupId, journal.id));
      const [clearingAcct] = await tx
        .select()
        .from(ledgerAccounts)
        .where(eq(ledgerAccounts.id, legs.find((l) => l.ownerScope === 'system')!.ledgerAccountId!));
      return { journal, legs, clearingAcct };
    });

    expect(inflowJournalData.journal.journalType).toBe('salary_inflow');
    expect(inflowJournalData.journal.currency).toBe('NGN');
    expect(inflowJournalData.journal.status).toBe('confirmed');
    expect(inflowJournalData.legs).toHaveLength(2);

    const sysLeg = inflowJournalData.legs.find((l) => l.ownerScope === 'system')!;
    const custLeg = inflowJournalData.legs.find((l) => l.ownerScope === 'customer')!;

    expect(sysLeg.direction).toBe('debit');
    expect(sysLeg.profileId).toBeNull();
    expect(sysLeg.ledgerAccountId).toBe(inflowJournalData.clearingAcct.id);
    expect(sysLeg.relatedProfileId).toBe(cust.profileId);
    expect(sysLeg.destinationType).toBe('provider_collection_clearing');
    expect(sysLeg.destinationId).toBe(inflowJournalData.clearingAcct.id);
    expect(sysLeg.amountMinor).toBe(99_950_000);
    expect(sysLeg.reference).toBe(`INF-CLR-${txRef}`);

    expect(custLeg.direction).toBe('credit');
    expect(custLeg.profileId).toBe(cust.profileId);
    expect(custLeg.ledgerAccountId).toBeNull();
    expect(custLeg.destinationType).toBe('salary_account');
    expect(custLeg.destinationId).toBe(cust.salaryAccount.id);
    expect(custLeg.amountMinor).toBe(99_950_000);
    expect(custLeg.reference).toBe(`INF-${txRef}`);

    expect(inflowJournalData.clearingAcct.code).toBe(
      'ASSET:PROVIDER_COLLECTION_CLEARING:HEPAID:prod_hepaid_test_01:TEST:NGN',
    );
    expect(inflowJournalData.clearingAcct.accountClass).toBe('asset');
    expect(inflowJournalData.clearingAcct.normalBalance).toBe('debit');

    // Emit concrete journal structure for Section J.3 report verification (non-secret test fixture)
    console.info(
      '[SAMPLE_SALARY_INFLOW_JOURNAL]',
      JSON.stringify({
        journalId: inflowJournalData.journal.id,
        journalType: inflowJournalData.journal.journalType,
        currency: inflowJournalData.journal.currency,
        status: inflowJournalData.journal.status,
        clearingAccountCode: inflowJournalData.clearingAcct.code,
        legs: inflowJournalData.legs.map((l) => ({
          reference: l.reference,
          ownerScope: l.ownerScope,
          direction: l.direction,
          destinationType: l.destinationType,
          profileIdPresent: l.profileId !== null,
          ledgerAccountIdPresent: l.ledgerAccountId !== null,
          relatedProfileIdPresent: l.relatedProfileId !== null,
          amountMinor: l.amountMinor,
          currency: l.currency,
          status: l.status,
        })),
      }),
    );

    // Requirements 2 & 3: Create wallet + beneficiary rules and execute Batch 3B allocation
    const wRes = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({ name: 'Rent Vault', category: 'Rent & Housing', accentColor: '#2563EB' });
    expect(wRes.status).toBe(201);
    const walletId = wRes.body.data.id as string;

    const bRes = await request(app)
      .post('/api/v1/beneficiaries')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        bankName: 'Access Bank',
        accountNumber: '0011223344',
        accountName: 'Ngozi Eze',
        category: 'Family',
      });
    expect(bRes.status).toBe(201);
    const benId = bRes.body.data.id as string;

    await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        name: 'Rent Fixed',
        priority: 1,
        destinationType: 'wallet',
        walletId,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 300_000,
        status: 'active',
        confirmActivation: true,
      });

    await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        name: 'Family Fixed',
        priority: 2,
        destinationType: 'beneficiary',
        beneficiaryId: benId,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 200_000,
        status: 'active',
        confirmActivation: true,
      });

    const execRes = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({ inflowId: recorded.inflowId });
    expect(execRes.status).toBe(201);
    expect(execRes.body.data.status).toBe('completed');
    expect(execRes.body.data.summary.totalAllocatedToWalletsMinor).toBe(30_000_000);
    expect(execRes.body.data.summary.totalReservedForBeneficiariesMinor).toBe(20_000_000);
    expect(execRes.body.data.spendableRemainderMinor).toBe(49_950_000);

    // Every journal in the database (salary_inflow + salary_allocation) balances strictly
    await assertEveryJournalInDatabaseIsBalanced();

    // Accounting equation: Provider Clearing Asset === Customer Liabilities (spendable + wallets + beneficiary_reserve)
    const custBalances = await computeAccountScopedBalances(
      { profileId: cust.profileId, role: 'customer' },
      cust.profileId,
    );
    const clearingBalance = await withSystemAuthDbContext((tx) =>
      computeSystemAccountBalanceInTx(tx, inflowJournalData.clearingAcct.id),
    );
    expect(custBalances.spendableBalanceMinor).toBe(49_950_000);
    expect(custBalances.totalWalletLedgerBalanceMinor).toBe(30_000_000);
    expect(custBalances.reservedBeneficiaryBalanceMinor).toBe(20_000_000);
    expect(custBalances.totalCustomerHoldingsMinor).toBe(99_950_000);
    expect(clearingBalance.netBalanceMinor).toBe(custBalances.totalCustomerHoldingsMinor);

    // Requirement 6: Customer RLS CANNOT read ledger_accounts, ledger_journals, or system legs in ledger_transactions
    const rlsCustomerCheck = await withActorDbContext(
      { profileId: cust.profileId, role: 'customer' },
      async (tx) => {
        const accounts = await tx.select().from(ledgerAccounts);
        const journals = await tx.select().from(ledgerJournals);
        const allVisibleTx = await tx.select().from(ledgerTransactions);
        return { accounts, journals, allVisibleTx };
      },
    );
    expect(rlsCustomerCheck.accounts).toHaveLength(0);
    expect(rlsCustomerCheck.journals).toHaveLength(0);
    expect(
      rlsCustomerCheck.allVisibleTx.every(
        (t) => t.ownerScope === 'customer' && t.profileId === cust.profileId,
      ),
    ).toBe(true);
    expect(
      rlsCustomerCheck.allVisibleTx.some(
        (t) => t.destinationType === 'provider_collection_clearing',
      ),
    ).toBe(false);

    // Customer CANNOT insert into ledger_accounts or ledger_journals under RLS
    const expectRlsRejection = async (fn: () => Promise<unknown>) => {
      let caught: unknown = null;
      try {
        await fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      const combined = [
        caught instanceof Error ? caught.message : String(caught),
        caught instanceof Error && caught.cause instanceof Error
          ? caught.cause.message
          : '',
      ].join(' ');
      expect(combined).toMatch(/row-level security/i);
    };

    await expectRlsRejection(() =>
      withActorDbContext(
        { profileId: cust.profileId, role: 'customer' },
        async (tx) => {
          await tx.insert(ledgerAccounts).values({
            code: 'ASSET:FORGED',
            name: 'Forged',
            accountClass: 'asset',
            normalBalance: 'debit',
            accountType: 'provider_collection_clearing',
            ownerScope: 'system',
            providerName: 'hepaid',
            providerMode: 'Test',
            currency: 'NGN',
          });
        },
      ),
    );

    await expectRlsRejection(() =>
      withActorDbContext(
        { profileId: cust.profileId, role: 'customer' },
        async (tx) => {
          await tx.insert(ledgerJournals).values({
            journalType: 'salary_inflow',
            currency: 'NGN',
            status: 'confirmed',
          });
        },
      ),
    );

    // Admin CAN read ledger_accounts and ledger_journals under RLS (read-only audit visibility)
    const rlsAdminCheck = await withActorDbContext(
      { profileId: admin.profileId, role: 'admin' },
      async (tx) => {
        const accounts = await tx.select().from(ledgerAccounts);
        const journals = await tx.select().from(ledgerJournals);
        return { accounts, journals };
      },
    );
    expect(rlsAdminCheck.accounts.length).toBeGreaterThanOrEqual(1);
    expect(rlsAdminCheck.journals.length).toBeGreaterThanOrEqual(2);

    // Requirement 7: System legs NEVER appear in customer transactions API, CSV export, dashboard, or analytics
    const txApi = await request(app)
      .get('/api/v1/transactions')
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(txApi.status).toBe(200);
    const apiItems = txApi.body.data as Array<{
      reference: string;
      destinationType: string;
    }>;
    expect(apiItems.length).toBe(5); // 1 inflow credit + 2 wallet legs + 2 reserve legs
    expect(
      apiItems.some((i) => i.destinationType === 'provider_collection_clearing'),
    ).toBe(false);
    expect(apiItems.some((i) => i.reference.startsWith('INF-CLR-'))).toBe(false);

    // Passing destinationType=provider_collection_clearing is ignored/never leaks system legs
    const txApiAttemptSys = await request(app)
      .get('/api/v1/transactions')
      .query({ destinationType: 'provider_collection_clearing' })
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(txApiAttemptSys.status).toBe(200);
    expect(
      (txApiAttemptSys.body.data as Array<{ destinationType: string }>).some(
        (i) => i.destinationType === 'provider_collection_clearing',
      ),
    ).toBe(false);

    // Trying to fetch the system leg directly by ID returns 404
    const sysById = await request(app)
      .get(`/api/v1/transactions/${sysLeg.id}`)
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(sysById.status).toBe(404);

    // CSV export never contains system clearing references or destinationType
    const csvRes = await request(app)
      .get('/api/v1/transactions/export')
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.text).not.toContain('INF-CLR-');
    expect(csvRes.text).not.toContain('provider_collection_clearing');

    // Dashboard & analytics reflect ONLY customer holdings (never system debits)
    const dashRes = await request(app)
      .get('/api/v1/dashboard/summary')
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.data.spendableBalanceMinor).toBe(49_950_000);
    expect(dashRes.body.data.totalInWalletsMinor).toBe(30_000_000);
    expect(dashRes.body.data.reservedBeneficiaryBalanceMinor).toBe(20_000_000);
    expect(dashRes.body.data.totalCustomerFundsMinor).toBe(99_950_000);
    expect(
      (dashRes.body.data.recentTransactions as Array<{ destinationType: string }>).some(
        (t) => t.destinationType === 'provider_collection_clearing',
      ),
    ).toBe(false);

    const analyticsRes = await request(app)
      .get('/api/v1/analytics')
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.data.totalConfirmedInflowMinor).toBe(99_950_000);
    // Distributed debits = ₦300k wallet + ₦200k beneficiary reserve = ₦500k (NOT including the ₦999.5k system clearing debit!)
    expect(analyticsRes.body.data.totalFundsDistributedMinor).toBe(50_000_000);
  });

  it('4 & 5: duplicate webhook + polling delivery creates exactly one balanced journal, and concurrent allocation execution remains idempotent', async () => {
    const cust = await registerEligibleCustomer('dedup_conc', {
      providerMode: 'Test',
      providerProductId: 'prod_dedup_01',
    });

    const txRef = `HP-DEDUP-${runSuffix}`;
    const txId = `txid_dedup_${runSuffix}`;
    const fakeProvider = new HePaidSalaryCollectionProvider({
      apiKey: 'test_key',
      baseUrl: 'https://hepaid.test/v1',
      webhookSecret: WEBHOOK_SECRET,
      environment: 'sandbox',
      fetchImpl: async (url) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/product')) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                productId: 'prod_dedup_01',
                productName: 'PaySplit Test Product',
                organizationId: 'org_test_01',
                organizationName: 'PaySplit',
                mode: 'Test',
                keyKind: 'Secret',
              },
              error: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: txId,
                  reference: txRef,
                  status: 'Succeeded',
                  source: 'VirtualAccount',
                  mode: 'Test',
                  productId: 'prod_dedup_01',
                  virtualAccountId: cust.salaryAccount.providerAccountId,
                  virtualAccountReference: cust.salaryAccount.providerReference,
                  amount: 40_000_000,
                  amountPaid: 40_000_000,
                  fee: 0,
                  feeBearer: 'Organization',
                  currency: 'NGN',
                  paidAt: new Date().toISOString(),
                },
              ],
              page: 1,
              pageSize: 50,
              totalCount: 1,
              totalPages: 1,
              hasNextPage: false,
            },
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    setSalaryCollectionProvider(fakeProvider);

    // 1. First deliver via signed webhook
    const webhookBody = {
      id: `wh_evt_1_${runSuffix}`,
      type: 'virtual_account.credited',
      mode: 'Test',
      createdAt: new Date().toISOString(),
      data: {
        transaction: {
          id: txId,
          reference: txRef,
          status: 'Succeeded',
          source: 'VirtualAccount',
          mode: 'Test',
          productId: 'prod_dedup_01',
          virtualAccountId: cust.salaryAccount.providerAccountId,
          amount: 40_000_000,
          amountPaid: 40_000_000,
          fee: 0,
          feeBearer: 'Organization',
          currency: 'NGN',
        },
        virtualAccount: {
          id: cust.salaryAccount.providerAccountId,
          reference: cust.salaryAccount.providerReference,
          currency: 'NGN',
          accounts: [
            {
              bankCode: '035',
              bankName: 'Wema Bank',
              accountNumber: cust.salaryAccount.accountNumber,
              accountName: 'ADA OKAFOR - PAYSPLIT',
            },
          ],
          productId: 'prod_dedup_01',
        },
      },
    };
    const signed1 = signWebhookPayload(webhookBody);
    const wh1 = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set(signed1.headers)
      .set('Content-Type', 'application/json')
      .send(signed1.raw);
    expect(wh1.status).toBe(200);
    expect(wh1.body.duplicate).toBe(false);

    // 2. Duplicate webhook with a DIFFERENT event ID for the same transaction ref
    const signed2 = signWebhookPayload({
      ...webhookBody,
      id: `wh_evt_2_${runSuffix}`,
    });
    const wh2 = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set(signed2.headers)
      .set('Content-Type', 'application/json')
      .send(signed2.raw);
    expect(wh2.status).toBe(200);
    expect(wh2.body.duplicate).toBe(true);

    // 3. Polling reconciliation observes the exact same transaction
    const pollRes = await reconcileSalaryAccountForCustomer({
      profileId: cust.profileId,
      role: 'customer',
    });
    expect(pollRes.newlyCreditedCount).toBe(0);
    expect(pollRes.alreadyRecordedCount).toBe(1);

    // Verify ONLY ONE inflow, ONE journal, and TWO legs exist for this txRef
    const inflowCheck = await withSystemAuthDbContext(async (tx) => {
      const inflows = await tx
        .select()
        .from(salaryInflows)
        .where(eq(salaryInflows.providerTransactionRef, txRef));
      const journals = await tx
        .select()
        .from(ledgerJournals)
        .where(eq(ledgerJournals.inflowId, inflows[0]!.id));
      const legs = await tx
        .select()
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.inflowId, inflows[0]!.id));
      return { inflows, journals, legs };
    });
    expect(inflowCheck.inflows).toHaveLength(1);
    expect(inflowCheck.journals).toHaveLength(1);
    expect(inflowCheck.legs).toHaveLength(2);

    // 4. Requirement 5: Concurrent allocation execution remains strictly idempotent
    const wRes = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({ name: 'Savings', category: 'Savings', accentColor: '#10B981' });
    await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        name: 'Save 50%',
        priority: 1,
        destinationType: 'wallet',
        walletId: wRes.body.data.id,
        allocationMethod: 'percentage',
        allocationAmountOrPercent: 50,
        status: 'active',
        confirmActivation: true,
      });

    const inflowId = inflowCheck.inflows[0]!.id;
    const [r1, r2, r3] = await Promise.all([
      executeSalaryAllocationForCustomer(
        { profileId: cust.profileId, role: 'customer' },
        { inflowId },
      ),
      executeSalaryAllocationForCustomer(
        { profileId: cust.profileId, role: 'customer' },
        { inflowId },
      ),
      executeSalaryAllocationForCustomer(
        { profileId: cust.profileId, role: 'customer' },
        { inflowId },
      ),
    ]);

    const executionIds = new Set([r1.executionId, r2.executionId, r3.executionId]);
    expect(executionIds.size).toBe(1);
    const idempotencyStatuses = [
      r1.idempotencyStatus,
      r2.idempotencyStatus,
      r3.idempotencyStatus,
    ];
    expect(idempotencyStatuses.filter((s) => s === 'executed')).toHaveLength(1);
    expect(
      idempotencyStatuses.filter((s) => s === 'already_executed'),
    ).toHaveLength(2);

    const execRows = await withSystemAuthDbContext((tx) =>
      tx
        .select()
        .from(allocationExecutions)
        .where(eq(allocationExecutions.inflowId, inflowId)),
    );
    expect(execRows).toHaveLength(1);

    await assertEveryJournalInDatabaseIsBalanced();
  });

  it('8-10: PostgreSQL deferred constraint triggers reject empty/unbalanced/mixed-currency/mixed-status journals at COMMIT, and immutability guards block updates/deletes on confirmed rows', async () => {
    const cust = await registerEligibleCustomer('sql_triggers');

    const clearingId = await withSystemAuthDbContext(async (tx) => {
      const acct = await ensureSystemLedgerAccount(tx, {
        accountType: 'provider_collection_clearing',
        providerName: 'hepaid',
        providerProductId: 'prod_triggers',
        providerMode: 'Test',
        currency: 'NGN',
      });
      return acct.id;
    });

    // Requirement 9: Empty journal header (0 legs) fails at COMMIT
    await expect(
      withSystemAuthDbContext(async (tx) => {
        await tx.insert(ledgerJournals).values({
          journalType: 'salary_inflow',
          currency: 'NGN',
          status: 'confirmed',
        });
      }),
    ).rejects.toThrow(/LEDGER_JOURNAL_MIN_LEGS_VIOLATION/);

    // Requirement 8a: Single-leg journal fails at COMMIT
    await expect(
      withSystemAuthDbContext(async (tx) => {
        const jId = crypto.randomUUID();
        await tx.insert(ledgerJournals).values({
          id: jId,
          journalType: 'salary_inflow',
          currency: 'NGN',
          status: 'confirmed',
        });
        await tx.insert(ledgerTransactions).values({
          profileId: cust.profileId,
          ownerScope: 'customer',
          journalGroupId: jId,
          reference: `SQL-ONE-LEG-${runSuffix}`,
          direction: 'credit',
          entryType: 'salary_inflow',
          category: 'Salary Inflow',
          destinationType: 'salary_account',
          destinationId: cust.salaryAccount.id,
          destinationLabel: 'Salary Account',
          amountMinor: 100_000,
          currency: 'NGN',
          status: 'confirmed',
        });
      }),
    ).rejects.toThrow(/LEDGER_JOURNAL_MIN_LEGS_VIOLATION/);

    // Requirement 8b: Unequal DR/CR journal fails at COMMIT
    await expect(
      withSystemAuthDbContext(async (tx) => {
        const jId = crypto.randomUUID();
        await tx.insert(ledgerJournals).values({
          id: jId,
          journalType: 'salary_inflow',
          currency: 'NGN',
          status: 'confirmed',
        });
        await tx.insert(ledgerTransactions).values([
          {
            profileId: null,
            ownerScope: 'system',
            ledgerAccountId: clearingId,
            relatedProfileId: cust.profileId,
            journalGroupId: jId,
            reference: `SQL-UNBAL-DR-${runSuffix}`,
            direction: 'debit',
            entryType: 'salary_inflow',
            category: 'Provider Collection Clearing',
            destinationType: 'provider_collection_clearing',
            destinationId: clearingId,
            destinationLabel: 'Clearing',
            amountMinor: 100_000,
            currency: 'NGN',
            status: 'confirmed',
          },
          {
            profileId: cust.profileId,
            ownerScope: 'customer',
            journalGroupId: jId,
            reference: `SQL-UNBAL-CR-${runSuffix}`,
            direction: 'credit',
            entryType: 'salary_inflow',
            category: 'Salary Inflow',
            destinationType: 'salary_account',
            destinationId: cust.salaryAccount.id,
            destinationLabel: 'Salary Account',
            amountMinor: 99_999,
            currency: 'NGN',
            status: 'confirmed',
          },
        ]);
      }),
    ).rejects.toThrow(/LEDGER_JOURNAL_UNBALANCED/);

    // Requirement 8c: Mixed currency legs fail at COMMIT
    await expect(
      withSystemAuthDbContext(async (tx) => {
        const jId = crypto.randomUUID();
        await tx.insert(ledgerJournals).values({
          id: jId,
          journalType: 'salary_inflow',
          currency: 'NGN',
          status: 'confirmed',
        });
        await tx.insert(ledgerTransactions).values([
          {
            profileId: null,
            ownerScope: 'system',
            ledgerAccountId: clearingId,
            relatedProfileId: cust.profileId,
            journalGroupId: jId,
            reference: `SQL-CUR-DR-${runSuffix}`,
            direction: 'debit',
            entryType: 'salary_inflow',
            category: 'Provider Collection Clearing',
            destinationType: 'provider_collection_clearing',
            destinationId: clearingId,
            destinationLabel: 'Clearing',
            amountMinor: 100_000,
            currency: 'USD',
            status: 'confirmed',
          },
          {
            profileId: cust.profileId,
            ownerScope: 'customer',
            journalGroupId: jId,
            reference: `SQL-CUR-CR-${runSuffix}`,
            direction: 'credit',
            entryType: 'salary_inflow',
            category: 'Salary Inflow',
            destinationType: 'salary_account',
            destinationId: cust.salaryAccount.id,
            destinationLabel: 'Salary Account',
            amountMinor: 100_000,
            currency: 'NGN',
            status: 'confirmed',
          },
        ]);
      }),
    ).rejects.toThrow(/LEDGER_JOURNAL_CURRENCY_MISMATCH/);

    // Requirement 8d: Mixed status legs fail at COMMIT
    await expect(
      withSystemAuthDbContext(async (tx) => {
        const jId = crypto.randomUUID();
        await tx.insert(ledgerJournals).values({
          id: jId,
          journalType: 'salary_inflow',
          currency: 'NGN',
          status: 'confirmed',
        });
        await tx.insert(ledgerTransactions).values([
          {
            profileId: null,
            ownerScope: 'system',
            ledgerAccountId: clearingId,
            relatedProfileId: cust.profileId,
            journalGroupId: jId,
            reference: `SQL-STAT-DR-${runSuffix}`,
            direction: 'debit',
            entryType: 'salary_inflow',
            category: 'Provider Collection Clearing',
            destinationType: 'provider_collection_clearing',
            destinationId: clearingId,
            destinationLabel: 'Clearing',
            amountMinor: 100_000,
            currency: 'NGN',
            status: 'pending',
          },
          {
            profileId: cust.profileId,
            ownerScope: 'customer',
            journalGroupId: jId,
            reference: `SQL-STAT-CR-${runSuffix}`,
            direction: 'credit',
            entryType: 'salary_inflow',
            category: 'Salary Inflow',
            destinationType: 'salary_account',
            destinationId: cust.salaryAccount.id,
            destinationLabel: 'Salary Account',
            amountMinor: 100_000,
            currency: 'NGN',
            status: 'confirmed',
          },
        ]);
      }),
    ).rejects.toThrow(/LEDGER_JOURNAL_STATUS_MISMATCH/);

    // Requirement 10: Confirmed rows cannot be updated or deleted by app_runtime_user (RLS) OR even by table owner (trigger)
    const confirmedRef = `HP-IMMUT-${runSuffix}`;
    const rec = await recordConfirmedSalaryCredit(cust.salaryAccount, {
      sourceChannel: 'polling',
      providerName: 'hepaid',
      providerEventId: `evt_${confirmedRef}`,
      providerTransactionId: `txid_${confirmedRef}`,
      providerTransactionRef: confirmedRef,
      providerMode: 'Test',
      providerProductId: 'prod_hepaid_test_01',
      grossAmountMinor: 500_000,
      providerFeeMinor: 0,
      netAmountMinor: 500_000,
      feeBearer: 'Organization',
      currency: 'NGN',
      payerName: 'Immutability Payroll',
      payerAccountMasked: null,
      payerBankName: null,
      senderBankCode: null,
      senderSessionId: null,
      narration: 'Immutability test',
      confirmedAt: new Date(),
    });
    expect(rec.outcome).toBe('recorded');
    if (rec.outcome !== 'recorded') throw new Error('expected recorded');

    // Under app_runtime_user + system_auth RLS, UPDATE/DELETE on confirmed rows affects 0 rows
    await withSystemAuthDbContext(async (tx) => {
      const updTx = await tx
        .update(ledgerTransactions)
        .set({ amountMinor: 1 })
        .where(eq(ledgerTransactions.inflowId, rec.inflowId))
        .returning({ id: ledgerTransactions.id });
      expect(updTx).toHaveLength(0);

      const delTx = await tx
        .delete(ledgerTransactions)
        .where(eq(ledgerTransactions.inflowId, rec.inflowId))
        .returning({ id: ledgerTransactions.id });
      expect(delTx).toHaveLength(0);

      const updJ = await tx
        .update(ledgerJournals)
        .set({ description: 'tampered' })
        .where(eq(ledgerJournals.inflowId, rec.inflowId))
        .returning({ id: ledgerJournals.id });
      expect(updJ).toHaveLength(0);

      const delJ = await tx
        .delete(ledgerJournals)
        .where(eq(ledgerJournals.inflowId, rec.inflowId))
        .returning({ id: ledgerJournals.id });
      expect(delJ).toHaveLength(0);
    });

    // Defense-in-depth trigger check on an isolated DB (as table owner bypassing RLS): triggers STILL reject UPDATE & DELETE on confirmed rows!
    const triggerDb = await createIsolatedMigratedPgliteDb({
      activateRuntimeRole: false,
    });
    try {
      const pRes = await triggerDb.pg.query<{ id: string }>(
        `INSERT INTO profiles (auth_user_id, email, first_name, last_name) VALUES ('trig-1', 'trig@test.local', 'T', 'U') RETURNING id`,
      );
      const aRes = await triggerDb.pg.query<{ id: string }>(
        `INSERT INTO ledger_accounts (code, name, account_class, normal_balance, account_type, owner_scope, provider_name, provider_mode, currency)
         VALUES ('ASSET:TRIG:TEST:NGN', 'Clearing', 'asset', 'debit', 'provider_collection_clearing', 'system', 'hepaid', 'Test', 'NGN') RETURNING id`,
      );
      const jId = crypto.randomUUID();
      await triggerDb.pg.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO ledger_journals (id, journal_type, currency, status) VALUES ($1, 'salary_inflow', 'NGN', 'confirmed')`,
          [jId],
        );
        await tx.query(
          `INSERT INTO ledger_transactions (profile_id, owner_scope, ledger_account_id, related_profile_id, journal_group_id, reference, direction, category, destination_type, destination_id, destination_label, amount_minor, status)
           VALUES (NULL, 'system', $1, $2, $3, 'TRIG-DR', 'debit', 'Clearing', 'provider_collection_clearing', $1, 'Clearing', 1000, 'confirmed')`,
          [aRes.rows[0]!.id, pRes.rows[0]!.id, jId],
        );
        await tx.query(
          `INSERT INTO ledger_transactions (profile_id, owner_scope, journal_group_id, reference, direction, category, destination_type, destination_label, amount_minor, status)
           VALUES ($1, 'customer', $2, 'TRIG-CR', 'credit', 'Inflow', 'salary_account', 'Salary', 1000, 'confirmed')`,
          [pRes.rows[0]!.id, jId],
        );
      });

      await expect(
        triggerDb.pg.query(
          `UPDATE ledger_transactions SET amount_minor = 2000 WHERE reference = 'TRIG-CR'`,
        ),
      ).rejects.toThrow(/LEDGER_TX_IMMUTABLE_UPDATE/);

      await expect(
        triggerDb.pg.query(
          `DELETE FROM ledger_transactions WHERE reference = 'TRIG-CR'`,
        ),
      ).rejects.toThrow(/LEDGER_TX_IMMUTABLE_DELETE/);

      await expect(
        triggerDb.pg.query(
          `UPDATE ledger_journals SET description = 'hacked' WHERE id = $1`,
          [jId],
        ),
      ).rejects.toThrow(/LEDGER_JOURNAL_IMMUTABLE_UPDATE/);

      await expect(
        triggerDb.pg.query(`DELETE FROM ledger_journals WHERE id = $1`, [jId]),
      ).rejects.toThrow(/LEDGER_JOURNAL_IMMUTABLE_DELETE/);
    } finally {
      await triggerDb.close();
    }
  });

  it('11: strictly isolates Test vs Live provider clearing accounts, distinct productIds, and NULL productId deduplication', async () => {
    const custTest = await registerEligibleCustomer('iso_test', {
      providerMode: 'Test',
      providerProductId: 'prod_shared_01',
    });
    const custLive = await registerEligibleCustomer('iso_live', {
      providerMode: 'Live',
      providerProductId: 'prod_shared_01',
    });
    const custProd2 = await registerEligibleCustomer('iso_prod2', {
      providerMode: 'Test',
      providerProductId: 'prod_other_02',
    });

    await recordConfirmedSalaryCredit(custTest.salaryAccount, {
      sourceChannel: 'polling',
      providerName: 'hepaid',
      providerEventId: `evt_test_${runSuffix}`,
      providerTransactionId: `txid_test_${runSuffix}`,
      providerTransactionRef: `REF-TEST-${runSuffix}`,
      providerMode: 'Test',
      providerProductId: 'prod_shared_01',
      grossAmountMinor: 10_000_000,
      providerFeeMinor: 0,
      netAmountMinor: 10_000_000,
      feeBearer: 'Organization',
      currency: 'NGN',
      payerName: 'Test Employer',
      payerAccountMasked: null,
      payerBankName: null,
      senderBankCode: null,
      senderSessionId: null,
      narration: 'Test credit',
      confirmedAt: new Date(),
    });

    await recordConfirmedSalaryCredit(custLive.salaryAccount, {
      sourceChannel: 'polling',
      providerName: 'hepaid',
      providerEventId: `evt_live_${runSuffix}`,
      providerTransactionId: `txid_live_${runSuffix}`,
      providerTransactionRef: `REF-LIVE-${runSuffix}`,
      providerMode: 'Live',
      providerProductId: 'prod_shared_01',
      grossAmountMinor: 25_000_000,
      providerFeeMinor: 0,
      netAmountMinor: 25_000_000,
      feeBearer: 'Organization',
      currency: 'NGN',
      payerName: 'Live Employer',
      payerAccountMasked: null,
      payerBankName: null,
      senderBankCode: null,
      senderSessionId: null,
      narration: 'Live credit',
      confirmedAt: new Date(),
    });

    await recordConfirmedSalaryCredit(custProd2.salaryAccount, {
      sourceChannel: 'polling',
      providerName: 'hepaid',
      providerEventId: `evt_prod2_${runSuffix}`,
      providerTransactionId: `txid_prod2_${runSuffix}`,
      providerTransactionRef: `REF-PROD2-${runSuffix}`,
      providerMode: 'Test',
      providerProductId: 'prod_other_02',
      grossAmountMinor: 7_500_000,
      providerFeeMinor: 0,
      netAmountMinor: 7_500_000,
      feeBearer: 'Organization',
      currency: 'NGN',
      payerName: 'Prod2 Employer',
      payerAccountMasked: null,
      payerBankName: null,
      senderBankCode: null,
      senderSessionId: null,
      narration: 'Prod2 credit',
      confirmedAt: new Date(),
    });

    const isolation = await withSystemAuthDbContext(async (tx) => {
      const testAcct = await ensureSystemLedgerAccount(tx, {
        accountType: 'provider_collection_clearing',
        providerName: 'hepaid',
        providerProductId: 'prod_shared_01',
        providerMode: 'Test',
        currency: 'NGN',
      });
      const liveAcct = await ensureSystemLedgerAccount(tx, {
        accountType: 'provider_collection_clearing',
        providerName: 'hepaid',
        providerProductId: 'prod_shared_01',
        providerMode: 'Live',
        currency: 'NGN',
      });
      const prod2Acct = await ensureSystemLedgerAccount(tx, {
        accountType: 'provider_collection_clearing',
        providerName: 'hepaid',
        providerProductId: 'prod_other_02',
        providerMode: 'Test',
        currency: 'NGN',
      });

      // Also verify NULLS NOT DISTINCT idempotency when providerProductId is NULL
      const nullProdA = await ensureSystemLedgerAccount(tx, {
        accountType: 'provider_collection_clearing',
        providerName: 'hepaid',
        providerProductId: null,
        providerMode: 'Test',
        currency: 'NGN',
      });
      const nullProdB = await ensureSystemLedgerAccount(tx, {
        accountType: 'provider_collection_clearing',
        providerName: 'hepaid',
        providerProductId: null,
        providerMode: 'Test',
        currency: 'NGN',
      });

      const testBal = await computeSystemAccountBalanceInTx(tx, testAcct.id);
      const liveBal = await computeSystemAccountBalanceInTx(tx, liveAcct.id);
      const prod2Bal = await computeSystemAccountBalanceInTx(tx, prod2Acct.id);

      return {
        testAcct,
        liveAcct,
        prod2Acct,
        nullProdA,
        nullProdB,
        testBal,
        liveBal,
        prod2Bal,
      };
    });

    expect(isolation.testAcct.id).not.toBe(isolation.liveAcct.id);
    expect(isolation.testAcct.id).not.toBe(isolation.prod2Acct.id);
    expect(isolation.liveAcct.id).not.toBe(isolation.prod2Acct.id);
    expect(isolation.nullProdA.id).toBe(isolation.nullProdB.id);

    expect(isolation.testBal.netBalanceMinor).toBe(10_000_000);
    expect(isolation.liveBal.netBalanceMinor).toBe(25_000_000);
    expect(isolation.prod2Bal.netBalanceMinor).toBe(7_500_000);
  });

  it('12: blocks DELETE FROM profiles with ON DELETE RESTRICT when financial history exists so ledger entries cannot cascade-delete', async () => {
    const cust = await registerEligibleCustomer('restrict_delete');

    const rec = await recordConfirmedSalaryCredit(cust.salaryAccount, {
      sourceChannel: 'polling',
      providerName: 'hepaid',
      providerEventId: `evt_restrict_${runSuffix}`,
      providerTransactionId: `txid_restrict_${runSuffix}`,
      providerTransactionRef: `REF-RESTRICT-${runSuffix}`,
      providerMode: 'Test',
      providerProductId: 'prod_hepaid_test_01',
      grossAmountMinor: 5_000_000,
      providerFeeMinor: 0,
      netAmountMinor: 5_000_000,
      feeBearer: 'Organization',
      currency: 'NGN',
      payerName: 'Restrict Payroll',
      payerAccountMasked: null,
      payerBankName: null,
      senderBankCode: null,
      senderSessionId: null,
      narration: 'Restrict delete test',
      confirmedAt: new Date(),
    });
    expect(rec.outcome).toBe('recorded');

    // Attempting to delete the profile MUST fail with foreign key violation (23503)
    let deleteError: unknown = null;
    try {
      await withSystemAuthDbContext(async (tx) => {
        await tx.delete(profiles).where(eq(profiles.id, cust.profileId));
      });
    } catch (err) {
      deleteError = err;
    }

    expect(deleteError).toBeTruthy();
    const errText = [
      deleteError instanceof Error ? deleteError.message : String(deleteError),
      deleteError instanceof Error && deleteError.cause instanceof Error
        ? deleteError.cause.message
        : '',
    ].join(' ');
    expect(errText).toMatch(/foreign key constraint|violates foreign key/i);

    // Profile, salary inflow, and ledger legs all remain intact
    const surviving = await withSystemAuthDbContext(async (tx) => {
      const [p] = await tx
        .select({ id: profiles.id })
        .from(profiles)
        .where(eq(profiles.id, cust.profileId));
      const inflows = await tx
        .select({ id: salaryInflows.id })
        .from(salaryInflows)
        .where(eq(salaryInflows.profileId, cust.profileId));
      const legs = await tx
        .select({ id: ledgerTransactions.id })
        .from(ledgerTransactions)
        .where(
          sql`${ledgerTransactions.profileId} = ${cust.profileId} OR ${ledgerTransactions.relatedProfileId} = ${cust.profileId}`,
        );
      return { p, inflows, legs };
    });

    expect(surviving.p?.id).toBe(cust.profileId);
    expect(surviving.inflows).toHaveLength(1);
    expect(surviving.legs).toHaveLength(2);
  });
});
