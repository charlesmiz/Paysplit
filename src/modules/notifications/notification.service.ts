import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import {
  withActorDbContext,
  withSystemAuthDbContext,
  type PaySplitDbTx,
} from '../../db/index.ts';
import {
  allocationExecutions,
  beneficiaryPayouts,
  beneficiaryReservations,
  ledgerTransactions,
  notificationDeliveries,
  profiles,
  salaryInflows,
  userRoles,
  walletWithdrawals,
} from '../../db/schema.ts';
import {
  hasNotificationDeliveriesTable,
  hasPublicTable,
  hasWalletWithdrawalsTable,
  PROFILE_CORE_COLUMNS,
  readNotificationPreferencesInTx,
} from '../../db/schema-capabilities.ts';
import { isAdminRole } from '../../lib/security/access-control.ts';
import { redactSensitiveText } from '../../lib/security/redaction.ts';
import type {
  AdminMonthlySummaryBatchResultDTO,
  MonthlySplitSummaryDTO,
  MonthlySummarySendResultDTO,
  NotificationDeliveryDTO,
  NotificationDeliveryStatus,
  UserRole,
} from '../../shared/types/domain.ts';
import { emailAdapter } from '../auth/email.adapter.ts';

export class NotificationServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400,
    public readonly code: string = 'NOTIFICATION_ERROR',
  ) {
    super(message);
    this.name = 'NotificationServiceError';
  }
}

export interface ReportingPeriodWindow {
  reportingPeriod: string;
  periodLabel: string;
  periodStart: Date;
  periodEnd: Date;
}

const REPORTING_PERIOD_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function resolveReportingPeriod(month?: string): ReportingPeriodWindow {
  let year: number;
  let monthNumber: number;

  if (!month || !month.trim()) {
    const now = new Date();
    year = now.getUTCFullYear();
    monthNumber = now.getUTCMonth() + 1;
  } else {
    const match = REPORTING_PERIOD_REGEX.exec(month.trim());
    if (!match) {
      throw new NotificationServiceError(
        'Reporting month must use YYYY-MM format (for example 2026-04).',
        400,
        'INVALID_REPORTING_PERIOD',
      );
    }
    year = Number(match[1]);
    monthNumber = Number(match[2]);
    if (year < 2020 || year > 2100) {
      throw new NotificationServiceError(
        'Reporting year must be between 2020 and 2100.',
        400,
        'INVALID_REPORTING_PERIOD',
      );
    }
  }

  const reportingPeriod = `${String(year).padStart(4, '0')}-${String(monthNumber).padStart(2, '0')}`;
  const periodStart = new Date(Date.UTC(year, monthNumber - 1, 1, 0, 0, 0, 0));
  const periodEnd = new Date(Date.UTC(year, monthNumber, 1, 0, 0, 0, 0));
  const periodLabel = new Intl.DateTimeFormat('en-NG', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(periodStart);

  return {
    reportingPeriod,
    periodLabel,
    periodStart,
    periodEnd,
  };
}

function buildMonthlySummaryIdempotencyKey(
  profileId: string,
  reportingPeriod: string,
): string {
  return `monthly_split_summary:${profileId}:${reportingPeriod}`;
}

function formatNgnMinor(minor: number): string {
  return `NGN ${(minor / 100).toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function serializeDeliveryRow(
  row: typeof notificationDeliveries.$inferSelect,
): NotificationDeliveryDTO {
  return {
    id: row.id,
    profileId: row.profileId,
    notificationType: row.notificationType,
    reportingPeriod: row.reportingPeriod,
    idempotencyKey: row.idempotencyKey,
    recipientEmail: row.recipientEmail,
    subject: row.subject,
    status: row.status as NotificationDeliveryStatus,
    attemptCount: Number(row.attemptCount),
    providerMessageId: row.providerMessageId,
    failureReason: row.failureReason,
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function buildMonthlySplitSummaryInTx(
  tx: PaySplitDbTx,
  profileId: string,
  period: ReportingPeriodWindow,
): Promise<MonthlySplitSummaryDTO> {
  const [
    prefs,
    supportsWithdrawals,
    supportsPayouts,
    supportsDeliveries,
    inflowRows,
    executionRows,
    walletCreditRows,
    reservationRows,
  ] = await Promise.all([
    readNotificationPreferencesInTx(tx, profileId),
    hasWalletWithdrawalsTable(tx),
    hasPublicTable(tx, 'beneficiary_payouts'),
    hasNotificationDeliveriesTable(tx),
    tx
      .select({
        providerName: salaryInflows.providerName,
        amountMinor: salaryInflows.amountMinor,
        status: salaryInflows.status,
      })
      .from(salaryInflows)
      .where(
        and(
          eq(salaryInflows.profileId, profileId),
          sql`COALESCE(${salaryInflows.confirmedAt}, ${salaryInflows.createdAt}) >= ${period.periodStart}`,
          sql`COALESCE(${salaryInflows.confirmedAt}, ${salaryInflows.createdAt}) < ${period.periodEnd}`,
        ),
      ),
    tx
      .select({
        status: allocationExecutions.status,
        totalWalletAllocatedMinor:
          allocationExecutions.totalWalletAllocatedMinor,
        totalBeneficiaryReservedMinor:
          allocationExecutions.totalBeneficiaryReservedMinor,
        unallocatedRemainderMinor:
          allocationExecutions.unallocatedRemainderMinor,
      })
      .from(allocationExecutions)
      .where(
        and(
          eq(allocationExecutions.profileId, profileId),
          sql`COALESCE(${allocationExecutions.executedAt}, ${allocationExecutions.createdAt}) >= ${period.periodStart}`,
          sql`COALESCE(${allocationExecutions.executedAt}, ${allocationExecutions.createdAt}) < ${period.periodEnd}`,
        ),
      ),
    // Strictly select customer-scoped confirmed credit legs to wallets to avoid
    // double-counting debit/credit legs or internal/system accounts.
    tx
      .select({
        destinationId: ledgerTransactions.destinationId,
        destinationLabel: ledgerTransactions.destinationLabel,
        amountMinor: ledgerTransactions.amountMinor,
      })
      .from(ledgerTransactions)
      .where(
        and(
          eq(ledgerTransactions.profileId, profileId),
          eq(ledgerTransactions.ownerScope, 'customer'),
          eq(ledgerTransactions.status, 'confirmed'),
          eq(ledgerTransactions.entryType, 'wallet_allocation'),
          eq(ledgerTransactions.direction, 'credit'),
          eq(ledgerTransactions.destinationType, 'wallet'),
          gte(ledgerTransactions.occurredAt, period.periodStart),
          lt(ledgerTransactions.occurredAt, period.periodEnd),
        ),
      ),
    tx
      .select({
        amountMinor: beneficiaryReservations.amountMinor,
        status: beneficiaryReservations.status,
      })
      .from(beneficiaryReservations)
      .where(
        and(
          eq(beneficiaryReservations.profileId, profileId),
          gte(beneficiaryReservations.createdAt, period.periodStart),
          lt(beneficiaryReservations.createdAt, period.periodEnd),
        ),
      ),
  ]);

  const withdrawalRows = supportsWithdrawals
    ? await tx
        .select({
          amountMinor: walletWithdrawals.amountMinor,
        })
        .from(walletWithdrawals)
        .where(
          and(
            eq(walletWithdrawals.profileId, profileId),
            gte(walletWithdrawals.occurredAt, period.periodStart),
            lt(walletWithdrawals.occurredAt, period.periodEnd),
          ),
        )
    : [];

  const payoutRows = supportsPayouts
    ? await tx
        .select({
          status: beneficiaryPayouts.status,
          amountMinor: beneficiaryPayouts.amountMinor,
        })
        .from(beneficiaryPayouts)
        .where(
          and(
            eq(beneficiaryPayouts.profileId, profileId),
            gte(beneficiaryPayouts.createdAt, period.periodStart),
            lt(beneficiaryPayouts.createdAt, period.periodEnd),
          ),
        )
    : [];

  const idempotencyKey = buildMonthlySummaryIdempotencyKey(
    profileId,
    period.reportingPeriod,
  );
  const latestDeliveryRow = supportsDeliveries
    ? (
        await tx
          .select()
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.idempotencyKey, idempotencyKey))
          .limit(1)
      )[0] ?? null
    : null;

  // Inflows aggregation (persisted executed inflows only)
  let providerConfirmedCount = 0;
  let providerConfirmedMinor = 0;
  let sandboxSimulatedCount = 0;
  let sandboxSimulatedMinor = 0;
  let pendingInflowsCount = 0;
  let failedInflowsCount = 0;

  for (const row of inflowRows) {
    const amt = Number(row.amountMinor);
    if (row.status === 'confirmed') {
      if (row.providerName === 'sandbox_admin_deposit') {
        sandboxSimulatedCount += 1;
        sandboxSimulatedMinor += amt;
      } else {
        providerConfirmedCount += 1;
        providerConfirmedMinor += amt;
      }
    } else if (row.status === 'pending') {
      pendingInflowsCount += 1;
    } else {
      failedInflowsCount += 1;
    }
  }

  const completedInflowsCount = providerConfirmedCount + sandboxSimulatedCount;
  const completedInflowsMinor = providerConfirmedMinor + sandboxSimulatedMinor;

  // Allocations aggregation (persisted executed allocations only)
  let completedExecutionsCount = 0;
  let partiallyCompletedExecutionsCount = 0;
  let failedExecutionsCount = 0;
  let totalWalletAllocatedMinor = 0;
  let totalBeneficiaryReservedMinor = 0;
  let unallocatedRemainderMinor = 0;

  for (const row of executionRows) {
    if (row.status === 'completed') {
      completedExecutionsCount += 1;
      totalWalletAllocatedMinor += Number(row.totalWalletAllocatedMinor);
      totalBeneficiaryReservedMinor += Number(row.totalBeneficiaryReservedMinor);
      unallocatedRemainderMinor += Number(row.unallocatedRemainderMinor);
    } else if (row.status === 'partially_completed') {
      partiallyCompletedExecutionsCount += 1;
      totalWalletAllocatedMinor += Number(row.totalWalletAllocatedMinor);
      totalBeneficiaryReservedMinor += Number(row.totalBeneficiaryReservedMinor);
      unallocatedRemainderMinor += Number(row.unallocatedRemainderMinor);
    } else if (row.status === 'failed') {
      failedExecutionsCount += 1;
    }
  }

  // Per-wallet breakdown (confirmed credit legs only — zero double counting)
  const walletMap = new Map<
    string,
    {
      walletId: string | null;
      walletName: string;
      amountMinor: number;
      allocationCount: number;
    }
  >();
  for (const leg of walletCreditRows) {
    const key = leg.destinationId ?? `label:${leg.destinationLabel}`;
    const existing = walletMap.get(key);
    const amt = Number(leg.amountMinor);
    if (existing) {
      existing.amountMinor += amt;
      existing.allocationCount += 1;
    } else {
      walletMap.set(key, {
        walletId: leg.destinationId,
        walletName: leg.destinationLabel,
        amountMinor: amt,
        allocationCount: 1,
      });
    }
  }
  const byWallet = Array.from(walletMap.values()).sort(
    (a, b) => b.amountMinor - a.amountMinor,
  );

  // Wallet withdrawals back to salary account
  const walletWithdrawalsCount = withdrawalRows.length;
  const walletWithdrawalsTotalMinor = withdrawalRows.reduce(
    (sum, r) => sum + Number(r.amountMinor),
    0,
  );

  // Beneficiary reservations vs actual payouts (settled vs pending vs failed)
  const reservedCount = reservationRows.length;
  const reservedMinor = reservationRows.reduce(
    (sum, r) => sum + Number(r.amountMinor),
    0,
  );

  let settledPayoutCount = 0;
  let settledPayoutMinor = 0;
  let pendingPayoutCount = 0;
  let pendingPayoutMinor = 0;
  let failedPayoutCount = 0;
  let failedPayoutMinor = 0;

  for (const p of payoutRows) {
    const amt = Number(p.amountMinor);
    if (p.status === 'succeeded') {
      settledPayoutCount += 1;
      settledPayoutMinor += amt;
    } else if (
      p.status === 'initiated' ||
      p.status === 'pending' ||
      p.status === 'processing'
    ) {
      pendingPayoutCount += 1;
      pendingPayoutMinor += amt;
    } else {
      failedPayoutCount += 1;
      failedPayoutMinor += amt;
    }
  }

  const hasActivity =
    completedInflowsCount > 0 ||
    pendingInflowsCount > 0 ||
    failedInflowsCount > 0 ||
    executionRows.length > 0 ||
    walletWithdrawalsCount > 0 ||
    reservedCount > 0 ||
    payoutRows.length > 0;

  return {
    profileId,
    reportingPeriod: period.reportingPeriod,
    periodLabel: period.periodLabel,
    periodStartUtc: period.periodStart.toISOString(),
    periodEndUtc: period.periodEnd.toISOString(),
    currency: 'NGN',
    isActualExecutedActivity: true,
    hasActivity,
    monthlySplitSummaryEnabled: prefs.monthlySplitSummary,
    inflows: {
      completedCount: completedInflowsCount,
      completedTotalMinor: completedInflowsMinor,
      providerConfirmedCount,
      providerConfirmedMinor,
      sandboxSimulatedCount,
      sandboxSimulatedMinor,
      pendingCount: pendingInflowsCount,
      failedCount: failedInflowsCount,
    },
    allocations: {
      executionsCount: executionRows.length,
      completedExecutionsCount,
      partiallyCompletedExecutionsCount,
      failedExecutionsCount,
      totalWalletAllocatedMinor,
      totalBeneficiaryReservedMinor,
      unallocatedRemainderMinor,
      byWallet,
    },
    walletWithdrawals: {
      count: walletWithdrawalsCount,
      totalMinor: walletWithdrawalsTotalMinor,
    },
    beneficiaryPayouts: {
      reservedCount,
      reservedMinor,
      settledCount: settledPayoutCount,
      settledMinor: settledPayoutMinor,
      pendingCount: pendingPayoutCount,
      pendingMinor: pendingPayoutMinor,
      failedCount: failedPayoutCount,
      failedMinor: failedPayoutMinor,
    },
    latestDelivery: latestDeliveryRow
      ? serializeDeliveryRow(latestDeliveryRow)
      : null,
  };
}

function buildMonthlySummaryEmailContent(
  firstName: string,
  summary: MonthlySplitSummaryDTO,
): { subject: string; text: string } {
  const subject = `Your PaySplit Monthly Split Summary — ${summary.periodLabel}`;

  if (!summary.hasActivity) {
    const text = [
      `Hi ${firstName || 'there'},`,
      '',
      `Here is your PaySplit Monthly Split Summary for ${summary.periodLabel} (UTC).`,
      '',
      `No executed salary inflows, split executions, wallet withdrawals, or beneficiary payouts occurred during ${summary.periodLabel}.`,
      '',
      'All monthly summary totals are derived exclusively from persisted executed ledger activity.',
      'You can manage your optional notification preferences anytime in PaySplit Settings.',
      '— PaySplit Team',
    ].join('\n');
    return { subject, text };
  }

  const walletLines =
    summary.allocations.byWallet.length > 0
      ? summary.allocations.byWallet.map(
          (w) =>
            `  - ${w.walletName}: ${formatNgnMinor(w.amountMinor)} (${w.allocationCount} allocation${w.allocationCount === 1 ? '' : 's'})`,
        )
      : ['  - No wallet allocations executed in this period.'];

  const text = [
    `Hi ${firstName || 'there'},`,
    '',
    `Here is your PaySplit Monthly Split Summary for ${summary.periodLabel} (UTC: ${summary.periodStartUtc.slice(0, 10)} to ${summary.periodEndUtc.slice(0, 10)}).`,
    'All figures below reflect actual persisted executed activity only.',
    '',
    '1. Salary Inflows',
    `  - Total confirmed inflows: ${summary.inflows.completedCount} (${formatNgnMinor(summary.inflows.completedTotalMinor)})`,
    `  - Provider confirmed: ${summary.inflows.providerConfirmedCount} (${formatNgnMinor(summary.inflows.providerConfirmedMinor)})`,
    `  - Sandbox simulated: ${summary.inflows.sandboxSimulatedCount} (${formatNgnMinor(summary.inflows.sandboxSimulatedMinor)})`,
    `  - Pending / Failed inflows: ${summary.inflows.pendingCount} pending, ${summary.inflows.failedCount} failed`,
    '',
    '2. Executed Splits & Wallet Allocations',
    `  - Split executions: ${summary.allocations.executionsCount} (${summary.allocations.completedExecutionsCount} completed, ${summary.allocations.partiallyCompletedExecutionsCount} partially completed, ${summary.allocations.failedExecutionsCount} failed)`,
    `  - Allocated to internal wallets: ${formatNgnMinor(summary.allocations.totalWalletAllocatedMinor)}`,
    `  - Reserved for beneficiaries: ${formatNgnMinor(summary.allocations.totalBeneficiaryReservedMinor)}`,
    `  - Unallocated remainder kept in salary account: ${formatNgnMinor(summary.allocations.unallocatedRemainderMinor)}`,
    '  - Breakdown by wallet:',
    ...walletLines,
    '',
    '3. Wallet Withdrawals to Salary Account',
    `  - Completed withdrawals: ${summary.walletWithdrawals.count} (${formatNgnMinor(summary.walletWithdrawals.totalMinor)})`,
    '',
    '4. Beneficiary Reservations & External Payouts',
    `  - Beneficiary reservations created: ${summary.beneficiaryPayouts.reservedCount} (${formatNgnMinor(summary.beneficiaryPayouts.reservedMinor)})`,
    `  - Settled payouts: ${summary.beneficiaryPayouts.settledCount} (${formatNgnMinor(summary.beneficiaryPayouts.settledMinor)})`,
    `  - Pending / in-flight payouts: ${summary.beneficiaryPayouts.pendingCount} (${formatNgnMinor(summary.beneficiaryPayouts.pendingMinor)})`,
    `  - Failed / rejected payouts: ${summary.beneficiaryPayouts.failedCount} (${formatNgnMinor(summary.beneficiaryPayouts.failedMinor)})`,
    '',
    'You can manage your optional notification preferences anytime in PaySplit Settings.',
    '— PaySplit Team',
  ].join('\n');

  return { subject, text };
}

async function upsertNotificationDeliveryInTx(
  tx: PaySplitDbTx,
  input: {
    profileId: string;
    reportingPeriod: string;
    idempotencyKey: string;
    recipientEmail: string;
    subject: string;
    status: NotificationDeliveryStatus;
    providerMessageId?: string | null;
    failureReason?: string | null;
    sentAt?: Date | null;
  },
): Promise<NotificationDeliveryDTO | null> {
  const supportsDeliveries = await hasNotificationDeliveriesTable(tx);
  if (!supportsDeliveries) {
    return null;
  }

  const now = new Date();
  const [existing] = await tx
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.idempotencyKey, input.idempotencyKey))
    .limit(1);

  if (existing) {
    const [updated] = await tx
      .update(notificationDeliveries)
      .set({
        recipientEmail: input.recipientEmail,
        subject: input.subject,
        status: input.status,
        attemptCount: Number(existing.attemptCount) + 1,
        providerMessageId: input.providerMessageId ?? null,
        failureReason: input.failureReason ?? null,
        sentAt: input.sentAt ?? null,
        updatedAt: now,
      })
      .where(eq(notificationDeliveries.id, existing.id))
      .returning();
    return updated ? serializeDeliveryRow(updated) : null;
  }

  const [inserted] = await tx
    .insert(notificationDeliveries)
    .values({
      profileId: input.profileId,
      notificationType: 'monthly_split_summary',
      reportingPeriod: input.reportingPeriod,
      idempotencyKey: input.idempotencyKey,
      recipientEmail: input.recipientEmail,
      subject: input.subject,
      status: input.status,
      attemptCount: 1,
      providerMessageId: input.providerMessageId ?? null,
      failureReason: input.failureReason ?? null,
      sentAt: input.sentAt ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  return inserted ? serializeDeliveryRow(inserted) : null;
}

async function sendMonthlySplitSummaryForProfile(
  profileId: string,
  period: ReportingPeriodWindow,
): Promise<MonthlySummarySendResultDTO> {
  const idempotencyKey = buildMonthlySummaryIdempotencyKey(
    profileId,
    period.reportingPeriod,
  );

  // Phase A: Inspect customer, existing delivery record, preference, and executed summary
  const prep = await withSystemAuthDbContext(async (tx) => {
    const [profileRow] = await tx
      .select(PROFILE_CORE_COLUMNS)
      .from(profiles)
      .where(eq(profiles.id, profileId))
      .limit(1);

    if (!profileRow) {
      throw new NotificationServiceError(
        'Customer profile not found.',
        404,
        'PROFILE_NOT_FOUND',
      );
    }

    const [roleRow] = await tx
      .select({ role: userRoles.role })
      .from(userRoles)
      .where(eq(userRoles.profileId, profileId))
      .limit(1);

    if (roleRow && isAdminRole(roleRow.role as UserRole)) {
      throw new NotificationServiceError(
        'Monthly split summaries apply only to customer accounts.',
        403,
        'FORBIDDEN_CUSTOMER_ONLY',
      );
    }

    const summary = await buildMonthlySplitSummaryInTx(tx, profileId, period);
    return {
      profile: profileRow,
      summary,
    };
  });

  const { subject, text } = buildMonthlySummaryEmailContent(
    prep.profile.firstName,
    prep.summary,
  );

  // Duplicate-send guard: never resend an already-sent monthly summary for the same (profile, period)
  if (prep.summary.latestDelivery?.status === 'sent') {
    return {
      reportingPeriod: period.reportingPeriod,
      outcome: 'already_sent',
      summary: prep.summary,
      delivery: prep.summary.latestDelivery,
      message: `Monthly split summary for ${period.periodLabel} was already delivered on ${prep.summary.latestDelivery.sentAt ?? prep.summary.latestDelivery.updatedAt}.`,
    };
  }

  // Respect optional customer preference strictly
  if (!prep.summary.monthlySplitSummaryEnabled) {
    const delivery = await withSystemAuthDbContext(async (tx) =>
      upsertNotificationDeliveryInTx(tx, {
        profileId,
        reportingPeriod: period.reportingPeriod,
        idempotencyKey,
        recipientEmail: prep.profile.email,
        subject,
        status: 'skipped_disabled',
        failureReason: 'Monthly split summary preference is disabled.',
        sentAt: null,
      }),
    );

    return {
      reportingPeriod: period.reportingPeriod,
      outcome: 'skipped_disabled',
      summary: {
        ...prep.summary,
        latestDelivery: delivery ?? prep.summary.latestDelivery,
      },
      delivery,
      message:
        'Monthly split summary email was skipped because this preference is disabled in Settings.',
    };
  }

  // Phase B: Dispatch transactional email OUTSIDE any financial transaction
  try {
    const emailResult = await emailAdapter.send({
      to: prep.profile.email,
      subject,
      text,
      kind: 'monthly_split_summary',
    });

    const sentAt = new Date();
    const delivery = await withSystemAuthDbContext(async (tx) =>
      upsertNotificationDeliveryInTx(tx, {
        profileId,
        reportingPeriod: period.reportingPeriod,
        idempotencyKey,
        recipientEmail: prep.profile.email,
        subject,
        status: 'sent',
        providerMessageId: emailResult.messageId ?? null,
        failureReason: null,
        sentAt,
      }),
    );

    return {
      reportingPeriod: period.reportingPeriod,
      outcome: 'sent',
      summary: {
        ...prep.summary,
        latestDelivery: delivery ?? prep.summary.latestDelivery,
      },
      delivery,
      message: `Monthly split summary for ${period.periodLabel} has been sent to ${prep.profile.email}.`,
    };
  } catch (err) {
    const safeReason = redactSensitiveText(
      err instanceof Error ? err.message : 'Email provider delivery failed.',
    ).slice(0, 400);

    const delivery = await withSystemAuthDbContext(async (tx) =>
      upsertNotificationDeliveryInTx(tx, {
        profileId,
        reportingPeriod: period.reportingPeriod,
        idempotencyKey,
        recipientEmail: prep.profile.email,
        subject,
        status: 'failed',
        providerMessageId: null,
        failureReason: safeReason,
        sentAt: null,
      }),
    );

    return {
      reportingPeriod: period.reportingPeriod,
      outcome: 'failed',
      summary: {
        ...prep.summary,
        latestDelivery: delivery ?? prep.summary.latestDelivery,
      },
      delivery,
      message: `Unable to deliver the ${period.periodLabel} monthly split summary right now. Your financial records are unaffected and you can retry safely.`,
    };
  }
}

export async function buildMonthlySplitSummaryForCustomer(
  actor: { profileId: string; role: UserRole },
  input?: { month?: string },
): Promise<MonthlySplitSummaryDTO> {
  if (isAdminRole(actor.role)) {
    throw new NotificationServiceError(
      'Customer monthly split summaries are only available in the customer portal.',
      403,
      'FORBIDDEN_CUSTOMER_ONLY',
    );
  }
  const period = resolveReportingPeriod(input?.month);
  return withActorDbContext(actor, async (tx) =>
    buildMonthlySplitSummaryInTx(tx, actor.profileId, period),
  );
}

export async function sendMonthlySplitSummaryForCustomer(
  actor: { profileId: string; role: UserRole },
  input?: { month?: string },
): Promise<MonthlySummarySendResultDTO> {
  if (isAdminRole(actor.role)) {
    throw new NotificationServiceError(
      'Customer monthly split summaries are only available in the customer portal.',
      403,
      'FORBIDDEN_CUSTOMER_ONLY',
    );
  }
  const period = resolveReportingPeriod(input?.month);
  return sendMonthlySplitSummaryForProfile(actor.profileId, period);
}

export async function runMonthlySplitSummariesForAdmin(
  actor: { profileId: string; role: UserRole },
  input?: { month?: string; profileId?: string },
): Promise<AdminMonthlySummaryBatchResultDTO> {
  if (!isAdminRole(actor.role)) {
    throw new NotificationServiceError(
      'Administrator privileges are required to trigger monthly split summary runs.',
      403,
      'FORBIDDEN_ADMIN_ONLY',
    );
  }

  const period = resolveReportingPeriod(input?.month);

  const targets = await withSystemAuthDbContext(async (tx) => {
    const conditions = [eq(userRoles.role, 'customer')];
    if (input?.profileId) {
      conditions.push(eq(profiles.id, input.profileId));
    }

    const rows = await tx
      .select({
        id: profiles.id,
        firstName: profiles.firstName,
        lastName: profiles.lastName,
        emailVerifiedAt: profiles.emailVerifiedAt,
        accountStatus: profiles.accountStatus,
      })
      .from(profiles)
      .innerJoin(userRoles, eq(userRoles.profileId, profiles.id))
      .where(and(...conditions))
      .orderBy(asc(profiles.createdAt));

    return rows.filter(
      (row) => row.emailVerifiedAt !== null && row.accountStatus !== 'closed',
    );
  });

  const results: AdminMonthlySummaryBatchResultDTO['results'] = [];
  let sentCount = 0;
  let alreadySentCount = 0;
  let skippedDisabledCount = 0;
  let failedCount = 0;

  for (const target of targets) {
    const sendRes = await sendMonthlySplitSummaryForProfile(target.id, period);
    if (sendRes.outcome === 'sent') sentCount += 1;
    else if (sendRes.outcome === 'already_sent') alreadySentCount += 1;
    else if (sendRes.outcome === 'skipped_disabled') skippedDisabledCount += 1;
    else failedCount += 1;

    results.push({
      profileId: target.id,
      customerName: `${target.firstName} ${target.lastName}`.trim(),
      outcome: sendRes.outcome,
      message: sendRes.message,
    });
  }

  return {
    reportingPeriod: period.reportingPeriod,
    eligibleCount: targets.length,
    sentCount,
    alreadySentCount,
    skippedDisabledCount,
    failedCount,
    results,
  };
}
