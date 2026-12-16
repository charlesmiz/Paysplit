import crypto from 'node:crypto';
import type {
  BytidSandboxScenario,
  KycSandboxFixtureDTO,
  KycSandboxGuideDTO,
} from '../../../shared/types/domain.ts';

export interface ServerBytidSandboxFixture {
  id: string;
  label: string;
  scenario: BytidSandboxScenario;
  suffix: string;
  expectedFirstName: string;
  expectedLastName: string;
  expectedDisplayName: string;
  dateOfBirth: string | null;
  expectedIdentityOutcome: string;
  expectedFaceMatchOutcome: string;
  notes: string;
}

/**
 * Server-controlled Bytid sandbox fixture catalogue grounded strictly in
 * Bytid's documented last-two-digit deterministic Nigerian BVN/NIN sandbox rules:
 * - `...96` (and default): verified -> Adaeze Test Okafor (1990-01-15)
 * - `...97`: verified -> Tunde Bello (duplicate face test persona)
 * - `...98`: verified lookup -> face_match status `not_matched`
 * - `...00`: `not_found`
 * - `...99`: `failed` (simulated registry outage)
 */
export const BYTID_SANDBOX_FIXTURES: readonly ServerBytidSandboxFixture[] = [
  {
    id: 'bytid_verified_adaeze',
    label: 'Adaeze Test Okafor — Successful Verification',
    scenario: 'verified_success',
    suffix: '96',
    expectedFirstName: 'Adaeze',
    expectedLastName: 'Okafor',
    expectedDisplayName: 'Adaeze Test Okafor',
    dateOfBirth: '1990-01-15',
    expectedIdentityOutcome: 'Step 1 APPROVED (BVN/NIN lookup verified)',
    expectedFaceMatchOutcome:
      'Step 3 APPROVED when active liveness is passed or simulated passed',
    notes:
      'Uses Bytid’s documented `...96` sandbox ending for the synthetic profile ADAEZE TEST OKAFOR.',
  },
  {
    id: 'bytid_verified_tunde',
    label: 'Tunde Bello — Alternative Verified Identity',
    scenario: 'verified_alternative',
    suffix: '97',
    expectedFirstName: 'Tunde',
    expectedLastName: 'Bello',
    expectedDisplayName: 'Tunde Bello',
    dateOfBirth: null,
    expectedIdentityOutcome: 'Step 1 APPROVED as synthetic profile Tunde Bello',
    expectedFaceMatchOutcome:
      'Used by Bytid for duplicate-face scenarios; face match may return clear or duplicate-check review depending on session history',
    notes:
      'Uses Bytid’s documented `...97` sandbox ending returning synthetic persona Tunde Bello.',
  },
  {
    id: 'bytid_face_match_mismatch',
    label: 'Adaeze Test Okafor — Face-Match Failure',
    scenario: 'face_match_mismatch',
    suffix: '98',
    expectedFirstName: 'Adaeze',
    expectedLastName: 'Okafor',
    expectedDisplayName: 'Adaeze Test Okafor',
    dateOfBirth: '1990-01-15',
    expectedIdentityOutcome:
      'Step 1 APPROVED (passes initial lookup cleanly)',
    expectedFaceMatchOutcome:
      'Step 3 REJECTED (FACE_MATCH_MISMATCH) for testing face-match failure recovery',
    notes:
      'Uses Bytid’s documented `...98` sandbox ending (`verified` lookup with `face_match: not_matched`).',
  },
  {
    id: 'bytid_not_found',
    label: 'Identity Not Found',
    scenario: 'identity_not_found',
    suffix: '00',
    expectedFirstName: 'Adaeze',
    expectedLastName: 'Okafor',
    expectedDisplayName: 'Adaeze Test Okafor',
    dateOfBirth: null,
    expectedIdentityOutcome:
      'Step 1 REJECTED (IDENTITY_NOT_FOUND) to test missing-record handling',
    expectedFaceMatchOutcome: 'Blocked at Step 1 (does not reach liveness)',
    notes:
      'Uses Bytid’s documented `...00` sandbox ending (`not_found`).',
  },
  {
    id: 'bytid_registry_failure',
    label: 'Simulated Registry Failure',
    scenario: 'registry_failure',
    suffix: '99',
    expectedFirstName: 'Adaeze',
    expectedLastName: 'Okafor',
    expectedDisplayName: 'Adaeze Test Okafor',
    dateOfBirth: null,
    expectedIdentityOutcome:
      'Step 1 REJECTED (IDENTITY_VERIFICATION_FAILED) to test registry outage recovery',
    expectedFaceMatchOutcome: 'Blocked at Step 1 (does not reach liveness)',
    notes:
      'Uses Bytid’s documented `...99` sandbox ending (`failed` registry simulation).',
  },
] as const;

const FIXTURE_BY_ID = new Map<string, ServerBytidSandboxFixture>(
  BYTID_SANDBOX_FIXTURES.map((fixture) => [fixture.id, fixture]),
);

export function getBytidSandboxFixtureById(
  fixtureId: string | null | undefined,
): ServerBytidSandboxFixture | null {
  if (!fixtureId) return null;
  return FIXTURE_BY_ID.get(fixtureId.trim()) ?? null;
}

/**
 * Generates a stable, deterministic, account-specific 11-digit sandbox test identifier
 * matching Bytid's documented last-two-digit sandbox suffix rule.
 *
 * Strictly synthetic: NOT government-issued and NOT uniquely issued by Bytid.
 */
export function generateAccountSandboxIdentityNumber(
  profileId: string,
  identityType: 'BVN' | 'NIN',
  fixture: ServerBytidSandboxFixture,
): string {
  const prefix = identityType === 'BVN' ? '222' : '100';
  const digest = crypto
    .createHash('sha256')
    .update(
      `paysplit:bytid-sandbox:${profileId}:${identityType}:${fixture.id}:${fixture.suffix}`,
      'utf8',
    )
    .digest();
  const middleNum = digest.readUInt32BE(0) % 1_000_000;
  const middleDigits = String(middleNum).padStart(6, '0');
  return `${prefix}${middleDigits}${fixture.suffix}`;
}

export function buildKycSandboxGuideForCustomer(params: {
  profileId: string;
  firstName: string;
  lastName: string;
}): KycSandboxGuideDTO {
  const fixtures: KycSandboxFixtureDTO[] = BYTID_SANDBOX_FIXTURES.map(
    (fixture) => ({
      id: fixture.id,
      label: fixture.label,
      scenario: fixture.scenario,
      suffix: fixture.suffix,
      expectedFirstName: fixture.expectedFirstName,
      expectedLastName: fixture.expectedLastName,
      expectedDisplayName: fixture.expectedDisplayName,
      dateOfBirth: fixture.dateOfBirth,
      bvnTestNumber: generateAccountSandboxIdentityNumber(
        params.profileId,
        'BVN',
        fixture,
      ),
      ninTestNumber: generateAccountSandboxIdentityNumber(
        params.profileId,
        'NIN',
        fixture,
      ),
      expectedIdentityOutcome: fixture.expectedIdentityOutcome,
      expectedFaceMatchOutcome: fixture.expectedFaceMatchOutcome,
      notes: fixture.notes,
    }),
  );

  return {
    providerName: 'bytid',
    defaultFixtureId: 'bytid_verified_adaeze',
    accountProfileName: `${params.firstName} ${params.lastName}`.trim(),
    disclaimer:
      'Sandbox identity verification tests a Bytid-provided synthetic identity. It does not verify your personal government identity.',
    numberGenerationNote:
      'Displayed 11-digit BVN/NIN values are PaySplit-generated per-account sandbox test numbers ending in Bytid’s documented two-digit trigger suffixes. They are not government-issued IDs or identifiers uniquely issued by Bytid.',
    fixtures,
  };
}

export function formatKycAuditTraceTag(params: {
  mode: 'sandbox' | 'live';
  fixture?: ServerBytidSandboxFixture | null;
}): string {
  if (params.fixture) {
    return `[mode:${params.mode}; fixture:${params.fixture.id}; scenario:${params.fixture.scenario}]`;
  }
  return `[mode:${params.mode}]`;
}

export function parseSandboxFixtureIdFromAuditSummary(
  summary: string | null | undefined,
): string | null {
  if (!summary) return null;
  const match = /\[mode:sandbox;\s*fixture:([a-z0-9_]+);/i.exec(summary);
  if (!match?.[1]) return null;
  return getBytidSandboxFixtureById(match[1]) ? match[1] : null;
}

export function auditEventsIndicateSandboxApproval(
  events: ReadonlyArray<{ eventType: string; summary: string }>,
): boolean {
  for (const evt of events) {
    if (
      evt.eventType.startsWith('kyc.liveness_sandbox_simulated') ||
      evt.summary.includes('[mode:sandbox')
    ) {
      return true;
    }
    if (evt.summary.includes('[mode:live')) {
      return false;
    }
  }
  return false;
}
