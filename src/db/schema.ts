import { relations, sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// ============================================================================
// Explicit Domain Status & Role Enums
// ============================================================================

export const accountStatusEnum = pgEnum('account_status', [
  'pending_verification',
  'active',
  'restricted',
  'suspended',
  'closed',
]);

export const userRoleEnum = pgEnum('user_role', [
  'customer',
  'admin',
  'super_admin',
]);

export const onboardingStepEnum = pgEnum('onboarding_step', [
  'email_verification',
  'profile_basics',
  'kyc_identity',
  'kyc_liveness',
  'completed',
]);

export const kycStatusEnum = pgEnum('kyc_status', [
  'not_started',
  'pending_submission',
  'in_review',
  'approved',
  'rejected',
  'expired',
]);

export const salaryAccountStatusEnum = pgEnum('salary_account_status', [
  'not_provisioned',
  'pending_kyc',
  'provisioning',
  'active',
  'frozen',
  'closed',
  'failed',
]);

export const authTokenTypeEnum = pgEnum('auth_token_type', [
  'email_verification',
  'password_reset',
]);

export const verificationStatusEnum = pgEnum('verification_status', [
  'NOT_STARTED',
  'IN_PROGRESS',
  'PENDING_REVIEW',
  'ACTION_REQUIRED',
  'APPROVED',
  'REJECTED',
  'REVERIFICATION_REQUIRED',
]);

export const identityTypeEnum = pgEnum('identity_type', [
  'BVN',
  'NIN',
  'PASSPORT',
]);

export const salaryInflowStatusEnum = pgEnum('salary_inflow_status', [
  'pending',
  'confirmed',
  'failed',
  'reversed',
]);

export const ledgerDirectionEnum = pgEnum('ledger_direction', [
  'credit',
  'debit',
]);

export const destinationTypeEnum = pgEnum('destination_type', [
  'salary_account',
  'wallet',
  'beneficiary',
  'beneficiary_reserve',
  'provider_collection_clearing',
]);

export const ledgerOwnerScopeEnum = pgEnum('ledger_owner_scope', [
  'customer',
  'system',
]);

export const ledgerAccountClassEnum = pgEnum('ledger_account_class', [
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
]);

export const ledgerNormalBalanceEnum = pgEnum('ledger_normal_balance', [
  'debit',
  'credit',
]);

export const ledgerAccountTypeEnum = pgEnum('ledger_account_type', [
  'provider_collection_clearing',
]);

export const ledgerAccountStatusEnum = pgEnum('ledger_account_status', [
  'active',
  'frozen',
  'closed',
]);

export const ledgerJournalTypeEnum = pgEnum('ledger_journal_type', [
  'salary_inflow',
  'wallet_allocation',
  'beneficiary_reservation',
  'beneficiary_payout',
  'salary_allocation',
  'internal_transfer',
  'reversal',
]);

export const transactionStatusEnum = pgEnum('transaction_status', [
  'pending',
  'confirmed',
  'failed',
]);

export const walletStatusEnum = pgEnum('wallet_status', ['active', 'archived']);

export const beneficiaryStatusEnum = pgEnum('beneficiary_status', [
  'active',
  'paused',
]);

export const splitDestinationTypeEnum = pgEnum('split_destination_type', [
  'wallet',
  'beneficiary',
]);

export const allocationMethodEnum = pgEnum('allocation_method', [
  'fixed',
  'percentage',
]);

export const splitRuleStatusEnum = pgEnum('split_rule_status', [
  'draft',
  'active',
  'paused',
]);

export const allocationExecutionStatusEnum = pgEnum(
  'allocation_execution_status',
  ['processing', 'completed', 'partially_completed', 'failed'],
);

export const beneficiaryReservationStatusEnum = pgEnum(
  'beneficiary_reservation_status',
  ['reserved_pending_payout', 'payout_initiated', 'paid', 'released', 'failed'],
);

export const beneficiaryPayoutStatusEnum = pgEnum(
  'beneficiary_payout_status',
  [
    'initiated',
    'pending',
    'processing',
    'succeeded',
    'failed',
    'rejected',
    'reversed',
  ],
);

export const sandboxFundingRequestStatusEnum = pgEnum(
  'sandbox_funding_request_status',
  ['pending', 'approved', 'rejected', 'credited'],
);

// ============================================================================
// PostgreSQL RLS Note:
// Runtime queries execute as non-owner `ai_studio_app_user` (rolbypassrls=false)
// inside transaction-local `set_config('app.current_*', ..., true)`.
// ============================================================================

// ============================================================================
// 1. Core Customer & Admin Profiles
// Provider-agnostic; never stores raw passwords, BVN, NIN, or ID documents.
// ============================================================================

export interface NotificationPreferencesRecord {
  salaryArrivalAlerts: boolean;
  disbursementReceipts: boolean;
  failedTransferAlerts: boolean;
  kycStatusUpdates: boolean;
  monthlySplitSummary: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferencesRecord = {
  salaryArrivalAlerts: true,
  disbursementReceipts: true,
  failedTransferAlerts: true,
  kycStatusUpdates: true,
  monthlySplitSummary: true,
};

export type PortalScope = 'customer' | 'admin';

export const profiles = pgTable(
  'profiles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    authUserId: text('auth_user_id').notNull().unique(),
    email: text('email').notNull(),
    portalScope: text('portal_scope')
      .$type<PortalScope>()
      .notNull()
      .default('customer'),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    countryCode: text('country_code'),
    phoneNumber: text('phone_number'),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    accountStatus: accountStatusEnum('account_status')
      .notNull()
      .default('pending_verification'),
    notificationPreferences: jsonb('notification_preferences')
      .$type<NotificationPreferencesRecord>()
      .notNull()
      .default(DEFAULT_NOTIFICATION_PREFERENCES),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('profiles_email_portal_scope_unique').on(
      table.email,
      table.portalScope,
    ),
    check(
      'profiles_portal_scope_valid',
      sql`${table.portalScope} IN ('customer', 'admin')`,
    ),
    pgPolicy('profiles_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('profiles_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('profiles_update_own_or_system', {
      for: 'update',
      to: 'public',
      using: sql`(id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('profiles_delete_system_only', {
      for: 'delete',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 2. Server-Controlled User Roles (RBAC)
// Never writable from ordinary client requests or customer DB contexts.
// ============================================================================

export const userRoles = pgTable(
  'user_roles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .unique()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    role: userRoleEnum('role').notNull().default('customer'),
    assignedBy: uuid('assigned_by').references(() => profiles.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    pgPolicy('user_roles_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('user_roles_write_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('user_roles_update_system_only', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('user_roles_delete_system_only', {
      for: 'delete',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 3. Explicit Onboarding Progress Tracking
// ============================================================================

export const onboardingProgress = pgTable(
  'onboarding_progress',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .unique()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    currentStep: onboardingStepEnum('current_step')
      .notNull()
      .default('email_verification'),
    emailVerified: boolean('email_verified').notNull().default(false),
    profileBasicsCompleted: boolean('profile_basics_completed')
      .notNull()
      .default(false),
    profileBasicsSkipped: boolean('profile_basics_skipped')
      .notNull()
      .default(false),
    kycIdentityCompleted: boolean('kyc_identity_completed')
      .notNull()
      .default(false),
    kycLivenessCompleted: boolean('kyc_liveness_completed')
      .notNull()
      .default(false),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    pgPolicy('onboarding_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('onboarding_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('onboarding_update_own_or_system', {
      for: 'update',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 4. KYC Verification Records (Normalized Statuses & Provider References Only)
// NEVER stores raw BVN, raw NIN, or raw biometric selfie images/video.
// ============================================================================

export const kycVerifications = pgTable(
  'kyc_verifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .unique()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    status: kycStatusEnum('status').notNull().default('not_started'),
    overallStatus: verificationStatusEnum('overall_status')
      .notNull()
      .default('NOT_STARTED'),
    identityType: identityTypeEnum('identity_type'),
    identityStatus: verificationStatusEnum('identity_status')
      .notNull()
      .default('NOT_STARTED'),
    identityMaskedValue: text('identity_masked_value'),
    // Keyed HMAC-SHA256 digest of the verified 11-digit BVN/NIN for cryptographic Step 1 -> Step 2 continuity (never raw PII)
    identityNumberHmac: text('identity_number_hmac'),
    identityProviderReference: text('identity_provider_reference'),
    identityVerifiedAt: timestamp('identity_verified_at', {
      withTimezone: true,
    }),
    livenessStatus: verificationStatusEnum('liveness_status')
      .notNull()
      .default('NOT_STARTED'),
    livenessProviderReference: text('liveness_provider_reference'),
    livenessVerifiedAt: timestamp('liveness_verified_at', {
      withTimezone: true,
    }),
    faceMatchStatus: verificationStatusEnum('face_match_status')
      .notNull()
      .default('NOT_STARTED'),
    faceMatchProviderReference: text('face_match_provider_reference'),
    faceMatchVerifiedAt: timestamp('face_match_verified_at', {
      withTimezone: true,
    }),
    challengeReference: text('challenge_reference'),
    challengeExpiresAt: timestamp('challenge_expires_at', {
      withTimezone: true,
    }),
    lastProviderEventAt: timestamp('last_provider_event_at', {
      withTimezone: true,
    }),
    failureCode: text('failure_code'),
    attemptCount: integer('attempt_count').notNull().default(0),
    tier: text('tier').notNull().default('tier_0'),
    providerName: text('provider_name'),
    providerReference: text('provider_reference'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    rejectionReason: text('rejection_reason'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    pgPolicy('kyc_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('kyc_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    // Restricted strictly to system_auth so customers cannot self-approve KYC at the DB layer
    // (Retains existing policy name so Drizzle push alters the policy in place non-interactively)
    pgPolicy('kyc_update_own_or_system', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 5. Dedicated Salary Collection Account Records (Status & Provider Refs Only)
// ============================================================================

export interface ProviderBankAccountRecord {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export const salaryCollectionAccounts = pgTable(
  'salary_collection_accounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .unique()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    accountPurpose: text('account_purpose')
      .notNull()
      .default('salary_collection'),
    status: salaryAccountStatusEnum('status')
      .notNull()
      .default('not_provisioned'),
    currency: text('currency').notNull().default('NGN'),
    providerName: text('provider_name'),
    providerReference: text('provider_reference'),
    providerCustomerId: text('provider_customer_id'),
    providerAccountId: text('provider_account_id').unique(),
    provisioningIdempotencyKey: text('provisioning_idempotency_key').unique(),
    provisioningStartedAt: timestamp('provisioning_started_at', {
      withTimezone: true,
    }),
    providerProductId: text('provider_product_id'),
    providerMode: text('provider_mode'),
    providerIdentityType: text('provider_identity_type'),
    providerGateway: text('provider_gateway'),
    providerAccountsJson: jsonb('provider_accounts_json').$type<
      ProviderBankAccountRecord[]
    >(),
    accountNumber: text('account_number').unique(),
    accountName: text('account_name'),
    bankName: text('bank_name'),
    bankCode: text('bank_code'),
    failureCode: text('failure_code'),
    failureReason: text('failure_reason'),
    provisionedAt: timestamp('provisioned_at', { withTimezone: true }),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('salary_accounts_profile_purpose_currency_uniq').on(
      table.profileId,
      table.accountPurpose,
      table.currency,
    ),
    pgPolicy('salary_accounts_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('salary_accounts_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    // Restricted strictly to system_auth so customers cannot tamper with account numbers or status at the DB layer
    pgPolicy('salary_accounts_update_own_or_system', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 6. Isolated Server-Only Auth Tables (Strictly `system_auth` RLS-gated)
// ============================================================================

export const authCredentials = pgTable(
  'auth_credentials',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .unique()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    passwordHash: text('password_hash').notNull(),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    passwordUpdatedAt: timestamp('password_updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    pgPolicy('auth_credentials_system_only', {
      for: 'all',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    portalScope: text('portal_scope')
      .$type<PortalScope>()
      .notNull()
      .default('customer'),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'auth_sessions_portal_scope_valid',
      sql`${table.portalScope} IN ('customer', 'admin')`,
    ),
    pgPolicy('auth_sessions_system_only', {
      for: 'all',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

export const authTokens = pgTable(
  'auth_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    portalScope: text('portal_scope')
      .$type<PortalScope>()
      .notNull()
      .default('customer'),
    type: authTokenTypeEnum('type').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'auth_tokens_portal_scope_valid',
      sql`${table.portalScope} IN ('customer', 'admin')`,
    ),
    pgPolicy('auth_tokens_system_only', {
      for: 'all',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 7. Distributed PostgreSQL Rate Limit Buckets (Serverless-Safe)
// Survives horizontal scaling & cold starts across Vercel serverless instances.
// ============================================================================

export const rateLimitBuckets = pgTable(
  'rate_limit_buckets',
  {
    bucketKey: text('bucket_key').primaryKey(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    requestCount: integer('request_count').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    pgPolicy('rate_limit_buckets_system_only', {
      for: 'all',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 8. KYC Compliance Audit Events (Append-Only, Strictly Redacted)
// ============================================================================

export const kycAuditEvents = pgTable(
  'kyc_audit_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    kycVerificationId: uuid('kyc_verification_id')
      .notNull()
      .references(() => kycVerifications.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    actorType: text('actor_type').notNull(),
    previousOverallStatus: verificationStatusEnum('previous_overall_status'),
    nextOverallStatus: verificationStatusEnum('next_overall_status').notNull(),
    previousIdentityStatus: verificationStatusEnum('previous_identity_status'),
    nextIdentityStatus: verificationStatusEnum('next_identity_status').notNull(),
    previousLivenessStatus: verificationStatusEnum('previous_liveness_status'),
    nextLivenessStatus: verificationStatusEnum('next_liveness_status').notNull(),
    previousFaceMatchStatus: verificationStatusEnum('previous_face_match_status'),
    nextFaceMatchStatus: verificationStatusEnum('next_face_match_status')
      .notNull()
      .default('NOT_STARTED'),
    providerName: text('provider_name'),
    providerReference: text('provider_reference'),
    reasonCode: text('reason_code'),
    summary: text('summary').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    pgPolicy('kyc_audit_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('kyc_audit_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 9. KYC Provider Webhook Events (Idempotent Event Deduplication Log)
// ============================================================================

export const kycWebhookEvents = pgTable(
  'kyc_webhook_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    providerName: text('provider_name').notNull(),
    providerEventId: text('provider_event_id').notNull().unique(),
    providerReference: text('provider_reference').notNull(),
    eventType: text('event_type').notNull(),
    eventTimestamp: timestamp('event_timestamp', { withTimezone: true }).notNull(),
    signatureVerified: boolean('signature_verified').notNull().default(false),
    processingStatus: text('processing_status').notNull(),
    sanitizedSummary: text('sanitized_summary').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  () => [
    pgPolicy('kyc_webhook_select_admin_or_system', {
      for: 'select',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('kyc_webhook_write_system_only', {
      for: 'all',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 10. Payment Provider Webhook Events (Atomic Idempotency Log)
// ============================================================================

export const paymentWebhookEvents = pgTable(
  'payment_webhook_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    providerName: text('provider_name').notNull(),
    providerEventId: text('provider_event_id').notNull().unique(),
    eventType: text('event_type').notNull(),
    providerMode: text('provider_mode'),
    eventCreatedAt: timestamp('event_created_at', { withTimezone: true }),
    signatureTimestamp: bigint('signature_timestamp', { mode: 'number' }),
    signatureVerified: boolean('signature_verified').notNull().default(false),
    processingStatus: text('processing_status').notNull(),
    failureReason: text('failure_reason'),
    providerTransactionRef: text('provider_transaction_ref'),
    profileId: uuid('profile_id').references(() => profiles.id, {
      onDelete: 'set null',
    }),
    sanitizedSummary: text('sanitized_summary').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  () => [
    pgPolicy('payment_webhook_select_admin_or_system', {
      for: 'select',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('payment_webhook_write_system_only', {
      for: 'all',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 11. Confirmed Salary Inflows (Strictly Server/Webhook Written)
// ============================================================================

export const salaryInflows = pgTable(
  'salary_inflows',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'restrict' }),
    salaryAccountId: uuid('salary_account_id')
      .notNull()
      .references(() => salaryCollectionAccounts.id, { onDelete: 'restrict' }),
    providerName: text('provider_name').notNull(),
    providerTransactionRef: text('provider_transaction_ref').notNull().unique(),
    providerTransactionId: text('provider_transaction_id'),
    providerEventId: text('provider_event_id').notNull(),
    providerMode: text('provider_mode'),
    providerProductId: text('provider_product_id'),
    // Authoritative net credited amount in minor units (kobo)
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    // Explicit provider gross/fee/net breakdown in minor units
    grossAmountMinor: bigint('gross_amount_minor', { mode: 'number' }),
    providerFeeMinor: bigint('provider_fee_minor', { mode: 'number' })
      .notNull()
      .default(0),
    netAmountMinor: bigint('net_amount_minor', { mode: 'number' }),
    feeBearer: text('fee_bearer'),
    currency: text('currency').notNull().default('NGN'),
    status: salaryInflowStatusEnum('status').notNull().default('confirmed'),
    payerName: text('payer_name'),
    payerAccountMasked: text('payer_account_masked'),
    payerBankName: text('payer_bank_name'),
    senderBankCode: text('sender_bank_code'),
    senderSessionId: text('sender_session_id'),
    narration: text('narration'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('salary_inflows_profile_created_idx').on(
      table.profileId,
      table.createdAt,
    ),
    check('salary_inflows_amount_positive', sql`${table.amountMinor} > 0`),
    check(
      'salary_inflows_gross_positive',
      sql`${table.grossAmountMinor} IS NULL OR ${table.grossAmountMinor} > 0`,
    ),
    check(
      'salary_inflows_fee_non_negative',
      sql`${table.providerFeeMinor} >= 0`,
    ),
    check(
      'salary_inflows_net_positive',
      sql`${table.netAmountMinor} IS NULL OR ${table.netAmountMinor} > 0`,
    ),
    pgPolicy('salary_inflows_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('salary_inflows_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('salary_inflows_update_system_only', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 11B. Allocation Executions (Immutable Snapshot & Idempotency per Salary Inflow)
// ============================================================================

export interface AllocationExecutionRuleSnapshotRecord {
  ruleId: string;
  ruleName: string;
  priority: number;
  destinationType: 'wallet' | 'beneficiary';
  walletId: string | null;
  beneficiaryId: string | null;
  destinationName: string;
  allocationMethod: 'fixed' | 'percentage';
  allocationValue: number;
  ruleStatus: 'draft' | 'active' | 'paused';
  createdAt: string;
}

export interface AllocationExecutionWalletItemSnapshotRecord {
  ruleId: string;
  ruleName: string;
  priority: number;
  walletId: string;
  walletName: string;
  amountMinor: number;
  status: 'completed_internal_transfer';
  ledgerDebitReference: string;
  ledgerCreditReference: string;
}

export interface AllocationExecutionBeneficiaryReservationSnapshotRecord {
  reservationId: string;
  ruleId: string;
  ruleName: string;
  priority: number;
  beneficiaryId: string;
  beneficiaryName: string;
  bankName: string;
  accountNumberMasked: string;
  amountMinor: number;
  status: 'reserved_pending_payout';
  externalPayoutInitiated: false;
  ledgerDebitReference: string;
  ledgerCreditReference: string;
}

export interface AllocationExecutionSnapshotRecord {
  engineVersion: 'batch_3b_v1';
  inflowId: string;
  inflowProviderRef: string;
  currency: 'NGN';
  inflowNetAmountMinor: number;
  shortfallPolicy: 'skip_and_continue' | 'full_rule_atomic_stop';
  triggerType?: 'automatic' | 'manual';
  calculatedAt: string;
  rulesSnapshot: AllocationExecutionRuleSnapshotRecord[];
  evaluations: Array<{
    ruleId: string;
    ruleName: string;
    priority: number;
    destinationType: 'wallet' | 'beneficiary';
    executionKind: 'internal_wallet_allocation' | 'planned_external_payout';
    destinationId: string | null;
    destinationName: string;
    allocationMethod: 'fixed' | 'percentage';
    allocationValue: number;
    ruleStatus: 'draft' | 'active' | 'paused';
    outcome: 'allocated' | 'skipped';
    skipReason: string | null;
    requestedAmountMinor: number;
    allocatedAmountMinor: number;
    remainingBeforeMinor: number;
    remainingAfterMinor: number;
    shortfallMinor: number;
  }>;
  walletAllocations: AllocationExecutionWalletItemSnapshotRecord[];
  beneficiaryReservations: AllocationExecutionBeneficiaryReservationSnapshotRecord[];
  accountingSummary: {
    journalGroupId: string | null;
    ledgerEntryCount: number;
    totalDebitsMinor: number;
    totalCreditsMinor: number;
    balanced: true;
    externalBeneficiaryPayoutsInitiated: false;
  };
  summary: {
    totalRequestedCommitmentsMinor: number;
    totalAllocatedMinor: number;
    totalAllocatedToWalletsMinor: number;
    totalReservedForBeneficiariesMinor: number;
    unallocatedRemainderMinor: number;
    isOvercommitted: boolean;
    overcommitmentMinor: number;
    shortfallTriggered: boolean;
    shortfallRuleId: string | null;
    shortfallAmountMinor: number;
    evaluatedRulesCount: number;
    allocatedRulesCount: number;
    skippedRulesCount: number;
  };
}

export const allocationExecutions = pgTable(
  'allocation_executions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'restrict' }),
    salaryAccountId: uuid('salary_account_id')
      .notNull()
      .references(() => salaryCollectionAccounts.id, { onDelete: 'restrict' }),
    inflowId: uuid('inflow_id')
      .notNull()
      .unique()
      .references(() => salaryInflows.id, { onDelete: 'restrict' }),
    inflowProviderRef: text('inflow_provider_ref').notNull().unique(),
    journalGroupId: uuid('journal_group_id').references(
      (): AnyPgColumn => ledgerJournals.id,
      { onDelete: 'restrict' },
    ),
    status: allocationExecutionStatusEnum('status')
      .notNull()
      .default('processing'),
    triggerType: text('trigger_type')
      .$type<'automatic' | 'manual'>()
      .notNull()
      .default('manual'),
    currency: text('currency').notNull().default('NGN'),
    inflowNetAmountMinor: bigint('inflow_net_amount_minor', {
      mode: 'number',
    }).notNull(),
    totalRequestedMinor: bigint('total_requested_minor', { mode: 'number' })
      .notNull()
      .default(0),
    totalAllocatedMinor: bigint('total_allocated_minor', { mode: 'number' })
      .notNull()
      .default(0),
    totalWalletAllocatedMinor: bigint('total_wallet_allocated_minor', {
      mode: 'number',
    })
      .notNull()
      .default(0),
    totalBeneficiaryReservedMinor: bigint('total_beneficiary_reserved_minor', {
      mode: 'number',
    })
      .notNull()
      .default(0),
    unallocatedRemainderMinor: bigint('unallocated_remainder_minor', {
      mode: 'number',
    }).notNull(),
    shortfallPolicy: text('shortfall_policy')
      .notNull()
      .default('skip_and_continue'),
    shortfallTriggered: boolean('shortfall_triggered').notNull().default(false),
    shortfallRuleId: uuid('shortfall_rule_id'),
    shortfallAmountMinor: bigint('shortfall_amount_minor', { mode: 'number' })
      .notNull()
      .default(0),
    evaluatedRulesCount: integer('evaluated_rules_count').notNull().default(0),
    allocatedRulesCount: integer('allocated_rules_count').notNull().default(0),
    skippedRulesCount: integer('skipped_rules_count').notNull().default(0),
    attemptCount: integer('attempt_count').notNull().default(1),
    failureCode: text('failure_code'),
    failureReason: text('failure_reason'),
    snapshotJson: jsonb('snapshot_json')
      .$type<AllocationExecutionSnapshotRecord>()
      .notNull(),
    initiatedByProfileId: uuid('initiated_by_profile_id').references(
      () => profiles.id,
      { onDelete: 'set null' },
    ),
    executedAt: timestamp('executed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('allocation_exec_profile_created_idx').on(
      table.profileId,
      table.createdAt,
    ),
    check(
      'allocation_exec_trigger_type_valid',
      sql`${table.triggerType} IN ('automatic', 'manual')`,
    ),
    check(
      'allocation_exec_inflow_positive',
      sql`${table.inflowNetAmountMinor} > 0`,
    ),
    check(
      'allocation_exec_totals_non_negative',
      sql`${table.totalRequestedMinor} >= 0 AND ${table.totalAllocatedMinor} >= 0 AND ${table.totalWalletAllocatedMinor} >= 0 AND ${table.totalBeneficiaryReservedMinor} >= 0 AND ${table.unallocatedRemainderMinor} >= 0 AND ${table.shortfallAmountMinor} >= 0`,
    ),
    check(
      'allocation_exec_conservation_check',
      sql`${table.status}::text NOT IN ('completed', 'partially_completed') OR (${table.totalWalletAllocatedMinor} + ${table.totalBeneficiaryReservedMinor} = ${table.totalAllocatedMinor} AND ${table.totalAllocatedMinor} + ${table.unallocatedRemainderMinor} = ${table.inflowNetAmountMinor})`,
    ),
    pgPolicy('allocation_exec_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('allocation_exec_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    // Completed and partially completed executions and their historical snapshots are strictly immutable at the DB layer
    pgPolicy('allocation_exec_update_system_only', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth' AND status::text NOT IN ('completed', 'partially_completed'))`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('allocation_exec_delete_system_only', {
      for: 'delete',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth' AND status::text NOT IN ('completed', 'partially_completed'))`,
    }),
  ],
);

// ============================================================================
// 11C. System Ledger Accounts (Provider- & Mode-Scoped Chart of Accounts)
// Strictly system/admin visible via PostgreSQL RLS; never accessible to customers.
// ============================================================================

export const ledgerAccounts = pgTable(
  'ledger_accounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    accountClass: ledgerAccountClassEnum('account_class').notNull(),
    normalBalance: ledgerNormalBalanceEnum('normal_balance').notNull(),
    accountType: ledgerAccountTypeEnum('account_type').notNull(),
    ownerScope: ledgerOwnerScopeEnum('owner_scope').notNull().default('system'),
    providerName: text('provider_name').notNull(),
    providerProductId: text('provider_product_id'),
    providerMode: text('provider_mode').notNull(),
    currency: text('currency').notNull().default('NGN'),
    status: ledgerAccountStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('ledger_accounts_provider_scope_uniq')
      .on(
        table.accountType,
        table.providerName,
        table.providerProductId,
        table.providerMode,
        table.currency,
      )
      .nullsNotDistinct(),
    check(
      'ledger_accounts_owner_scope_system',
      sql`${table.ownerScope} = 'system'`,
    ),
    check(
      'ledger_accounts_provider_mode_valid',
      sql`${table.providerMode} IN ('Test', 'Live')`,
    ),
    check(
      'ledger_accounts_currency_valid',
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    pgPolicy('ledger_accounts_select_admin_or_system', {
      for: 'select',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('ledger_accounts_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('ledger_accounts_update_system_only', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 11D. Ledger Journal Headers (First-Class Double-Entry Journal Anchor)
// Enforces >= 2 legs, SUM(debits) = SUM(credits), single currency & uniform status
// via PostgreSQL DEFERRABLE INITIALLY DEFERRED constraint triggers.
// ============================================================================

export const ledgerJournals = pgTable(
  'ledger_journals',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    journalType: ledgerJournalTypeEnum('journal_type').notNull(),
    currency: text('currency').notNull().default('NGN'),
    status: transactionStatusEnum('status').notNull().default('confirmed'),
    inflowId: uuid('inflow_id').references(() => salaryInflows.id, {
      onDelete: 'restrict',
    }),
    allocationExecutionId: uuid('allocation_execution_id').references(
      () => allocationExecutions.id,
      { onDelete: 'restrict' },
    ),
    providerReference: text('provider_reference'),
    description: text('description'),
    occurredAt: timestamp('occurred_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('ledger_journals_inflow_idx').on(table.inflowId),
    index('ledger_journals_alloc_exec_idx').on(table.allocationExecutionId),
    index('ledger_journals_type_occurred_idx').on(
      table.journalType,
      table.occurredAt,
    ),
    check(
      'ledger_journals_currency_valid',
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    pgPolicy('ledger_journals_select_admin_or_system', {
      for: 'select',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('ledger_journals_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('ledger_journals_update_pending_system_only', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth' AND status = 'pending')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 12. Unified Dual-Scope Financial Ledger (Append-Only Double-Entry Ledger)
// Customer legs: owner_scope = 'customer', profile_id IS NOT NULL, ledger_account_id IS NULL.
// System legs:   owner_scope = 'system', profile_id IS NULL, ledger_account_id IS NOT NULL.
// ============================================================================

export const ledgerTransactions = pgTable(
  'ledger_transactions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id').references(() => profiles.id, {
      onDelete: 'restrict',
    }),
    ownerScope: ledgerOwnerScopeEnum('owner_scope')
      .notNull()
      .default('customer'),
    ledgerAccountId: uuid('ledger_account_id').references(
      () => ledgerAccounts.id,
      { onDelete: 'restrict' },
    ),
    relatedProfileId: uuid('related_profile_id').references(() => profiles.id, {
      onDelete: 'restrict',
    }),
    journalGroupId: uuid('journal_group_id')
      .notNull()
      .references(() => ledgerJournals.id, { onDelete: 'restrict' }),
    entryType: text('entry_type').notNull().default('salary_inflow'),
    reference: text('reference').notNull().unique(),
    direction: ledgerDirectionEnum('direction').notNull(),
    category: text('category').notNull(),
    destinationType: destinationTypeEnum('destination_type').notNull(),
    destinationId: uuid('destination_id'),
    destinationLabel: text('destination_label').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    currency: text('currency').notNull().default('NGN'),
    status: transactionStatusEnum('status').notNull().default('confirmed'),
    inflowId: uuid('inflow_id').references(() => salaryInflows.id, {
      onDelete: 'restrict',
    }),
    allocationExecutionId: uuid('allocation_execution_id').references(
      () => allocationExecutions.id,
      { onDelete: 'restrict' },
    ),
    providerReference: text('provider_reference'),
    narration: text('narration'),
    occurredAt: timestamp('occurred_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('ledger_tx_profile_occurred_idx').on(
      table.profileId,
      table.occurredAt,
    ),
    index('ledger_tx_profile_dest_idx').on(
      table.profileId,
      table.destinationType,
      table.destinationId,
    ),
    index('ledger_tx_journal_group_idx').on(table.journalGroupId),
    index('ledger_tx_alloc_exec_idx').on(table.allocationExecutionId),
    index('ledger_tx_account_status_occurred_idx').on(
      table.ledgerAccountId,
      table.status,
      table.occurredAt,
    ),
    index('ledger_tx_related_profile_idx').on(
      table.relatedProfileId,
      table.occurredAt,
    ),
    check('ledger_tx_amount_positive', sql`${table.amountMinor} > 0`),
    check(
      'ledger_tx_currency_valid',
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      'ledger_tx_owner_scope_consistency',
      sql`(${table.ownerScope} = 'customer' AND ${table.profileId} IS NOT NULL AND ${table.ledgerAccountId} IS NULL AND ${table.destinationType}::text IN ('salary_account', 'wallet', 'beneficiary', 'beneficiary_reserve')) OR (${table.ownerScope} = 'system' AND ${table.profileId} IS NULL AND ${table.ledgerAccountId} IS NOT NULL AND ${table.destinationType}::text = 'provider_collection_clearing' AND ${table.destinationId} = ${table.ledgerAccountId})`,
    ),
    pgPolicy('ledger_tx_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`((owner_scope = 'customer' AND profile_id IS NOT NULL AND profile_id::text = current_setting('app.current_profile_id', true)) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('ledger_tx_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    // Confirmed/failed ledger entries are strictly immutable; only pending entries may transition under system_auth
    pgPolicy('ledger_tx_update_system_only', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth' AND status = 'pending')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 13. Customer Salary Profile (Income Baseline & Expected Payday — Figma p18/p23/p42)
// ============================================================================

export const salaryProfiles = pgTable(
  'salary_profiles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .unique()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    employerName: text('employer_name'),
    expectedMonthlySalaryMinor: bigint('expected_monthly_salary_minor', {
      mode: 'number',
    }),
    paydayDayOfMonth: integer('payday_day_of_month'),
    currency: text('currency').notNull().default('NGN'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'salary_profiles_expected_non_negative',
      sql`${table.expectedMonthlySalaryMinor} IS NULL OR ${table.expectedMonthlySalaryMinor} >= 0`,
    ),
    check(
      'salary_profiles_payday_range',
      sql`${table.paydayDayOfMonth} IS NULL OR (${table.paydayDayOfMonth} >= 1 AND ${table.paydayDayOfMonth} <= 31)`,
    ),
    pgPolicy('salary_profiles_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('salary_profiles_insert_own_or_system', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('salary_profiles_update_own_or_system', {
      for: 'update',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 14. Customer Wallets (Sub-Account Goals — Figma p20/p27/p35/p37/p38)
// ============================================================================

export const wallets = pgTable(
  'wallets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    category: text('category').notNull().default('Savings'),
    description: text('description'),
    targetAmountMinor: bigint('target_amount_minor', { mode: 'number' }),
    accentColor: text('accent_color').notNull().default('#2563EB'),
    balanceMinor: bigint('balance_minor', { mode: 'number' })
      .notNull()
      .default(0),
    status: walletStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check('wallets_balance_non_negative', sql`${table.balanceMinor} >= 0`),
    check(
      'wallets_target_positive',
      sql`${table.targetAmountMinor} IS NULL OR ${table.targetAmountMinor} > 0`,
    ),
    check(
      'wallets_description_length_check',
      sql`${table.description} IS NULL OR char_length(${table.description}) <= 200`,
    ),
    pgPolicy('wallets_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    // Customers may only create wallets with zero initial balance; system_auth retains full insert capability
    pgPolicy('wallets_insert_own_or_system', {
      for: 'insert',
      to: 'public',
      withCheck: sql`((profile_id::text = current_setting('app.current_profile_id', true) AND balance_minor = 0) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
    // Restricted strictly to system_auth so customers cannot tamper with balance_minor directly at the DB layer.
    // Metadata-only updates execute via verified ownership checks in finance.service.ts under system_auth.
    pgPolicy('wallets_update_own_or_system', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    // Restricted strictly to system_auth AND balance_minor = 0 so funded wallets cannot be deleted directly
    pgPolicy('wallets_delete_own_or_system', {
      for: 'delete',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth' AND balance_minor = 0)`,
    }),
  ],
);

// ============================================================================
// 15. Customer Beneficiaries (Recipients — Figma p21/p48/p50/p51)
// ============================================================================

export const beneficiaries = pgTable(
  'beneficiaries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    bankName: text('bank_name').notNull(),
    bankCode: text('bank_code'),
    accountNumber: text('account_number').notNull(),
    accountName: text('account_name').notNull(),
    category: text('category').notNull().default('Family'),
    defaultNarration: text('default_narration'),
    status: beneficiaryStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    pgPolicy('beneficiaries_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('beneficiaries_insert_own_or_system', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('beneficiaries_update_own_or_system', {
      for: 'update',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('beneficiaries_delete_own_or_system', {
      for: 'delete',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 16. Split Rules (Salary Allocation Rules — Figma p22/p39/p41/p59)
// ============================================================================

export const splitRules = pgTable(
  'split_rules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    priority: integer('priority').notNull().default(1),
    destinationType: splitDestinationTypeEnum('destination_type').notNull(),
    walletId: uuid('wallet_id').references(() => wallets.id, {
      onDelete: 'cascade',
    }),
    beneficiaryId: uuid('beneficiary_id').references(() => beneficiaries.id, {
      onDelete: 'cascade',
    }),
    allocationMethod: allocationMethodEnum('allocation_method').notNull(),
    // Minor units (kobo) when allocationMethod = 'fixed'; basis points (1..10000) when 'percentage'
    allocationValue: bigint('allocation_value', { mode: 'number' }).notNull(),
    status: splitRuleStatusEnum('status').notNull().default('draft'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('split_rules_unique_wallet_idx')
      .on(table.profileId, table.walletId)
      .where(sql`${table.walletId} IS NOT NULL`),
    uniqueIndex('split_rules_unique_beneficiary_idx')
      .on(table.profileId, table.beneficiaryId)
      .where(sql`${table.beneficiaryId} IS NOT NULL`),
    check(
      'split_rules_priority_range',
      sql`${table.priority} >= 1 AND ${table.priority} <= 10`,
    ),
    check(
      'split_rules_allocation_positive',
      sql`${table.allocationValue} > 0`,
    ),
    check(
      'split_rules_percentage_cap',
      sql`${table.allocationMethod} <> 'percentage' OR ${table.allocationValue} <= 10000`,
    ),
    check(
      'split_rules_destination_consistency',
      sql`(${table.destinationType} = 'wallet' AND ${table.walletId} IS NOT NULL AND ${table.beneficiaryId} IS NULL) OR (${table.destinationType} = 'beneficiary' AND ${table.beneficiaryId} IS NOT NULL AND ${table.walletId} IS NULL)`,
    ),
    pgPolicy('split_rules_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('split_rules_insert_own_or_system', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('split_rules_update_own_or_system', {
      for: 'update',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('split_rules_delete_own_or_system', {
      for: 'delete',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 17. Beneficiary Reservations (Pending Payout Payable — Batch 3B -> Batch 3C)
// Funds reserved from salary_account into beneficiary_reserve; NOT yet paid out.
// ============================================================================

export const beneficiaryReservations = pgTable(
  'beneficiary_reservations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'restrict' }),
    allocationExecutionId: uuid('allocation_execution_id')
      .notNull()
      .references(() => allocationExecutions.id, { onDelete: 'restrict' }),
    inflowId: uuid('inflow_id')
      .notNull()
      .references(() => salaryInflows.id, { onDelete: 'restrict' }),
    splitRuleId: uuid('split_rule_id').references(() => splitRules.id, {
      onDelete: 'set null',
    }),
    ruleIdSnapshot: uuid('rule_id_snapshot').notNull(),
    ruleNameSnapshot: text('rule_name_snapshot').notNull(),
    rulePrioritySnapshot: integer('rule_priority_snapshot').notNull(),
    beneficiaryId: uuid('beneficiary_id').references(() => beneficiaries.id, {
      onDelete: 'set null',
    }),
    beneficiaryIdSnapshot: uuid('beneficiary_id_snapshot').notNull(),
    beneficiaryNameSnapshot: text('beneficiary_name_snapshot').notNull(),
    bankNameSnapshot: text('bank_name_snapshot').notNull(),
    bankCodeSnapshot: text('bank_code_snapshot'),
    accountNumberMaskedSnapshot: text('account_number_masked_snapshot').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    currency: text('currency').notNull().default('NGN'),
    status: beneficiaryReservationStatusEnum('status')
      .notNull()
      .default('reserved_pending_payout'),
    journalGroupId: uuid('journal_group_id')
      .notNull()
      .references(() => ledgerJournals.id, { onDelete: 'restrict' }),
    ledgerDebitReference: text('ledger_debit_reference').notNull().unique(),
    ledgerCreditReference: text('ledger_credit_reference').notNull().unique(),
    narration: text('narration'),
    reservedAt: timestamp('reserved_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('beneficiary_reservations_exec_rule_uniq').on(
      table.allocationExecutionId,
      table.ruleIdSnapshot,
    ),
    index('beneficiary_reservations_profile_status_idx').on(
      table.profileId,
      table.status,
    ),
    index('beneficiary_reservations_beneficiary_idx').on(table.beneficiaryId),
    check(
      'beneficiary_reservations_amount_positive',
      sql`${table.amountMinor} > 0`,
    ),
    pgPolicy('beneficiary_reservations_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('beneficiary_reservations_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('beneficiary_reservations_update_system_only', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('beneficiary_reservations_delete_system_only', {
      for: 'delete',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth' AND status = 'failed')`,
    }),
  ],
);

// ============================================================================
// 18. External Beneficiary Payouts (Batch 3C — HePaid Sandbox Disbursement)
// Persists unique operationReference & Idempotency-Key BEFORE outbound provider call.
// Partial unique index guarantees at most one in-flight or settled payout per reservation.
// ============================================================================

export const beneficiaryPayouts = pgTable(
  'beneficiary_payouts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    reservationId: uuid('reservation_id')
      .notNull()
      .references(() => beneficiaryReservations.id, { onDelete: 'restrict' }),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'restrict' }),
    allocationExecutionId: uuid('allocation_execution_id')
      .notNull()
      .references(() => allocationExecutions.id, { onDelete: 'restrict' }),
    inflowId: uuid('inflow_id')
      .notNull()
      .references(() => salaryInflows.id, { onDelete: 'restrict' }),
    beneficiaryId: uuid('beneficiary_id').references(() => beneficiaries.id, {
      onDelete: 'set null',
    }),
    providerName: text('provider_name').notNull().default('hepaid'),
    operationReference: text('operation_reference').notNull().unique(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    providerTransferId: text('provider_transfer_id'),
    providerReference: text('provider_reference'),
    providerMode: text('provider_mode'),
    providerGateway: text('provider_gateway'),
    verifiedBankCode: text('verified_bank_code').notNull(),
    verifiedBankName: text('verified_bank_name').notNull(),
    verifiedAccountNumberMasked: text(
      'verified_account_number_masked',
    ).notNull(),
    verifiedAccountName: text('verified_account_name').notNull(),
    accountVerifiedAt: timestamp('account_verified_at', {
      withTimezone: true,
    }).notNull(),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    providerFeeMinor: bigint('provider_fee_minor', { mode: 'number' })
      .notNull()
      .default(0),
    currency: text('currency').notNull().default('NGN'),
    narration: text('narration').notNull(),
    status: beneficiaryPayoutStatusEnum('status')
      .notNull()
      .default('initiated'),
    initiatedByProfileId: uuid('initiated_by_profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'restrict' }),
    initiatedAt: timestamp('initiated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastReconciledAt: timestamp('last_reconciled_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    failureCode: text('failure_code'),
    failureReason: text('failure_reason'),
    settlementJournalGroupId: uuid('settlement_journal_group_id').references(
      () => ledgerJournals.id,
      { onDelete: 'restrict' },
    ),
    reversalJournalGroupId: uuid('reversal_journal_group_id').references(
      () => ledgerJournals.id,
      { onDelete: 'restrict' },
    ),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('beneficiary_payouts_active_or_settled_res_uniq')
      .on(table.reservationId)
      .where(
        sql`${table.status} IN ('initiated', 'pending', 'processing', 'succeeded')`,
      ),
    index('beneficiary_payouts_reservation_idx').on(
      table.reservationId,
      table.createdAt,
    ),
    index('beneficiary_payouts_profile_status_idx').on(
      table.profileId,
      table.status,
    ),
    index('beneficiary_payouts_provider_transfer_idx').on(
      table.providerTransferId,
    ),
    check('beneficiary_payouts_amount_positive', sql`${table.amountMinor} > 0`),
    check(
      'beneficiary_payouts_fee_non_negative',
      sql`${table.providerFeeMinor} >= 0`,
    ),
    check(
      'beneficiary_payouts_currency_valid',
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      'beneficiary_payouts_provider_mode_valid',
      sql`${table.providerMode} IS NULL OR ${table.providerMode} IN ('Test', 'Live')`,
    ),
    pgPolicy('beneficiary_payouts_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('beneficiary_payouts_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('beneficiary_payouts_update_system_only', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// 19. Customer Sandbox Funding Requests -> Admin Approval Queue
// Customers request simulated sandbox deposits; admins review & approve/reject.
// Approval atomically credits via recordAdminSandboxSalaryDepositInTx exactly once.
// ============================================================================

export const sandboxFundingRequests = pgTable(
  'sandbox_funding_requests',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'restrict' }),
    salaryAccountId: uuid('salary_account_id').references(
      () => salaryCollectionAccounts.id,
      { onDelete: 'restrict' },
    ),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    currency: text('currency').notNull().default('NGN'),
    reason: text('reason').notNull(),
    status: sandboxFundingRequestStatusEnum('status')
      .notNull()
      .default('pending'),
    idempotencyReference: text('idempotency_reference').notNull().unique(),
    reviewedByProfileId: uuid('reviewed_by_profile_id').references(
      () => profiles.id,
      { onDelete: 'restrict' },
    ),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    rejectedAt: timestamp('rejected_at', { withTimezone: true }),
    creditedAt: timestamp('credited_at', { withTimezone: true }),
    rejectionReason: text('rejection_reason'),
    inflowId: uuid('inflow_id')
      .unique()
      .references(() => salaryInflows.id, { onDelete: 'restrict' }),
    providerTransactionRef: text('provider_transaction_ref').unique(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('sandbox_funding_requests_profile_created_idx').on(
      table.profileId,
      table.createdAt,
    ),
    index('sandbox_funding_requests_status_created_idx').on(
      table.status,
      table.createdAt,
    ),
    check(
      'sandbox_funding_requests_amount_bounds',
      sql`${table.amountMinor} > 0 AND ${table.amountMinor} <= 50000000000`,
    ),
    check(
      'sandbox_funding_requests_currency_valid',
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      'sandbox_funding_requests_reason_non_empty',
      sql`length(btrim(${table.reason})) >= 3`,
    ),
    check(
      'sandbox_funding_requests_credited_consistency',
      sql`(${table.status} = 'credited' AND ${table.salaryAccountId} IS NOT NULL AND ${table.inflowId} IS NOT NULL AND ${table.providerTransactionRef} IS NOT NULL AND ${table.creditedAt} IS NOT NULL AND ${table.approvedAt} IS NOT NULL AND ${table.reviewedByProfileId} IS NOT NULL) OR (${table.status} <> 'credited' AND ${table.inflowId} IS NULL AND ${table.providerTransactionRef} IS NULL AND ${table.creditedAt} IS NULL)`,
    ),
    check(
      'sandbox_funding_requests_rejected_consistency',
      sql`${table.status} <> 'rejected' OR (${table.reviewedByProfileId} IS NOT NULL AND ${table.rejectedAt} IS NOT NULL AND ${table.inflowId} IS NULL)`,
    ),
    check(
      'sandbox_funding_requests_approved_consistency',
      sql`${table.status} <> 'approved' OR (${table.reviewedByProfileId} IS NOT NULL AND ${table.approvedAt} IS NOT NULL)`,
    ),
    pgPolicy('sandbox_funding_requests_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('sandbox_funding_requests_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('sandbox_funding_requests_update_system_only', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth' AND status IN ('pending', 'approved'))`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

// ============================================================================
// Drizzle Relational Definitions
// ============================================================================

export const profilesRelations = relations(profiles, ({ one, many }) => ({
  role: one(userRoles, {
    fields: [profiles.id],
    references: [userRoles.profileId],
  }),
  onboarding: one(onboardingProgress, {
    fields: [profiles.id],
    references: [onboardingProgress.profileId],
  }),
  kyc: one(kycVerifications, {
    fields: [profiles.id],
    references: [kycVerifications.profileId],
  }),
  kycAuditEvents: many(kycAuditEvents),
  salaryAccount: one(salaryCollectionAccounts, {
    fields: [profiles.id],
    references: [salaryCollectionAccounts.profileId],
  }),
  salaryProfile: one(salaryProfiles, {
    fields: [profiles.id],
    references: [salaryProfiles.profileId],
  }),
  salaryInflows: many(salaryInflows),
  ledgerTransactions: many(ledgerTransactions),
  wallets: many(wallets),
  beneficiaries: many(beneficiaries),
  splitRules: many(splitRules),
  credentials: one(authCredentials, {
    fields: [profiles.id],
    references: [authCredentials.profileId],
  }),
  sessions: many(authSessions),
  tokens: many(authTokens),
}));

export const userRolesRelations = relations(userRoles, ({ one }) => ({
  profile: one(profiles, {
    fields: [userRoles.profileId],
    references: [profiles.id],
  }),
}));

export const onboardingProgressRelations = relations(
  onboardingProgress,
  ({ one }) => ({
    profile: one(profiles, {
      fields: [onboardingProgress.profileId],
      references: [profiles.id],
    }),
  }),
);

export const kycVerificationsRelations = relations(
  kycVerifications,
  ({ one, many }) => ({
    profile: one(profiles, {
      fields: [kycVerifications.profileId],
      references: [profiles.id],
    }),
    auditEvents: many(kycAuditEvents),
  }),
);

export const kycAuditEventsRelations = relations(kycAuditEvents, ({ one }) => ({
  profile: one(profiles, {
    fields: [kycAuditEvents.profileId],
    references: [profiles.id],
  }),
  kycVerification: one(kycVerifications, {
    fields: [kycAuditEvents.kycVerificationId],
    references: [kycVerifications.id],
  }),
}));

export const salaryCollectionAccountsRelations = relations(
  salaryCollectionAccounts,
  ({ one, many }) => ({
    profile: one(profiles, {
      fields: [salaryCollectionAccounts.profileId],
      references: [profiles.id],
    }),
    inflows: many(salaryInflows),
  }),
);

export const salaryInflowsRelations = relations(salaryInflows, ({ one }) => ({
  profile: one(profiles, {
    fields: [salaryInflows.profileId],
    references: [profiles.id],
  }),
  salaryAccount: one(salaryCollectionAccounts, {
    fields: [salaryInflows.salaryAccountId],
    references: [salaryCollectionAccounts.id],
  }),
  allocationExecution: one(allocationExecutions, {
    fields: [salaryInflows.id],
    references: [allocationExecutions.inflowId],
  }),
}));

export const allocationExecutionsRelations = relations(
  allocationExecutions,
  ({ one, many }) => ({
    profile: one(profiles, {
      fields: [allocationExecutions.profileId],
      references: [profiles.id],
    }),
    salaryAccount: one(salaryCollectionAccounts, {
      fields: [allocationExecutions.salaryAccountId],
      references: [salaryCollectionAccounts.id],
    }),
    inflow: one(salaryInflows, {
      fields: [allocationExecutions.inflowId],
      references: [salaryInflows.id],
    }),
    beneficiaryReservations: many(beneficiaryReservations),
    ledgerEntries: many(ledgerTransactions),
  }),
);

export const beneficiaryReservationsRelations = relations(
  beneficiaryReservations,
  ({ one }) => ({
    profile: one(profiles, {
      fields: [beneficiaryReservations.profileId],
      references: [profiles.id],
    }),
    allocationExecution: one(allocationExecutions, {
      fields: [beneficiaryReservations.allocationExecutionId],
      references: [allocationExecutions.id],
    }),
    inflow: one(salaryInflows, {
      fields: [beneficiaryReservations.inflowId],
      references: [salaryInflows.id],
    }),
    splitRule: one(splitRules, {
      fields: [beneficiaryReservations.splitRuleId],
      references: [splitRules.id],
    }),
    beneficiary: one(beneficiaries, {
      fields: [beneficiaryReservations.beneficiaryId],
      references: [beneficiaries.id],
    }),
  }),
);

export const ledgerAccountsRelations = relations(ledgerAccounts, ({ many }) => ({
  entries: many(ledgerTransactions),
}));

export const ledgerJournalsRelations = relations(
  ledgerJournals,
  ({ one, many }) => ({
    inflow: one(salaryInflows, {
      fields: [ledgerJournals.inflowId],
      references: [salaryInflows.id],
    }),
    allocationExecution: one(allocationExecutions, {
      fields: [ledgerJournals.allocationExecutionId],
      references: [allocationExecutions.id],
    }),
    entries: many(ledgerTransactions),
  }),
);

export const ledgerTransactionsRelations = relations(
  ledgerTransactions,
  ({ one }) => ({
    profile: one(profiles, {
      fields: [ledgerTransactions.profileId],
      references: [profiles.id],
    }),
    relatedProfile: one(profiles, {
      fields: [ledgerTransactions.relatedProfileId],
      references: [profiles.id],
    }),
    ledgerAccount: one(ledgerAccounts, {
      fields: [ledgerTransactions.ledgerAccountId],
      references: [ledgerAccounts.id],
    }),
    journal: one(ledgerJournals, {
      fields: [ledgerTransactions.journalGroupId],
      references: [ledgerJournals.id],
    }),
    inflow: one(salaryInflows, {
      fields: [ledgerTransactions.inflowId],
      references: [salaryInflows.id],
    }),
    allocationExecution: one(allocationExecutions, {
      fields: [ledgerTransactions.allocationExecutionId],
      references: [allocationExecutions.id],
    }),
  }),
);

export const salaryProfilesRelations = relations(salaryProfiles, ({ one }) => ({
  profile: one(profiles, {
    fields: [salaryProfiles.profileId],
    references: [profiles.id],
  }),
}));

export const walletsRelations = relations(wallets, ({ one, many }) => ({
  profile: one(profiles, {
    fields: [wallets.profileId],
    references: [profiles.id],
  }),
  splitRules: many(splitRules),
}));

export const beneficiariesRelations = relations(
  beneficiaries,
  ({ one, many }) => ({
    profile: one(profiles, {
      fields: [beneficiaries.profileId],
      references: [profiles.id],
    }),
    splitRules: many(splitRules),
    reservations: many(beneficiaryReservations),
  }),
);

export const splitRulesRelations = relations(splitRules, ({ one }) => ({
  profile: one(profiles, {
    fields: [splitRules.profileId],
    references: [profiles.id],
  }),
  wallet: one(wallets, {
    fields: [splitRules.walletId],
    references: [wallets.id],
  }),
  beneficiary: one(beneficiaries, {
    fields: [splitRules.beneficiaryId],
    references: [beneficiaries.id],
  }),
}));

export const walletWithdrawals = pgTable(
  'wallet_withdrawals',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'restrict' }),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => wallets.id, { onDelete: 'restrict' }),
    salaryAccountId: uuid('salary_account_id')
      .notNull()
      .references(() => salaryCollectionAccounts.id, { onDelete: 'restrict' }),
    idempotencyKey: text('idempotency_key').notNull(),
    payloadHash: text('payload_hash').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    feeMinor: bigint('fee_minor', { mode: 'number' }).notNull().default(0),
    currency: text('currency').notNull().default('NGN'),
    narration: text('narration').notNull(),
    reference: text('reference').notNull().unique(),
    journalGroupId: uuid('journal_group_id')
      .notNull()
      .references(() => ledgerJournals.id, { onDelete: 'restrict' }),
    walletBalanceAfterMinor: bigint('wallet_balance_after_minor', {
      mode: 'number',
    }).notNull(),
    spendableBalanceAfterMinor: bigint('spendable_balance_after_minor', {
      mode: 'number',
    }).notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('wallet_withdrawals_profile_idempotency_uidx').on(
      table.profileId,
      table.idempotencyKey,
    ),
    index('wallet_withdrawals_wallet_created_idx').on(
      table.walletId,
      table.createdAt,
    ),
    check('wallet_withdrawals_amount_positive', sql`${table.amountMinor} > 0`),
    check('wallet_withdrawals_fee_non_negative', sql`${table.feeMinor} >= 0`),
    check('wallet_withdrawals_currency_valid', sql`${table.currency} = 'NGN'`),
    check(
      'wallet_withdrawals_balances_non_negative',
      sql`${table.walletBalanceAfterMinor} >= 0 AND ${table.spendableBalanceAfterMinor} >= 0`,
    ),
    check(
      'wallet_withdrawals_idempotency_key_non_empty',
      sql`length(trim(${table.idempotencyKey})) >= 8`,
    ),
    pgPolicy('wallet_withdrawals_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('wallet_withdrawals_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

export const sandboxFundingRequestsRelations = relations(
  sandboxFundingRequests,
  ({ one }) => ({
    profile: one(profiles, {
      fields: [sandboxFundingRequests.profileId],
      references: [profiles.id],
    }),
    salaryAccount: one(salaryCollectionAccounts, {
      fields: [sandboxFundingRequests.salaryAccountId],
      references: [salaryCollectionAccounts.id],
    }),
    reviewedBy: one(profiles, {
      fields: [sandboxFundingRequests.reviewedByProfileId],
      references: [profiles.id],
    }),
    inflow: one(salaryInflows, {
      fields: [sandboxFundingRequests.inflowId],
      references: [salaryInflows.id],
    }),
  }),
);

export const walletWithdrawalsRelations = relations(
  walletWithdrawals,
  ({ one }) => ({
    profile: one(profiles, {
      fields: [walletWithdrawals.profileId],
      references: [profiles.id],
    }),
    wallet: one(wallets, {
      fields: [walletWithdrawals.walletId],
      references: [wallets.id],
    }),
    salaryAccount: one(salaryCollectionAccounts, {
      fields: [walletWithdrawals.salaryAccountId],
      references: [salaryCollectionAccounts.id],
    }),
    journal: one(ledgerJournals, {
      fields: [walletWithdrawals.journalGroupId],
      references: [ledgerJournals.id],
    }),
  }),
);

// ============================================================================
// 19. Notification Deliveries (Batch 3 FR-24 Audit & Duplicate-Send Prevention)
// ============================================================================

export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    notificationType: text('notification_type').notNull(),
    reportingPeriod: text('reporting_period'),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    recipientEmail: text('recipient_email').notNull(),
    subject: text('subject').notNull(),
    status: text('status')
      .$type<'sent' | 'failed' | 'skipped_disabled'>()
      .notNull(),
    attemptCount: integer('attempt_count').notNull().default(1),
    providerMessageId: text('provider_message_id'),
    failureReason: text('failure_reason'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('notification_deliveries_profile_created_idx').on(
      table.profileId,
      table.createdAt,
    ),
    index('notification_deliveries_type_period_idx').on(
      table.notificationType,
      table.reportingPeriod,
    ),
    check(
      'notification_deliveries_status_valid',
      sql`${table.status} IN ('sent', 'failed', 'skipped_disabled')`,
    ),
    check(
      'notification_deliveries_attempt_positive',
      sql`${table.attemptCount} >= 1`,
    ),
    pgPolicy('notification_deliveries_select_own_or_admin', {
      for: 'select',
      to: 'public',
      using: sql`(profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))`,
    }),
    pgPolicy('notification_deliveries_insert_system_only', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
    pgPolicy('notification_deliveries_update_system_only', {
      for: 'update',
      to: 'public',
      using: sql`(current_setting('app.current_role', true) = 'system_auth')`,
      withCheck: sql`(current_setting('app.current_role', true) = 'system_auth')`,
    }),
  ],
);

export const notificationDeliveriesRelations = relations(
  notificationDeliveries,
  ({ one }) => ({
    profile: one(profiles, {
      fields: [notificationDeliveries.profileId],
      references: [profiles.id],
    }),
  }),
);

