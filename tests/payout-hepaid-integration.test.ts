import crypto from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { withSystemAuthDbContext } from '../src/db/index.ts';
import {
  beneficiaryPayouts,
  beneficiaryReservations,
  kycVerifications,
  ledgerJournals,
  ledgerTransactions,
  onboardingProgress,
  paymentWebhookEvents,
  profiles,
  rateLimitBuckets,
  salaryCollectionAccounts,
  salaryInflows,
  userRoles,
} from '../src/db/schema.ts';
import {
  computeAccountScopedBalances,
  ensureSystemLedgerAccount,
  postDoubleEntryJournal,
} from '../src/modules/finance/ledger.service.ts';
import {
  PayoutProviderError,
  type ExternalPayoutProvider,
  type InitiateTransferInput,
  type ProviderTransferResult,
} from '../src/modules/payouts/payout-provider.interface.ts';
import {
  resetExternalPayoutProviderForTests,
  setExternalPayoutProviderForTests,
} from '../src/modules/payouts/payout-provider.registry.ts';
import { HePaidPayoutProvider } from '../src/modules/payouts/providers/hepaid-payout.provider.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const TEST_WEBHOOK_SECRET = 'whsec_test_batch3c_integration_secret_123456';
const TEST_SANDBOX_API_KEY = 'hp_test_sk_batch3c_secret_never_leak_999';

function signHePaidWebhook(
  rawBody: Buffer,
  secret: string,
  timestampSec: number,
): string {
  const signedPayload = `${timestampSec}.${rawBody.toString('utf8')}`;
  const digest = crypto
    .createHmac('sha256', secret)
    .update(signedPayload, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

function makeEmail(prefix: string): string {
  return `${prefix}_${runSuffix}@batch3c.paysplit.test`;
}

function makeTransferResult(
  overrides: Partial<ProviderTransferResult> & {
    reference: string;
    amountMinor: number;
  },
): ProviderTransferResult {
  return {
    providerName: 'hepaid',
    providerTransferId: `tr_stub_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    mode: 'Test',
    status: 'Succeeded',
    feeMinor: 0,
    currency: 'NGN',
    gateway: 'monnify',
    failureReason: null,
    recipientBankCode: '058',
    recipientBankName: 'GTBank',
    recipientAccountNumberMasked: '******6789',
    recipientAccountName: 'ADAEZE TEST OKAFOR',
    createdAt: new Date(),
    completedAt: new Date(),
    ...overrides,
  };
}

class StubHePaidPayoutProvider implements ExternalPayoutProvider {
  public readonly providerName = 'hepaid';
  private readonly realWebhookParser: HePaidPayoutProvider;

  public initiateCalls: InitiateTransferInput[] = [];
  public getTransferCalls: string[] = [];
  public resolveCalls: Array<{ bankCode: string; accountNumber: string }> = [];

  public nextResolveName = 'ADAEZE TEST OKAFOR';
  public nextInitiateHandler: (
    input: InitiateTransferInput,
  ) => Promise<ProviderTransferResult> = async (input) =>
    makeTransferResult({
      providerTransferId: `tr_stub_${this.initiateCalls.length}`,
      reference: input.reference,
      amountMinor: input.amountMinor,
      status: 'Succeeded',
    });

  public nextGetTransferHandler: (
    reference: string,
  ) => Promise<ProviderTransferResult> = async (reference) =>
    makeTransferResult({
      providerTransferId: `tr_reconciled_${reference}`,
      reference,
      amountMinor: 100_000,
      status: 'Succeeded',
    });

  constructor() {
    this.realWebhookParser = new HePaidPayoutProvider({
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
      apiKey: TEST_SANDBOX_API_KEY,
      webhookSecret: TEST_WEBHOOK_SECRET,
      environment: 'sandbox',
    });
  }

  isConfigured(): boolean {
    return true;
  }

  getConfigurationStatus() {
    return {
      providerName: 'hepaid',
      configured: true,
      webhookConfigured: true,
      environment: 'sandbox' as const,
      sandboxOnlyEnforced: true,
      missingEnvVars: [],
    };
  }

  async listBanks() {
    return [
      { code: '058', name: 'GTBank', logoUrl: null },
      { code: '044', name: 'Access Bank', logoUrl: null },
    ];
  }

  async getBalances() {
    return [
      {
        currency: 'NGN',
        mode: 'Test' as const,
        availableMinor: 11_344_038_410,
        inTransitMinor: 0,
      },
    ];
  }

  async resolveBankAccount(input: {
    bankCode: string;
    accountNumber: string;
    currency?: string;
  }) {
    this.resolveCalls.push({
      bankCode: input.bankCode,
      accountNumber: input.accountNumber,
    });
    return {
      bankCode: input.bankCode,
      bankName: input.bankCode === '058' ? 'GTBank' : 'Access Bank',
      accountNumberMasked: `*******${input.accountNumber.slice(-4)}`,
      accountName: this.nextResolveName,
      providerMode: 'Test' as const,
    };
  }

  async initiateTransfer(input: InitiateTransferInput) {
    this.initiateCalls.push(input);
    return this.nextInitiateHandler(input);
  }

  async getTransferByReference(reference: string) {
    this.getTransferCalls.push(reference);
    return this.nextGetTransferHandler(reference);
  }

  async parseTransferWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    nowMs?: number,
  ) {
    return this.realWebhookParser.parseTransferWebhook(rawBody, headers, nowMs);
  }
}

async function createUser(
  prefix: string,
  opts: { role?: 'customer' | 'admin' | 'super_admin' } = {},
) {
  const email = makeEmail(prefix);
  const password = 'Batch3CPassword!2026';

  const reg = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName: 'Adaeze',
      lastName: 'Okafor',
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

  if (opts.role && opts.role !== 'customer') {
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(userRoles)
        .set({ role: opts.role! })
        .where(eq(userRoles.profileId, profileId));
    });
  }

  return { profileId, sessionToken, email };
}

async function makeEligibleCustomerWithReservation(
  prefix: string,
  opts: {
    inflowAmountMinor?: number;
    beneficiaryAmountMinor?: number;
    accountNumber?: string;
    bankCode?: string;
    bankName?: string;
    accountName?: string;
  } = {},
) {
  const inflowAmountMinor = opts.inflowAmountMinor ?? 500_000;
  const beneficiaryAmountMinor = opts.beneficiaryAmountMinor ?? 100_000;
  const accountNumber = opts.accountNumber ?? '0123456789';
  const bankCode = opts.bankCode ?? '058';
  const bankName = opts.bankName ?? 'GTBank';
  const accountName = opts.accountName ?? 'ADAEZE TEST OKAFOR';

  const user = await createUser(prefix);

  // Activate KYC & Salary Collection Account
  const salaryAccountId = await withSystemAuthDbContext(async (tx) => {
    await tx
      .update(profiles)
      .set({
        countryCode: '+234',
        phoneNumber: '8012345678',
        accountStatus: 'active',
      })
      .where(eq(profiles.id, user.profileId));

    await tx
      .update(onboardingProgress)
      .set({
        profileBasicsCompleted: true,
        currentStep: 'completed',
        completedAt: new Date(),
      })
      .where(eq(onboardingProgress.profileId, user.profileId));

    await tx
      .insert(kycVerifications)
      .values({
        profileId: user.profileId,
        status: 'approved',
        overallStatus: 'APPROVED',
        identityType: 'BVN',
        identityStatus: 'APPROVED',
        identityMaskedValue: '*******6778',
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
        },
      });

    const [acct] = await tx
      .insert(salaryCollectionAccounts)
      .values({
        profileId: user.profileId,
        providerName: 'hepaid',
        providerAccountId: `hp_va_${prefix}_${runSuffix}`,
        providerCustomerId: `hp_cu_${prefix}_${runSuffix}`,
        providerReference: `paysplit-sa-${prefix}-${runSuffix}`,
        bankName: 'Wema Bank',
        bankCode: '035',
        accountNumber: `91${Math.floor(10000000 + Math.random() * 89999999)}`,
        accountName: 'Adaeze Okafor',
        currency: 'NGN',
        status: 'active',
        provisionedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: salaryCollectionAccounts.profileId,
        set: {
          providerName: 'hepaid',
          providerAccountId: `hp_va_${prefix}_${runSuffix}`,
          providerCustomerId: `hp_cu_${prefix}_${runSuffix}`,
          providerReference: `paysplit-sa-${prefix}-${runSuffix}`,
          bankName: 'Wema Bank',
          bankCode: '035',
          accountNumber: `91${Math.floor(10000000 + Math.random() * 89999999)}`,
          accountName: 'Adaeze Okafor',
          currency: 'NGN',
          status: 'active',
          provisionedAt: new Date(),
        },
      })
      .returning({ id: salaryCollectionAccounts.id });
    return acct!.id;
  });

  // Create beneficiary
  const benRes = await request(app)
    .post('/api/v1/beneficiaries')
    .set('Authorization', `Bearer ${user.sessionToken}`)
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      bankName,
      bankCode,
      accountNumber,
      accountName,
      category: 'Rent',
      defaultNarration: 'Monthly rent',
    });
  expect(benRes.status).toBe(201);
  const beneficiaryId = benRes.body.data.id as string;

  // Create fixed split rule for beneficiary
  const ruleRes = await request(app)
    .post('/api/v1/split-rules')
    .set('Authorization', `Bearer ${user.sessionToken}`)
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      name: 'Landlord Rent',
      priority: 1,
      destinationType: 'beneficiary',
      beneficiaryId,
      allocationMethod: 'fixed',
      allocationAmountOrPercent: beneficiaryAmountMinor / 100,
      status: 'active',
      confirmActivation: true,
    });
  expect(ruleRes.status).toBe(201);

  // Seed confirmed salary inflow + balanced double-entry journal
  const inflowRef = `HP_SAL_${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const inflowId = await withSystemAuthDbContext(async (tx) => {
    const [inflow] = await tx
      .insert(salaryInflows)
      .values({
        profileId: user.profileId,
        salaryAccountId,
        providerName: 'hepaid',
        providerEventId: `evt_${inflowRef}`,
        providerTransactionId: `tx_${inflowRef}`,
        providerTransactionRef: inflowRef,
        providerMode: 'Test',
        grossAmountMinor: inflowAmountMinor,
        providerFeeMinor: 0,
        netAmountMinor: inflowAmountMinor,
        amountMinor: inflowAmountMinor,
        currency: 'NGN',
        status: 'confirmed',
        payerName: 'Acme Nigeria Ltd',
        confirmedAt: new Date(),
      })
      .returning({ id: salaryInflows.id });

    const clearingAccount = await ensureSystemLedgerAccount(tx, {
      accountType: 'provider_collection_clearing',
      providerName: 'hepaid',
      providerMode: 'Test',
      currency: 'NGN',
    });

    await postDoubleEntryJournal(tx, {
      journalType: 'salary_inflow',
      currency: 'NGN',
      legs: [
        {
          ownerScope: 'system',
          ledgerAccountId: clearingAccount.id,
          relatedProfileId: user.profileId,
          reference: `CLR-${inflowRef}`,
          direction: 'debit',
          entryType: 'salary_inflow',
          category: 'Salary Inflow Clearing',
          destinationType: 'provider_collection_clearing',
          destinationId: clearingAccount.id,
          destinationLabel: clearingAccount.name,
          amountMinor: inflowAmountMinor,
        },
        {
          ownerScope: 'customer',
          profileId: user.profileId,
          reference: `SAL-${inflowRef}`,
          direction: 'credit',
          entryType: 'salary_inflow',
          category: 'Salary Inflow',
          destinationType: 'salary_account',
          destinationId: salaryAccountId,
          destinationLabel: 'Dedicated Salary Account',
          amountMinor: inflowAmountMinor,
        },
      ],
    });

    return inflow!.id;
  });

  // Execute Batch 3B manual split to reserve funds for the beneficiary
  const execRes = await request(app)
    .post('/api/v1/financial/execute-split')
    .set('Authorization', `Bearer ${user.sessionToken}`)
    .set('X-Requested-With', 'PaySplitClient')
    .send({ inflowId });
  expect(execRes.status).toBe(201);
  expect(execRes.body.data.beneficiaryReservations).toHaveLength(1);

  const reservationId = execRes.body.data.beneficiaryReservations[0]
    .reservationId as string;

  return {
    ...user,
    salaryAccountId,
    beneficiaryId,
    inflowId,
    reservationId,
    beneficiaryAmountMinor,
    inflowAmountMinor,
    accountNumber,
  };
}

describe('Batch 3C — External Beneficiary Payout Integration Suite (HePaid Sandbox)', () => {
  let stubProvider: StubHePaidPayoutProvider;
  let admin: { profileId: string; sessionToken: string; email: string };
  let secondAdmin: { profileId: string; sessionToken: string; email: string };

  beforeAll(async () => {
    await withSystemAuthDbContext(async (tx) => {
      await tx.delete(rateLimitBuckets);
    });
    admin = await createUser('adminprimary', { role: 'super_admin' });
    secondAdmin = await createUser('adminother', { role: 'admin' });
  });

  beforeEach(async () => {
    stubProvider = new StubHePaidPayoutProvider();
    setExternalPayoutProviderForTests(stubProvider);
    await withSystemAuthDbContext(async (tx) => {
      await tx.delete(rateLimitBuckets);
    });
  });

  afterAll(() => {
    resetExternalPayoutProviderForTests();
    vi.restoreAllMocks();
  });

  it('1. executes a successful sandbox payout end-to-end, posts balanced double-entry settlement, masks account numbers, and never leaks secrets', async () => {
    const scenario = await makeEligibleCustomerWithReservation('successcase', {
      accountNumber: '0123456789',
      beneficiaryAmountMinor: 125_000,
    });

    // Overview lists eligible reservation with masked account number
    const overviewRes = await request(app)
      .get('/api/v1/admin/payouts')
      .set('Authorization', `Bearer ${admin.sessionToken}`);
    expect(overviewRes.status).toBe(200);
    expect(JSON.stringify(overviewRes.body)).not.toContain('0123456789');
    expect(JSON.stringify(overviewRes.body)).not.toContain(TEST_SANDBOX_API_KEY);
    expect(JSON.stringify(overviewRes.body)).not.toContain(TEST_WEBHOOK_SECRET);

    const resRow = overviewRes.body.data.reservations.find(
      (r: { reservationId: string }) => r.reservationId === scenario.reservationId,
    );
    expect(resRow).toBeDefined();
    expect(resRow.eligibleForPayout).toBe(true);
    expect(resRow.accountNumberMasked).toBe('*******6789');

    // Step 1: Verify beneficiary via HePaid
    const verifyRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ bankCode: '058' });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.verifiedAccountName).toBe('ADAEZE TEST OKAFOR');
    expect(verifyRes.body.data.accountNumberMasked).toBe('*******6789');
    expect(verifyRes.body.data.exactNameMatch).toBe(true);
    expect(JSON.stringify(verifyRes.body)).not.toContain('0123456789');

    // Step 2: Initiate sandbox payout with explicit confirmation
    const initRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
        narration: 'Rent sandbox payout',
      });
    expect(initRes.status).toBe(201);
    expect(initRes.body.data.status).toBe('succeeded');
    expect(initRes.body.data.settlementJournalGroupId).toBeTruthy();
    expect(initRes.body.data.verifiedAccountNumberMasked).toBe('*******6789');
    expect(JSON.stringify(initRes.body)).not.toContain('0123456789');

    // Verify Idempotency-Key & exact payload sent to HePaid
    expect(stubProvider.initiateCalls).toHaveLength(1);
    expect(stubProvider.initiateCalls[0]!.amountMinor).toBe(125_000);
    expect(stubProvider.initiateCalls[0]!.idempotencyKey).toBeTruthy();

    // Verify reservation status is now 'paid' and ledger balances reflect settlement
    const balances = await computeAccountScopedBalances(
      { profileId: admin.profileId, role: 'super_admin' },
      scenario.profileId,
    );
    expect(balances.reservedBeneficiaryBalanceMinor).toBe(0);
    expect(balances.beneficiaryPayoutLedgerMinor).toBe(125_000);
    expect(balances.confirmedBalanceMinor).toBe(
      scenario.inflowAmountMinor - 125_000,
    );

    const [journal] = await withSystemAuthDbContext((tx) =>
      tx
        .select()
        .from(ledgerJournals)
        .where(eq(ledgerJournals.id, initRes.body.data.settlementJournalGroupId)),
    );
    expect(journal?.journalType).toBe('beneficiary_payout');
    expect(journal?.status).toBe('confirmed');
  });

  it('2. handles pending payout -> leaves reserve intact until reconciled -> settles cleanly on reconcile', async () => {
    const scenario = await makeEligibleCustomerWithReservation('pendingcase', {
      beneficiaryAmountMinor: 80_000,
    });

    stubProvider.nextInitiateHandler = async (input) =>
      makeTransferResult({
        providerTransferId: 'tr_pending_1',
        reference: input.reference,
        amountMinor: input.amountMinor,
        status: 'Pending',
        completedAt: null,
      });

    const verifyRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(verifyRes.status).toBe(200);

    const initRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
      });
    expect(initRes.status).toBe(202);
    expect(initRes.body.data.status).toBe('pending');
    expect(initRes.body.data.settlementJournalGroupId).toBeNull();

    // Reserve balance MUST NOT be debited while transfer is pending
    const midBalances = await computeAccountScopedBalances(
      { profileId: admin.profileId, role: 'super_admin' },
      scenario.profileId,
    );
    expect(midBalances.reservedBeneficiaryBalanceMinor).toBe(80_000);
    expect(midBalances.beneficiaryPayoutLedgerMinor).toBe(0);

    // Reconcile when HePaid reports Succeeded
    stubProvider.nextGetTransferHandler = async (reference) =>
      makeTransferResult({
        providerTransferId: 'tr_pending_1',
        reference,
        amountMinor: 80_000,
        status: 'Succeeded',
      });

    const reconcileRes = await request(app)
      .post(`/api/v1/admin/payouts/${initRes.body.data.id}/reconcile`)
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(reconcileRes.status).toBe(200);
    expect(reconcileRes.body.data.status).toBe('succeeded');
    expect(reconcileRes.body.data.settlementJournalGroupId).toBeTruthy();

    const finalBalances = await computeAccountScopedBalances(
      { profileId: admin.profileId, role: 'super_admin' },
      scenario.profileId,
    );
    expect(finalBalances.reservedBeneficiaryBalanceMinor).toBe(0);
    expect(finalBalances.beneficiaryPayoutLedgerMinor).toBe(80_000);
  });

  it('3. handles failed payout cleanly without debiting reserve and permits a fresh retry attempt', async () => {
    const scenario = await makeEligibleCustomerWithReservation('failedcase', {
      beneficiaryAmountMinor: 60_000,
    });

    stubProvider.nextInitiateHandler = async (input) =>
      makeTransferResult({
        providerTransferId: 'tr_failed_1',
        reference: input.reference,
        amountMinor: input.amountMinor,
        status: 'Failed',
        failureReason: 'Destination bank unavailable in sandbox',
        completedAt: null,
      });

    const verifyRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});

    const failRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
      });
    expect(failRes.status).toBe(202);
    expect(failRes.body.data.status).toBe('failed');
    expect(failRes.body.data.failureReason).toContain(
      'Destination bank unavailable',
    );
    expect(failRes.body.data.settlementJournalGroupId).toBeNull();

    // Reservation restored to reserved_pending_payout, reserve balance untouched
    const [resRow] = await withSystemAuthDbContext((tx) =>
      tx
        .select()
        .from(beneficiaryReservations)
        .where(eq(beneficiaryReservations.id, scenario.reservationId)),
    );
    expect(resRow?.status).toBe('reserved_pending_payout');

    const balancesAfterFail = await computeAccountScopedBalances(
      { profileId: admin.profileId, role: 'super_admin' },
      scenario.profileId,
    );
    expect(balancesAfterFail.reservedBeneficiaryBalanceMinor).toBe(60_000);
    expect(balancesAfterFail.beneficiaryPayoutLedgerMinor).toBe(0);

    // Retry with a new fresh attempt now succeeds
    stubProvider.nextInitiateHandler = async (input) =>
      makeTransferResult({
        providerTransferId: 'tr_retry_ok',
        reference: input.reference,
        amountMinor: input.amountMinor,
        status: 'Succeeded',
      });

    const retryRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
      });
    expect(retryRes.status).toBe(201);
    expect(retryRes.body.data.status).toBe('succeeded');
    expect(retryRes.body.data.operationReference).not.toBe(
      failRes.body.data.operationReference,
    );
  });

  it('4. handles explicit provider 422 rejection cleanly without debiting reserve', async () => {
    const scenario = await makeEligibleCustomerWithReservation('rejectedcase', {
      beneficiaryAmountMinor: 55_000,
    });

    stubProvider.nextInitiateHandler = async () => {
      throw new PayoutProviderError(
        'Insufficient merchant payout balance',
        'INSUFFICIENT_PROVIDER_BALANCE',
        422,
        false,
        false,
      );
    };

    const verifyRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});

    const rejRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
      });
    expect(rejRes.status).toBe(422);
    expect(rejRes.body.code).toBe('INSUFFICIENT_PROVIDER_BALANCE');
    expect(rejRes.body.data.status).toBe('rejected');

    const [resRow] = await withSystemAuthDbContext((tx) =>
      tx
        .select()
        .from(beneficiaryReservations)
        .where(eq(beneficiaryReservations.id, scenario.reservationId)),
    );
    expect(resRow?.status).toBe('reserved_pending_payout');
  });

  it('5. treats provider timeout as pending (never retries with a new reference) and reconciles via GET /v1/transfers/{reference}', async () => {
    const scenario = await makeEligibleCustomerWithReservation('timeoutcase', {
      beneficiaryAmountMinor: 75_000,
    });

    stubProvider.nextInitiateHandler = async () => {
      throw new PayoutProviderError(
        'HePaid transfer timed out',
        'PROVIDER_TIMEOUT',
        504,
        true,
        true,
      );
    };

    const verifyRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});

    const timeoutRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
      });
    expect(timeoutRes.status).toBe(504);
    expect(timeoutRes.body.code).toBe('PROVIDER_TIMEOUT');
    expect(timeoutRes.body.data.status).toBe('pending');
    const opRef = timeoutRes.body.data.operationReference as string;
    const payoutId = timeoutRes.body.data.id as string;

    // Duplicate initiate attempt while uncertain transfer is pending MUST be blocked
    const dupInit = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
      });
    expect(dupInit.status).toBe(409);
    expect(stubProvider.initiateCalls).toHaveLength(1);

    // Reconcile queries HePaid with the EXACT SAME operationReference
    stubProvider.nextGetTransferHandler = async (reference) =>
      makeTransferResult({
        providerTransferId: 'tr_timeout_settled',
        reference,
        amountMinor: 75_000,
        status: 'Succeeded',
      });

    const reconcileRes = await request(app)
      .post(`/api/v1/admin/payouts/${payoutId}/reconcile`)
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(reconcileRes.status).toBe(200);
    expect(reconcileRes.body.data.status).toBe('succeeded');
    expect(stubProvider.getTransferCalls).toEqual([opRef]);
  });

  it('6. prevents duplicate payouts under concurrent initiation requests on the same reservation', async () => {
    const scenario = await makeEligibleCustomerWithReservation('concurcase', {
      beneficiaryAmountMinor: 90_000,
    });

    stubProvider.nextInitiateHandler = async (input) => {
      await new Promise((r) => setTimeout(r, 40));
      return makeTransferResult({
        providerTransferId: 'tr_concurrent_1',
        reference: input.reference,
        amountMinor: input.amountMinor,
        status: 'Succeeded',
      });
    };

    const verifyRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});

    const [r1, r2] = await Promise.all([
      request(app)
        .post(
          `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
        )
        .set('Authorization', `Bearer ${admin.sessionToken}`)
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          confirmationToken: verifyRes.body.data.confirmationToken,
          confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
        }),
      request(app)
        .post(
          `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
        )
        .set('Authorization', `Bearer ${admin.sessionToken}`)
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          confirmationToken: verifyRes.body.data.confirmationToken,
          confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
        }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);
    expect(stubProvider.initiateCalls).toHaveLength(1);

    const payoutRows = await withSystemAuthDbContext((tx) =>
      tx
        .select()
        .from(beneficiaryPayouts)
        .where(eq(beneficiaryPayouts.reservationId, scenario.reservationId)),
    );
    expect(payoutRows).toHaveLength(1);
    expect(payoutRows[0]!.status).toBe('succeeded');
  });

  it('7, 8, 9, 10. verifies transfer webhooks (duplicate dedup, invalid signature, replay >300s, and transfer.reversed compensating reversal)', async () => {
    const scenario = await makeEligibleCustomerWithReservation('webhookcase', {
      beneficiaryAmountMinor: 110_000,
    });

    stubProvider.nextInitiateHandler = async (input) =>
      makeTransferResult({
        providerTransferId: 'tr_wh_100',
        reference: input.reference,
        amountMinor: input.amountMinor,
        status: 'Pending',
        completedAt: null,
      });

    const verifyRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});

    const initRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
      });
    expect(initRes.status).toBe(202);
    const opRef = initRes.body.data.operationReference as string;

    const nowSec = Math.floor(Date.now() / 1000);
    const succeededPayload = JSON.stringify({
      id: `evt_tr_ok_${runSuffix}`,
      type: 'transfer.succeeded',
      mode: 'Test',
      createdAt: new Date().toISOString(),
      data: {
        id: 'tr_wh_100',
        reference: opRef,
        status: 'Succeeded',
        amount: 110_000,
        currency: 'NGN',
        fee: 0,
        gateway: 'monnify',
        completedAt: new Date().toISOString(),
      },
    });
    const rawSucceeded = Buffer.from(succeededPayload, 'utf8');

    // (8) Invalid signature -> 401
    const badSigRes = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set('Content-Type', 'application/json')
      .set('HePaid-Signature', `t=${nowSec},v1=${'0'.repeat(64)}`)
      .set('HePaid-Event-Id', `evt_tr_ok_${runSuffix}`)
      .set('HePaid-Event-Type', 'transfer.succeeded')
      .send(succeededPayload);
    expect(badSigRes.status).toBe(401);

    // (9) Replay attempt (>300s old) -> 401 WEBHOOK_TIMESTAMP_OUT_OF_RANGE
    const staleSig = signHePaidWebhook(
      rawSucceeded,
      TEST_WEBHOOK_SECRET,
      nowSec - 600,
    );
    const replayRes = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set('Content-Type', 'application/json')
      .set('HePaid-Signature', staleSig)
      .set('HePaid-Event-Id', `evt_tr_ok_${runSuffix}`)
      .set('HePaid-Event-Type', 'transfer.succeeded')
      .send(succeededPayload);
    expect(replayRes.status).toBe(401);
    expect(replayRes.body.code).toBe('WEBHOOK_TIMESTAMP_OUT_OF_RANGE');

    // Valid transfer.succeeded webhook settles payout
    const validSig = signHePaidWebhook(rawSucceeded, TEST_WEBHOOK_SECRET, nowSec);
    const okWhRes = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set('Content-Type', 'application/json')
      .set('HePaid-Signature', validSig)
      .set('HePaid-Event-Id', `evt_tr_ok_${runSuffix}`)
      .set('HePaid-Event-Type', 'transfer.succeeded')
      .send(succeededPayload);
    expect(okWhRes.status).toBe(200);
    expect(okWhRes.body.duplicate).toBe(false);
    expect(okWhRes.body.payoutId).toBe(initRes.body.data.id);

    // (7) Duplicate webhook -> duplicate: true, zero duplicate ledger journals
    const dupWhRes = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set('Content-Type', 'application/json')
      .set('HePaid-Signature', validSig)
      .set('HePaid-Event-Id', `evt_tr_ok_${runSuffix}`)
      .set('HePaid-Event-Type', 'transfer.succeeded')
      .send(succeededPayload);
    expect(dupWhRes.status).toBe(200);
    expect(dupWhRes.body.duplicate).toBe(true);

    const balancesAfterSettle = await computeAccountScopedBalances(
      { profileId: admin.profileId, role: 'super_admin' },
      scenario.profileId,
    );
    expect(balancesAfterSettle.reservedBeneficiaryBalanceMinor).toBe(0);
    expect(balancesAfterSettle.beneficiaryPayoutLedgerMinor).toBe(110_000);

    // (10) transfer.reversed webhook posts balanced compensating reversal journal
    const reversedPayload = JSON.stringify({
      id: `evt_tr_rev_${runSuffix}`,
      type: 'transfer.reversed',
      mode: 'Test',
      createdAt: new Date().toISOString(),
      data: {
        id: 'tr_wh_100',
        reference: opRef,
        status: 'Reversed',
        amount: 110_000,
        currency: 'NGN',
        fee: 0,
        failureReason: 'Beneficiary bank reversed credit',
      },
    });
    const rawReversed = Buffer.from(reversedPayload, 'utf8');
    const revSig = signHePaidWebhook(rawReversed, TEST_WEBHOOK_SECRET, nowSec);
    const revWhRes = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set('Content-Type', 'application/json')
      .set('HePaid-Signature', revSig)
      .set('HePaid-Event-Id', `evt_tr_rev_${runSuffix}`)
      .set('HePaid-Event-Type', 'transfer.reversed')
      .send(reversedPayload);
    expect(revWhRes.status).toBe(200);
    expect(revWhRes.body.duplicate).toBe(false);

    const balancesAfterReversal = await computeAccountScopedBalances(
      { profileId: admin.profileId, role: 'super_admin' },
      scenario.profileId,
    );
    expect(balancesAfterReversal.reservedBeneficiaryBalanceMinor).toBe(110_000);
    expect(balancesAfterReversal.beneficiaryPayoutLedgerMinor).toBe(0);

    const [payoutAfterRev] = await withSystemAuthDbContext((tx) =>
      tx
        .select()
        .from(beneficiaryPayouts)
        .where(eq(beneficiaryPayouts.id, initRes.body.data.id)),
    );
    expect(payoutAfterRev?.status).toBe('reversed');
    expect(payoutAfterRev?.settlementJournalGroupId).toBeTruthy();
    expect(payoutAfterRev?.reversalJournalGroupId).toBeTruthy();

    const [resAfterRev] = await withSystemAuthDbContext((tx) =>
      tx
        .select()
        .from(beneficiaryReservations)
        .where(eq(beneficiaryReservations.id, scenario.reservationId)),
    );
    expect(resAfterRev?.status).toBe('reserved_pending_payout');

    const whRows = await withSystemAuthDbContext((tx) =>
      tx
        .select()
        .from(paymentWebhookEvents)
        .where(
          inArray(paymentWebhookEvents.providerEventId, [
            `evt_tr_ok_${runSuffix}`,
            `evt_tr_rev_${runSuffix}`,
          ]),
        ),
    );
    expect(whRows).toHaveLength(2);
    expect(whRows.every((r) => r.processingStatus === 'processed')).toBe(true);
  });

  it('11. blocks payout when available beneficiary_reserve balance is insufficient', async () => {
    const scenario = await makeEligibleCustomerWithReservation(
      'insuffcase',
      { beneficiaryAmountMinor: 100_000 },
    );

    const verifyRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(verifyRes.status).toBe(200);

    // Drain 50,000 kobo from beneficiary_reserve via a balanced reversal journal so reserve < 100,000
    await withSystemAuthDbContext(async (tx) => {
      await postDoubleEntryJournal(tx, {
        journalType: 'reversal',
        currency: 'NGN',
        legs: [
          {
            ownerScope: 'customer',
            profileId: scenario.profileId,
            reference: `DRN-DR-${Date.now()}`,
            direction: 'debit',
            entryType: 'reversal',
            category: 'Reserve Adjustment',
            destinationType: 'beneficiary_reserve',
            destinationId: scenario.beneficiaryId,
            destinationLabel: 'Beneficiary Reserve',
            amountMinor: 50_000,
          },
          {
            ownerScope: 'customer',
            profileId: scenario.profileId,
            reference: `DRN-CR-${Date.now()}`,
            direction: 'credit',
            entryType: 'reversal',
            category: 'Reserve Adjustment',
            destinationType: 'salary_account',
            destinationId: scenario.salaryAccountId,
            destinationLabel: 'Salary Account',
            amountMinor: 50_000,
          },
        ],
      });
    });

    const initRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
      });
    expect(initRes.status).toBe(409);
    expect(initRes.body.code).toBe('INSUFFICIENT_BENEFICIARY_RESERVE');
    expect(stubProvider.initiateCalls).toHaveLength(0);
  });

  it('12. enforces admin-only RBAC (401/403), rejects tampered/wrong-admin confirmation tokens, and rejects mismatched beneficiary names', async () => {
    const scenario = await makeEligibleCustomerWithReservation('rbaccse', {
      beneficiaryAmountMinor: 50_000,
    });

    // Unauthenticated -> 401
    expect((await request(app).get('/api/v1/admin/payouts')).status).toBe(401);
    expect((await request(app).get('/api/v1/admin/payouts/banks')).status).toBe(
      401,
    );

    // Authenticated customer -> 403 on all admin payout endpoints
    expect(
      (
        await request(app)
          .get('/api/v1/admin/payouts')
          .set('Authorization', `Bearer ${scenario.sessionToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(
            `/api/v1/admin/payouts/reservations/${scenario.reservationId}/verify-beneficiary`,
          )
          .set('Authorization', `Bearer ${scenario.sessionToken}`)
          .set('X-Requested-With', 'PaySplitClient')
          .send({})
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(
            `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
          )
          .set('Authorization', `Bearer ${scenario.sessionToken}`)
          .set('X-Requested-With', 'PaySplitClient')
          .send({
            confirmationToken: 'x'.repeat(32),
            confirmedBeneficiaryName: 'ADAEZE TEST OKAFOR',
          })
      ).status,
    ).toBe(403);

    // Verify as primary admin
    const verifyRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(verifyRes.status).toBe(200);

    // Different admin trying to reuse primary admin's token -> 403
    const wrongAdminRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${secondAdmin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
      });
    expect(wrongAdminRes.status).toBe(403);
    expect(wrongAdminRes.body.code).toBe('CONFIRMATION_ADMIN_MISMATCH');

    // Tampered token -> 403
    const tamperedRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: `${verifyRes.body.data.confirmationToken}tamper`,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
      });
    expect(tamperedRes.status).toBe(403);
    expect(tamperedRes.body.code).toBe('INVALID_CONFIRMATION_TOKEN');

    // Mismatched confirmedBeneficiaryName -> 400
    const mismatchNameRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: 'WRONG PERSON NAME',
      });
    expect(mismatchNameRes.status).toBe(400);
    expect(mismatchNameRes.body.code).toBe(
      'BENEFICIARY_NAME_CONFIRMATION_MISMATCH',
    );

    // Client attempting to inject arbitrary amount -> 400 strict schema rejection
    const extraAmountRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${scenario.reservationId}/initiate`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken: verifyRes.body.data.confirmationToken,
        confirmedBeneficiaryName: verifyRes.body.data.verifiedAccountName,
        amountMinor: 999_999_999,
      });
    expect(extraAmountRes.status).toBe(400);
    expect(extraAmountRes.body.code).toBe('VALIDATION_ERROR');

    expect(stubProvider.initiateCalls).toHaveLength(0);

    // Ensure no ledger transaction was posted for blocked attempts
    const txs = await withSystemAuthDbContext((tx) =>
      tx
        .select()
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.profileId, scenario.profileId)),
    );
    expect(txs.some((t) => t.destinationType === 'beneficiary')).toBe(false);
  });
});
