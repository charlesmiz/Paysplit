import type { KycStatus, VerificationStatus } from '../../shared/types/domain.ts';

/**
 * Computes the overall KYC status from separate identity, biometric liveness,
 * and government-photo face match outcomes.
 * INVARIANT: Overall KYC can ONLY become APPROVED once ALL THREE
 * (identityStatus, livenessStatus, AND faceMatchStatus) are APPROVED.
 */
export function computeOverallKycStatus(
  identityStatus: VerificationStatus,
  livenessStatus: VerificationStatus,
  faceMatchStatus: VerificationStatus,
): VerificationStatus {
  const stages: VerificationStatus[] = [
    identityStatus,
    livenessStatus,
    faceMatchStatus,
  ];

  if (stages.includes('REVERIFICATION_REQUIRED')) {
    return 'REVERIFICATION_REQUIRED';
  }

  if (stages.includes('REJECTED')) {
    return 'REJECTED';
  }

  if (stages.includes('ACTION_REQUIRED')) {
    return 'ACTION_REQUIRED';
  }

  if (stages.includes('PENDING_REVIEW')) {
    return 'PENDING_REVIEW';
  }

  if (stages.every((status) => status === 'APPROVED')) {
    return 'APPROVED';
  }

  if (stages.some((status) => status === 'APPROVED' || status === 'IN_PROGRESS')) {
    return 'IN_PROGRESS';
  }

  return 'NOT_STARTED';
}

/**
 * Synchronizes the normalized Batch 2A VerificationStatus to the legacy Batch 1
 * `kyc_status` enum so existing consumers and eligibility checks remain consistent.
 */
export function mapOverallToLegacyKycStatus(
  overallStatus: VerificationStatus,
  profileBasicsCompleted: boolean,
): KycStatus {
  switch (overallStatus) {
    case 'APPROVED':
      return 'approved';
    case 'PENDING_REVIEW':
      return 'in_review';
    case 'REJECTED':
      return 'rejected';
    case 'REVERIFICATION_REQUIRED':
      return 'expired';
    case 'IN_PROGRESS':
    case 'ACTION_REQUIRED':
      return 'pending_submission';
    case 'NOT_STARTED':
    default:
      return profileBasicsCompleted ? 'pending_submission' : 'not_started';
  }
}

const STATUS_PROGRESSION_RANK: Record<VerificationStatus, number> = {
  NOT_STARTED: 0,
  IN_PROGRESS: 1,
  ACTION_REQUIRED: 2,
  PENDING_REVIEW: 3,
  REJECTED: 4,
  APPROVED: 5,
  REVERIFICATION_REQUIRED: 6,
};

/**
 * Guards against out-of-order asynchronous webhook events regressing a newer
 * verification state (for example, a delayed IN_PROGRESS webhook arriving after APPROVED).
 */
export function shouldApplyWebhookStateTransition(input: {
  currentStatus: VerificationStatus;
  incomingStatus: VerificationStatus;
  lastEventAt: Date | null;
  incomingEventAt: Date | null;
}): { apply: boolean; reason: string } {
  if (
    input.lastEventAt &&
    input.incomingEventAt &&
    input.incomingEventAt.getTime() < input.lastEventAt.getTime()
  ) {
    return {
      apply: false,
      reason: 'older_event_timestamp',
    };
  }

  // Always allow explicit compliance reverification downgrade if timestamp is not older
  if (input.incomingStatus === 'REVERIFICATION_REQUIRED') {
    return { apply: true, reason: 'reverification_required' };
  }

  // Never allow a stale non-terminal status to overwrite an already APPROVED state
  if (
    input.currentStatus === 'APPROVED' &&
    STATUS_PROGRESSION_RANK[input.incomingStatus] <
      STATUS_PROGRESSION_RANK['APPROVED']
  ) {
    return {
      apply: false,
      reason: 'cannot_regress_approved_status',
    };
  }

  return { apply: true, reason: 'valid_transition' };
}
