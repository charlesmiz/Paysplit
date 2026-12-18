import { sql } from 'drizzle-orm';
import type { PaySplitDbTx } from './index.ts';
import {
  allocationExecutions,
  DEFAULT_NOTIFICATION_PREFERENCES,
  profiles,
  wallets,
  type NotificationPreferencesRecord,
} from './schema.ts';

/**
 * Runtime PostgreSQL schema capability detection & pre-0008/pre-0009 safe projections.
 *
 * `src/db/schema.ts` declares the full canonical schema matching Migrations 0000–0009.
 * These helpers allow live databases that have not yet executed `0008_prd_v12_alignment.sql`
 * or `0009_batch1_auth_and_financial_integrity.sql` to continue serving core flows cleanly
 * instead of crashing with `42703: column does not exist`, while immediately taking
 * advantage of all 0008/0009 columns as soon as migrations are applied.
 */

export class SchemaMigrationRequiredError extends Error {
  constructor(
    message: string,
    public readonly code = 'SCHEMA_MIGRATION_REQUIRED',
    public readonly statusCode = 503,
  ) {
    super(message);
    this.name = 'SchemaMigrationRequiredError';
  }
}

export const PROFILE_CORE_COLUMNS = {
  id: profiles.id,
  authUserId: profiles.authUserId,
  email: profiles.email,
  firstName: profiles.firstName,
  lastName: profiles.lastName,
  countryCode: profiles.countryCode,
  phoneNumber: profiles.phoneNumber,
  emailVerifiedAt: profiles.emailVerifiedAt,
  accountStatus: profiles.accountStatus,
  createdAt: profiles.createdAt,
  updatedAt: profiles.updatedAt,
};

export type ProfileCoreRow = {
  [K in keyof typeof PROFILE_CORE_COLUMNS]: typeof profiles.$inferSelect[K];
};

export const WALLET_CORE_COLUMNS = {
  id: wallets.id,
  profileId: wallets.profileId,
  name: wallets.name,
  category: wallets.category,
  targetAmountMinor: wallets.targetAmountMinor,
  accentColor: wallets.accentColor,
  balanceMinor: wallets.balanceMinor,
  status: wallets.status,
  createdAt: wallets.createdAt,
  updatedAt: wallets.updatedAt,
};

export type WalletCoreRow = {
  [K in keyof typeof WALLET_CORE_COLUMNS]: typeof wallets.$inferSelect[K];
} & {
  description?: string | null;
};

export const ALLOCATION_EXECUTION_CORE_COLUMNS = {
  id: allocationExecutions.id,
  profileId: allocationExecutions.profileId,
  salaryAccountId: allocationExecutions.salaryAccountId,
  inflowId: allocationExecutions.inflowId,
  inflowProviderRef: allocationExecutions.inflowProviderRef,
  journalGroupId: allocationExecutions.journalGroupId,
  status: allocationExecutions.status,
  currency: allocationExecutions.currency,
  inflowNetAmountMinor: allocationExecutions.inflowNetAmountMinor,
  totalRequestedMinor: allocationExecutions.totalRequestedMinor,
  totalAllocatedMinor: allocationExecutions.totalAllocatedMinor,
  totalWalletAllocatedMinor: allocationExecutions.totalWalletAllocatedMinor,
  totalBeneficiaryReservedMinor:
    allocationExecutions.totalBeneficiaryReservedMinor,
  unallocatedRemainderMinor: allocationExecutions.unallocatedRemainderMinor,
  shortfallPolicy: allocationExecutions.shortfallPolicy,
  shortfallTriggered: allocationExecutions.shortfallTriggered,
  shortfallRuleId: allocationExecutions.shortfallRuleId,
  shortfallAmountMinor: allocationExecutions.shortfallAmountMinor,
  evaluatedRulesCount: allocationExecutions.evaluatedRulesCount,
  allocatedRulesCount: allocationExecutions.allocatedRulesCount,
  skippedRulesCount: allocationExecutions.skippedRulesCount,
  attemptCount: allocationExecutions.attemptCount,
  failureCode: allocationExecutions.failureCode,
  failureReason: allocationExecutions.failureReason,
  snapshotJson: allocationExecutions.snapshotJson,
  initiatedByProfileId: allocationExecutions.initiatedByProfileId,
  executedAt: allocationExecutions.executedAt,
  createdAt: allocationExecutions.createdAt,
  updatedAt: allocationExecutions.updatedAt,
};

export type AllocationExecutionCoreRow = {
  [K in keyof typeof ALLOCATION_EXECUTION_CORE_COLUMNS]: typeof allocationExecutions.$inferSelect[K];
} & {
  triggerType?: 'automatic' | 'manual';
};

interface CachedBool {
  value: boolean;
  checkedAt: number;
}

const CAPABILITY_CACHE_TTL_MS = 30_000;
const capabilityCache = new Map<string, CachedBool>();

function getCachedCapability(key: string): boolean | null {
  const entry = capabilityCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.checkedAt > CAPABILITY_CACHE_TTL_MS) {
    capabilityCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedCapability(key: string, value: boolean): void {
  capabilityCache.set(key, { value, checkedAt: Date.now() });
}

export function resetSchemaCapabilitiesCacheForTest(): void {
  capabilityCache.clear();
}

export async function hasPublicColumn(
  tx: PaySplitDbTx,
  tableName: string,
  columnName: string,
): Promise<boolean> {
  const key = `col:${tableName}.${columnName}`;
  const cached = getCachedCapability(key);
  if (cached !== null) return cached;

  const result = await tx.execute(sql`
    SELECT 1 AS present
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = ${tableName}
      AND column_name = ${columnName}
    LIMIT 1
  `);
  const present = (result.rows?.length ?? 0) > 0;
  setCachedCapability(key, present);
  return present;
}

export async function hasPublicTable(
  tx: PaySplitDbTx,
  tableName: string,
): Promise<boolean> {
  const key = `tbl:${tableName}`;
  const cached = getCachedCapability(key);
  if (cached !== null) return cached;

  const result = await tx.execute(sql`
    SELECT 1 AS present
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = ${tableName}
    LIMIT 1
  `);
  const present = (result.rows?.length ?? 0) > 0;
  setCachedCapability(key, present);
  return present;
}

export async function hasProfileNotificationPreferencesColumn(
  tx: PaySplitDbTx,
): Promise<boolean> {
  return hasPublicColumn(tx, 'profiles', 'notification_preferences');
}

export async function hasAllocationTriggerTypeColumn(
  tx: PaySplitDbTx,
): Promise<boolean> {
  return hasPublicColumn(tx, 'allocation_executions', 'trigger_type');
}

export async function hasProfilePortalScopeColumn(
  tx: PaySplitDbTx,
): Promise<boolean> {
  return hasPublicColumn(tx, 'profiles', 'portal_scope');
}

export async function hasWalletWithdrawalsTable(
  tx: PaySplitDbTx,
): Promise<boolean> {
  return hasPublicTable(tx, 'wallet_withdrawals');
}

export async function hasWalletDescriptionColumn(
  tx: PaySplitDbTx,
): Promise<boolean> {
  return hasPublicColumn(tx, 'wallets', 'description');
}

export async function hasProfileClosedAtColumn(
  tx: PaySplitDbTx,
): Promise<boolean> {
  return hasPublicColumn(tx, 'profiles', 'closed_at');
}

export async function hasNotificationDeliveriesTable(
  tx: PaySplitDbTx,
): Promise<boolean> {
  return hasPublicTable(tx, 'notification_deliveries');
}

export async function readNotificationPreferencesInTx(
  tx: PaySplitDbTx,
  profileId: string,
): Promise<NotificationPreferencesRecord> {
  const supported = await hasProfileNotificationPreferencesColumn(tx);
  if (!supported) {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
  const result = await tx.execute(sql`
    SELECT notification_preferences
    FROM public.profiles
    WHERE id = ${profileId}::uuid
    LIMIT 1
  `);
  const raw = (
    result.rows?.[0] as { notification_preferences?: unknown } | undefined
  )?.notification_preferences;
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
  const obj = raw as Record<string, unknown>;
  return {
    salaryArrivalAlerts:
      typeof obj.salaryArrivalAlerts === 'boolean'
        ? obj.salaryArrivalAlerts
        : true,
    disbursementReceipts:
      typeof obj.disbursementReceipts === 'boolean'
        ? obj.disbursementReceipts
        : true,
    failedTransferAlerts:
      typeof obj.failedTransferAlerts === 'boolean'
        ? obj.failedTransferAlerts
        : true,
    kycStatusUpdates:
      typeof obj.kycStatusUpdates === 'boolean' ? obj.kycStatusUpdates : true,
    monthlySplitSummary:
      typeof obj.monthlySplitSummary === 'boolean'
        ? obj.monthlySplitSummary
        : true,
  };
}

export async function writeNotificationPreferencesInTx(
  tx: PaySplitDbTx,
  profileId: string,
  prefs: NotificationPreferencesRecord,
): Promise<boolean> {
  const supported = await hasProfileNotificationPreferencesColumn(tx);
  if (!supported) {
    throw new SchemaMigrationRequiredError(
      'Saving notification preferences requires database migration 0008_prd_v12_alignment.sql to be applied.',
      'MIGRATION_0008_REQUIRED',
      503,
    );
  }
  const serialized = JSON.stringify(prefs);
  await tx.execute(sql`
    UPDATE public.profiles
    SET notification_preferences = ${serialized}::jsonb,
        updated_at = now()
    WHERE id = ${profileId}::uuid
  `);
  return true;
}

export async function syncAllocationTriggerTypeColumnInTx(
  tx: PaySplitDbTx,
  executionId: string,
  triggerType: 'automatic' | 'manual',
): Promise<void> {
  const supported = await hasAllocationTriggerTypeColumn(tx);
  if (!supported) return;
  await tx.execute(sql`
    UPDATE public.allocation_executions
    SET trigger_type = ${triggerType}
    WHERE id = ${executionId}::uuid
  `);
}
