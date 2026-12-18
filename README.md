# PaySplit — Automated Salary Allocation Platform

**Architecture & Technology Rationale:** [docs/TOOL_CHOICES.md](./docs/TOOL_CHOICES.md)

> **Educational Assessment & Sandbox-Only Disclaimer:** PaySplit is an educational fintech engineering project built for the **Talent Nation Full Stack Engineering Assessment**. It is **not** a live commercial financial service. **Bytid** operates strictly in sandbox mode using synthetic test identities (not real BVN, NIN, passport, or government identity verification), and **HePaid** operates strictly in sandbox mode with simulated funds only—no real money moves anywhere in this system.

---

## 1. Project Overview & Problem Statement

Many salaried earners in Nigeria receive a single monthly salary credit and must manually distribute funds across recurring obligations—rent, savings targets, emergency reserves, family support, and vendor bills—immediately after payday. Manual splitting is error-prone, inconsistent, and makes it easy to overspend before commitments are funded.

**PaySplit** solves this by providing a structured salary-allocation workspace built around a dedicated NGN collection account, deterministic priority-based split rules (with draft lifecycle before KYC approval), internal goal wallets, external beneficiary reservations, automatic and manual split execution on confirmed salary arrival, a balanced double-entry PostgreSQL ledger, customer cash-flow analytics, monthly split summary digests, and a full administrator operations console.

---

## 2. Key Features & User Roles

### Customer Role (`customer`)
- **Authentication, Portal Isolation & Account Security:** Email/password registration with verification tokens, login (`/login`), password reset with single-use tokens and global session revocation, authenticated **Change Password** (`POST /api/v1/profile/change-password`), **Safe Account Closure** (`GET /api/v1/profile/closure-check`, `POST /api/v1/profile/close-account` — strictly blocking non-zero balances or pending transactions while preserving all ledger history), and Firebase Google Sign-In. Same-email dual-account support (`portal_scope`) allows an email address to hold an independent customer account and an independent administrator account with separate passwords, credentials, sessions, and authorization boundaries.
- **Profile, Onboarding & Preferences:** Country of residence and mobile number setup (`NG` primary launch market), guided onboarding checklist, accessible light/dark theme toggle, and **Notification Preferences** (`GET/PATCH /api/v1/profile/notifications`) clearly separating **Mandatory Security & Account Notices** (always on: verification, password reset, password change, account closure) from **Optional Activity & Digest Emails** plus an interactive **Monthly Split Summary** preview & send panel (`GET /api/v1/notifications/monthly-summary`, `POST /api/v1/notifications/monthly-summary/send`).
- **Identity Verification (Nigerian Sandbox KYC):** Multi-step Nigerian BVN or NIN sandbox KYC workflow via Bytid (identity lookup, hosted active liveness sessions, and photo face matching; Dojah retained as a selectable fallback adapter). Scope is explicitly Nigeria-only BVN/NIN per PRD v1.2 Sections 1 & 14; passport verification is disabled.
- **Dedicated Salary Collection Account:** Post-KYC provisioning of a dedicated HePaid NGN virtual collection account, account refresh (with a guard preventing internal sandbox accounts from calling HePaid's refresh API), and manual **"Check for Deposits"** polling reconciliation. In sandbox mode, verified customers can also submit sandbox funding requests for administrator review.
- **Pre-KYC Workspace, Destinations & Split Rules:** Create and manage internal goal **Wallets** (including optional 200-character descriptions), external **Beneficiaries** (with Nigerian bank directory lookup and account-name verification via `GET /api/v1/banks` and `POST /api/v1/beneficiaries/verify-bank`), and priority-ordered (`1–10`) fixed or percentage **Split Rules** with a strict **one rule per destination** invariant. Customers can create and save **Draft** split rules before KYC approval and activate them once KYC is approved (`POST /api/v1/split-rules/:ruleId/activate`), and inspect full per-rule execution history (`GET /api/v1/split-rules/:ruleId`).
- **Idempotent Wallet Withdrawals:** Move available funds internally from any Wallet back to the Salary Account (`POST /api/v1/wallets/:walletId/withdraw`) with persistent `wallet_withdrawals` idempotency keys, pending-transaction protection, and explicit withdrawal confirmation.
- **Read-Only Allocation Preview:** Simulate split distributions against an explicit amount or expected monthly salary without mutating any financial state.
- **Automatic & Manual Split Execution:** Confirmed salary arrivals automatically execute active split rules (`triggerType: 'automatic'`) using the deterministic **`skip_and_continue`** shortfall policy—recording `completed` when all active rules allocate, `partially_completed` when at least one rule allocates and at least one is skipped, or `failed` when zero rules allocate. Manual execution (`POST /api/v1/financial/execute-split`, `triggerType: 'manual'`) remains available when needed.
- **Financial Visibility, Analytics & Exports:** Dashboard summary with real monthly allocation totals, period-selectable cash-flow analytics (`3m`, `6m`, `12m`, or custom date range via `GET /api/v1/analytics`), transaction history with **status**, **date-range**, **destination**, and **search** filters, server-side CSV export (`GET /api/v1/transactions/export`), and downloadable client-side PDF transaction receipts and account statements.

### Administrator Roles (`admin`, `super_admin`)
- **Dedicated Admin Portal & Hardened Bootstrap:** Directly accessible at `/admin/login` and `/admin/dashboard`, including an admin **Forgot Password** flow (`/api/v1/admin/forgot-password`). First `super_admin` creation requires both `ADMIN_EMAIL` and a 32+ character `ADMIN_BOOTSTRAP_SECRET`, protected by IP rate limiting, timing-safe secret comparison, and PostgreSQL transactional advisory locking (`pg_advisory_xact_lock`). Google/Firebase sign-in cannot self-escalate to an admin role.
- **Period-Bounded Operations Overview (`GET /api/v1/admin/overview-metrics`):** Database-backed platform metrics across `7d`, `30d`, `90d`, and `all` UTC windows, separating confirmed provider inflows from simulated sandbox inflows alongside pending/failed inflows, customer/KYC/closed-account counts, wallets, split rules, executions, payouts, funding requests, and wallet withdrawals.
- **Platform-Wide Read-Only Transactions Explorer (`GET /api/v1/admin/transactions`, `GET /api/v1/admin/transactions/:transactionId`):** Filterable across all customers by search query, customer, category, status, source channel (`provider`, `sandbox_simulated`, `internal`), and date range, with a read-only audit detail drawer showing balanced double-entry journal proofs and linked inflow/execution/payout/withdrawal records.
- **Sandbox Test Runs & Activity History (`GET /api/v1/admin/test-runs`, `GET /api/v1/admin/test-runs/:runId`):** Dedicated sandbox simulator and persisted activity log. The Simulated Salary Pay-In launcher filters strictly to eligible customers (KYC approved + active salary account + open account), previews active split rules before crediting, explains why other customers are excluded, and provides an inspectable rule-by-rule breakdown modal for simulated pay-ins, funding requests, and sandbox payouts.
- **Deposit Reconciliation & External Beneficiary Payout Console (Sandbox):** Admin-triggered **"Reconcile Deposits"** across active HePaid salary accounts, funding request approval/rejection queue, Nigerian bank verification with 10-minute HMAC-signed confirmation tokens, sandbox transfer initiation, payout status reconciliation, and monthly split summary batch trigger (`POST /api/v1/admin/notifications/monthly-summary/run`).
- **Admin Profile & Password Management:** Editable administrator profile details (`PATCH /api/v1/admin/profile`) and password changes (`POST /api/v1/admin/change-password`) with mandatory security email notices and automatic revocation of other sessions.

---

## 3. Technology Stack & Architecture

| Layer | Technology | Role in PaySplit |
| :--- | :--- | :--- |
| **Frontend** | React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide Icons, Motion | Responsive customer & 7-tab admin SPA, onboarding flows, finance workspaces, PDF export utility, accessible light/dark mode |
| **Backend API** | Node.js 22, Express 4, TypeScript, Zod | REST API (`/api/v1/*`), validation, session/CSRF/rate-limit middleware, provider adapters, notification service, webhook handlers |
| **Database & ORM** | PostgreSQL (Supabase), Drizzle ORM, `pg` | Relational persistence, strict integer minor-unit accounting (`bigint`), PostgreSQL Row Level Security (RLS), versioned SQL migrations (`0000`–`0011`) |
| **Authentication** | Portal-scoped PostgreSQL HttpOnly sessions + Firebase Auth / Firebase Admin SDK | Dual-account `(lower(email), portal_scope)` email/password auth with salted scrypt hashes and session cookies, plus verified Google OAuth ID-token sync |
| **KYC Provider** | Bytid API (primary sandbox), Dojah API (fallback adapter) | Nigerian sandbox BVN/NIN lookups, hosted active liveness, photo face matching (`PAYSPLIT_APP_MODE=sandbox`) |
| **Payment Provider** | HePaid Product API (sandbox) | Dedicated NGN virtual salary accounts, transaction polling/reconciliation, signed webhooks, bank directory & account verification, sandbox transfers |
| **Transactional Email** | Nodemailer over SMTP (ZeptoMail configured in deployment) | Mandatory security notices (verification, password reset, password change, account closure) + preference-gated financial alerts & deduplicated monthly split summaries |
| **Hosting & Runtime** | Vercel (`vercel.json` + `api/index.mjs` + esbuild `dist-api/index.cjs`) | Static SPA delivery (`dist/`) and Node 22 serverless Express API routed from `/api/*` |
| **Automated Testing** | Vitest, Supertest, `@electric-sql/pglite` | Unit tests plus isolated real-PostgreSQL migration (`0000`–`0011`), RLS, accounting, notification, and integration test suites |

For detailed trade-offs and alternatives considered for each technology, see **[docs/TOOL_CHOICES.md](./docs/TOOL_CHOICES.md)**.

---

## 4. How the System Components Interact

```text
Browser (React SPA)
  ├── Static Assets & Client Routes ──────────────► Vercel Edge / Static Output (dist/)
  ├── Google Sign-In Popup ───────────────────────► Firebase Auth ──► ID Token
  └── API Requests (/api/v1/*, HttpOnly Cookie) ──► Vercel Function (api/index.mjs -> dist-api/index.cjs)
                                                       ├── Firebase Admin SDK (verifies ID token)
                                                       ├── Drizzle ORM + pg Pool (TLS + Supabase Port 6543)
                                                       │     └── PostgreSQL with RLS (`withActorDbContext` / `withSystemAuthDbContext`)
                                                       ├── Bytid REST API (Sandbox Nigerian KYC + Hosted Liveness + Face Match)
                                                       ├── HePaid REST API (Sandbox Virtual Accounts + Bank Verification + Polling + Payouts)
                                                       └── Nodemailer SMTP (ZeptoMail mandatory security & optional financial/digest emails)

External Webhooks (HTTPS POST)
  ├── Bytid  ──► /api/v1/webhooks/bytid  (HMAC signature + 5-min replay window)
  └── HePaid ──► /api/v1/webhooks/hepaid (HMAC signature + 5-min replay window, fail-closed)
```

1. **Client to API:** In development (`server.ts`), Express serves `/api/v1/*` alongside Vite middleware on port `3000`. In deployment (`vercel.json`), Vercel runs `npm run build:vercel` (Vite SPA into `dist/` plus esbuild Express bundle into `dist-api/index.cjs`) and rewrites `/api` and `/api/*` to `/api/index` before falling back to `/index.html` for client-side routes.
2. **Database Context & RLS:** Application queries run under a restricted non-owner `NOBYPASSRLS` PostgreSQL role (`paysplit_app`). Every request executes inside a transaction that sets session-local RLS claims via `withActorDbContext` (customer/admin scoped) or `withSystemAuthDbContext` (for trusted server-only workflows such as ledger posting, session checks, notification delivery audits, and webhook recording).
3. **Provider Isolation:** External KYC, payment, and email integrations sit behind TypeScript interfaces (`KycVerificationProvider`, `SalaryCollectionProvider`, `ExternalPayoutProvider`, `EmailAdapter`) so secrets remain strictly server-side and providers can be swapped or tested deterministically.

---

## 5. Financial & Security Safeguards

- **Balanced Double-Entry Ledger:** Every monetary event posts a balanced `ledger_journals` group via `postDoubleEntryJournal` (`SUM(debits) === SUM(credits)`), using integer minor units (`kobo`) only—never floating-point arithmetic.
  - Confirmed salary credit: `DR provider_collection_clearing` / `CR salary_account`
  - Wallet split allocation: `DR salary_account` / `CR wallet` (atomically synchronizing `wallets.balance_minor`)
  - Wallet-to-salary-account withdrawal: `DR wallet` / `CR salary_account` (atomically decrementing `wallets.balance_minor` under a row lock with persistent idempotency via `wallet_withdrawals`)
  - Beneficiary split reservation: `DR salary_account` / `CR beneficiary_reserve`
  - Settled external payout: `DR beneficiary_reserve` / `CR beneficiary` (with reversal journal on payout reversal)
- **Strict Idempotency & Concurrency Control:**
  - Virtual account provisioning persists a deterministic idempotency key and claims `provisioning` state before calling HePaid, returning `409 PROVISIONING_IN_PROGRESS` on concurrent duplicates.
  - Incoming credits from webhooks and polling converge on `recordConfirmedSalaryCreditInTx` with database uniqueness on `(provider_name, provider_transaction_ref)` and `provider_event_id` so duplicate deliveries never double-credit.
  - Split execution (automatic or manual) uses row-level `FOR UPDATE` locks (`salary_collection_accounts` -> `salary_inflows`) and unique `allocation_executions` per inflow, accurately persisting `completed`, `partially_completed`, or `failed`.
  - Wallet withdrawals enforce persistent idempotency per `(profile_id, idempotency_key)` with payload-hash mismatch rejection (`409`), pending-transaction blocking, and explicit confirmation (`confirmWithdrawal: true`).
  - Monthly split summary emails enforce persistent duplicate-send protection via `notification_deliveries.idempotency_key` (`monthly_split_summary:<profileId>:<YYYY-MM>`), safely retrying after transient SMTP failures without corrupting financial state.
  - One split rule per destination is enforced via partial unique indexes on `split_rules` (`wallet_id` / `beneficiary_id` where not archived) as well as service validation returning `409 DESTINATION_ALREADY_HAS_RULE`.
  - Polling reconciliation acquires a PostgreSQL-backed distributed lease (`rate_limit_buckets`) to prevent overlapping runs.
- **Same-Email Dual-Account Portal Isolation (`portal_scope`):**
  - Authentication, role authorization (`customer` vs `admin`/`super_admin`), portal scope (`customer` vs `admin`), and financial eligibility (`evaluateFinancialEligibility`) are strictly separated.
  - `profiles` uses composite uniqueness on `(lower(email), portal_scope)` (Migration `0009`), allowing the same email address to own both a customer account and an administrator account with completely independent passwords, sessions, password-reset flows, and account-closure boundaries.
  - Customer login rejects admin passwords; admin login rejects customer passwords; customers cannot access `/api/v1/admin/*`; administrators cannot mutate customer financial state via customer endpoints.
  - Cross-origin state-changing requests are checked against allowed origins (`CSRF_VALIDATION_FAILED`), and sensitive endpoints enforce PostgreSQL-backed rate limits.
- **Webhook Verification (Fail-Closed):**
  - HePaid and Bytid webhooks verify HMAC-SHA256 signatures using timing-safe comparisons over raw request bodies and enforce a 5-minute timestamp replay window.
  - Missing webhook secrets fail closed (`503`) rather than accepting unsigned payloads.
- **Audit Trails & PII Redaction:**
  - `kyc_audit_events`, `kyc_webhook_events`, `payment_webhook_events`, `allocation_executions`, `beneficiary_payouts`, `wallet_withdrawals`, and `notification_deliveries` preserve sanitized operational history.
  - Raw BVN, NIN, passport numbers, biometric selfies, API keys, and passwords are never persisted or logged; KYC Step 1 -> Step 3 identifier continuity uses server-side HMAC-SHA256 (`KYC_IDENTIFIER_HMAC_SECRET`).

---

## 6. KYC & Salary-Account Onboarding

1. **Email Verification:** Required before accessing customer workspace routes or onboarding.
2. **Profile Basics:** Customer sets operating country (`NG` canonicalized without inferring from phone numbers) and mobile number.
3. **Identity Verification (Bytid Sandbox — Nigeria-Only BVN/NIN Scope):**
   - **Step 1 (Identity Lookup):** Nigerian BVN (`POST /v1/identity/bvn`) or NIN (`POST /v1/identity/nin`) validated against profile name/DOB using synthetic sandbox fixtures. International passport KYC verification is intentionally out of scope / disabled per PRD v1.2 Sections 1 & 14.
   - **Step 2 (Hosted Active Liveness):** Launches a Bytid hosted active liveness session (`POST /v1/liveness/sessions`), returns to `/onboarding/kyc?liveness_return=1`, and polls `GET /v1/liveness/sessions/{id}` until passed and usable for face matching.
   - **Step 3 (Face Match):** Submits `liveness_session_id` + identifier to Bytid's face-match endpoint (`POST /v1/identity/{bvn|nin}/face-match`).
4. **Dedicated Salary Account Provisioning:** Once KYC reaches `APPROVED` across identity, liveness, and face match, the customer can provision their dedicated HePaid NGN collection account (`POST /api/v1/salary-account/provision`).
   - *Pre-KYC Workspace:* Internal **Wallets**, **Beneficiaries**, **Draft Split Rules**, and **Allocation Previews** can be created immediately after email verification—KYC approval is specifically required to activate split rules, provision a dedicated salary collection account, and execute financial splits.

---

## 7. Salary Allocation Workflow

1. **Configure Destinations:** Create internal goal **Wallets** (with optional descriptions) and external **Beneficiaries** (with Nigerian bank directory lookup and account-name verification).
2. **Define Split Rules (Draft -> Active):** Create priority-ordered (`1–10`) fixed NGN or percentage rules targeting active wallets or beneficiaries (at most one non-archived rule per destination). Pre-KYC rules save safely as `draft` and can be activated after KYC approval.
3. **Preview (Read-Only):** Call `POST /api/v1/allocations/preview` using either an explicit amount or the customer's estimated monthly salary to inspect projected allocations, `skip_and_continue` shortfall behavior, and spendable remainder with zero database writes.
4. **Receive Confirmed Salary Inflow & Automatic Split Execution:** Inflows enter the ledger via HePaid API polling reconciliation, verified HePaid webhooks, or—when explicitly opted in via `ENABLE_SANDBOX_ADMIN_DEPOSIT="true"`—the admin simulated pay-in tool. Immediately upon confirmation, PaySplit evaluates active split rules automatically (`triggerType: 'automatic'`) in priority order using **`skip_and_continue`**:
   - If remaining funds cover a rule's full amount, the rule executes completely (`wallet_allocation` or `beneficiary_reserve`).
   - If remaining funds are insufficient, the rule is skipped without partial fulfillment (`INSUFFICIENT_REMAINING_FUNDS`) and evaluation continues to lower-priority rules.
   - Execution status accurately records `completed` (all active rules funded), `partially_completed` (some rules funded and some skipped), or `failed` (zero rules funded).
   - Unallocated funds remain in the customer's spendable salary balance.
5. **Internal Wallet Withdrawals:** Customers can move available funds from any internal wallet back to their spendable salary account via `POST /api/v1/wallets/:walletId/withdraw` with idempotency keys, pending-transaction checks, and explicit confirmation.
6. **External Beneficiary Payouts (Admin Sandbox Workflow):** Administrators verify the beneficiary's bank account via HePaid, receive a 10-minute signed confirmation token, initiate the sandbox transfer, and reconcile settlement state manually via **Reconcile Status**.

---

## 8. Provider Integrations & Sandbox Limitations

| Provider | Implemented Capabilities | Sandbox / Assessment Limitations |
| :--- | :--- | :--- |
| **Bytid** | Nigerian BVN and NIN sandbox lookups; hosted active liveness sessions; photo face match; signed webhooks; sandbox liveness simulation (`uvk_test_*` with `PAYSPLIT_APP_MODE=sandbox`). | Sandbox-only synthetic test identities—**not** real BVN, NIN, or government identity verification. Automated tests mock HTTP calls (never using real personal NIN/BVN data). Live `uvk_live_*` keys and non-sandbox `PAYSPLIT_APP_MODE` values fail closed. |
| **HePaid** | Dedicated virtual account provisioning (`POST /v1/virtual-accounts`), account retrieval (with `sandbox_internal` refresh guard), paginated transaction polling/reconciliation, fail-closed HMAC webhook processing (`virtual_account.credited` & `transfer.*`), bank directory, customer & admin account name verification, and sandbox transfer initiation. | Sandbox-only with simulated funds—no real money movement. Requires explicit `PAYSPLIT_APP_MODE="sandbox"`, explicit `HEPAID_ENV="sandbox"`, an approved HTTPS sandbox `HEPAID_BASE_URL`, and a non-live API key. `HEPAID_WEBHOOK_SECRET` is optional for API-polling mode; `sandbox_admin_deposit` requires `PAYSPLIT_APP_MODE="sandbox"`, `HEPAID_ENV="sandbox"`, and `ENABLE_SANDBOX_ADMIN_DEPOSIT="true"`. |
| **ZeptoMail / Nodemailer** | Standard SMTP delivery for mandatory security emails (verification, password reset, password change, account closure) and preference-gated financial/KYC emails + deduplicated monthly split summaries; non-production console preview fallback when SMTP vars are omitted. | Requires valid `SMTP_*` environment variables in hosted Vercel deployments. Optional/digest email failures are recorded in `notification_deliveries` and never roll back committed ledger transactions. |
| **Firebase Auth** | Client Google Sign-In (`firebase/auth`) + server-side ID token verification (`firebase-admin`) synced into customer PostgreSQL sessions. | Requires `firebase-applet-config.json` (included in Vercel function `includeFiles`) and authorized OAuth domains in Firebase Console. Cannot self-escalate to admin roles. |

---

## 9. Local Setup & Installation

### Prerequisites
- **Node.js 22+** and **npm**
- A PostgreSQL 15+ database (Supabase recommended, or local PostgreSQL) if running the full server locally
  - *Note:* Automated tests run against an embedded in-memory PostgreSQL engine (`@electric-sql/pglite`) and do **not** require an external database.

### Steps
```bash
# 1. Install dependencies
npm install

# 2. Copy environment template and fill in server-side values (never commit .env)
cp .env.example .env

# 3. Apply versioned PostgreSQL migrations (requires migration DB credentials in .env)
npm run db:migrate

# 4. Start the local Express + Vite development server on http://localhost:3000
npm run dev
```

### Useful Scripts
- `npm run dev` — Starts Express + Vite middleware on port `3000` (`tsx server.ts`).
- `npm run build` — Builds the production Vite SPA bundle into `dist/`.
- `npm run build:vercel` — Builds both the Vite SPA (`dist/`) and the esbuild Vercel API bundle (`dist-api/index.cjs`).
- `npm run lint` — Runs strict TypeScript typechecking (`tsc --noEmit`).
- `npm test` — Runs the full Vitest automated test suite (`vitest run`).
- `npm run db:migrate` — Applies Drizzle SQL migrations using `src/db/drizzle.config.ts`.
- `npm run db:generate` — Generates new Drizzle migrations from `src/db/schema.ts`.

---

## 10. Required Environment Variables

All secrets are **server-only** (never prefix with `VITE_` and never commit real values). See [`.env.example`](./.env.example) for the complete template.

### Core Application
- `APP_URL` — Public origin URL (e.g., `http://localhost:3000` locally or your Vercel production URL); used for email links, origin/CSRF validation, and Bytid hosted liveness return URLs.
- `NODE_ENV` — Runtime environment (`development`, `test`, or `production`). Hosted Vercel deployments run with `NODE_ENV=production`; this controls runtime transport/SMTP behavior and does **not** activate live KYC/payment providers or block `sandbox_admin_deposit` when `ENABLE_SANDBOX_ADMIN_DEPOSIT="true"` and sandbox mode flags are set.
- `PAYSPLIT_APP_MODE` — **Required** explicit provider operating mode; only `"sandbox"` is permitted in this assessment build (unset, `"production"`, `"live"`, or invalid values fail closed for all Bytid, Dojah, and HePaid operations).

### PostgreSQL Runtime Connection (Supabase)
- `PAYSPLIT_DB_PROVIDER` — Set to `supabase` to isolate runtime connections from legacy/platform `SQL_*` variables.
- `PAYSPLIT_DB_HOST` — Supabase Transaction Pooler host.
- `PAYSPLIT_DB_PORT` — Pooler port (`6543`).
- `PAYSPLIT_DB_USER` — Restricted non-owner `NOBYPASSRLS` application role (e.g., `paysplit_app.<project_ref>`).
- `PAYSPLIT_DB_PASSWORD` — Password for the runtime application role.
- `PAYSPLIT_DB_NAME` — Database name (typically `postgres`).
- `PAYSPLIT_DB_SSL` — Must be `true` in Supabase mode (`rejectUnauthorized: true`).
- `PAYSPLIT_DB_SSL_CA` — Complete Supabase PEM root CA certificate.
- `PAYSPLIT_DB_POOL_MAX` — Pool size (recommended `1` for serverless Vercel Functions).

### PostgreSQL Migration Connection (Drizzle CLI Only — Never Runtime)
- `PAYSPLIT_SUPABASE_MIGRATION_HOST`, `PAYSPLIT_SUPABASE_MIGRATION_PORT` (`5432`), `PAYSPLIT_SUPABASE_MIGRATION_USER`, `PAYSPLIT_SUPABASE_MIGRATION_PASSWORD`, `PAYSPLIT_SUPABASE_MIGRATION_DATABASE`, `PAYSPLIT_SUPABASE_MIGRATION_SSL` (`true`), `PAYSPLIT_SUPABASE_MIGRATION_SSL_CA`.

### Administrator Bootstrap
- `ADMIN_EMAIL` — Allowlisted email permitted to claim one-time initial `super_admin` setup.
- `ADMIN_BOOTSTRAP_SECRET` — Dedicated 32+ character secret required to complete initial bootstrap in all environments.

### Transactional Email (SMTP / ZeptoMail)
- `SMTP_HOST`, `SMTP_PORT` (`587` or `465`), `SMTP_SECURE` (`true`/`false`), `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`.

### KYC Verification (Bytid Primary / Dojah Fallback)
- `KYC_PROVIDER` — `bytid` (default) or `dojah`.
- `BYTID_API_KEY` — Server API key (`uvk_test_*` required in sandbox mode; live `uvk_live_*` keys are rejected).
- `BYTID_WEBHOOK_SECRET` — Optional webhook signing secret (polling is primary in sandbox).
- `KYC_IDENTIFIER_HMAC_SECRET` — Required 32+ character secret for Step 1 -> Step 3 identifier continuity (fails closed if unset).
- *(Optional Dojah fallback)* `DOJAH_ENV` (`sandbox` only), `DOJAH_APP_ID`, `DOJAH_PRIVATE_KEY`, `DOJAH_WEBHOOK_SECRET`.

### Salary Accounts & Payouts (HePaid)
- `HEPAID_ENV` — **Required** explicit `"sandbox"` value (`production`/`live`/unset fail closed).
- `HEPAID_BASE_URL` — Approved HTTPS HePaid sandbox base URL.
- `HEPAID_API_KEY` — HePaid Product API sandbox secret key (live prefixes fail closed).
- `HEPAID_WEBHOOK_SECRET` — **Optional for API-polling mode.** When unset, HePaid collection and payout API polling remain fully operational (`configured: true`, `webhookConfigured: false`, `missingEnvVars: []`), while `POST /api/v1/webhooks/hepaid` continues failing closed with `503 WEBHOOK_SECRET_UNCONFIGURED`.
- `PAYOUT_CONFIRMATION_HMAC_SECRET` — **Required** dedicated 32+ character secret for signing 10-minute admin beneficiary bank-verification confirmation tokens (fails closed with `503` if unset or shorter than 32 chars).
- `ENABLE_SANDBOX_ADMIN_DEPOSIT` — **Optional explicit opt-in (`"true"` / `"false"`).** Enables the clearly labelled admin simulated salary pay-in tool (`sandbox_admin_deposit`) when set to `"true"` alongside `PAYSPLIT_APP_MODE="sandbox"` and `HEPAID_ENV="sandbox"`.

---

## 11. Database Migrations

Versioned SQL migrations live in `drizzle/` with journal metadata in `drizzle/meta/_journal.json`:

1. `0000_ancient_jack_murdock.sql` — Core identity, sessions, onboarding, KYC, salary accounts, wallets, beneficiaries, split rules, ledger, and RLS foundation.
2. `0001_safe_earthquake.sql` — Expanded Nigerian KYC verification schema (`identity_type` enum `'BVN'`, `'NIN'`), audit/webhook tables, and provider metadata.
3. `0002_amusing_stephen_strange.sql` — Double-entry ledger accounts/journals (`ledger_accounts`, `ledger_journals`), fee breakdown columns, and accounting remediation constraints.
4. `0003_amusing_gorilla_man.sql` — Allocation executions (`allocation_executions`) and beneficiary reservations (`beneficiary_reservations`) with immutability RLS.
5. `0004_beneficiary_payouts.sql` — External beneficiary payouts (`beneficiary_payouts`) and payout status enum.
6. `0005_kyc_passport_identity_type.sql` — Adds `'PASSPORT'` to `public.identity_type` enum (retained for backward schema compatibility; passport verification disabled in application layer).
7. `0006_sandbox_funding_requests.sql` — Customer sandbox funding request queue (`sandbox_funding_requests`) with RLS policies.
8. `0007_sandbox_funding_requests_nullable_account.sql` — Allows KYC-approved customers to submit sandbox funding requests prior to external virtual account provisioning.
9. `0008_prd_v12_alignment.sql` — Enforces one split rule per wallet/beneficiary (partial unique indexes), adds `allocation_executions.trigger_type` (`automatic` | `manual`), and adds `profiles.notification_preferences` JSONB settings.
10. `0009_batch1_auth_and_financial_integrity.sql` — Adds `profiles.portal_scope` (`customer` | `admin`) with composite `(lower(email), portal_scope)` uniqueness for same-email dual accounts, adds `partially_completed` to `allocation_execution_status`, and creates `wallet_withdrawals` with idempotency uniqueness and RLS.
11. `0010_batch2_customer_workflows.sql` — Adds `draft` to `split_rule_status`, enforces `split_rules.priority` constraint `1..10`, adds `wallets.description` (`<= 200` chars), adds `closed` to `account_status`, and adds `profiles.closed_at`.
12. `0011_batch3_notification_deliveries.sql` *(Batch 3 — pending manual application on live Supabase)* — Creates `notification_deliveries` with unique `idempotency_key`, delivery status/attempt constraints, indexes, and RLS policies for persistent monthly split summary deduplication and audit history.

**Running Migrations:**
- Via Drizzle CLI (with `PAYSPLIT_SUPABASE_MIGRATION_*` configured): `npm run db:migrate`
- Or manually in Supabase SQL Editor, applying pending SQL files in numeric order (`0000` through `0011`) and keeping `drizzle.__drizzle_migrations` synchronized.

---

## 12. Testing Commands & Coverage

```bash
# Run full automated test suite (unit + isolated PGlite PostgreSQL/RLS integration tests)
npm test

# Run TypeScript static verification
npm run lint

# Run full Vite SPA build
npm run build

# Run full Vercel frontend + serverless API production build
npm run build:vercel
```

Coverage across `tests/` includes:
- Migration replay (`0000`–`0011`) & PostgreSQL Row Level Security enforcement (`tests/migrations-and-rls.test.ts`)
- Same-email dual-account `portal_scope` auth, portal separation, email verification, session revocation, CSRF, rate limiting, and RBAC (`tests/batch1-auth-and-financial-integrity.test.ts`, `tests/security-integration.test.ts`, `tests/access-control.test.ts`, `tests/auth-portal-separation.test.ts`, `tests/security-and-rate-limit.test.ts`)
- Admin bootstrap security hardening & privilege-escalation defenses (`tests/admin-bootstrap-security.test.ts`)
- Customer workflows: draft split rules, priority 1–10, wallet descriptions, CSV/PDF exports, analytics, password change, safe account closure (`tests/batch2-customer-workflows.test.ts`)
- Admin Dashboard metrics, platform-wide read-only transactions explorer, sandbox test-runs history, monthly split summaries, notification preferences, and mandatory security notices (`tests/batch3-admin-notifications-and-verification.test.ts`)
- Bytid & Dojah KYC flows, HMAC continuity, and liveness return guards (`tests/kyc-bytid-unit.test.ts`, `tests/kyc-bytid-integration.test.ts`, `tests/kyc-unit.test.ts`, `tests/kyc-integration.test.ts`)
- HePaid virtual account provisioning, signed webhook verification, fee-bearer math, polling reconciliation, sandbox funding requests, and simulated pay-in (`tests/salary-account-unit.test.ts`, `tests/salary-account-integration.test.ts`, `tests/hepaid-polling-unit.test.ts`, `tests/hepaid-reconciliation-integration.test.ts`, `tests/sandbox-funding-requests.test.ts`, `tests/batch1-kyc-and-funding.test.ts`)
- Double-entry ledger integrity, accounting remediation, idempotent wallet withdrawals, and transaction filters (`tests/accounting-remediation-integration.test.ts`, `tests/batch-2b1-remediation.test.ts`, `tests/prd-v12-remediation.test.ts`)
- Allocation engine (`skip_and_continue`, `completed`/`partially_completed`/`failed`), 1-rule-per-destination enforcement, read-only preview, and automatic + manual split execution (`tests/allocation-engine-unit.test.ts`, `tests/allocation-preview-integration.test.ts`, `tests/allocation-execution-unit.test.ts`, `tests/allocation-execution-integration.test.ts`)
- External beneficiary payouts (`tests/payout-hepaid-unit.test.ts`, `tests/payout-hepaid-integration.test.ts`)
- Database TLS/config isolation & Vercel serverless bundle (`tests/db-connection-config-unit.test.ts`, `tests/vercel-function.test.ts`)

---

## 13. Deployment Information

- **Hosting:** Vercel (`vercel.json`) runs `npm run build:vercel` (`vite build && npm run vercel-build`), serving the static SPA from `dist/` and routing `/api` and `/api/*` to the Node 22 serverless function `api/index.mjs` (backed by the esbuild bundle `dist-api/index.cjs`).
- **Database:** Hosted PostgreSQL on Supabase accessed via Transaction Pooler (`port 6543`) with mandatory TLS CA verification (`rejectUnauthorized: true`) and a restricted `NOBYPASSRLS` application role.
- **Security Headers:** `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy: camera=(self), microphone=(), geolocation=()` are configured in `vercel.json`.
- **Pre-Deploy Checklist:** Apply migration `drizzle/0011_batch3_notification_deliveries.sql` to live Supabase before deploying Batch 3 code to Vercel (if deployed prior to applying `0011`, schema capability guards prevent crashes while persistent monthly summary delivery deduplication activates automatically once `0011` is applied).

---

## 14. Known Scope Boundaries & Assessment Notes

- **Nigeria-Only KYC Scope:** Per PRD v1.2 Sections 1 & 14, PaySplit's KYC scope is Nigerian BVN/NIN sandbox verification only. International passport KYC is disabled and not offered in onboarding.
- **Sandbox-Only Providers:** Live money movement and real government identity verification are strictly blocked at both configuration and provider-adapter layers.
- **Opt-In Live Sandbox Tests:** Default `npm test` runs deterministically offline using mocked provider responses and in-memory PGlite PostgreSQL; opt-in live sandbox connectivity tests (if enabled via environment flags) are skipped by default in CI/local runs.
