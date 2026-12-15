# PaySplit — Technology & Architecture Choices

This document explains why PaySplit uses its current stack, how the pieces work together as a cohesive financial system, what reasonable alternatives exist for each layer, and the trade-offs we accepted.

---

## System Overview: How the Pieces Fit Together

PaySplit is designed around a single core rule: **the browser never touches sensitive financial logic, provider secrets, or balance mutations.**

1. **React + Vite + TypeScript** deliver a fast single-page application for both customers and administrators.
2. **Node.js + Express** act as the single authoritative backend boundary—handling validation, CSRF checks, rate limiting, sessions, KYC orchestration, double-entry accounting, and webhook verification.
3. **PostgreSQL on Supabase with Drizzle ORM** serves as the financial source of truth, enforcing Row Level Security (RLS), row-level locks (`FOR UPDATE`), unique idempotency constraints, and balanced double-entry journals.
4. **Firebase Authentication** augments native email/password sessions with federated Google Sign-In, while PostgreSQL remains the authoritative record for roles, onboarding state, and financial eligibility.
5. **Netlify Hosting + Netlify Functions** deploy the SPA and the Express API under a single origin (`https://paysplit-king.netlify.app`), keeping same-origin HttpOnly cookies and public HTTPS webhook endpoints simple.
6. **External Providers (Bytid, HePaid, ZeptoMail/Nodemailer)** sit behind strict TypeScript adapter interfaces so external failures, sandbox limitations, and provider swaps stay isolated from core accounting logic.

---

## Technology Decisions

### 1. React 19, Vite 8 & TypeScript (Frontend)
- **Responsibility:** Renders the public landing page, authentication flows, multi-step KYC onboarding, customer financial workspace (wallets, beneficiaries, split rules, previews, transactions, analytics), and the administrator console.
- **Why it fits PaySplit:** PaySplit has rich interactive state—live split-rule math, multi-step onboarding progress, theme switching, and admin inspection drawers. React + TypeScript lets the frontend share domain DTOs (`src/shared/types/domain.ts`), money helpers, and Zod validation schemas directly with the backend, preventing contract drift. Vite provides fast local compilation and clean production builds into `dist/`.
- **Reasonable alternative:** Next.js (App Router) or Remix.
- **Trade-off:** Next.js would provide built-in SSR and file-based routing, whereas a React SPA uses client-side routing (`App.tsx`) and a separate Express server. Because PaySplit is primarily an authenticated financial workspace rather than a content-heavy SEO site, a Vite SPA paired with an explicit Express API gave us simpler control over raw webhook bodies, custom session cookies, and serverless deployment on Netlify.

### 2. Node.js & Express (Backend API)
- **Responsibility:** Exposes `/api/v1/*` endpoints, enforces authentication/RBAC/CSRF/rate-limiting middleware, verifies HMAC webhook signatures over raw HTTP bodies, orchestrates Bytid and HePaid calls, and executes atomic ledger transactions.
- **Why it fits PaySplit:** Express runs identically in three contexts used by this project: local development (`server.ts`), serverless production (`netlify/functions/api.ts` via `serverless-http`), and automated HTTP integration tests (`supertest` against `createExpressApp()`). Using TypeScript end-to-end keeps validation (`zod`), integer minor-unit money math, and domain types consistent across client and server.
- **Reasonable alternative:** NestJS, Fastify, or a Go/Java backend service.
- **Trade-off:** Express is intentionally unopinionated, so we had to enforce modular boundaries (`src/modules/*`), centralized error handling, and strict middleware ordering ourselves. In exchange, it kept the codebase lean, transparent to audit, and easy to wrap in a single Netlify Function without framework cold-start overhead.

### 3. PostgreSQL, Supabase & Drizzle ORM (Database & Accounting Layer)
- **Responsibility:** Stores all user profiles, roles, sessions, KYC state/audit logs, salary accounts, wallets, beneficiaries, split rules, allocation executions, beneficiary reservations/payouts, and double-entry ledger journals (`ledger_accounts`, `ledger_journals`, `ledger_transactions`).
- **Why it fits PaySplit:** Financial allocation systems require ACID transactions, `SELECT ... FOR UPDATE` serialization to prevent double-allocation races, strict `bigint` minor-unit arithmetic, unique idempotency constraints, and defense-in-depth data isolation. PostgreSQL provides all of these natively, including **Row Level Security (RLS)** enforced under a restricted non-owner `NOBYPASSRLS` application role (`paysplit_app`). Supabase provides managed PostgreSQL with a Transaction Pooler (`port 6543`) and TLS CA verification suitable for serverless functions. Drizzle ORM gives strongly typed SQL queries without hiding transaction control or PostgreSQL-specific primitives, and its versioned SQL migrations replay directly inside `@electric-sql/pglite` for fast, real-PostgreSQL integration tests.
- **Reasonable alternative:** Prisma ORM with managed PostgreSQL (e.g., Neon, AWS RDS, or Cloud SQL), or a NoSQL store like Firestore.
- **Trade-off:** NoSQL databases lack relational foreign keys, multi-table SQL aggregations, and row-level locking semantics ideal for double-entry accounting. Compared to Prisma, Drizzle requires managing SQL migration files and metadata more explicitly (for example, migrations `0004` and `0005` were hand-authored SQL files registered in `_journal.json`), and serverless pooling on port `6543` requires careful `max: 1` pool configuration and TLS CA handling. In return, Drizzle keeps runtime bundle size small for Netlify Functions and makes every SQL transaction explicit.

### 4. Firebase Authentication (Federated Identity)
- **Responsibility:** Provides Google Sign-In on the frontend (`firebase/auth`) and cryptographic ID token verification on the backend (`firebase-admin`), while PaySplit's own PostgreSQL sessions remain the single source of truth for authorization cookies, RBAC, and email/password accounts.
- **Why it fits PaySplit:** Customers expect one-click Google login without PaySplit having to manage raw OAuth client secrets or token refresh flows manually. Critically, Firebase is treated strictly as an identity provider—not an authorization authority: `syncFirebaseUserAndHydrate()` never auto-grants `admin` or `super_admin` roles, preventing privilege escalation.
- **Reasonable alternative:** Supabase Auth, Auth0, Clerk, or direct Google OAuth 2.0.
- **Trade-off:** Combining Firebase Auth for Google login with custom PostgreSQL sessions for email/password and authorization adds a synchronization boundary (`POST /api/v1/auth/firebase`) and requires maintaining `firebase-applet-config.json`. The benefit is complete ownership of session revocation, password-reset invalidation, RBAC, and financial eligibility inside PostgreSQL rather than scattering authorization state across an external identity service.

### 5. Netlify Hosting & Netlify Functions (Deployment Platform)
- **Responsibility:** Serves the built static frontend (`dist/`) via CDN and runs the entire Express API (including public HTTPS webhook endpoints `/api/v1/webhooks/*`) as a bundled esbuild Node 22 serverless function (`netlify/functions/api.ts`).
- **Why it fits PaySplit:** Hosting the SPA and `/api/*` behind the same origin (`https://paysplit-king.netlify.app`) eliminates cross-domain cookie issues, simplifies CSRF origin checks, gives public HTTPS URLs for Bytid/HePaid webhooks and liveness return redirects, and requires zero server fleet management for an assessment deployment.
- **Reasonable alternative:** Dedicated container hosting (Render, Fly.io, Google Cloud Run) or Vercel.
- **Trade-off:** Serverless functions have cold starts, execution timeouts, and ephemeral memory—which is why PaySplit persists all rate-limit buckets, reconciliation leases, idempotency keys, and sessions in PostgreSQL rather than in-process memory, and caps the PostgreSQL pool (`PAYSPLIT_DB_POOL_MAX="1"`). Long-running background workers or native cron schedulers (needed for Roadmap Step 3 automatic monthly execution) are also less straightforward than on a persistent container host and will require Netlify Scheduled Functions or an external scheduler.

### 6. Bytid (Nigerian KYC & Hosted Active Liveness)
- **Responsibility:** Handles Nigerian government identity verification (BVN, NIN, and Nigerian Passport lookups), hosted active biometric liveness sessions, and government-photo face matching via server-side REST calls (`src/modules/kyc/providers/bytid.provider.ts`). Dojah (`dojah.provider.ts`) is retained as an alternative adapter behind `KycVerificationProvider`.
- **Why it fits PaySplit:** PaySplit targets the Nigerian salary market, where CBN-aligned onboarding requires verifying Nigerian identifiers (BVN/NIN) and confirming a live holder matches the official registry photo—without PaySplit storing raw NIN/BVN numbers or biometric selfies. Bytid's hosted active liveness flow offloads anti-spoofing capture to a dedicated hosted session and returns a verifiable `liveness_session_id` required for face matching.
- **Reasonable alternative:** Dojah (already implemented as a fallback adapter), Smile ID, Prembly/Identitypass, or Youverify.
- **Trade-off & Sandbox Honesty:** Bytid's live sandbox requires valid `uvk_test_*` credentials and provider-supported test identities; official Bytid sandbox NIN/BVN test fixtures are not bundled in this repository, so automated tests verify the Bytid adapter contract using mocked HTTP responses and isolated PGlite transactions. Additionally, Bytid's `/v1/documents/verify` international passport flow is visual document inspection only (not global registry verification), so PaySplit intentionally caps it at `PENDING_REVIEW` / `tier_0` in non-production sandbox mode and defers foreign-passport activation.

### 7. HePaid (Salary Collection Accounts & Sandbox Payouts)
- **Responsibility:** Provisions dedicated Nigerian virtual salary collection accounts (`POST /v1/virtual-accounts`), supports transaction polling/reconciliation (`GET /v1/virtual-accounts/{reference}/transactions`), delivers signed credit/transfer webhooks (`HePaid-Signature`), resolves Nigerian beneficiary bank accounts, and initiates sandbox outbound transfers (`src/modules/salary-accounts/providers/hepaid.provider.ts`, `src/modules/payouts/providers/hepaid-payout.provider.ts`).
- **Why it fits PaySplit:** PaySplit's product model requires a dedicated NUBAN salary account per verified customer plus outbound Nigerian bank transfers—without asking users to link debit cards. HePaid covers both inbound virtual accounts and outbound transfers under a single Nigerian-market payment API with integer minor-unit payloads and HMAC-signed webhooks.
- **Reasonable alternative:** Paystack Dedicated Virtual Accounts + Transfers, Monnify, Flutterwave, or Squad.
- **Trade-off & Sandbox Honesty:** HePaid's Product API is currently integrated in **sandbox mode only** (`enforceSandboxOnly` on payouts), and its OpenAPI contract does not provide an inbound sandbox transfer simulator endpoint. As a result, PaySplit separates three distinct credit paths: (1) fail-closed signed HePaid webhooks (requires `HEPAID_WEBHOOK_SECRET`), (2) HePaid polling reconciliation (**Check for Deposits** / **Reconcile Deposits**), and (3) a strictly non-production, clearly labelled internal admin simulated pay-in tool (`sandbox_admin_deposit`) that is disabled whenever `NODE_ENV=production` or `HEPAID_ENV=production`. Live funded sandbox inbound transfers and live outbound sandbox payouts remain to be verified against the provider.

### 8. ZeptoMail & Nodemailer (Transactional Email Delivery)
- **Responsibility:** Sends account verification and password-reset emails via standard SMTP (`src/modules/auth/email.adapter.ts`), with a non-production console preview fallback when SMTP variables are absent.
- **Why it fits PaySplit:** Nodemailer behind an `EmailAdapter` interface avoids vendor SDK lock-in—switching between ZeptoMail, Postmark, SES, or Mailgun only changes `SMTP_*` environment variables. ZeptoMail provides reliable transactional SMTP delivery for verification emails on the live Netlify deployment.
- **Reasonable alternative:** Provider-specific HTTPS REST APIs (Resend, ZeptoMail REST API, Postmark HTTP API, SendGrid).
- **Trade-off:** SMTP handshakes add slight latency in short-lived serverless functions compared to stateless HTTP email APIs, and SMTP credentials require careful rotation and port/TLS configuration. Currently, only authentication emails (registration verification and password reset) are wired; financial event notifications (salary credit, split execution, payout settlement) remain on the roadmap (Step 5).

---

## Summary of Key Architectural Trade-Offs

- **Correctness & Safety Over Demo Shortcuts:** PaySplit fails closed when secrets are missing (`KYC_IDENTIFIER_HMAC_SECRET`, `ADMIN_BOOTSTRAP_SECRET`, `HEPAID_WEBHOOK_SECRET`), disables sandbox simulation helpers in `NODE_ENV=production`, and never auto-approves KYC or bypasses double-entry ledger balancing. While this makes live sandbox demonstrations require proper provider test credentials or non-production demo environments, it reflects real financial-systems engineering discipline.
- **Real PostgreSQL Testing Over Fragile Mocks:** Using `@electric-sql/pglite` to replay all Drizzle migrations and execute real PostgreSQL RLS policies and `FOR UPDATE` locks in Vitest gives strong confidence in accounting and access-control invariants without mutating live Supabase data during automated test runs.
