# PaySplit — Automated Salary Allocation Platform

**Live Application:** [https://paysplit-king.netlify.app](https://paysplit-king.netlify.app)  
**Architecture & Technology Rationale:** [docs/TOOL_CHOICES.md](./docs/TOOL_CHOICES.md)

---

## 1. Project Overview & Problem Statement

Many salaried earners in Nigeria receive a single monthly salary credit and must manually distribute funds across recurring obligations—rent, savings targets, emergency reserves, family support, and vendor bills—immediately after payday. Manual splitting is error-prone, inconsistent, and makes it easy to overspend before commitments are funded.

**PaySplit** solves this by providing a structured salary-allocation workspace built around a dedicated NGN collection account, deterministic priority-based split rules, internal goal wallets, external beneficiary reservations, and a balanced double-entry PostgreSQL ledger.

> **Honest Scope Notice:** PaySplit is a full-stack financial engineering submission operating in **sandbox mode**. Core accounting, authentication, Row Level Security (RLS), KYC adapter workflows, HePaid virtual-account provisioning/reconciliation, internal split execution, and admin payout orchestration are implemented and verified by automated unit and isolated PostgreSQL (PGlite + RLS) integration tests. Live end-to-end provider money movement, automatic webhook-to-split execution, and scheduled monthly automation are explicitly tracked as unfinished roadmap items below.

---

## 2. Key Features & User Roles

### Customer Role (`customer`)
- **Authentication & Account Security:** Email/password registration with verification tokens, login, password reset with single-use tokens and global session revocation, and Firebase Google Sign-In.
- **Profile & Onboarding:** Country of residence and mobile number setup (`NG` primary launch market), guided onboarding checklist, and profile/settings management (with light and dark theme support).
- **Identity Verification (KYC):** Multi-step Nigerian KYC workflow via Bytid (BVN and NIN lookups, hosted active liveness sessions, and government-photo face matching; Dojah retained as a selectable fallback adapter).
- **Dedicated Salary Collection Account:** Post-KYC provisioning of a dedicated HePaid NGN virtual collection account, account refresh, and manual **"Check for Deposits"** polling reconciliation.
- **Destinations & Split Rules:** Create and manage internal goal **Wallets** and external **Beneficiaries** (available immediately after email verification), configure priority-ordered fixed or percentage **Split Rules**, and configure an estimated monthly salary profile.
- **Read-Only Allocation Preview:** Simulate split distributions against an explicit amount or expected monthly salary without mutating any financial state.
- **Manual Split Execution:** Execute configured split rules against a genuinely confirmed salary inflow, atomically crediting internal wallets and creating beneficiary payout reservations.
- **Financial Visibility:** Dashboard summary, 6-month cash-flow analytics, transaction history with detail views, and CSV transaction export.

### Administrator Roles (`admin`, `super_admin`)
- **Hardened One-Time Bootstrap:** First `super_admin` creation requires both `ADMIN_EMAIL` and a 32+ character `ADMIN_BOOTSTRAP_SECRET`, protected by IP rate limiting, timing-safe secret comparison, and PostgreSQL transactional advisory locking (`pg_advisory_xact_lock`). Google/Firebase sign-in cannot self-escalate to an admin role.
- **Operations Dashboard:** Platform-wide customer overview, KYC status visibility, confirmed inflow metrics, and customer detail inspection.
- **Deposit Reconciliation:** Admin-triggered **"Reconcile Deposits"** across active HePaid salary accounts (or for a single customer).
- **Sandbox Simulated Pay-In Tool (Explicit Sandbox Opt-In):** Clearly labelled admin tool (`Simulated Pay-In — Not an actual HePaid payment`) to post a test salary credit through the double-entry ledger when testing without a HePaid inbound simulator. Requires `PAYSPLIT_APP_MODE="sandbox"`, `HEPAID_ENV="sandbox"`, and `ENABLE_SANDBOX_ADMIN_DEPOSIT="true"` (decoupled from runtime `NODE_ENV`, and strictly blocked on Live-mode accounts).
- **External Beneficiary Payout Console (Sandbox):** List reserved beneficiary commitments, resolve/verify Nigerian bank accounts via HePaid with short-lived HMAC-signed confirmation tokens, initiate sandbox transfers, and reconcile payout statuses.

---

## 3. Technology Stack & Architecture

| Layer | Technology | Role in PaySplit |
| :--- | :--- | :--- |
| **Frontend** | React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide Icons, Motion | Responsive customer & admin SPA, onboarding flows, finance workspaces, accessible light/dark mode |
| **Backend API** | Node.js 22, Express 4, TypeScript, Zod | REST API (`/api/v1/*`), validation, session/CSRF/rate-limit middleware, provider adapters, webhook handlers |
| **Database & ORM** | PostgreSQL (Supabase), Drizzle ORM, `pg` | Relational persistence, strict integer minor-unit accounting (`bigint`), PostgreSQL Row Level Security (RLS), versioned SQL migrations |
| **Authentication** | Custom PostgreSQL HttpOnly sessions + Firebase Auth / Firebase Admin SDK | Email/password auth with salted scrypt hashes and session cookies, plus verified Google OAuth ID-token sync |
| **KYC Provider** | Bytid API (primary sandbox), Dojah API (fallback adapter) | Nigerian identity lookup (BVN/NIN), hosted active liveness, government-photo face matching (`PAYSPLIT_APP_MODE=sandbox`) |
| **Payment Provider** | HePaid Product API (sandbox) | Dedicated NGN virtual salary accounts, transaction polling/reconciliation, signed webhooks, bank resolution, sandbox transfers |
| **Transactional Email** | Nodemailer over SMTP (ZeptoMail configured in deployment) | Email verification and password reset emails, with non-production preview fallback |
| **Hosting & Runtime** | Netlify Hosting + Netlify Functions (`serverless-http` + esbuild) | Static SPA delivery (`dist/`) and serverless Express API (`/.netlify/functions/api`) routed from `/api/*` |
| **Automated Testing** | Vitest, Supertest, `@electric-sql/pglite` | Unit tests plus isolated real-PostgreSQL migration, RLS, accounting, and integration test suites |

For detailed trade-offs and alternatives considered for each technology, see **[docs/TOOL_CHOICES.md](./docs/TOOL_CHOICES.md)**.

---

## 4. How the System Components Interact

```text
Browser (React SPA)
  ├── Static Assets & Client Routes ──────────────► Netlify CDN (dist/index.html)
  ├── Google Sign-In Popup ───────────────────────► Firebase Auth ──► ID Token
  └── API Requests (/api/v1/*, HttpOnly Cookie) ──► Netlify Function (Express API)
                                                       ├── Firebase Admin SDK (verifies ID token)
                                                       ├── Drizzle ORM + pg Pool (TLS + Supabase Port 6543)
                                                       │     └── PostgreSQL with RLS (`withActorDbContext` / `withSystemAuthDbContext`)
                                                       ├── Bytid REST API (KYC + Hosted Liveness + Face Match)
                                                       ├── HePaid REST API (Virtual Accounts + Polling + Sandbox Payouts)
                                                       └── Nodemailer SMTP (ZeptoMail verification & reset emails)

External Webhooks (HTTPS POST)
  ├── Bytid  ──► /api/v1/webhooks/bytid  (HMAC signature + 5-min replay window)
  └── HePaid ──► /api/v1/webhooks/hepaid (HMAC signature + 5-min replay window, fail-closed)
```

1. **Client to API:** In development (`server.ts`), Express serves `/api/v1/*` alongside Vite middleware on port `3000`. In deployment (`netlify.toml`), Netlify routes `/api/*` to `netlify/functions/api.ts` (wrapping the same `createExpressApp()` via `serverless-http`) before falling back to `dist/index.html` for client-side routes.
2. **Database Context & RLS:** Application queries run under a restricted non-owner `NOBYPASSRLS` PostgreSQL role (`paysplit_app`). Every request executes inside a transaction that sets session-local RLS claims via `withActorDbContext` (customer/admin scoped) or `withSystemAuthDbContext` (for trusted server-only workflows such as ledger posting, session checks, and webhook recording).
3. **Provider Isolation:** External KYC, payment, and email integrations sit behind TypeScript interfaces (`KycVerificationProvider`, `SalaryCollectionProvider`, `ExternalPayoutProvider`, `EmailAdapter`) so secrets remain strictly server-side and providers can be swapped or tested deterministically.

---

## 5. Financial & Security Safeguards

- **Balanced Double-Entry Ledger:** Every monetary event posts a balanced `ledger_journals` group via `postDoubleEntryJournal` (`SUM(debits) === SUM(credits)`), using integer minor units (`kobo`) only—never floating-point arithmetic.
  - Confirmed salary credit: `DR provider_collection_clearing` / `CR salary_account`
  - Wallet split allocation: `DR salary_account` / `CR wallet` (atomically synchronizing `wallets.balance_minor`)
  - Beneficiary split reservation: `DR salary_account` / `CR beneficiary_reserve`
  - Settled external payout: `DR beneficiary_reserve` / `CR beneficiary` (with reversal journal on payout reversal)
- **Strict Idempotency & Concurrency Control:**
  - Virtual account provisioning persists a deterministic idempotency key and claims `provisioning` state before calling HePaid, returning `409 PROVISIONING_IN_PROGRESS` on concurrent duplicates.
  - Incoming credits from webhooks and polling converge on `recordConfirmedSalaryCreditInTx` with database uniqueness on `(provider_name, provider_transaction_ref)` and `provider_event_id` so duplicate or multi-channel deliveries never double-credit.
  - Split execution uses row-level `FOR UPDATE` locks (`salary_collection_accounts` -> `salary_inflows`) and unique `allocation_executions` per inflow so retries return the immutable completed snapshot with zero duplicate ledger entries.
  - Polling reconciliation acquires a PostgreSQL-backed distributed lease (`rate_limit_buckets`) to prevent overlapping runs.
- **Authorization & Separation of Concerns:**
  - Authentication, role authorization (`customer` vs `admin`/`super_admin`), and financial eligibility (`evaluateFinancialEligibility`) are strictly separated.
  - Customers cannot mutate `wallets.balance_minor` directly (enforced by RLS).
  - Cross-origin state-changing requests are checked against allowed origins (`CSRF_VALIDATION_FAILED`), and sensitive endpoints enforce PostgreSQL-backed rate limits.
- **Webhook Verification (Fail-Closed):**
  - HePaid and Bytid webhooks verify HMAC-SHA256 signatures using timing-safe comparisons over raw request bodies and enforce a 5-minute timestamp replay window.
  - Missing webhook secrets fail closed (`503`) rather than accepting unsigned payloads.
- **Audit Trails & PII Redaction:**
  - `kyc_audit_events`, `kyc_webhook_events`, `payment_webhook_events`, `allocation_executions`, and `beneficiary_payouts` preserve sanitized operational history.
  - Raw BVN, NIN, passport numbers, biometric selfies, API keys, and passwords are never persisted or logged; KYC Step 1 -> Step 3 identifier continuity uses server-side HMAC-SHA256 (`KYC_IDENTIFIER_HMAC_SECRET`).

---

## 6. KYC & Salary-Account Onboarding

1. **Email Verification:** Required before accessing customer workspace routes or onboarding.
2. **Profile Basics:** Customer sets operating country (`NG` canonicalized without inferring from phone numbers) and mobile number.
3. **Identity Verification (Bytid Primary):**
   - **Step 1 (Identity Lookup):** Nigerian BVN (`POST /v1/identity/bvn`) or NIN (`POST /v1/identity/nin`) validated against profile name/DOB. (Passport KYC verification is disabled in this Nigerian assessment build; historical passport rows remain readable.)
   - **Step 2 (Hosted Active Liveness):** Launches a Bytid hosted active liveness session (`POST /v1/liveness/sessions`), returns to `/onboarding/kyc?liveness_return=1`, and polls `GET /v1/liveness/sessions/{id}` until passed and usable for face matching.
   - **Step 3 (Face Match):** Submits `liveness_session_id` + identifier to Bytid's face-match endpoint (`POST /v1/identity/{bvn|nin}/face-match`).
4. **Dedicated Salary Account Provisioning:** Once KYC reaches `APPROVED` across identity, liveness, and face match, the customer can provision their dedicated HePaid NGN collection account (`POST /api/v1/salary-account/provision`).
   - *Note:* Internal **Wallets**, **Beneficiaries**, **Split Rules**, and **Allocation Previews** can be created immediately after email verification—KYC approval is specifically required to provision a dedicated HePaid salary collection account and execute financial splits.

---

## 7. Salary Allocation Workflow

1. **Configure Destinations:** Create internal goal **Wallets** and external **Beneficiaries**.
2. **Define Split Rules:** Create priority-ordered rules (fixed NGN amount or percentage of net salary inflow) targeting active wallets or beneficiaries.
3. **Preview (Read-Only):** Call `POST /api/v1/allocations/preview` using either an explicit amount or the customer's estimated monthly salary to inspect projected allocations, shortfall behavior, and spendable remainder with zero database writes.
4. **Receive Confirmed Salary Inflow:** Inflows enter the ledger via HePaid API polling reconciliation (**Check for Deposits** for customers / **Reconcile Deposits** for administrators), verified HePaid webhooks (when `HEPAID_WEBHOOK_SECRET` is configured), or—when explicitly opted in via `ENABLE_SANDBOX_ADMIN_DEPOSIT="true"`—the admin simulated pay-in tool. Because polling is the primary confirmation path when webhooks are not configured, deposit updates are not instantaneous and may require clicking **Check for Deposits** or **Reconcile Deposits**.
5. **Execute Split Allocation:** Customer triggers `POST /api/v1/financial/execute-split` for a confirmed, unallocated inflow. The engine evaluates rules deterministically in priority order (`skip_and_continue` shortfall policy):
   - Internal wallet rules credit each wallet atomically in the ledger.
   - External beneficiary rules move funds to `beneficiary_reserve` and create `beneficiary_reservations` (`reserved_pending_payout`).
   - Unallocated funds remain in the customer's spendable salary balance.
6. **External Beneficiary Payouts (Admin Sandbox Workflow):** Administrators verify the beneficiary's bank account via HePaid, receive a 10-minute signed confirmation token, initiate the sandbox transfer, and reconcile settlement state manually via **Reconcile Status** (payout updates are not instantaneous without webhooks).

---

## 8. Provider Integrations & Sandbox Limitations

| Provider | Implemented Capabilities | Sandbox / Submission Limitations |
| :--- | :--- | :--- |
| **Bytid** | Nigerian BVN and NIN lookups; hosted active liveness sessions; government-photo face match; signed webhooks; sandbox liveness simulation (`uvk_test_*` with `PAYSPLIT_APP_MODE=sandbox`). | Official live Bytid sandbox NIN/BVN test identities are **not** bundled in this repository (automated tests mock HTTP calls). Real personal NIN/BVN data must never be used in tests. Live `uvk_live_*` keys and non-sandbox `PAYSPLIT_APP_MODE` values fail closed, decoupled from `NODE_ENV=production`. |
| **HePaid** | Dedicated virtual account provisioning (`POST /v1/virtual-accounts`), account retrieval, paginated transaction polling/reconciliation, fail-closed HMAC webhook processing (`virtual_account.credited` & `transfer.*`), bank directory, account name resolution, and sandbox transfer initiation. | Requires explicit `PAYSPLIT_APP_MODE="sandbox"`, explicit `HEPAID_ENV="sandbox"`, an approved HTTPS sandbox `HEPAID_BASE_URL`, and a non-live API key. `HEPAID_WEBHOOK_SECRET` is optional for API-polling mode; deposit and payout status updates are not instantaneous and may require manual reconciliation (**Check for Deposits** / **Reconcile Deposits** / **Reconcile Status**). `sandbox_admin_deposit` requires `PAYSPLIT_APP_MODE="sandbox"`, `HEPAID_ENV="sandbox"`, and `ENABLE_SANDBOX_ADMIN_DEPOSIT="true"`. |
| **ZeptoMail / Nodemailer** | Standard SMTP delivery for email verification and password reset messages; non-production console preview fallback when SMTP vars are omitted. | Registration and verification emails are working on Netlify via SMTP. Payment/allocation notification emails (salary credit alerts, split summaries, payout alerts) are not yet implemented (Roadmap Step 5). |
| **Firebase Auth** | Client Google Sign-In (`firebase/auth`) + server-side ID token verification (`firebase-admin`) synced into PostgreSQL sessions. | Requires `firebase-applet-config.json` (included in Netlify function bundle) and authorized OAuth domains in Firebase Console. |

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
- `npm run lint` — Runs strict TypeScript typechecking (`tsc --noEmit`).
- `npm test` — Runs the full Vitest automated test suite (`vitest run`).
- `npm run db:migrate` — Applies Drizzle SQL migrations using `src/db/drizzle.config.ts`.
- `npm run db:generate` — Generates new Drizzle migrations from `src/db/schema.ts`.

---

## 10. Required Environment Variables

All secrets are **server-only** (never prefix with `VITE_` and never commit real values). See [`.env.example`](./.env.example) for the complete template.

### Core Application
- `APP_URL` — Public origin URL (e.g., `http://localhost:3000` locally or `https://paysplit-king.netlify.app` on Netlify); used for email links, origin/CSRF validation, and Bytid hosted liveness return URLs.
- `NODE_ENV` — Runtime environment (`development`, `test`, or `production`). Hosted deployments run with `NODE_ENV=production`; this controls runtime transport/SMTP behavior and does **not** activate live KYC/payment providers or block `sandbox_admin_deposit` when `ENABLE_SANDBOX_ADMIN_DEPOSIT="true"` and sandbox mode flags are set.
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
- `PAYSPLIT_DB_POOL_MAX` — Pool size (recommended `1` for serverless Netlify Functions).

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
- `HEPAID_BASE_URL` — Approved HTTPS HePaid sandbox base URL (e.g., `https://hepaid-be-dev-14573850302.europe-west1.run.app`).
- `HEPAID_API_KEY` — HePaid Product API sandbox secret key (live prefixes fail closed).
- `HEPAID_WEBHOOK_SECRET` — **Optional for API-polling mode.** When unset, HePaid collection and payout API polling remain fully operational (`configured: true`, `webhookConfigured: false`, `missingEnvVars: []`), while `POST /api/v1/webhooks/hepaid` continues failing closed with `503 WEBHOOK_SECRET_UNCONFIGURED`. Because status updates rely on API polling without webhooks, deposits and payouts are not instantaneous and customers/administrators may need to trigger manual reconciliation (**Check for Deposits**, **Reconcile Deposits**, or **Reconcile Status**).
- `PAYOUT_CONFIRMATION_HMAC_SECRET` — **Required** dedicated 32+ character secret for signing 10-minute admin beneficiary bank-verification confirmation tokens (fails closed with `503` if unset or shorter than 32 chars).
- `ENABLE_SANDBOX_ADMIN_DEPOSIT` — **Optional explicit opt-in (`"true"` / `"false"`).** Enables the clearly labelled admin simulated salary pay-in tool (`sandbox_admin_deposit`) when set to `"true"` alongside `PAYSPLIT_APP_MODE="sandbox"` and `HEPAID_ENV="sandbox"` (compatible with hosted `NODE_ENV=production` sandbox deployments while still blocking Live-mode accounts).

---

## 11. Database Migrations

Versioned SQL migrations live in `drizzle/` with journal metadata in `drizzle/meta/_journal.json`:

1. `0000_ancient_jack_murdock.sql` — Core identity, sessions, onboarding, KYC, salary accounts, wallets, beneficiaries, split rules, ledger, and RLS foundation.
2. `0001_safe_earthquake.sql` — Expanded Nigerian KYC verification schema (`identity_type` enum `'BVN'`, `'NIN'`), audit/webhook tables, and provider metadata.
3. `0002_amusing_stephen_strange.sql` — Double-entry ledger accounts/journals (`ledger_accounts`, `ledger_journals`), fee breakdown columns, and accounting remediation constraints.
4. `0003_amusing_gorilla_man.sql` — Batch 3B allocation executions (`allocation_executions`) and beneficiary reservations (`beneficiary_reservations`) with immutability RLS.
5. `0004_beneficiary_payouts.sql` — Batch 3C external beneficiary payouts (`beneficiary_payouts`) and payout status enum.
6. `0005_kyc_passport_identity_type.sql` — Adds `'PASSPORT'` to `public.identity_type` enum (`ALTER TYPE ... ADD VALUE IF NOT EXISTS 'PASSPORT'`).

**Running Migrations:**
- Via Drizzle CLI (with `PAYSPLIT_SUPABASE_MIGRATION_*` configured): `npm run db:migrate`
- Or manually in Supabase SQL Editor, applying pending SQL files in numeric order and keeping `drizzle.__drizzle_migrations` synchronized.

> **Schema Metadata Note:** `0004_beneficiary_payouts.sql` and `0005_kyc_passport_identity_type.sql` were hand-authored and registered in `drizzle/meta/_journal.json` without corresponding `0004_snapshot.json` / `0005_snapshot.json` files. `npm run db:migrate` and PGlite test replays apply them cleanly, but future `drizzle-kit generate` runs should regenerate snapshots first.

---

## 12. Testing Commands & Coverage

```bash
# Run full automated test suite (unit + isolated PGlite PostgreSQL/RLS integration tests)
npm test

# Run TypeScript static verification
npm run lint

# Run production Vite frontend build
npm run build
```

**Verified Test Coverage (28 test files in `tests/`):**
- **27 test files passing (160 passing tests)** in isolated execution; 1 live-sandbox test file (`tests/hepaid-sandbox.test.ts`) and 5 live Dojah sandbox cases (`tests/kyc-dojah-sandbox.test.ts`) are intentionally skipped when live external sandbox credentials are not injected into the local test environment.
- Coverage spans:
  - Migration replay & PostgreSQL Row Level Security enforcement (`tests/migrations-and-rls.test.ts`)
  - Auth, email verification, session revocation, CSRF, rate limiting, and RBAC (`tests/security-integration.test.ts`, `tests/access-control.test.ts`, `tests/security-and-rate-limit.test.ts`)
  - Admin bootstrap security hardening & privilege-escalation defenses (`tests/admin-bootstrap-security.test.ts`)
  - Bytid & Dojah KYC flows, HMAC continuity, passport sandbox & liveness return guards (`tests/kyc-bytid-unit.test.ts`, `tests/kyc-bytid-integration.test.ts`, `tests/kyc-unit.test.ts`, `tests/kyc-integration.test.ts`, `tests/batch1-kyc-and-funding.test.ts`)
  - HePaid virtual account provisioning, signed webhook verification, fee-bearer math, polling reconciliation, and sandbox admin deposit (`tests/salary-account-unit.test.ts`, `tests/salary-account-integration.test.ts`, `tests/hepaid-polling-unit.test.ts`, `tests/hepaid-reconciliation-integration.test.ts`, `tests/batch1-kyc-and-funding.test.ts`)
  - Double-entry ledger integrity & accounting remediation (`tests/accounting-remediation-integration.test.ts`, `tests/batch-2b1-remediation.test.ts`)
  - Allocation engine, read-only preview, and atomic split execution (`tests/allocation-engine-unit.test.ts`, `tests/allocation-preview-integration.test.ts`, `tests/allocation-execution-unit.test.ts`, `tests/allocation-execution-integration.test.ts`)
  - External beneficiary payouts (`tests/payout-hepaid-unit.test.ts`, `tests/payout-hepaid-integration.test.ts`)
  - Database TLS/config isolation & Netlify serverless wrapper (`tests/db-connection-config-unit.test.ts`, `tests/netlify-function.test.ts`)

---

## 13. Deployment Information

- **Live URL:** [https://paysplit-king.netlify.app](https://paysplit-king.netlify.app)
- **Hosting:** Netlify (`netlify.toml`) builds the SPA with `npm run build` (`publish = "dist"`) and bundles `netlify/functions/api.ts` with `esbuild` on Node 22.
- **API Routing:** All `/api/*` paths proxy to `/.netlify/functions/api/:splat` (`status = 200`, `force = true`), preserving raw request bodies for HMAC webhook signature verification.
- **Database:** Hosted PostgreSQL on Supabase accessed via Transaction Pooler (`port 6543`) with mandatory TLS CA verification (`rejectUnauthorized: true`) and a restricted `NOBYPASSRLS` application role.
- **Security Headers:** `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy: camera=(self), microphone=(), geolocation=()` are configured in `netlify.toml`.

---

## 14. Known Limitations & Unfinished Roadmap Items

PaySplit follows an eight-step completion roadmap. Current status against the governing roadmap:

1. **Step 1 — Complete inbound salary funding (`Partially Complete / Batch 1 Implemented`):**
   - Implemented HePaid virtual account provisioning, signed webhooks, customer/admin polling reconciliation controls, webhook `Customer` fee-bearer fix, and non-production `sandbox_admin_deposit` test tool.
   - *Remaining:* Live Netlify deployment of Batch 1 changes, live HePaid sandbox virtual-account & webhook secret verification (`HEPAID_WEBHOOK_SECRET`), and confirmation of official Bytid sandbox NIN/BVN test identities for live sandbox onboarding.
2. **Step 2 — Connect confirmed credits to allocation execution (`Not Yet Connected`):**
   - Manual split execution (`POST /api/v1/financial/execute-split`) is complete, but confirmed inbound salary credits do **not** yet automatically trigger split execution.
3. **Step 3 — Complete automatic monthly execution (`Not Implemented`):**
   - No scheduled monthly job/cron runner exists yet for recurring payday execution.
4. **Step 4 — Verify outbound sandbox payouts (`Implemented in Code & Isolated Tests; Live Sandbox Pending`):**
   - Bank resolution, signed confirmation tokens, HePaid sandbox transfer initiation, reconciliation, and payout webhook handling are implemented and tested against mocked HTTP + PGlite, but require live funded HePaid sandbox transfer verification.
5. **Step 5 — Finish financial records and notifications (`Partially Complete`):**
   - Transaction history, detail views, analytics, and CSV export are implemented; transactional email/in-app notifications for salary credits, completed splits, and payout settlements are not yet implemented.
6. **Step 6 — Final quality and design pass (`Largely Complete`):**
   - Figma UI implementation, favicon, and high-contrast light/dark mode are implemented; final end-to-end live walkthrough remains pending deployment.
7. **Step 7 — Submission packaging (`In Progress`):**
   - `README.md` and `docs/TOOL_CHOICES.md` are prepared; final Git push, Netlify deploy, and demo walkthrough remain.
8. **Step 8 — Final acceptance verification (`Pending`):**
   - Live acceptance pass on `https://paysplit-king.netlify.app` after final deployment and environment-variable confirmation.
