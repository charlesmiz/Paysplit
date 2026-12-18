import crypto from 'node:crypto';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import {
  withActorDbContext,
  withSystemAuthDbContext,
  type PaySplitDbTx,
} from '../../db/index.ts';
import {
  allocationExecutions,
  beneficiaries,
  beneficiaryPayouts,
  beneficiaryReservations,
  profiles,
} from '../../db/schema.ts';
import { validateStrongHmacSecret } from '../../lib/security/app-mode.ts';
import { consumeDbRateLimit } from '../../lib/security/rate-limit.ts';
import {
  maskIdentityNumber,
  redactSensitiveText,
} from '../../lib/security/redaction.ts';
import type {
  AdminBeneficiaryPayoutDTO,
  AdminPayoutReservationItemDTO,
  AdminPayoutsOverviewDTO,
  BeneficiaryBankVerificationDTO,
  CustomerBankVerificationDTO,
  PayoutBankOptionDTO,
  UserRole,
} from '../../shared/types/domain.ts';
import {
  computeAccountScopedBalancesInTx,
  postDoubleEntryJournal,
} from '../finance/ledger.service.ts';
import { notifyCustomerByProfileId } from '../users/users.service.ts';
import {
  PayoutProviderError,
  type NormalizedTransferWebhookEvent,
  type ProviderTransferResult,
} from './payout-provider.interface.ts';
import { getExternalPayoutProvider } from './payout-provider.registry.ts';

const FALLBACK_NIGERIAN_BANKS: PayoutBankOptionDTO[] = [
  { code: '044', name: 'Access Bank', logoUrl: null },
  { code: '050', name: 'Ecobank Nigeria', logoUrl: null },
  { code: '070', name: 'Fidelity Bank', logoUrl: null },
  { code: '011', name: 'First Bank of Nigeria', logoUrl: null },
  { code: '214', name: 'First City Monument Bank (FCMB)', logoUrl: null },
  { code: '058', name: 'Guaranty Trust Bank (GTBank)', logoUrl: null },
  { code: '301', name: 'Jaiz Bank', logoUrl: null },
  { code: '082', name: 'Keystone Bank', logoUrl: null },
  { code: '50211', name: 'Kuda Bank', logoUrl: null },
  { code: '50515', name: 'Moniepoint MFB', logoUrl: null },
  { code: '999992', name: 'OPay', logoUrl: null },
  { code: '999991', name: 'PalmPay', logoUrl: null },
  { code: '076', name: 'Polaris Bank', logoUrl: null },
  { code: '101', name: 'Providus Bank', logoUrl: null },
  { code: '221', name: 'Stanbic IBTC Bank', logoUrl: null },
  { code: '232', name: 'Sterling Bank', logoUrl: null },
  { code: '032', name: 'Union Bank of Nigeria', logoUrl: null },
  { code: '033', name: 'United Bank for Africa (UBA)', logoUrl: null },
  { code: '035', name: 'Wema Bank', logoUrl: null },
  { code: '057', name: 'Zenith Bank', logoUrl: null },
];

type AdminActor = { profileId: string; role: UserRole };

const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

export class PayoutServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
    public readonly payout?: AdminBeneficiaryPayoutDTO,
  ) {
    super(message);
    this.name = 'PayoutServiceError';
  }
}

interface SignedConfirmationPayload {
  v: 1;
  reservationId: string;
  adminProfileId: string;
  beneficiaryId: string;
  bankCode: string;
  bankName: string;
  accountNumberMasked: string;
  verifiedAccountName: string;
  amountMinor: number;
  currency: string;
  providerMode: 'Test' | 'Live';
  verifiedAt: string;
  exp: number;
}

function requireConfirmationSigningKey(): Buffer {
  const validation = validateStrongHmacSecret(
    process.env['PAYOUT_CONFIRMATION_HMAC_SECRET'],
    32,
  );
  if (!validation.valid) {
    throw new PayoutServiceError(
      validation.reason === 'missing'
        ? 'Payout confirmation signing secret (PAYOUT_CONFIRMATION_HMAC_SECRET) is not configured on this server.'
        : 'Payout confirmation signing secret (PAYOUT_CONFIRMATION_HMAC_SECRET) must be at least 32 characters long.',
      503,
      'PAYOUT_CONFIRMATION_SECRET_UNCONFIGURED',
    );
  }
  return crypto
    .createHash('sha256')
    .update(`payout-confirm:${validation.secret}`)
    .digest();
}

function signConfirmationToken(payload: SignedConfirmationPayload): string {
  const signingKey = requireConfirmationSigningKey();
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', signingKey)
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

function verifyConfirmationToken(
  token: string,
  expectedReservationId: string,
  expectedAdminProfileId: string,
): SignedConfirmationPayload {
  const signingKey = requireConfirmationSigningKey();
  const parts = token.trim().split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new PayoutServiceError(
      'Invalid beneficiary confirmation token. Please re-verify beneficiary bank details before initiating payout.',
      400,
      'INVALID_CONFIRMATION_TOKEN',
    );
  }

  const [body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', signingKey)
    .update(body)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (
    sigBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(sigBuf, expectedBuf)
  ) {
    throw new PayoutServiceError(
      'Beneficiary confirmation token signature is invalid. Please re-verify beneficiary bank details.',
      403,
      'INVALID_CONFIRMATION_TOKEN',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new PayoutServiceError(
      'Beneficiary confirmation token payload is corrupted.',
      400,
      'INVALID_CONFIRMATION_TOKEN',
    );
  }

  const payload = parsed as Partial<SignedConfirmationPayload>;
  if (
    payload.v !== 1 ||
    typeof payload.reservationId !== 'string' ||
    typeof payload.adminProfileId !== 'string' ||
    typeof payload.bankCode !== 'string' ||
    typeof payload.verifiedAccountName !== 'string' ||
    typeof payload.amountMinor !== 'number' ||
    typeof payload.exp !== 'number'
  ) {
    throw new PayoutServiceError(
      'Beneficiary confirmation token payload is incomplete.',
      400,
      'INVALID_CONFIRMATION_TOKEN',
    );
  }

  if (Date.now() > payload.exp) {
    throw new PayoutServiceError(
      'Beneficiary bank verification has expired. Please re-verify beneficiary bank details before initiating payout.',
      409,
      'CONFIRMATION_EXPIRED',
    );
  }

  if (payload.reservationId !== expectedReservationId) {
    throw new PayoutServiceError(
      'Confirmation token does not match the selected beneficiary reservation.',
      403,
      'CONFIRMATION_RESERVATION_MISMATCH',
    );
  }

  if (payload.adminProfileId !== expectedAdminProfileId) {
    throw new PayoutServiceError(
      'Confirmation token was issued to a different administrator session. Please re-verify beneficiary bank details.',
      403,
      'CONFIRMATION_ADMIN_MISMATCH',
    );
  }

  return payload as SignedConfirmationPayload;
}

function assertAdminActor(actor: AdminActor): void {
  if (actor.role !== 'admin' && actor.role !== 'super_admin') {
    throw new PayoutServiceError(
      'Administrator privileges are required for external beneficiary payout operations.',
      403,
      'FORBIDDEN',
    );
  }
}

function isUndefinedTableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; cause?: { code?: unknown }; message?: unknown };
  const pgCode = e.code ?? e.cause?.code;
  if (pgCode === '42P01') return true;
  if (
    typeof e.message === 'string' &&
    e.message.toLowerCase().includes('beneficiary_payouts') &&
    e.message.toLowerCase().includes('does not exist')
  ) {
    return true;
  }
  return false;
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; cause?: { code?: unknown } };
  return (e.code ?? e.cause?.code) === '23505';
}

function normalizeNameForComparison(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function buildOperationReference(payoutId: string): string {
  // Strictly matches HePaid pattern ^[A-Za-z0-9_.:-]+$ and <= 100 chars
  return `ps-pay-${payoutId.replace(/-/g, '')}`;
}

function mapPayoutRow(
  row: typeof beneficiaryPayouts.$inferSelect,
  profileNames: Map<string, { name: string; email: string }>,
): AdminBeneficiaryPayoutDTO {
  const customer = profileNames.get(row.profileId);
  const initiator = profileNames.get(row.initiatedByProfileId);
  return {
    id: row.id,
    reservationId: row.reservationId,
    profileId: row.profileId,
    customerName: customer?.name ?? 'Customer',
    customerEmail: customer?.email ?? '',
    allocationExecutionId: row.allocationExecutionId,
    inflowId: row.inflowId,
    providerName: row.providerName,
    operationReference: row.operationReference,
    providerTransferId: row.providerTransferId,
    providerReference: row.providerReference,
    providerMode: row.providerMode,
    providerGateway: row.providerGateway,
    verifiedBankCode: row.verifiedBankCode,
    verifiedBankName: row.verifiedBankName,
    verifiedAccountNumberMasked: row.verifiedAccountNumberMasked,
    verifiedAccountName: row.verifiedAccountName,
    amountMinor: Number(row.amountMinor),
    providerFeeMinor: Number(row.providerFeeMinor),
    currency: row.currency,
    narration: row.narration,
    status: row.status,
    initiatedByName: initiator?.name ?? 'Administrator',
    initiatedAt: row.initiatedAt.toISOString(),
    lastReconciledAt: row.lastReconciledAt
      ? row.lastReconciledAt.toISOString()
      : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    failureCode: row.failureCode,
    failureReason: row.failureReason,
    settlementJournalGroupId: row.settlementJournalGroupId,
    reversalJournalGroupId: row.reversalJournalGroupId,
  };
}

async function loadPayoutDtoById(
  payoutId: string,
): Promise<AdminBeneficiaryPayoutDTO | null> {
  return withSystemAuthDbContext(async (tx) => {
    const [row] = await tx
      .select()
      .from(beneficiaryPayouts)
      .where(eq(beneficiaryPayouts.id, payoutId))
      .limit(1);
    if (!row) return null;

    const profileIds = Array.from(
      new Set([row.profileId, row.initiatedByProfileId]),
    );
    const profRows = await tx
      .select({
        id: profiles.id,
        firstName: profiles.firstName,
        lastName: profiles.lastName,
        email: profiles.email,
      })
      .from(profiles)
      .where(inArray(profiles.id, profileIds));

    const map = new Map(
      profRows.map((p) => [
        p.id,
        { name: `${p.firstName} ${p.lastName}`.trim(), email: p.email },
      ]),
    );
    return mapPayoutRow(row, map);
  });
}

// ============================================================================
// 1. Admin Payouts Overview & Bank List
// ============================================================================

export async function listPayoutBanksForAdmin(
  actor: AdminActor,
): Promise<PayoutBankOptionDTO[]> {
  assertAdminActor(actor);
  const provider = getExternalPayoutProvider();
  try {
    return await provider.listBanks('NGN');
  } catch (error) {
    if (error instanceof PayoutProviderError) {
      throw new PayoutServiceError(error.message, error.statusCode, error.code);
    }
    throw error;
  }
}

/**
 * PRD v1.2 FR-12: Bank directory for authenticated customers adding beneficiaries.
 * Uses HePaid live/sandbox directory when configured, falling back gracefully to standard
 * Nigerian commercial & digital banks when provider keys are not configured.
 */
export async function listBanksForCustomer(actor: {
  profileId: string;
  role: UserRole;
}): Promise<{
  banks: PayoutBankOptionDTO[];
  providerConfigured: boolean;
  providerName: string;
}> {
  if (!actor.profileId) {
    throw new PayoutServiceError('Authentication required.', 401, 'UNAUTHORIZED');
  }
  const provider = getExternalPayoutProvider();
  if (!provider.isConfigured()) {
    return {
      banks: FALLBACK_NIGERIAN_BANKS,
      providerConfigured: false,
      providerName: provider.providerName,
    };
  }
  try {
    const banks = await provider.listBanks('NGN');
    return {
      banks: banks.length > 0 ? banks : FALLBACK_NIGERIAN_BANKS,
      providerConfigured: true,
      providerName: provider.providerName,
    };
  } catch {
    return {
      banks: FALLBACK_NIGERIAN_BANKS,
      providerConfigured: false,
      providerName: provider.providerName,
    };
  }
}

/**
 * PRD v1.2 FR-12: Customer-facing beneficiary bank account name lookup (NUBAN resolution).
 * Rate-limited per customer; returns structured 503 when HePaid is unconfigured so the UI
 * can fall back to manual account-name entry cleanly.
 */
export async function verifyCustomerBeneficiaryBankAccount(
  actor: { profileId: string; role: UserRole },
  input: { bankCode: string; accountNumber: string; bankName?: string },
): Promise<CustomerBankVerificationDTO> {
  const rate = await consumeDbRateLimit(
    `customer-bank-verify:${actor.profileId}`,
    20,
    1000 * 60 * 15,
  );
  if (!rate.allowed) {
    throw new PayoutServiceError(
      `Too many bank account lookups. Please try again in ${Math.ceil(rate.retryAfterSeconds / 60)} minute(s).`,
      429,
      'RATE_LIMITED',
    );
  }

  const bankCode = input.bankCode.trim();
  const accountNumber = input.accountNumber.trim().replace(/\s+/g, '');

  if (!/^\d{3,6}$/.test(bankCode)) {
    throw new PayoutServiceError(
      'Select a valid Nigerian bank before verifying the account number.',
      400,
      'INVALID_BANK_CODE',
    );
  }
  if (!/^\d{10}$/.test(accountNumber)) {
    throw new PayoutServiceError(
      'Enter a valid 10-digit Nigerian bank account number (NUBAN).',
      400,
      'INVALID_ACCOUNT_NUMBER',
    );
  }

  const provider = getExternalPayoutProvider();
  if (!provider.isConfigured()) {
    throw new PayoutServiceError(
      'Automated bank account verification is currently unavailable on this server. You can enter the beneficiary account name manually.',
      503,
      'BANK_VERIFICATION_UNAVAILABLE',
    );
  }

  try {
    const resolved = await provider.resolveBankAccount({
      bankCode,
      accountNumber,
      currency: 'NGN',
    });
    const fallbackBankName =
      FALLBACK_NIGERIAN_BANKS.find((b) => b.code === bankCode)?.name ??
      input.bankName ??
      'Nigerian Bank';
    return {
      bankCode: resolved.bankCode,
      bankName: resolved.bankName || fallbackBankName,
      accountNumber,
      accountNumberMasked: maskIdentityNumber(accountNumber),
      accountName: resolved.accountName,
      providerMode: resolved.providerMode,
    };
  } catch (error) {
    if (error instanceof PayoutProviderError) {
      throw new PayoutServiceError(error.message, error.statusCode, error.code);
    }
    throw error;
  }
}

export async function listAdminPayoutsOverview(
  actor: AdminActor,
): Promise<AdminPayoutsOverviewDTO> {
  assertAdminActor(actor);

  const provider = getExternalPayoutProvider();
  const configStatus = provider.getConfigurationStatus();

  let availableBalanceMinor: number | null = null;
  let inTransitBalanceMinor: number | null = null;
  let balanceCurrency = 'NGN';

  if (configStatus.configured) {
    try {
      const balances = await provider.getBalances();
      const ngn =
        balances.find((b) => b.currency === 'NGN' && b.mode === 'Test') ??
        balances.find((b) => b.currency === 'NGN') ??
        balances[0];
      if (ngn) {
        availableBalanceMinor = ngn.availableMinor;
        inTransitBalanceMinor = ngn.inTransitMinor;
        balanceCurrency = ngn.currency;
      }
    } catch {
      // Non-fatal: surface overview even if live balance query fails transiently
    }
  }

  let migrationRequired = false;
  let migrationNotice: string | null = null;

  const dbData = await withActorDbContext(actor, async (tx) => {
    const [resRows, execRows, profRows, benRows] = await Promise.all([
      tx
        .select()
        .from(beneficiaryReservations)
        .orderBy(desc(beneficiaryReservations.reservedAt))
        .limit(100),
      tx
        .select({
          id: allocationExecutions.id,
          status: allocationExecutions.status,
        })
        .from(allocationExecutions),
      tx
        .select({
          id: profiles.id,
          firstName: profiles.firstName,
          lastName: profiles.lastName,
          email: profiles.email,
        })
        .from(profiles),
      tx
        .select({
          id: beneficiaries.id,
          bankCode: beneficiaries.bankCode,
          bankName: beneficiaries.bankName,
        })
        .from(beneficiaries),
    ]);

    let payoutRows: Array<typeof beneficiaryPayouts.$inferSelect> = [];
    try {
      payoutRows = await tx
        .select()
        .from(beneficiaryPayouts)
        .orderBy(desc(beneficiaryPayouts.createdAt))
        .limit(100);
    } catch (err) {
      if (isUndefinedTableError(err)) {
        migrationRequired = true;
        migrationNotice =
          'Database migration 0004_beneficiary_payouts.sql has not been applied to this database yet. Apply migration 0004 before initiating live payouts.';
      } else {
        throw err;
      }
    }

    const uniqueProfileIds = Array.from(new Set(resRows.map((r) => r.profileId)));
    const balancesByProfile = new Map<string, Record<string, number>>();
    for (const pid of uniqueProfileIds) {
      const bal = await computeAccountScopedBalancesInTx(tx, pid);
      balancesByProfile.set(pid, bal.reservedBeneficiaryBalancesById);
    }

    return { resRows, execRows, profRows, benRows, payoutRows, balancesByProfile };
  });

  const profileMap = new Map(
    dbData.profRows.map((p) => [
      p.id,
      { name: `${p.firstName} ${p.lastName}`.trim(), email: p.email },
    ]),
  );
  const execStatusMap = new Map(dbData.execRows.map((e) => [e.id, e.status]));
  const benBankCodeMap = new Map(
    dbData.benRows.map((b) => [b.id, b.bankCode]),
  );

  const mappedPayouts = dbData.payoutRows.map((row) =>
    mapPayoutRow(row, profileMap),
  );
  const latestPayoutByReservation = new Map<string, AdminBeneficiaryPayoutDTO>();
  for (const p of mappedPayouts) {
    if (!latestPayoutByReservation.has(p.reservationId)) {
      latestPayoutByReservation.set(p.reservationId, p);
    }
  }

  const reservations: AdminPayoutReservationItemDTO[] = dbData.resRows.map(
    (res) => {
      const owner = profileMap.get(res.profileId);
      const allocStatus =
        execStatusMap.get(res.allocationExecutionId) ?? 'failed';
      const benId = res.beneficiaryId ?? res.beneficiaryIdSnapshot;
      const availableReserveMinor =
        dbData.balancesByProfile.get(res.profileId)?.[benId] ?? 0;
      const latestPayout = latestPayoutByReservation.get(res.id) ?? null;

      let eligibleForPayout = true;
      let ineligibilityReason: string | null = null;

      if (migrationRequired) {
        eligibleForPayout = false;
        ineligibilityReason = 'Migration 0004 required before payout initiation';
      } else if (
        allocStatus !== 'completed' &&
        allocStatus !== 'partially_completed'
      ) {
        eligibleForPayout = false;
        ineligibilityReason = `Allocation status is ${allocStatus}`;
      } else if (res.status === 'paid') {
        eligibleForPayout = false;
        ineligibilityReason = 'Already settled';
      } else if (res.status === 'payout_initiated') {
        eligibleForPayout = false;
        ineligibilityReason = 'Payout currently in flight — reconcile status';
      } else if (res.status !== 'reserved_pending_payout') {
        eligibleForPayout = false;
        ineligibilityReason = `Reservation status is ${res.status}`;
      } else if (
        latestPayout &&
        ['initiated', 'pending', 'processing', 'succeeded'].includes(
          latestPayout.status,
        )
      ) {
        eligibleForPayout = false;
        ineligibilityReason = `Existing payout is ${latestPayout.status}`;
      } else if (availableReserveMinor < Number(res.amountMinor)) {
        eligibleForPayout = false;
        ineligibilityReason = 'Insufficient beneficiary reserve balance';
      } else if (!res.beneficiaryId) {
        eligibleForPayout = false;
        ineligibilityReason = 'Linked beneficiary record was removed';
      }

      return {
        reservationId: res.id,
        profileId: res.profileId,
        customerName: owner?.name ?? 'Customer',
        customerEmail: owner?.email ?? '',
        allocationExecutionId: res.allocationExecutionId,
        allocationExecutionStatus: allocStatus,
        inflowId: res.inflowId,
        ruleName: res.ruleNameSnapshot,
        beneficiaryId: benId,
        beneficiaryName: res.beneficiaryNameSnapshot,
        bankName: res.bankNameSnapshot,
        bankCode:
          (res.beneficiaryId ? benBankCodeMap.get(res.beneficiaryId) : null) ??
          res.bankCodeSnapshot ??
          null,
        accountNumberMasked: res.accountNumberMaskedSnapshot,
        amountMinor: Number(res.amountMinor),
        currency: res.currency,
        status: res.status,
        availableReserveMinor,
        eligibleForPayout,
        ineligibilityReason,
        reservedAt: res.reservedAt.toISOString(),
        settledAt: res.settledAt ? res.settledAt.toISOString() : null,
        latestPayout,
      };
    },
  );

  const eligibleRes = reservations.filter((r) => r.eligibleForPayout);
  const inFlightPayouts = mappedPayouts.filter((p) =>
    ['initiated', 'pending', 'processing'].includes(p.status),
  );
  const settledPayouts = mappedPayouts.filter((p) => p.status === 'succeeded');
  const failedOrRejected = mappedPayouts.filter((p) =>
    ['failed', 'rejected', 'reversed'].includes(p.status),
  );

  return {
    provider: {
      name: configStatus.providerName,
      configured: configStatus.configured,
      webhookConfigured: configStatus.webhookConfigured,
      environment: configStatus.environment,
      sandboxOnlyEnforced: configStatus.sandboxOnlyEnforced,
      availableBalanceMinor,
      inTransitBalanceMinor,
      balanceCurrency,
      missingEnvVars: configStatus.missingEnvVars,
      diagnosticCode: configStatus.diagnosticCode,
      diagnosticMessage: configStatus.diagnosticMessage,
      appMode: configStatus.appMode,
    },
    migrationRequired,
    migrationNotice,
    summary: {
      eligibleReservationsCount: eligibleRes.length,
      eligibleReservationsMinor: eligibleRes.reduce(
        (sum, r) => sum + r.amountMinor,
        0,
      ),
      inFlightPayoutsCount: inFlightPayouts.length,
      inFlightPayoutsMinor: inFlightPayouts.reduce(
        (sum, p) => sum + p.amountMinor,
        0,
      ),
      settledPayoutsCount: settledPayouts.length,
      settledPayoutsMinor: settledPayouts.reduce(
        (sum, p) => sum + p.amountMinor,
        0,
      ),
      failedOrRejectedCount: failedOrRejected.length,
    },
    reservations,
    payouts: mappedPayouts,
  };
}

// ============================================================================
// 2. Stage 3–4: Verify Beneficiary Bank Account via HePaid for Admin Confirmation
// ============================================================================

export async function verifyBeneficiaryForPayout(
  actor: AdminActor,
  input: { reservationId: string; bankCode?: string },
): Promise<BeneficiaryBankVerificationDTO> {
  assertAdminActor(actor);

  const provider = getExternalPayoutProvider();
  if (!provider.isConfigured()) {
    const cfg = provider.getConfigurationStatus();
    const isSandboxRestriction =
      cfg.diagnosticCode !== undefined &&
      cfg.diagnosticCode !== 'HEPAID_MISSING_CREDENTIALS';
    throw new PayoutServiceError(
      cfg.diagnosticMessage ??
        'HePaid sandbox payout provider is not configured on this server.',
      isSandboxRestriction ? 403 : 503,
      isSandboxRestriction ? 'SANDBOX_ONLY_ENFORCED' : 'PROVIDER_NOT_CONFIGURED',
    );
  }

  // Load reservation, allocation status, reserve balance, and server-side beneficiary account number
  const loaded = await withSystemAuthDbContext(async (tx) => {
    const [reservation] = await tx
      .select()
      .from(beneficiaryReservations)
      .where(eq(beneficiaryReservations.id, input.reservationId))
      .limit(1);

    if (!reservation) {
      throw new PayoutServiceError(
        'Beneficiary reservation not found.',
        404,
        'RESERVATION_NOT_FOUND',
      );
    }

    const [execution] = await tx
      .select({ status: allocationExecutions.status })
      .from(allocationExecutions)
      .where(eq(allocationExecutions.id, reservation.allocationExecutionId))
      .limit(1);

    if (
      !execution ||
      (execution.status !== 'completed' &&
        execution.status !== 'partially_completed')
    ) {
      throw new PayoutServiceError(
        'Cannot pay out a reservation whose salary allocation execution is not completed.',
        409,
        'ALLOCATION_NOT_COMPLETED',
      );
    }

    if (reservation.status !== 'reserved_pending_payout') {
      throw new PayoutServiceError(
        `Reservation is not eligible for payout (current status: ${reservation.status}).`,
        409,
        'RESERVATION_NOT_ELIGIBLE',
      );
    }

    // Check existing active/settled payout
    try {
      const existingActive = await tx
        .select({ id: beneficiaryPayouts.id, status: beneficiaryPayouts.status })
        .from(beneficiaryPayouts)
        .where(
          and(
            eq(beneficiaryPayouts.reservationId, reservation.id),
            inArray(beneficiaryPayouts.status, [
              'initiated',
              'pending',
              'processing',
              'succeeded',
            ]),
          ),
        )
        .limit(1);

      if (existingActive.length > 0) {
        throw new PayoutServiceError(
          `A payout for this reservation is already ${existingActive[0].status}.`,
          409,
          'PAYOUT_ALREADY_IN_FLIGHT_OR_SETTLED',
        );
      }
    } catch (err) {
      if (err instanceof PayoutServiceError) throw err;
      if (isUndefinedTableError(err)) {
        throw new PayoutServiceError(
          'Database migration 0004_beneficiary_payouts.sql must be applied before initiating external payouts.',
          503,
          'PAYOUT_MIGRATION_REQUIRED',
        );
      }
      throw err;
    }

    const benId = reservation.beneficiaryId ?? reservation.beneficiaryIdSnapshot;
    const balances = await computeAccountScopedBalancesInTx(
      tx,
      reservation.profileId,
    );
    const reserveForBeneficiary =
      balances.reservedBeneficiaryBalancesById[benId] ?? 0;

    if (
      balances.reservedBeneficiaryBalanceMinor < Number(reservation.amountMinor) ||
      reserveForBeneficiary < Number(reservation.amountMinor)
    ) {
      throw new PayoutServiceError(
        'Insufficient confirmed funds in beneficiary_reserve to cover this payout.',
        409,
        'INSUFFICIENT_BENEFICIARY_RESERVE',
      );
    }

    if (!reservation.beneficiaryId) {
      throw new PayoutServiceError(
        'Beneficiary bank details are unavailable because the beneficiary record no longer exists.',
        409,
        'BENEFICIARY_DETAILS_UNAVAILABLE',
      );
    }

    const [beneficiary] = await tx
      .select()
      .from(beneficiaries)
      .where(eq(beneficiaries.id, reservation.beneficiaryId))
      .limit(1);

    if (!beneficiary) {
      throw new PayoutServiceError(
        'Beneficiary bank details could not be loaded.',
        404,
        'BENEFICIARY_DETAILS_UNAVAILABLE',
      );
    }

    return { reservation, beneficiary };
  });

  // Resolve numeric bankCode (override -> saved bankCode -> snapshot -> HePaid /v1/banks name lookup)
  let resolvedBankCode =
    input.bankCode?.trim() ||
    loaded.beneficiary.bankCode?.trim() ||
    loaded.reservation.bankCodeSnapshot?.trim() ||
    '';

  let resolvedBankName = loaded.beneficiary.bankName || loaded.reservation.bankNameSnapshot;

  if (!resolvedBankCode || !/^\d{3,6}$/.test(resolvedBankCode)) {
    const banks = await provider.listBanks(loaded.reservation.currency);
    const targetName = resolvedBankName.trim().toLowerCase();
    const matchedBank =
      banks.find((b) => b.name.trim().toLowerCase() === targetName) ??
      banks.find(
        (b) =>
          b.name.trim().toLowerCase().includes(targetName) ||
          targetName.includes(b.name.trim().toLowerCase()),
      );
    if (matchedBank) {
      resolvedBankCode = matchedBank.code;
      resolvedBankName = matchedBank.name;
    }
  }

  if (!resolvedBankCode || !/^\d{3,6}$/.test(resolvedBankCode)) {
    throw new PayoutServiceError(
      'Beneficiary bank code is missing or invalid. Select the destination bank from the HePaid bank directory and retry verification.',
      422,
      'BANK_CODE_REQUIRED',
    );
  }

  let resolvedAccount;
  try {
    resolvedAccount = await provider.resolveBankAccount({
      bankCode: resolvedBankCode,
      accountNumber: loaded.beneficiary.accountNumber,
      currency: loaded.reservation.currency,
    });
  } catch (error) {
    if (error instanceof PayoutProviderError) {
      throw new PayoutServiceError(error.message, error.statusCode, error.code);
    }
    throw error;
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS);
  const finalBankName = resolvedAccount.bankName || resolvedBankName;
  const maskedAcct = maskIdentityNumber(loaded.beneficiary.accountNumber);

  const tokenPayload: SignedConfirmationPayload = {
    v: 1,
    reservationId: loaded.reservation.id,
    adminProfileId: actor.profileId,
    beneficiaryId: loaded.beneficiary.id,
    bankCode: resolvedAccount.bankCode,
    bankName: finalBankName,
    accountNumberMasked: maskedAcct,
    verifiedAccountName: resolvedAccount.accountName,
    amountMinor: Number(loaded.reservation.amountMinor),
    currency: loaded.reservation.currency,
    providerMode: resolvedAccount.providerMode,
    verifiedAt: now.toISOString(),
    exp: expiresAt.getTime(),
  };

  return {
    reservationId: loaded.reservation.id,
    beneficiaryId: loaded.beneficiary.id,
    bankCode: resolvedAccount.bankCode,
    bankName: finalBankName,
    accountNumberMasked: maskedAcct,
    savedAccountName: loaded.reservation.beneficiaryNameSnapshot,
    verifiedAccountName: resolvedAccount.accountName,
    exactNameMatch:
      normalizeNameForComparison(resolvedAccount.accountName) ===
      normalizeNameForComparison(loaded.reservation.beneficiaryNameSnapshot),
    amountMinor: Number(loaded.reservation.amountMinor),
    currency: loaded.reservation.currency,
    verifiedAt: now.toISOString(),
    confirmationExpiresAt: expiresAt.toISOString(),
    confirmationToken: signConfirmationToken(tokenPayload),
    providerMode: resolvedAccount.providerMode,
  };
}

// ============================================================================
// 3. Atomic Provider Transfer Outcome Reconciliation (Shared by Init, Poll, Webhook)
// ============================================================================

async function applyProviderTransferOutcomeInTx(
  tx: PaySplitDbTx,
  payoutId: string,
  transfer: ProviderTransferResult,
): Promise<typeof beneficiaryPayouts.$inferSelect> {
  const [payout] = await tx
    .select()
    .from(beneficiaryPayouts)
    .where(eq(beneficiaryPayouts.id, payoutId))
    .for('update')
    .limit(1);

  if (!payout) {
    throw new PayoutServiceError(
      'Beneficiary payout record not found.',
      404,
      'PAYOUT_NOT_FOUND',
    );
  }

  const [reservation] = await tx
    .select()
    .from(beneficiaryReservations)
    .where(eq(beneficiaryReservations.id, payout.reservationId))
    .for('update')
    .limit(1);

  if (!reservation) {
    throw new PayoutServiceError(
      'Linked beneficiary reservation not found.',
      404,
      'RESERVATION_NOT_FOUND',
    );
  }

  const now = new Date();

  // Guard amount/currency tampering or provider mismatch before ever settling
  if (
    transfer.amountMinor !== Number(payout.amountMinor) ||
    transfer.currency.toUpperCase() !== payout.currency.toUpperCase()
  ) {
    const [flagged] = await tx
      .update(beneficiaryPayouts)
      .set({
        status: 'pending',
        providerTransferId: transfer.providerTransferId ?? payout.providerTransferId,
        providerReference: transfer.reference ?? payout.providerReference,
        failureCode: 'PROVIDER_AMOUNT_OR_CURRENCY_MISMATCH',
        failureReason: `Provider reported ${transfer.amountMinor} ${transfer.currency} but expected ${payout.amountMinor} ${payout.currency}. Manual review required.`,
        lastReconciledAt: now,
        updatedAt: now,
      })
      .where(eq(beneficiaryPayouts.id, payout.id))
      .returning();
    return flagged;
  }

  // Case 1: Transfer Succeeded -> Atomically clear beneficiary_reserve -> beneficiary
  if (transfer.status === 'Succeeded') {
    // Idempotent guard: already settled once -> never post a duplicate journal!
    if (payout.status === 'succeeded' && payout.settlementJournalGroupId) {
      const [refreshed] = await tx
        .update(beneficiaryPayouts)
        .set({
          providerTransferId:
            transfer.providerTransferId ?? payout.providerTransferId,
          providerReference: transfer.reference ?? payout.providerReference,
          providerGateway: transfer.gateway ?? payout.providerGateway,
          providerFeeMinor: transfer.feeMinor,
          lastReconciledAt: now,
          updatedAt: now,
        })
        .where(eq(beneficiaryPayouts.id, payout.id))
        .returning();
      return refreshed;
    }

    const benDestId =
      reservation.beneficiaryId ?? reservation.beneficiaryIdSnapshot;
    const payoutShort = payout.id.replace(/-/g, '').slice(0, 12).toUpperCase();
    const debitRef = `PAY-${payoutShort}-RES-DEB`;
    const creditRef = `PAY-${payoutShort}-BEN-CRD`;
    const settlementJournalId = crypto.randomUUID();

    await postDoubleEntryJournal(tx, {
      profileId: payout.profileId,
      journalGroupId: settlementJournalId,
      journalType: 'beneficiary_payout',
      currency: payout.currency,
      status: 'confirmed',
      inflowId: payout.inflowId,
      allocationExecutionId: payout.allocationExecutionId,
      providerReference: transfer.reference,
      description: `Settled external beneficiary payout ${payout.operationReference} (${transfer.providerTransferId})`,
      occurredAt: transfer.completedAt ?? now,
      legs: [
        {
          ownerScope: 'customer',
          profileId: payout.profileId,
          reference: debitRef,
          direction: 'debit',
          entryType: 'beneficiary_payout',
          category: 'Beneficiary Payout Settlement',
          destinationType: 'beneficiary_reserve',
          destinationId: benDestId,
          destinationLabel: `${payout.verifiedAccountName} (${payout.verifiedBankName}) [Reserve Cleared]`,
          amountMinor: Number(payout.amountMinor),
          status: 'confirmed',
          inflowId: payout.inflowId,
          allocationExecutionId: payout.allocationExecutionId,
          providerReference: transfer.reference,
          narration: `Cleared beneficiary reserve for settled payout ${payout.operationReference}`,
        },
        {
          ownerScope: 'customer',
          profileId: payout.profileId,
          reference: creditRef,
          direction: 'credit',
          entryType: 'beneficiary_payout',
          category: 'Beneficiary Payout',
          destinationType: 'beneficiary',
          destinationId: benDestId,
          destinationLabel: `${payout.verifiedAccountName} (${payout.verifiedBankName} ${payout.verifiedAccountNumberMasked})`,
          amountMinor: Number(payout.amountMinor),
          status: 'confirmed',
          inflowId: payout.inflowId,
          allocationExecutionId: payout.allocationExecutionId,
          providerReference: transfer.reference,
          narration: payout.narration,
        },
      ],
    });

    await tx
      .update(beneficiaryReservations)
      .set({
        status: 'paid',
        settledAt: transfer.completedAt ?? now,
        updatedAt: now,
      })
      .where(eq(beneficiaryReservations.id, reservation.id));

    const [settledPayout] = await tx
      .update(beneficiaryPayouts)
      .set({
        status: 'succeeded',
        providerTransferId: transfer.providerTransferId,
        providerReference: transfer.reference,
        providerMode: transfer.mode ?? payout.providerMode,
        providerGateway: transfer.gateway ?? payout.providerGateway,
        providerFeeMinor: transfer.feeMinor,
        settlementJournalGroupId: settlementJournalId,
        failureCode: null,
        failureReason: null,
        completedAt: transfer.completedAt ?? now,
        lastReconciledAt: now,
        updatedAt: now,
      })
      .where(eq(beneficiaryPayouts.id, payout.id))
      .returning();

    return settledPayout;
  }

  // Case 2: Transfer Reversed (bank returned settled transfer)
  if (transfer.status === 'Reversed') {
    let reversalJournalId = payout.reversalJournalGroupId;

    if (payout.settlementJournalGroupId && !reversalJournalId) {
      const benDestId =
        reservation.beneficiaryId ?? reservation.beneficiaryIdSnapshot;
      const payoutShort = payout.id.replace(/-/g, '').slice(0, 12).toUpperCase();
      reversalJournalId = crypto.randomUUID();

      await postDoubleEntryJournal(tx, {
        profileId: payout.profileId,
        journalGroupId: reversalJournalId,
        journalType: 'reversal',
        currency: payout.currency,
        status: 'confirmed',
        inflowId: payout.inflowId,
        allocationExecutionId: payout.allocationExecutionId,
        providerReference: transfer.reference,
        description: `Reversal of external beneficiary payout ${payout.operationReference} (${transfer.providerTransferId})`,
        occurredAt: transfer.completedAt ?? now,
        legs: [
          {
            ownerScope: 'customer',
            profileId: payout.profileId,
            reference: `REV-${payoutShort}-BEN-DEB`,
            direction: 'debit',
            entryType: 'reversal',
            category: 'Beneficiary Payout Reversal',
            destinationType: 'beneficiary',
            destinationId: benDestId,
            destinationLabel: `${payout.verifiedAccountName} (${payout.verifiedBankName} ${payout.verifiedAccountNumberMasked})`,
            amountMinor: Number(payout.amountMinor),
            status: 'confirmed',
            inflowId: payout.inflowId,
            allocationExecutionId: payout.allocationExecutionId,
            providerReference: transfer.reference,
            narration: `Reversed payout ${payout.operationReference}`,
          },
          {
            ownerScope: 'customer',
            profileId: payout.profileId,
            reference: `REV-${payoutShort}-RES-CRD`,
            direction: 'credit',
            entryType: 'reversal',
            category: 'Beneficiary Reserve Restored',
            destinationType: 'beneficiary_reserve',
            destinationId: benDestId,
            destinationLabel: `${payout.verifiedAccountName} (${payout.verifiedBankName}) [Reserve Restored]`,
            amountMinor: Number(payout.amountMinor),
            status: 'confirmed',
            inflowId: payout.inflowId,
            allocationExecutionId: payout.allocationExecutionId,
            providerReference: transfer.reference,
            narration: `Restored beneficiary reserve after bank reversal of ${payout.operationReference}`,
          },
        ],
      });
    }

    await tx
      .update(beneficiaryReservations)
      .set({
        status: 'reserved_pending_payout',
        settledAt: null,
        updatedAt: now,
      })
      .where(eq(beneficiaryReservations.id, reservation.id));

    const [reversedPayout] = await tx
      .update(beneficiaryPayouts)
      .set({
        status: 'reversed',
        providerTransferId:
          transfer.providerTransferId ?? payout.providerTransferId,
        providerReference: transfer.reference ?? payout.providerReference,
        providerMode: transfer.mode ?? payout.providerMode,
        providerGateway: transfer.gateway ?? payout.providerGateway,
        providerFeeMinor: transfer.feeMinor,
        reversalJournalGroupId: reversalJournalId,
        failureCode: 'TRANSFER_REVERSED',
        failureReason:
          transfer.failureReason ?? 'Transfer was reversed by the receiving bank.',
        completedAt: transfer.completedAt ?? now,
        lastReconciledAt: now,
        updatedAt: now,
      })
      .where(eq(beneficiaryPayouts.id, payout.id))
      .returning();

    return reversedPayout;
  }

  // Case 3: Transfer Failed (gateway failed transfer before settlement -> zero ledger debit)
  if (transfer.status === 'Failed') {
    if (payout.settlementJournalGroupId) {
      // Never mark an already-settled payout as failed without a reversal event
      return payout;
    }

    await tx
      .update(beneficiaryReservations)
      .set({
        status: 'reserved_pending_payout',
        updatedAt: now,
      })
      .where(eq(beneficiaryReservations.id, reservation.id));

    const [failedPayout] = await tx
      .update(beneficiaryPayouts)
      .set({
        status: 'failed',
        providerTransferId:
          transfer.providerTransferId ?? payout.providerTransferId,
        providerReference: transfer.reference ?? payout.providerReference,
        providerMode: transfer.mode ?? payout.providerMode,
        providerGateway: transfer.gateway ?? payout.providerGateway,
        providerFeeMinor: transfer.feeMinor,
        failureCode: 'PROVIDER_TRANSFER_FAILED',
        failureReason:
          transfer.failureReason ?? 'HePaid reported that the transfer failed.',
        completedAt: transfer.completedAt ?? now,
        lastReconciledAt: now,
        updatedAt: now,
      })
      .where(eq(beneficiaryPayouts.id, payout.id))
      .returning();

    return failedPayout;
  }

  // Case 4: Pending / Processing / Unknown -> keep in flight, keep reservation locked
  const nextStatus =
    transfer.status === 'Processing' ? 'processing' : 'pending';

  const [inFlightPayout] = await tx
    .update(beneficiaryPayouts)
    .set({
      status: nextStatus,
      providerTransferId:
        transfer.providerTransferId ?? payout.providerTransferId,
      providerReference: transfer.reference ?? payout.providerReference,
      providerMode: transfer.mode ?? payout.providerMode,
      providerGateway: transfer.gateway ?? payout.providerGateway,
      providerFeeMinor: transfer.feeMinor,
      failureCode:
        transfer.status === 'Unknown' ? 'UNKNOWN_PROVIDER_STATUS' : null,
      failureReason:
        transfer.status === 'Unknown'
          ? 'Provider returned an unrecognized transfer status; awaiting reconciliation.'
          : null,
      lastReconciledAt: now,
      updatedAt: now,
    })
    .where(eq(beneficiaryPayouts.id, payout.id))
    .returning();

  return inFlightPayout;
}

// ============================================================================
// 4. Stage 5–8: Manual Confirmed Sandbox Payout Initiation
// ============================================================================

export async function initiateBeneficiaryPayout(
  actor: AdminActor,
  input: {
    reservationId: string;
    confirmationToken: string;
    confirmedBeneficiaryName: string;
    narration?: string;
  },
): Promise<AdminBeneficiaryPayoutDTO> {
  assertAdminActor(actor);

  const verified = verifyConfirmationToken(
    input.confirmationToken,
    input.reservationId,
    actor.profileId,
  );

  if (
    normalizeNameForComparison(input.confirmedBeneficiaryName) !==
    normalizeNameForComparison(verified.verifiedAccountName)
  ) {
    throw new PayoutServiceError(
      'Confirmed beneficiary name does not match the HePaid-verified account name.',
      400,
      'BENEFICIARY_NAME_CONFIRMATION_MISMATCH',
    );
  }

  const provider = getExternalPayoutProvider();
  if (!provider.isConfigured()) {
    const cfg = provider.getConfigurationStatus();
    const isSandboxRestriction =
      cfg.diagnosticCode !== undefined &&
      cfg.diagnosticCode !== 'HEPAID_MISSING_CREDENTIALS';
    throw new PayoutServiceError(
      cfg.diagnosticMessage ??
        'HePaid sandbox payout provider is not configured on this server.',
      isSandboxRestriction ? 403 : 503,
      isSandboxRestriction ? 'SANDBOX_ONLY_ENFORCED' : 'PROVIDER_NOT_CONFIGURED',
    );
  }

  // Step A: Atomic pre-call persistence of operationReference & reservation lock
  let claim: {
    payoutId: string;
    operationReference: string;
    idempotencyKey: string;
    amountMinor: number;
    currency: string;
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountName: string;
    narration: string;
    reservationId: string;
    profileId: string;
  };

  try {
    claim = await withSystemAuthDbContext(async (tx) => {
      const [reservation] = await tx
        .select()
        .from(beneficiaryReservations)
        .where(eq(beneficiaryReservations.id, input.reservationId))
        .for('update')
        .limit(1);

      if (!reservation) {
        throw new PayoutServiceError(
          'Beneficiary reservation not found.',
          404,
          'RESERVATION_NOT_FOUND',
        );
      }

      const [execution] = await tx
        .select({ status: allocationExecutions.status })
        .from(allocationExecutions)
        .where(eq(allocationExecutions.id, reservation.allocationExecutionId))
        .limit(1);

      if (
        !execution ||
        (execution.status !== 'completed' &&
          execution.status !== 'partially_completed')
      ) {
        throw new PayoutServiceError(
          'Allocation execution must be completed before initiating an external payout.',
          409,
          'ALLOCATION_NOT_COMPLETED',
        );
      }

      if (reservation.status !== 'reserved_pending_payout') {
        throw new PayoutServiceError(
          reservation.status === 'paid'
            ? 'This beneficiary reservation has already been paid out.'
            : reservation.status === 'payout_initiated'
              ? 'A payout for this beneficiary reservation is already in flight. Reconcile its status instead of initiating a duplicate transfer.'
              : `Reservation cannot be paid out from status "${reservation.status}".`,
          409,
          'PAYOUT_ALREADY_IN_FLIGHT_OR_SETTLED',
        );
      }

      if (
        Number(reservation.amountMinor) !== verified.amountMinor ||
        reservation.currency.toUpperCase() !== verified.currency.toUpperCase()
      ) {
        throw new PayoutServiceError(
          'Reservation amount or currency changed after bank verification. Re-verify before paying out.',
          409,
          'RESERVATION_CHANGED_AFTER_VERIFICATION',
        );
      }

      const existingActive = await tx
        .select({ id: beneficiaryPayouts.id, status: beneficiaryPayouts.status })
        .from(beneficiaryPayouts)
        .where(
          and(
            eq(beneficiaryPayouts.reservationId, reservation.id),
            inArray(beneficiaryPayouts.status, [
              'initiated',
              'pending',
              'processing',
              'succeeded',
            ]),
          ),
        )
        .limit(1);

      if (existingActive.length > 0) {
        throw new PayoutServiceError(
          `Duplicate payout blocked: existing payout is ${existingActive[0].status}.`,
          409,
          'PAYOUT_ALREADY_IN_FLIGHT_OR_SETTLED',
        );
      }

      const benId = reservation.beneficiaryId ?? reservation.beneficiaryIdSnapshot;
      const balances = await computeAccountScopedBalancesInTx(
        tx,
        reservation.profileId,
      );
      const benReserve = balances.reservedBeneficiaryBalancesById[benId] ?? 0;

      if (
        balances.reservedBeneficiaryBalanceMinor < Number(reservation.amountMinor) ||
        benReserve < Number(reservation.amountMinor)
      ) {
        throw new PayoutServiceError(
          'Insufficient confirmed funds in beneficiary_reserve for this beneficiary.',
          409,
          'INSUFFICIENT_BENEFICIARY_RESERVE',
        );
      }

      if (!reservation.beneficiaryId) {
        throw new PayoutServiceError(
          'Linked beneficiary details no longer exist.',
          409,
          'BENEFICIARY_DETAILS_UNAVAILABLE',
        );
      }

      const [beneficiary] = await tx
        .select()
        .from(beneficiaries)
        .where(eq(beneficiaries.id, reservation.beneficiaryId))
        .limit(1);

      if (!beneficiary) {
        throw new PayoutServiceError(
          'Beneficiary bank account details not found.',
          404,
          'BENEFICIARY_DETAILS_UNAVAILABLE',
        );
      }

      const currentMasked = maskIdentityNumber(beneficiary.accountNumber);
      if (currentMasked !== verified.accountNumberMasked) {
        throw new PayoutServiceError(
          'Beneficiary account number changed after verification. Please re-verify before initiating payout.',
          409,
          'BENEFICIARY_CHANGED_AFTER_VERIFICATION',
        );
      }

      const payoutId = crypto.randomUUID();
      const operationReference = buildOperationReference(payoutId);
      const idempotencyKey = operationReference;
      const now = new Date();
      const narration = (
        input.narration?.trim() ||
        reservation.narration?.trim() ||
        `PaySplit payout - ${reservation.ruleNameSnapshot}`
      ).slice(0, 100);

      // Persist unique operationReference & Idempotency-Key BEFORE calling HePaid!
      await tx.insert(beneficiaryPayouts).values({
        id: payoutId,
        reservationId: reservation.id,
        profileId: reservation.profileId,
        allocationExecutionId: reservation.allocationExecutionId,
        inflowId: reservation.inflowId,
        beneficiaryId: beneficiary.id,
        providerName: provider.providerName,
        operationReference,
        idempotencyKey,
        providerMode: verified.providerMode,
        verifiedBankCode: verified.bankCode,
        verifiedBankName: verified.bankName,
        verifiedAccountNumberMasked: currentMasked,
        verifiedAccountName: verified.verifiedAccountName,
        accountVerifiedAt: new Date(verified.verifiedAt),
        amountMinor: Number(reservation.amountMinor),
        providerFeeMinor: 0,
        currency: reservation.currency.toUpperCase(),
        narration,
        status: 'initiated',
        initiatedByProfileId: actor.profileId,
        initiatedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      await tx
        .update(beneficiaryReservations)
        .set({
          status: 'payout_initiated',
          updatedAt: now,
        })
        .where(eq(beneficiaryReservations.id, reservation.id));

      return {
        payoutId,
        operationReference,
        idempotencyKey,
        amountMinor: Number(reservation.amountMinor),
        currency: reservation.currency.toUpperCase(),
        bankCode: verified.bankCode,
        bankName: verified.bankName,
        accountNumber: beneficiary.accountNumber,
        accountName: verified.verifiedAccountName,
        narration,
        reservationId: reservation.id,
        profileId: reservation.profileId,
      };
    });
  } catch (error) {
    if (error instanceof PayoutServiceError) throw error;
    if (isUndefinedTableError(error)) {
      throw new PayoutServiceError(
        'Database migration 0004_beneficiary_payouts.sql must be applied before initiating payouts.',
        503,
        'PAYOUT_MIGRATION_REQUIRED',
      );
    }
    if (isUniqueConstraintError(error)) {
      throw new PayoutServiceError(
        'Duplicate payout blocked: another payout is already active or settled for this reservation.',
        409,
        'PAYOUT_ALREADY_IN_FLIGHT_OR_SETTLED',
      );
    }
    throw error;
  }

  // Step B: Execute external sandbox transfer STRICTLY OUTSIDE the DB transaction
  try {
    const transferResult = await provider.initiateTransfer({
      reference: claim.operationReference,
      idempotencyKey: claim.idempotencyKey,
      amountMinor: claim.amountMinor,
      currency: claim.currency,
      recipient: {
        bankCode: claim.bankCode,
        bankName: claim.bankName,
        accountNumber: claim.accountNumber,
        accountName: claim.accountName,
      },
      narration: claim.narration,
      metadata: {
        payoutId: claim.payoutId,
        reservationId: claim.reservationId,
        profileId: claim.profileId,
      },
    });

    // Step C: Atomically apply provider response + double-entry settlement if Succeeded
    await withSystemAuthDbContext((tx) =>
      applyProviderTransferOutcomeInTx(tx, claim.payoutId, transferResult),
    );

    const updatedDto = await loadPayoutDtoById(claim.payoutId);
    if (!updatedDto) {
      throw new PayoutServiceError(
        'Unable to reload beneficiary payout record.',
        500,
        'PAYOUT_RELOAD_FAILED',
      );
    }
    notifyPayoutOutcomeSafe(updatedDto);
    return updatedDto;
  } catch (error) {
    if (error instanceof PayoutServiceError) {
      throw error;
    }

    const providerErr =
      error instanceof PayoutProviderError
        ? error
        : new PayoutProviderError(
            'Unexpected error communicating with HePaid. Reconcile transfer status before retrying.',
            'PROVIDER_NETWORK_ERROR',
            503,
            true,
            true,
          );

    const now = new Date();
    const redactedReason = redactSensitiveText(providerErr.message);

    if (providerErr.ambiguousTransport) {
      // CRITICAL: Treat timeout / network / 5xx / unknown response as PENDING until reconciled!
      // NEVER release the reservation or retry with a new operationReference!
      await withSystemAuthDbContext(async (tx) => {
        await tx
          .update(beneficiaryPayouts)
          .set({
            status: 'pending',
            failureCode: providerErr.code,
            failureReason: redactedReason,
            lastReconciledAt: now,
            updatedAt: now,
          })
          .where(eq(beneficiaryPayouts.id, claim.payoutId));
      });

      const pendingDto = (await loadPayoutDtoById(claim.payoutId)) ?? undefined;
      throw new PayoutServiceError(
        `Transfer outcome is uncertain (${providerErr.code}). Payout has been saved as pending with reference ${claim.operationReference}. Reconcile status instead of creating a new transfer.`,
        providerErr.statusCode,
        providerErr.code,
        pendingDto,
      );
    }

    // Explicit pre-dispatch rejection (400/403/409/422) -> mark rejected & restore reservation cleanly
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(beneficiaryPayouts)
        .set({
          status: 'rejected',
          failureCode: providerErr.code,
          failureReason: redactedReason,
          completedAt: now,
          lastReconciledAt: now,
          updatedAt: now,
        })
        .where(eq(beneficiaryPayouts.id, claim.payoutId));

      await tx
        .update(beneficiaryReservations)
        .set({
          status: 'reserved_pending_payout',
          updatedAt: now,
        })
        .where(eq(beneficiaryReservations.id, claim.reservationId));
    });

    const rejectedDto = (await loadPayoutDtoById(claim.payoutId)) ?? undefined;
    throw new PayoutServiceError(
      redactedReason,
      providerErr.statusCode,
      providerErr.code,
      rejectedDto,
    );
  }
}

// ============================================================================
// 5. Stage 7: Manual Reconciliation via GET /v1/transfers/{reference}
// ============================================================================

export async function reconcileBeneficiaryPayout(
  actor: AdminActor,
  payoutId: string,
): Promise<AdminBeneficiaryPayoutDTO> {
  assertAdminActor(actor);

  const existing = await withSystemAuthDbContext(async (tx) => {
    const [row] = await tx
      .select()
      .from(beneficiaryPayouts)
      .where(eq(beneficiaryPayouts.id, payoutId))
      .limit(1);
    return row ?? null;
  });

  if (!existing) {
    throw new PayoutServiceError(
      'Beneficiary payout record not found.',
      404,
      'PAYOUT_NOT_FOUND',
    );
  }

  // Rejected, failed, or reversed payouts are already terminal locally
  if (
    existing.status === 'rejected' ||
    existing.status === 'failed' ||
    existing.status === 'reversed'
  ) {
    const dto = await loadPayoutDtoById(existing.id);
    if (!dto) {
      throw new PayoutServiceError('Payout not found.', 404, 'PAYOUT_NOT_FOUND');
    }
    return dto;
  }

  const provider = getExternalPayoutProvider();
  let transferResult: ProviderTransferResult;

  try {
    transferResult = await provider.getTransferByReference(
      existing.operationReference,
    );
  } catch (error) {
    if (
      error instanceof PayoutProviderError &&
      error.code === 'PROVIDER_NOT_FOUND' &&
      !existing.settlementJournalGroupId &&
      ['initiated', 'pending'].includes(existing.status)
    ) {
      // Provider definitively has no record of this operationReference -> mark failed & restore reservation
      const now = new Date();
      await withSystemAuthDbContext(async (tx) => {
        await tx
          .update(beneficiaryPayouts)
          .set({
            status: 'failed',
            failureCode: 'PROVIDER_TRANSFER_NOT_CREATED',
            failureReason:
              'HePaid confirmed no transfer exists for this operation reference. Reserved funds remain intact.',
            completedAt: now,
            lastReconciledAt: now,
            updatedAt: now,
          })
          .where(eq(beneficiaryPayouts.id, existing.id));

        await tx
          .update(beneficiaryReservations)
          .set({
            status: 'reserved_pending_payout',
            updatedAt: now,
          })
          .where(eq(beneficiaryReservations.id, existing.reservationId));
      });

      const failedDto = await loadPayoutDtoById(existing.id);
      if (!failedDto) {
        throw new PayoutServiceError('Payout not found.', 404, 'PAYOUT_NOT_FOUND');
      }
      return failedDto;
    }

    if (error instanceof PayoutProviderError) {
      throw new PayoutServiceError(error.message, error.statusCode, error.code);
    }
    throw error;
  }

  await withSystemAuthDbContext((tx) =>
    applyProviderTransferOutcomeInTx(tx, existing.id, transferResult),
  );

  const updatedDto = await loadPayoutDtoById(existing.id);
  if (!updatedDto) {
    throw new PayoutServiceError(
      'Unable to reload reconciled payout.',
      500,
      'PAYOUT_RELOAD_FAILED',
    );
  }
  notifyPayoutOutcomeSafe(updatedDto);
  return updatedDto;
}

function notifyPayoutOutcomeSafe(payout: AdminBeneficiaryPayoutDTO): void {
  const formatted = (payout.amountMinor / 100).toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (payout.status === 'succeeded') {
    void notifyCustomerByProfileId({
      profileId: payout.profileId,
      preferenceKey: 'disbursementReceipts',
      kind: 'disbursement_receipt',
      subject: `PaySplit beneficiary payout settled: ${payout.currency} ${formatted}`,
      text: `Your beneficiary payout of ${payout.currency} ${formatted} to ${payout.verifiedAccountName} (${payout.verifiedBankName} ${payout.verifiedAccountNumberMasked}) has settled (Ref: ${payout.operationReference}).`,
    });
  } else if (
    payout.status === 'failed' ||
    payout.status === 'reversed' ||
    payout.status === 'rejected'
  ) {
    void notifyCustomerByProfileId({
      profileId: payout.profileId,
      preferenceKey: 'failedTransferAlerts',
      kind: 'failed_transfer_alert',
      subject: `PaySplit transfer alert: payout to ${payout.verifiedAccountName} ${payout.status}`,
      text: `A beneficiary payout of ${payout.currency} ${formatted} to ${payout.verifiedAccountName} (${payout.verifiedBankName}) was marked ${payout.status}.${payout.failureReason ? ` Reason: ${payout.failureReason}` : ''} Your reserved funds remain safely tracked in PaySplit.`,
    });
  }
}

// ============================================================================
// 6. Signed Webhook Transfer Reconciliation (Called inside Webhook Transaction)
// ============================================================================

export async function applyHePaidTransferWebhookInTx(
  tx: PaySplitDbTx,
  event: NormalizedTransferWebhookEvent,
): Promise<
  | { outcome: 'processed'; payoutId: string; profileId: string }
  | { outcome: 'unmatched'; reason: string }
  | { outcome: 'rejected'; reason: string; profileId: string }
> {
  const lookupConditions = [
    eq(beneficiaryPayouts.operationReference, event.transfer.reference),
  ];
  if (event.transfer.providerTransferId) {
    lookupConditions.push(
      eq(
        beneficiaryPayouts.providerTransferId,
        event.transfer.providerTransferId,
      ),
    );
  }

  const [payout] = await tx
    .select()
    .from(beneficiaryPayouts)
    .where(
      lookupConditions.length === 1
        ? lookupConditions[0]
        : or(...lookupConditions),
    )
    .for('update')
    .limit(1);

  if (!payout) {
    return {
      outcome: 'unmatched',
      reason: `No beneficiary payout matched reference ${event.transfer.reference}.`,
    };
  }

  if (
    payout.providerMode &&
    event.transfer.mode &&
    payout.providerMode.toLowerCase() !== event.transfer.mode.toLowerCase()
  ) {
    return {
      outcome: 'rejected',
      profileId: payout.profileId,
      reason: `Webhook mode ${event.transfer.mode} does not match payout mode ${payout.providerMode}.`,
    };
  }

  await applyProviderTransferOutcomeInTx(tx, payout.id, event.transfer);

  return {
    outcome: 'processed',
    payoutId: payout.id,
    profileId: payout.profileId,
  };
}
