import * as React from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  ExternalLink,
  KeyRound,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  VideoOff,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { ApiRequestError, kycApi } from '../../lib/api-client.ts';
import { extractFieldErrors } from '../../lib/validation/auth.ts';
import {
  submitChallengeSchema,
  submitNigerianIdentitySchema,
} from '../../lib/validation/kyc.ts';
import {
  isNigeriaCountryCode,
  normalizeCountryCode,
} from '../../shared/constants/countries.ts';
import type {
  KycLivenessSessionDTO,
  KycLivenessSessionPollDTO,
  KycProviderDiagnosticCode,
  KycSandboxFixtureDTO,
  KycStatusResponseDTO,
  VerificationStatus,
} from '../../shared/types/domain.ts';
import {
  AlertBanner,
  Button,
  FieldError,
  Input,
  Label,
  Select,
  Skeleton,
  Surface,
} from '../ui/primitives.tsx';

function formatVerificationStatus(status: VerificationStatus): string {
  switch (status) {
    case 'NOT_STARTED':
      return 'Not started';
    case 'IN_PROGRESS':
      return 'In progress';
    case 'PENDING_REVIEW':
      return 'Pending review';
    case 'ACTION_REQUIRED':
      return 'Action required';
    case 'APPROVED':
      return 'Approved';
    case 'REJECTED':
      return 'Rejected';
    case 'REVERIFICATION_REQUIRED':
      return 'Reverification required';
  }
}

function statusToneClass(status: VerificationStatus): string {
  switch (status) {
    case 'APPROVED':
      return 'text-emerald-700 dark:text-emerald-300';
    case 'PENDING_REVIEW':
    case 'ACTION_REQUIRED':
    case 'IN_PROGRESS':
      return 'text-blue-700 dark:text-sky-300';
    case 'REJECTED':
    case 'REVERIFICATION_REQUIRED':
      return 'text-red-700 dark:text-red-300';
    default:
      return 'text-slate-600 dark:text-slate-400';
  }
}

function resolveDiagnosticAlertTitle(
  diagnosticCode: KycProviderDiagnosticCode | undefined,
  providerDisplayName: string,
): string {
  switch (diagnosticCode) {
    case 'MISSING_BYTID_API_KEY':
      return 'Bytid sandbox credentials not configured on server';
    case 'INVALID_BYTID_API_KEY_FORMAT':
      return 'Invalid Bytid sandbox credential format';
    case 'BYTID_LIVE_KEY_FORBIDDEN':
      return 'Live Bytid credential blocked in sandbox mode';
    case 'PAYSPLIT_SANDBOX_MODE_REQUIRED':
      return 'PaySplit sandbox mode required';
    case 'DOJAH_NOT_CONFIGURED':
      return 'Dojah sandbox credentials not configured on server';
    case 'UNSUPPORTED_KYC_PROVIDER':
      return 'Unsupported KYC provider configured';
    default:
      return `${providerDisplayName} sandbox credentials unavailable`;
  }
}

export function NigerianKycFlow({
  onNavigate,
  embedded = false,
  onOpenSalaryAccount,
  onEditProfileBasics,
}: {
  onNavigate: (path: string) => void;
  embedded?: boolean;
  onOpenSalaryAccount?: () => void;
  onEditProfileBasics?: () => void;
}) {
  const { authContext, setAuthContext } = useAuth();
  const [showApprovedModal, setShowApprovedModal] = React.useState(false);
  const prevOverallRef = React.useRef<VerificationStatus | null>(
    authContext?.kyc.overallStatus ?? null,
  );

  React.useEffect(() => {
    const current = authContext?.kyc.overallStatus ?? null;
    if (
      prevOverallRef.current &&
      prevOverallRef.current !== 'APPROVED' &&
      current === 'APPROVED'
    ) {
      setShowApprovedModal(true);
    }
    prevOverallRef.current = current;
  }, [authContext?.kyc.overallStatus]);
  const [statusData, setStatusData] =
    React.useState<KycStatusResponseDTO | null>(null);
  const [loadingStatus, setLoadingStatus] = React.useState(true);
  const [providerBanner, setProviderBanner] = React.useState<{
    tone: 'error' | 'warning' | 'info' | 'success';
    title: string;
    message: string;
  } | null>(null);

  // Step 1 & 2: Identity form state (Nigerian BVN or NIN)
  const [identityType, setIdentityType] = React.useState<'BVN' | 'NIN'>(
    authContext?.kyc.identityType === 'NIN' ? 'NIN' : 'BVN',
  );
  const [identityNumber, setIdentityNumber] = React.useState('');
  const [identityFieldErrors, setIdentityFieldErrors] = React.useState<
    Record<string, string[]>
  >({});
  const [submittingIdentity, setSubmittingIdentity] = React.useState(false);

  // Step 4: OTP / additional challenge state
  const [challengeCode, setChallengeCode] = React.useState('');
  const [challengeFieldErrors, setChallengeFieldErrors] = React.useState<
    Record<string, string[]>
  >({});
  const [submittingChallenge, setSubmittingChallenge] = React.useState(false);

  // Step 5: Biometric Liveness & Government Photo Face Match state
  // Held strictly in ephemeral React memory during the active tab session (never persisted to storage/URL)
  const ephemeralIdentityRef = React.useRef<string>('');
  const [confirmIdentityNumber, setConfirmIdentityNumber] = React.useState('');
  const [confirmIdentityError, setConfirmIdentityError] = React.useState<
    string | null
  >(null);
  const videoRef = React.useRef<HTMLVideoElement | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const streamRef = React.useRef<MediaStream | null>(null);
  const [cameraState, setCameraState] = React.useState<
    'idle' | 'starting' | 'active' | 'captured' | 'denied' | 'unsupported'
  >('idle');
  const [cameraError, setCameraError] = React.useState<string | null>(null);
  const [capturedPreview, setCapturedPreview] = React.useState<string | null>(
    null,
  );
  const [livenessInstructions, setLivenessInstructions] = React.useState<
    string[]
  >([
    'Find a well-lit area with even light on your face and avoid strong backlight.',
    'Remove sunglasses, hats, or masks and look directly at the camera.',
    'Center your face inside the oval guide so only one face is visible.',
  ]);
  const [submittingLiveness, setSubmittingLiveness] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);

  // Hosted active-liveness state (Bytid)
  const [hostedSession, setHostedSession] =
    React.useState<KycLivenessSessionDTO | null>(null);
  const [hostedPoll, setHostedPoll] =
    React.useState<KycLivenessSessionPollDTO | null>(null);
  const [startingHostedLiveness, setStartingHostedLiveness] =
    React.useState(false);
  const [pollingHostedLiveness, setPollingHostedLiveness] =
    React.useState(false);
  const [simulatingOutcome, setSimulatingOutcome] = React.useState<
    'passed' | 'failed' | 'expired' | null
  >(null);

  // Sandbox Test Credentials Assistant & Recovery state (strictly server-gated)
  const [sandboxPanelOpen, setSandboxPanelOpen] = React.useState(false);
  const [selectedFixtureId, setSelectedFixtureId] = React.useState<string>('');
  const [useSelectedFixture, setUseSelectedFixture] = React.useState(true);
  const [copiedTestNumber, setCopiedTestNumber] = React.useState(false);
  const [startingNewCheck, setStartingNewCheck] = React.useState(false);

  const stopCameraTracks = React.useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  React.useEffect(() => {
    return () => {
      ephemeralIdentityRef.current = '';
      stopCameraTracks();
    };
  }, [stopCameraTracks]);

  const loadKycStatus = React.useCallback(async () => {
    setLoadingStatus(true);
    try {
      const response = await kycApi.getStatus();
      setStatusData(response.data);
      if (
        response.data.kyc.identityType === 'BVN' ||
        response.data.kyc.identityType === 'NIN'
      ) {
        setIdentityType(response.data.kyc.identityType);
      }
      if (response.data.sandboxGuide?.defaultFixtureId) {
        setSelectedFixtureId((prev) =>
          prev &&
          response.data.sandboxGuide?.fixtures.some((f) => f.id === prev)
            ? prev
            : (response.data.sandboxGuide?.defaultFixtureId ?? ''),
        );
      }
    } catch (err) {
      setProviderBanner({
        tone: 'error',
        title: 'Could not load verification status',
        message:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to reach PaySplit verification service. Please retry.',
      });
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  React.useEffect(() => {
    void loadKycStatus();
  }, [loadKycStatus]);

  const pollHostedLivenessOnce = React.useCallback(async (): Promise<
    KycLivenessSessionPollDTO | null
  > => {
    setPollingHostedLiveness(true);
    try {
      const response = await kycApi.pollLivenessSession();
      setAuthContext(response.data);
      setHostedPoll(response.session);
      await loadKycStatus();

      if (
        response.session.sessionStatus === 'passed' &&
        response.session.usableForFaceMatch
      ) {
        setProviderBanner({
          tone: 'success',
          title: 'Active liveness verified',
          message:
            'Your hosted active liveness session passed. Complete government-photo face matching below to finish KYC.',
        });
      } else if (response.session.sessionStatus === 'failed') {
        setProviderBanner({
          tone: 'error',
          title: 'Active liveness check did not pass',
          message:
            response.session.rejectionReason ??
            'Please launch a new active liveness session in good lighting.',
        });
      } else if (response.session.sessionStatus === 'expired') {
        setProviderBanner({
          tone: 'warning',
          title: 'Active liveness session expired',
          message:
            response.session.rejectionReason ??
            'Your hosted liveness session expired. Launch a new session below.',
        });
      }
      return response.session;
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setProviderBanner({
          tone: err.status >= 500 ? 'warning' : 'error',
          title: 'Could not check liveness session',
          message: err.message,
        });
      }
      return null;
    } finally {
      setPollingHostedLiveness(false);
    }
  }, [loadKycStatus, setAuthContext]);

  const canonicalCountry = normalizeCountryCode(
    authContext?.profile.countryCode ?? null,
  );
  const isNigeriaProfile = isNigeriaCountryCode(canonicalCountry);

  // Detect hosted liveness redirect return (?liveness_return=1 or ?liveness_session_id=...) and poll safely
  React.useEffect(() => {
    if (typeof window === 'undefined' || !authContext) return;
    const params = new URLSearchParams(window.location.search);
    const returned =
      params.get('liveness_return') === '1' ||
      params.has('liveness_session_id');
    if (!returned) return;

    // Clean redirect query parameters from browser URL
    window.history.replaceState({}, '', window.location.pathname);

    // Prevent URL manipulation from triggering polling before Step 1 passes or after KYC is already approved
    if (
      authContext.kyc.identityStatus !== 'APPROVED' ||
      authContext.kyc.overallStatus === 'APPROVED' ||
      !authContext.kyc.livenessProviderReference
    ) {
      return;
    }

    let cancelled = false;
    let attempts = 0;
    const maxAttempts = 8;

    const runBoundedPoll = async () => {
      while (!cancelled && attempts < maxAttempts) {
        attempts += 1;
        const result = await pollHostedLivenessOnce();
        if (
          !result ||
          result.sessionStatus === 'passed' ||
          result.sessionStatus === 'failed' ||
          result.sessionStatus === 'expired'
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
    };

    void runBoundedPoll();

    return () => {
      cancelled = true;
    };
  }, [
    authContext,
    pollHostedLivenessOnce,
  ]);

  if (!authContext) return null;

  const { profile, kyc, salaryAccount, financialEligibility } = authContext;
  const providerNameRaw = statusData?.provider.name ?? 'bytid';
  const providerDisplayName =
    providerNameRaw === 'bytid'
      ? 'Bytid'
      : providerNameRaw === 'dojah'
        ? 'Dojah'
        : providerNameRaw;
  const providerConfigured = statusData?.provider.configured ?? true;
  const providerEnvironment = statusData?.provider.environment ?? 'sandbox';
  const serverSandboxActive =
    statusData?.provider.appMode === 'sandbox' &&
    providerEnvironment === 'sandbox';
  const sandboxGuide =
    serverSandboxActive && providerConfigured
      ? (statusData?.sandboxGuide ?? null)
      : null;
  const selectedFixture: KycSandboxFixtureDTO | null = sandboxGuide
    ? (sandboxGuide.fixtures.find((f) => f.id === selectedFixtureId) ??
        sandboxGuide.fixtures.find(
          (f) => f.id === sandboxGuide.defaultFixtureId,
        ) ??
        sandboxGuide.fixtures[0] ??
        null)
    : null;
  const selectedFixtureNumber = selectedFixture
    ? identityType === 'NIN'
      ? selectedFixture.ninTestNumber
      : selectedFixture.bvnTestNumber
    : '';
  const isHostedActiveLiveness =
    statusData?.provider.livenessMode === 'hosted_active_liveness';

  // Missing country code recovery guard
  if (!canonicalCountry) {
    return (
      <Surface className="p-6 sm:p-8 space-y-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-300">
            <ShieldAlert className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              Set Your Operating Country First
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              Your profile does not have an operating country saved yet. Select
              your operating country (for example Nigeria — NG) and mobile phone
              number before starting identity verification.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-3 pt-3 border-t border-slate-200 dark:border-[#22344D]">
          {onEditProfileBasics ? (
            <Button onClick={onEditProfileBasics}>
              Update country in Profile Basics
            </Button>
          ) : (
            <Button onClick={() => onNavigate('/settings')}>
              Update country in Settings
            </Button>
          )}
          <Button variant="outline" onClick={() => onNavigate('/dashboard')}>
            Return to Dashboard
          </Button>
        </div>
      </Surface>
    );
  }

  // Non-Nigeria operating country guard (Nigerian BVN & NIN verification only)
  if (!isNigeriaProfile) {
    return (
      <Surface className="p-6 sm:p-8 space-y-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-300">
            <ShieldAlert className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              Nigerian BVN &amp; NIN Verification Only
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              Your profile operating country is currently set to{' '}
              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                {canonicalCountry}
              </span>
              . PaySplit identity verification currently supports Nigerian BVN
              and NIN sandbox checks for Nigeria (NG) operating profiles.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-3 pt-3 border-t border-slate-200 dark:border-[#22344D]">
          {onEditProfileBasics ? (
            <Button onClick={onEditProfileBasics}>
              Update country in Profile Basics
            </Button>
          ) : (
            <Button onClick={() => onNavigate('/settings')}>
              Update country in Settings
            </Button>
          )}
          <Button variant="outline" onClick={() => onNavigate('/dashboard')}>
            Return to Dashboard
          </Button>
        </div>
      </Surface>
    );
  }

  const handleApplySandboxFixture = (fixtureToApply?: KycSandboxFixtureDTO | null) => {
    const target = fixtureToApply ?? selectedFixture;
    if (!target) return;
    setSelectedFixtureId(target.id);
    setUseSelectedFixture(true);
    setSandboxPanelOpen(true);
    const num =
      identityType === 'NIN' ? target.ninTestNumber : target.bvnTestNumber;
    setIdentityNumber(num);
    setIdentityFieldErrors({});
    setProviderBanner(null);
  };

  const handleCopyTestNumber = async (value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedTestNumber(true);
      setTimeout(() => setCopiedTestNumber(false), 2000);
    } catch {
      // Clipboard may be restricted in non-HTTPS environments
    }
  };

  const handleStartNewIdentityCheck = async (method: 'BVN' | 'NIN' = identityType) => {
    setStartingNewCheck(true);
    setProviderBanner(null);
    setIdentityFieldErrors({});
    setConfirmIdentityError(null);
    try {
      const response = await kycApi.startIdentity(method);
      ephemeralIdentityRef.current = '';
      setHostedSession(null);
      setHostedPoll(null);
      setConfirmIdentityNumber('');
      setIdentityNumber('');
      setAuthContext(response.data);
      await loadKycStatus();
      setProviderBanner({
        tone: 'info',
        title: `New ${method} verification started`,
        message:
          'Previous stale state was cleared while preserving your audit history. Select a sandbox test identity or enter your identifier below.',
      });
    } catch (err) {
      setProviderBanner({
        tone: 'error',
        title: 'Could not start a new verification check',
        message:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to restart verification right now. Please try again.',
      });
    } finally {
      setStartingNewCheck(false);
    }
  };

  const handleSimulateHostedLiveness = async (
    outcome: 'passed' | 'failed' | 'expired',
  ) => {
    setProviderBanner(null);
    setSimulatingOutcome(outcome);
    try {
      const response = await kycApi.simulateLiveness(outcome);
      setAuthContext(response.data);
      setHostedPoll(response.session);
      await loadKycStatus();

      if (
        response.session.sessionStatus === 'passed' &&
        response.session.usableForFaceMatch
      ) {
        setProviderBanner({
          tone: 'success',
          title: 'Bytid sandbox liveness simulated as passed',
          message:
            'Bytid confirmed this liveness session is usable for face matching. Run face match verification below.',
        });
      } else if (response.session.sessionStatus === 'failed') {
        setProviderBanner({
          tone: 'error',
          title: 'Bytid sandbox liveness simulated as failed',
          message:
            response.session.rejectionReason ??
            'Bytid returned a failed liveness outcome. Start a new liveness session to retry.',
        });
      } else if (response.session.sessionStatus === 'expired') {
        setProviderBanner({
          tone: 'warning',
          title: 'Bytid sandbox liveness simulated as expired',
          message:
            response.session.rejectionReason ??
            'Bytid marked the liveness session as expired. Start a fresh liveness session to continue.',
        });
      }
    } catch (err) {
      setProviderBanner({
        tone: 'error',
        title: 'Sandbox liveness simulation failed',
        message:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to reach Bytid liveness simulation right now.',
      });
    } finally {
      setSimulatingOutcome(null);
    }
  };

  const handleSubmitIdentity = async (e: React.FormEvent) => {
    e.preventDefault();
    setProviderBanner(null);
    setIdentityFieldErrors({});

    const activeFixtureForSubmit =
      sandboxGuide && useSelectedFixture && selectedFixture
        ? selectedFixture
        : null;

    const parsed = submitNigerianIdentitySchema.safeParse({
      identityType,
      identityNumber,
      sandboxFixtureId: activeFixtureForSubmit?.id,
    });

    if (!parsed.success) {
      setIdentityFieldErrors(extractFieldErrors(parsed.error));
      return;
    }

    setSubmittingIdentity(true);
    try {
      const response = await kycApi.verifyIdentity(parsed.data);
      // Immediately clear form inputs; hold in ephemeral memory ref ONLY if approved for Step 2/3
      setIdentityNumber('');
      if (response.data.kyc.identityStatus === 'APPROVED') {
        ephemeralIdentityRef.current = parsed.data.identityNumber ?? '';
      } else {
        ephemeralIdentityRef.current = '';
      }
      setAuthContext(response.data);
      await loadKycStatus();

      const nextIdentityStatus = response.data.kyc.identityStatus;
      if (nextIdentityStatus === 'APPROVED') {
        setProviderBanner({
          tone: 'success',
          title: `${parsed.data.identityType} validated`,
          message: isHostedActiveLiveness
            ? 'Your identity check succeeded. Launch active liveness verification below to proceed to government-photo face matching.'
            : 'Your identity check succeeded. Complete the live selfie capture below for anti-spoof liveness and government-photo face matching.',
        });
      } else if (nextIdentityStatus === 'PENDING_REVIEW') {
        setProviderBanner({
          tone: 'info',
          title: 'Verification submitted for review',
          message:
            'The verification provider placed your identity submission in review. You can check for updates below.',
        });
      } else if (nextIdentityStatus === 'ACTION_REQUIRED') {
        setProviderBanner({
          tone: 'warning',
          title: 'Additional confirmation required',
          message:
            'Enter the verification code sent to the phone number registered with your identifier.',
        });
      } else if (nextIdentityStatus === 'REJECTED') {
        setProviderBanner({
          tone: 'error',
          title: `${parsed.data.identityType} could not be verified`,
          message:
            response.data.kyc.rejectionReason ??
            'Please check your details and try again.',
        });
      }
    } catch (err) {
      setIdentityNumber('');
      if (err instanceof ApiRequestError) {
        if (err.fieldErrors) {
          setIdentityFieldErrors(err.fieldErrors);
        }
        setProviderBanner({
          tone: err.status >= 500 ? 'warning' : 'error',
          title:
            err.code === 'PROVIDER_NOT_CONFIGURED' ||
            err.code === 'PROVIDER_UNAVAILABLE' ||
            err.code === 'PROVIDER_TIMEOUT' ||
            err.code === 'PROVIDER_NETWORK_ERROR'
              ? 'Verification provider unavailable'
              : 'Identity verification failed',
          message: err.message,
        });
      } else {
        setProviderBanner({
          tone: 'error',
          title: 'Network error',
          message:
            'Could not complete identity verification due to a network issue. Please try again.',
        });
      }
    } finally {
      setSubmittingIdentity(false);
    }
  };

  const handleSubmitChallenge = async (e: React.FormEvent) => {
    e.preventDefault();
    setProviderBanner(null);
    setChallengeFieldErrors({});

    const parsed = submitChallengeSchema.safeParse({ code: challengeCode });
    if (!parsed.success) {
      setChallengeFieldErrors(extractFieldErrors(parsed.error));
      return;
    }

    setSubmittingChallenge(true);
    try {
      const response = await kycApi.verifyChallenge(parsed.data.code);
      setChallengeCode('');
      setAuthContext(response.data);
      await loadKycStatus();
      setProviderBanner({
        tone: 'success',
        title: 'Verification code accepted',
        message:
          'Proceed to the biometric liveness step below to complete KYC verification.',
      });
    } catch (err) {
      setChallengeCode('');
      if (err instanceof ApiRequestError) {
        if (err.fieldErrors) setChallengeFieldErrors(err.fieldErrors);
        setProviderBanner({
          tone: 'error',
          title:
            err.code === 'CHALLENGE_EXPIRED'
              ? 'Verification code expired'
              : 'Invalid verification code',
          message: err.message,
        });
        if (err.code === 'CHALLENGE_EXPIRED') {
          await loadKycStatus();
        }
      } else {
        setProviderBanner({
          tone: 'error',
          title: 'Challenge confirmation failed',
          message: 'Please retry confirming your verification code.',
        });
      }
    } finally {
      setSubmittingChallenge(false);
    }
  };

  const handleStartCamera = async () => {
    setCameraError(null);
    setProviderBanner(null);
    setCapturedPreview(null);

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia
    ) {
      setCameraState('unsupported');
      setCameraError(
        'Your browser or device does not expose camera access. Use a modern browser on HTTPS with a front-facing camera.',
      );
      return;
    }

    setCameraState('starting');
    try {
      // Notify backend that a liveness session is starting (validates identityStatus === APPROVED)
      const sessionRes = await kycApi.startLiveness();
      setAuthContext(sessionRes.data);
      if (sessionRes.livenessSession.instructions.length > 0) {
        setLivenessInstructions(sessionRes.livenessSession.instructions);
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 720 },
          height: { ideal: 720 },
        },
        audio: false,
      });

      streamRef.current = stream;
      setCameraState('active');

      // Attach stream once video element mounts
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play();
        }
      });
    } catch (err) {
      stopCameraTracks();
      if (err instanceof ApiRequestError) {
        setCameraState('idle');
        setProviderBanner({
          tone: err.status >= 500 ? 'warning' : 'error',
          title:
            err.code === 'PROVIDER_NOT_CONFIGURED' ||
            err.code === 'PROVIDER_UNAVAILABLE'
              ? 'Biometric provider unavailable'
              : 'Could not start liveness session',
          message: err.message,
        });
        return;
      }

      const domErr = err as { name?: string };
      if (
        domErr?.name === 'NotAllowedError' ||
        domErr?.name === 'PermissionDeniedError'
      ) {
        setCameraState('denied');
        setCameraError(
          'Camera permission was denied. Enable camera access in your browser site settings and select Retry Camera.',
        );
      } else if (domErr?.name === 'NotFoundError') {
        setCameraState('unsupported');
        setCameraError(
          'No camera was found on this device. Connect a webcam or continue from a camera-enabled phone or laptop.',
        );
      } else {
        setCameraState('denied');
        setCameraError(
          'Unable to start the camera stream. Close other applications using the camera and retry.',
        );
      }
    }
  };

  const handleCaptureFrame = () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;

    const width = video.videoWidth || 640;
    const height = video.videoHeight || 640;
    const targetWidth = Math.min(width, 640);
    const targetHeight = Math.round((height / width) * targetWidth);

    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(video, 0, 0, targetWidth, targetHeight);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    stopCameraTracks();
    setCapturedPreview(dataUrl);
    setCameraState('captured');
  };

  const handleCancelCamera = () => {
    stopCameraTracks();
    setCapturedPreview(null);
    setCameraState('idle');
    setCameraError(null);
  };

  const handleStartHostedLiveness = async () => {
    setProviderBanner(null);
    setHostedPoll(null);
    setStartingHostedLiveness(true);
    try {
      const sessionRes = await kycApi.startLiveness();
      setAuthContext(sessionRes.data);
      setHostedSession(sessionRes.livenessSession);
      if (sessionRes.livenessSession.instructions.length > 0) {
        setLivenessInstructions(sessionRes.livenessSession.instructions);
      }
      await loadKycStatus();

      setProviderBanner({
        tone: 'info',
        title: 'Active liveness session created',
        message:
          'Open the secure Bytid active liveness link below to complete your camera check, then check status or return here for face matching.',
      });
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setProviderBanner({
          tone: err.status >= 500 ? 'warning' : 'error',
          title:
            err.code === 'PROVIDER_NOT_CONFIGURED' ||
            err.code === 'PROVIDER_UNAVAILABLE'
              ? 'Biometric provider unavailable'
              : 'Could not create active liveness session',
          message: err.message,
        });
      } else {
        setProviderBanner({
          tone: 'error',
          title: 'Network error',
          message:
            'Could not initialize active liveness verification. Please retry.',
        });
      }
    } finally {
      setStartingHostedLiveness(false);
    }
  };

  const handleSubmitHostedFaceMatch = async () => {
    setProviderBanner(null);
    setConfirmIdentityError(null);

    const sessionIdToSubmit =
      hostedPoll?.sessionId ??
      hostedSession?.sessionId ??
      kyc.livenessProviderReference ??
      undefined;

    const candidateNumber = (
      ephemeralIdentityRef.current || confirmIdentityNumber
    )
      .replace(/\D/g, '')
      .trim();

    if (!/^\d{11}$/.test(candidateNumber)) {
      setConfirmIdentityError(
        `Re-enter your 11-digit ${kyc.identityType ?? 'BVN/NIN'} (${kyc.identityMaskedValue ?? '*******'}) so ${providerDisplayName} can compare your completed liveness session against your official ID photo.`,
      );
      return;
    }

    const payload = {
      identityNumber: candidateNumber,
      livenessSessionId: sessionIdToSubmit,
    };

    setSubmittingLiveness(true);
    try {
      const response = await kycApi.submitLiveness(payload);

      setConfirmIdentityNumber('');
      if (
        response.data.kyc.overallStatus === 'APPROVED' ||
        response.data.kyc.overallStatus === 'PENDING_REVIEW'
      ) {
        ephemeralIdentityRef.current = '';
      }
      setAuthContext(response.data);
      await loadKycStatus();

      if (response.data.kyc.overallStatus === 'APPROVED') {
        setProviderBanner({
          tone: 'success',
          title: 'Identity, Active Liveness & Face Match Approved',
          message:
            'Your Nigerian KYC verification is complete. Dedicated salary account provisioning is now unlocked.',
        });
      } else if (response.data.kyc.faceMatchStatus === 'PENDING_REVIEW') {
        setProviderBanner({
          tone: 'info',
          title: 'Face match submitted for review',
          message:
            'Your active liveness session was matched and flagged for secondary review.',
        });
      } else if (response.data.kyc.faceMatchStatus === 'REJECTED') {
        setProviderBanner({
          tone: 'error',
          title: 'Photo face match did not pass',
          message:
            response.data.kyc.rejectionReason ??
            'Your live biometric session did not match the official photograph on file for this identity document.',
        });
      }
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setProviderBanner({
          tone: err.status >= 500 ? 'warning' : 'error',
          title:
            err.code === 'LIVENESS_SESSION_EXPIRED'
              ? 'Active liveness session expired'
              : err.code === 'LIVENESS_NOT_PASSED'
                ? 'Active liveness not completed'
                : 'Biometric face match failed',
          message: err.message,
        });
        await loadKycStatus();
      } else {
        setProviderBanner({
          tone: 'error',
          title: 'Network error',
          message:
            'Could not complete face match verification. Please retry.',
        });
      }
    } finally {
      setSubmittingLiveness(false);
    }
  };

  const handleSubmitLiveness = async () => {
    if (!capturedPreview) return;
    setProviderBanner(null);
    setConfirmIdentityError(null);

    const candidateNumber = (
      ephemeralIdentityRef.current || confirmIdentityNumber
    )
      .replace(/\D/g, '')
      .trim();

    if (!/^\d{11}$/.test(candidateNumber)) {
      setConfirmIdentityError(
        `Re-enter your 11-digit ${kyc.identityType ?? 'BVN/NIN'} (${kyc.identityMaskedValue ?? '*******'}) so ${providerDisplayName} can compare your live selfie against your official ID photo.`,
      );
      return;
    }

    setSubmittingLiveness(true);

    try {
      const response = await kycApi.submitLiveness({
        identityNumber: candidateNumber,
        selfieImageBase64: capturedPreview,
      });
      // Immediately scrub captured biometric image & ephemeral identity number from browser memory
      setCapturedPreview(null);
      setConfirmIdentityNumber('');
      if (response.data.kyc.overallStatus === 'APPROVED') {
        ephemeralIdentityRef.current = '';
      }
      setCameraState('idle');
      setAuthContext(response.data);
      await loadKycStatus();

      if (response.data.kyc.overallStatus === 'APPROVED') {
        setProviderBanner({
          tone: 'success',
          title: 'Identity, Liveness & Face Match Approved',
          message:
            'Your Nigerian KYC verification is complete. Dedicated salary account provisioning will unlock in the next stage.',
        });
      } else if (
        response.data.kyc.livenessStatus === 'PENDING_REVIEW' ||
        response.data.kyc.faceMatchStatus === 'PENDING_REVIEW'
      ) {
        setProviderBanner({
          tone: 'info',
          title: 'Biometric verification under review',
          message: `Your live biometric submission was sent to ${providerDisplayName} and flagged for secondary review. Refresh status shortly.`,
        });
      } else if (response.data.kyc.livenessStatus === 'REJECTED') {
        setProviderBanner({
          tone: 'error',
          title: 'Biometric liveness check did not pass',
          message:
            response.data.kyc.rejectionReason ??
            'Ensure your face is clearly visible with even lighting and try again.',
        });
      } else if (response.data.kyc.faceMatchStatus === 'REJECTED') {
        setProviderBanner({
          tone: 'error',
          title: 'Government photo face match did not pass',
          message:
            response.data.kyc.rejectionReason ??
            'Your live selfie did not match the photograph on file for this identity number.',
        });
      }
    } catch (err) {
      setCapturedPreview(null);
      setCameraState('idle');
      if (err instanceof ApiRequestError) {
        setProviderBanner({
          tone: err.status >= 500 ? 'warning' : 'error',
          title:
            err.code === 'PROVIDER_NOT_CONFIGURED' ||
            err.code === 'PROVIDER_UNAVAILABLE' ||
            err.code === 'PROVIDER_TIMEOUT'
              ? 'Biometric verification temporarily unavailable'
              : 'Biometric verification failed',
          message: err.message,
        });
      } else {
        setProviderBanner({
          tone: 'error',
          title: 'Network error',
          message:
            'Could not submit your live selfie verification. Please retry.',
        });
      }
    } finally {
      setSubmittingLiveness(false);
    }
  };

  const handleRefreshStatus = async () => {
    setRefreshing(true);
    setProviderBanner(null);
    try {
      const response = await kycApi.refreshStatus();
      setAuthContext(response.data);
      await loadKycStatus();
      setProviderBanner({
        tone: 'info',
        title: 'Verification status updated',
        message: `Current KYC status: ${formatVerificationStatus(response.data.kyc.overallStatus)}.`,
      });
    } catch (err) {
      setProviderBanner({
        tone: 'warning',
        title: 'Could not refresh status from provider',
        message:
          err instanceof ApiRequestError
            ? err.message
            : 'Unable to refresh verification status right now.',
      });
    } finally {
      setRefreshing(false);
    }
  };

  const identityApproved = kyc.identityStatus === 'APPROVED';
  const livenessApproved = kyc.livenessStatus === 'APPROVED';
  const faceMatchApproved = kyc.faceMatchStatus === 'APPROVED';
  const overallApproved = kyc.overallStatus === 'APPROVED';
  const isPendingReview = kyc.overallStatus === 'PENDING_REVIEW';
  const needsChallenge =
    kyc.identityStatus === 'ACTION_REQUIRED' && kyc.challengeRequired;
  const needsIdentityReentryForFaceMatch =
    identityApproved && !ephemeralIdentityRef.current;

  return (
    <div
      className={
        embedded
          ? 'space-y-6'
          : 'grid grid-cols-1 lg:grid-cols-3 gap-6 items-start'
      }
    >
      {/* Figma P16/P17: Celebratory Identity Approved Modal (strictly gated on APPROVED) */}
      {overallApproved && showApprovedModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#030914]/65 p-4 backdrop-blur-md"
          onClick={() => setShowApprovedModal(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Identity Approved"
            className="w-full max-w-[440px] overflow-hidden rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="paysplit-sunburst px-6 pt-9 pb-6 text-center">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-gradient-to-br from-[#0F172A] via-[#134E8E] to-[#2DA9F8] shadow-lg shadow-[#2DA9F8]/25">
                <CheckCircle2
                  className="h-8 w-8 text-white"
                  aria-hidden="true"
                />
              </div>
              <h2 className="mt-5 font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
                Identity Approved
              </h2>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Your Nigerian {kyc.identityType ?? 'ID'} (
                <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                  {kyc.identityMaskedValue ?? 'Verified'}
                </span>
                ) and biometric liveness check have been authenticated by{' '}
                {providerDisplayName}.
              </p>
            </div>
            <div className="px-6 pb-6 space-y-3">
              <Button
                className="w-full"
                onClick={() => {
                  setShowApprovedModal(false);
                  onNavigate('/setup');
                }}
              >
                <span>Continue to Setup Checklist</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Button>
              {onOpenSalaryAccount && (
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={() => {
                    setShowApprovedModal(false);
                    onOpenSalaryAccount();
                  }}
                >
                  Provision Dedicated Salary Account
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      <div
        className={
          embedded
            ? 'space-y-6'
            : 'lg:col-span-2 rounded-2xl border border-[#E5ECF3] dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] p-6 sm:p-8 space-y-6'
        }
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 pb-5 border-b border-slate-100 dark:border-[#1E304A]">
          <div className="flex items-start gap-3.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#EDF6FF] dark:bg-[#132944] text-[#1897EB] dark:text-[#55BCFB]">
              {overallApproved ? (
                <CheckCircle2
                  className="h-5 w-5 text-emerald-600 dark:text-emerald-400"
                  aria-hidden="true"
                />
              ) : (
                <ShieldCheck className="h-5 w-5" aria-hidden="true" />
              )}
            </div>
            <div>
              <p className="text-xs font-medium text-[#0F84D4] dark:text-[#55BCFB]">
                Nigeria Identity Verification · {providerDisplayName}{' '}
                {providerEnvironment === 'sandbox' ? 'Sandbox' : 'Live'}
              </p>
              <h2 className="mt-0.5 font-display text-lg sm:text-xl font-bold text-slate-900 dark:text-white">
                {overallApproved
                  ? 'Identity Approved'
                  : identityApproved
                    ? isHostedActiveLiveness
                      ? 'Biometric Liveness & Face Match'
                      : 'Biometric Liveness & Face Match'
                    : needsChallenge
                      ? 'Confirm Verification Challenge'
                      : 'Select Nigerian Identity Method'}
              </h2>
            </div>
          </div>
          {(kyc.providerReference || kyc.livenessProviderReference) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleRefreshStatus()}
              isLoading={refreshing}
              loadingLabel="Checking..."
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Refresh status</span>
            </Button>
          )}
        </div>

        {loadingStatus && (
          <div className="space-y-3">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        )}

        {/* Provider unconfigured / sandbox mode diagnostic warning */}
        {!loadingStatus && !providerConfigured && statusData && (
          <AlertBanner
            tone="warning"
            title={resolveDiagnosticAlertTitle(
              statusData.provider.diagnosticCode,
              providerDisplayName,
            )}
          >
            <p>
              {statusData.provider.diagnosticMessage} PaySplit will not simulate
              or auto-approve KYC verification without a verified provider
              response.
            </p>
          </AlertBanner>
        )}

        {providerBanner && (
          <AlertBanner tone={providerBanner.tone} title={providerBanner.title}>
            {providerBanner.message}
          </AlertBanner>
        )}

        {/* OVERALL APPROVED STATE */}
        {overallApproved ? (
          <div className="space-y-6">
            <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/60 dark:bg-emerald-950/40 p-6 space-y-3">
              <div className="flex items-center gap-2.5 text-emerald-800 dark:text-emerald-300">
                <CheckCircle2 className="h-5 w-5 shrink-0" aria-hidden="true" />
                <p className="font-display text-base font-bold">
                  Identity and biometric liveness verified
                </p>
              </div>
              <p className="text-sm text-emerald-950/90 dark:text-emerald-100/90 leading-relaxed">
                Both your Nigerian{' '}
                <span className="font-semibold">
                  {kyc.identityType ?? 'Identity'}
                </span>{' '}
                (
                <span className="font-mono tabular-nums">
                  {kyc.identityMaskedValue ?? '*******'}
                </span>
                ) and live biometric liveness check passed verification. Your
                KYC tier is now{' '}
                <span className="font-mono font-semibold">{kyc.tier}</span>.
              </p>
              <p className="text-xs text-emerald-900/80 dark:text-emerald-200/80">
                Dedicated salary collection account provisioning is the next
                prerequisite before financial split execution becomes active.
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-slate-100 dark:border-[#1E304A]">
              <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                Salary account status:{' '}
                {salaryAccount.status.replace(/_/g, ' ')} ({salaryAccount.currency})
              </p>
              <div className="flex flex-wrap items-center gap-2.5">
                <Button variant="outline" onClick={() => onNavigate('/dashboard')}>
                  Go to Dashboard
                </Button>
                <Button onClick={() => onNavigate('/setup')}>
                  <span>Continue to Setup Checklist</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </div>
          </div>
        ) : isPendingReview ? (
          /* PENDING REVIEW STATE */
          <div className="space-y-5">
            <div className="rounded-xl border border-blue-200 dark:border-sky-800/70 bg-blue-50/50 dark:bg-sky-950/40 p-6 space-y-3">
              <div className="flex items-center gap-2.5 text-blue-900 dark:text-sky-200">
                <Clock className="h-5 w-5 shrink-0" aria-hidden="true" />
                <p className="font-display text-base font-bold">
                  {kyc.failureCode ===
                  'DOCUMENT_INSPECTION_ONLY_NOT_REGISTRY_VERIFIED'
                    ? 'Passport Document Inspection — Pending Compliance Review'
                    : 'Verification Pending Review'}
                </p>
              </div>
              <p className="text-sm text-slate-700 dark:text-slate-200 leading-relaxed">
                {kyc.failureCode ===
                'DOCUMENT_INSPECTION_ONLY_NOT_REGISTRY_VERIFIED'
                  ? 'Your international passport document inspection and active liveness face match completed, but document inspection does NOT perform a global government registry lookup. Financial features and NGN salary account provisioning remain locked.'
                  : 'Your verification submission is currently awaiting review from the provider. Financial features remain locked until both identity and biometric liveness checks are approved.'}
              </p>
              {kyc.identityMaskedValue && (
                <p className="text-xs text-slate-600 dark:text-slate-300 font-mono tabular-nums">
                  Submitted {kyc.identityType}: {kyc.identityMaskedValue}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                onClick={() => void handleRefreshStatus()}
                isLoading={refreshing}
                loadingLabel="Checking provider..."
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                <span>Check verification update</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => void handleStartNewIdentityCheck(identityType)}
                isLoading={startingNewCheck}
                loadingLabel="Starting new check..."
              >
                <RotateCcw className="h-4 w-4" aria-hidden="true" />
                <span>Start a new BVN/NIN check</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => onNavigate('/dashboard')}
              >
                Return to Dashboard
              </Button>
            </div>
          </div>
        ) : needsChallenge ? (
          /* STEP 4: OTP / ADDITIONAL VERIFICATION CHALLENGE */
          <form
            onSubmit={handleSubmitChallenge}
            noValidate
            className="space-y-5"
          >
            <div className="rounded-lg border border-slate-200 dark:border-[#263B59] bg-slate-50/70 dark:bg-[#0B1424] p-4 flex items-start gap-3">
              <KeyRound
                className="h-5 w-5 text-blue-600 dark:text-[#55BCFB] mt-0.5 shrink-0"
                aria-hidden="true"
              />
              <div className="text-sm text-slate-700 dark:text-slate-200 leading-relaxed">
                <p className="font-semibold text-slate-900 dark:text-white">
                  Verify {kyc.identityType} confirmation code
                </p>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">
                  Enter the one-time verification code issued by the provider to
                  confirm ownership of {kyc.identityMaskedValue}.
                </p>
              </div>
            </div>

            <div>
              <Label htmlFor="kyc-challenge-code">Verification code</Label>
              <Input
                id="kyc-challenge-code"
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={8}
                value={challengeCode}
                onChange={(e) =>
                  setChallengeCode(e.target.value.replace(/\D/g, ''))
                }
                hasError={Boolean(challengeFieldErrors['code'])}
                placeholder="Enter 6-digit code"
                className="mt-1.5 font-mono tracking-widest tabular-nums max-w-xs"
                required
              />
              <FieldError messages={challengeFieldErrors['code']} />
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-4 border-t border-slate-200 dark:border-[#22344D]">
              <Button
                type="submit"
                isLoading={submittingChallenge}
                loadingLabel="Confirming code..."
              >
                <span>Confirm verification code</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          </form>
        ) : !identityApproved ? (
          /* STEPS 1–3: IDENTITY TYPE SELECTION & BVN/NIN SUBMISSION */
          <form
            onSubmit={handleSubmitIdentity}
            noValidate
            className="space-y-6"
          >
            {kyc.identityStatus === 'REJECTED' && kyc.rejectionReason && (
              <AlertBanner
                tone="error"
                title="Previous identity check was not approved"
              >
                <div className="space-y-3">
                  <p>
                    {kyc.failureCode === 'NAME_MISMATCH'
                      ? `${kyc.rejectionReason} Your PaySplit profile name (${profile.firstName} ${profile.lastName}) does not need to be changed—select a Bytid synthetic test identity in the assistant below and submit again.`
                      : `${kyc.rejectionReason} You may review your test scenario, apply a different Bytid fixture, or switch between BVN and NIN to retry.`}
                  </p>
                  {sandboxGuide && (
                    <div className="flex flex-wrap items-center gap-2.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          const defaultFixture =
                            sandboxGuide.fixtures.find(
                              (f) => f.id === sandboxGuide.defaultFixtureId,
                            ) ?? sandboxGuide.fixtures[0];
                          handleApplySandboxFixture(defaultFixture);
                        }}
                      >
                        Use {sandboxGuide.fixtures[0]?.expectedDisplayName ?? 'Bytid verified'} test identity
                      </Button>
                    </div>
                  )}
                </div>
              </AlertBanner>
            )}

            {kyc.overallStatus === 'REVERIFICATION_REQUIRED' && (
              <AlertBanner
                tone="warning"
                title="Reverification required"
              >
                Your previous verification requires renewal. Submit your BVN or
                NIN below and complete a fresh liveness capture.
              </AlertBanner>
            )}

            {kyc.identityType === 'PASSPORT' && (
              <AlertBanner
                tone="info"
                title="Complete verification with BVN or NIN"
              >
                Active verification currently uses Nigerian BVN or NIN sandbox
                registry checks via {providerDisplayName}. Submit your 11-digit
                BVN or NIN below to proceed.
              </AlertBanner>
            )}

            {/* Collapsible KYC Sandbox Test Credentials Assistant (strictly server-gated) */}
            {serverSandboxActive && !providerConfigured && statusData && (
              <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/60 dark:bg-amber-950/35 p-4 text-xs text-amber-950 dark:text-amber-100 space-y-1">
                <p className="font-semibold">
                  KYC Sandbox Test Credentials unavailable
                </p>
                <p className="leading-relaxed">
                  Configure a valid server-side <span className="font-mono">BYTID_API_KEY</span> (<span className="font-mono">uvk_test_...</span>) and <span className="font-mono">PAYSPLIT_APP_MODE=sandbox</span> to unlock Bytid sandbox test credentials. PaySplit will not invent synthetic test numbers when the provider is unconfigured.
                </p>
              </div>
            )}

            {sandboxGuide && selectedFixture && (
              <section
                aria-label="KYC Sandbox Test Credentials"
                className="rounded-xl border border-[#CBE4FF] dark:border-[#1E3A5F] bg-[#F5FAFF] dark:bg-[#0B1729] overflow-hidden"
              >
                <button
                  type="button"
                  aria-expanded={sandboxPanelOpen}
                  onClick={() => setSandboxPanelOpen((prev) => !prev)}
                  className="w-full px-4 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-[#EDF6FF]/70 dark:hover:bg-[#102138] transition-colors cursor-pointer"
                >
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-[#0B6FB5] dark:text-[#55BCFB]">
                      Bytid Sandbox · Sandbox only
                    </p>
                    <h3 className="mt-0.5 font-display text-sm font-bold text-slate-900 dark:text-white">
                      KYC Sandbox Test Credentials
                    </h3>
                  </div>
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 shrink-0 whitespace-nowrap">
                    <span>{sandboxPanelOpen ? 'Hide' : 'Show'}</span>
                    {sandboxPanelOpen ? (
                      <ChevronUp className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-4 w-4" aria-hidden="true" />
                    )}
                  </span>
                </button>

                {sandboxPanelOpen && (
                  <div className="px-4 pb-4 pt-3 border-t border-[#DCEBFF] dark:border-[#1E3A5F] space-y-4 text-xs">
                    <p className="text-slate-700 dark:text-slate-200 leading-relaxed">
                      {sandboxGuide.disclaimer}
                    </p>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-[#DCEBFF]/80 dark:border-[#1E3A5F]/80">
                      <div>
                        <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                          Your PaySplit account name (unchanged)
                        </p>
                        <p className="mt-0.5 font-semibold text-slate-900 dark:text-white">
                          {sandboxGuide.accountProfileName}
                        </p>
                      </div>
                      <div>
                        <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                          Selected Bytid synthetic identity
                        </p>
                        <p className="mt-0.5 font-semibold text-[#0B6FB5] dark:text-[#55BCFB]">
                          {useSelectedFixture
                            ? selectedFixture.expectedDisplayName
                            : 'Disabled (matching against your PaySplit account name)'}
                        </p>
                      </div>
                    </div>

                    <div>
                      <Label htmlFor="sandbox-fixture-select">
                        Select Bytid test scenario &amp; synthetic identity
                      </Label>
                      <Select
                        id="sandbox-fixture-select"
                        value={selectedFixture.id}
                        onChange={(e) => {
                          const next =
                            sandboxGuide.fixtures.find(
                              (f) => f.id === e.target.value,
                            ) ?? null;
                          handleApplySandboxFixture(next);
                        }}
                        className="mt-1.5"
                      >
                        {sandboxGuide.fixtures.map((fixture) => (
                          <option key={fixture.id} value={fixture.id}>
                            {fixture.label} (ends in ...{fixture.suffix})
                          </option>
                        ))}
                      </Select>
                    </div>

                    <dl className="space-y-2.5 pt-2 border-t border-[#DCEBFF]/80 dark:border-[#1E3A5F]/80">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <dt className="text-slate-600 dark:text-slate-400">
                          Test {identityType} identifier
                        </dt>
                        <dd className="flex items-center gap-2">
                          <span className="font-mono text-sm font-bold tracking-wider tabular-nums text-slate-900 dark:text-white">
                            {selectedFixtureNumber}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              void handleCopyTestNumber(selectedFixtureNumber)
                            }
                          >
                            {copiedTestNumber ? (
                              <Check
                                className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400"
                                aria-hidden="true"
                              />
                            ) : (
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                            <span>{copiedTestNumber ? 'Copied' : 'Copy'}</span>
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            onClick={() =>
                              handleApplySandboxFixture(selectedFixture)
                            }
                          >
                            Use this {identityType}
                          </Button>
                        </dd>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <dt className="text-slate-600 dark:text-slate-400">
                          Document type
                        </dt>
                        <dd className="font-medium text-slate-900 dark:text-slate-100">
                          {identityType} (Nigeria Bytid Sandbox)
                        </dd>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <dt className="text-slate-600 dark:text-slate-400">
                          Synthetic record details
                        </dt>
                        <dd className="font-medium text-slate-900 dark:text-slate-100 text-right">
                          {selectedFixture.expectedFirstName}{' '}
                          {selectedFixture.expectedLastName}
                          {selectedFixture.dateOfBirth
                            ? ` · DOB ${selectedFixture.dateOfBirth}`
                            : ''}
                        </dd>
                      </div>

                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <dt className="text-slate-600 dark:text-slate-400 shrink-0">
                          Expected outcome
                        </dt>
                        <dd className="text-slate-700 dark:text-slate-200 text-right">
                          {selectedFixture.expectedIdentityOutcome}
                          {' · '}
                          {selectedFixture.expectedFaceMatchOutcome}
                        </dd>
                      </div>
                    </dl>

                    <div className="pt-2 border-t border-[#DCEBFF]/80 dark:border-[#1E3A5F]/80 space-y-1.5 text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
                      <p>
                        How to test: 1. Click <span className="font-semibold">Use this {identityType}</span> (or copy the 11-digit identifier). 2. Submit below so Bytid runs a real sandbox lookup. 3. Complete hosted active liveness or Bytid sandbox simulation, then run face matching.
                      </p>
                      <p>{sandboxGuide.numberGenerationNote}</p>
                      <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-slate-500 dark:text-slate-400">
                          {useSelectedFixture
                            ? `Submitting with server-resolved Bytid fixture: ${selectedFixture.expectedDisplayName}`
                            : `Manual mode: submitting against your PaySplit profile name (${profile.firstName} ${profile.lastName})`}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setUseSelectedFixture((prev) => !prev);
                          }}
                          className="font-semibold text-[#0B6FB5] hover:underline dark:text-[#55BCFB] cursor-pointer whitespace-nowrap shrink-0"
                        >
                          {useSelectedFixture
                            ? 'Test manually with my profile name instead'
                            : 'Re-enable synthetic test fixture'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </section>
            )}

            <div>
              <Label>Choose One Nigerian Identity Method</Label>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Select either BVN or NIN for {providerDisplayName} sandbox
                registry verification. You do not need to submit both.
              </p>

              <div
                className="mt-3 grid grid-cols-2 gap-1.5 rounded-xl bg-slate-100 dark:bg-[#152338] p-1"
                role="radiogroup"
                aria-label="Nigerian identity verification type"
              >
                {(
                  [
                    { id: 'BVN' as const, title: 'BVN' },
                    { id: 'NIN' as const, title: 'NIN' },
                  ]
                ).map((option) => {
                  const selected = identityType === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => {
                        setIdentityType(option.id);
                        if (
                          sandboxGuide &&
                          useSelectedFixture &&
                          selectedFixture &&
                          (identityNumber === selectedFixture.bvnTestNumber ||
                            identityNumber === selectedFixture.ninTestNumber)
                        ) {
                          setIdentityNumber(
                            option.id === 'NIN'
                              ? selectedFixture.ninTestNumber
                              : selectedFixture.bvnTestNumber,
                          );
                        } else {
                          setIdentityNumber('');
                        }
                        setIdentityFieldErrors({});
                        setProviderBanner(null);
                      }}
                      className={`rounded-lg px-3 py-2.5 text-xs font-semibold transition-colors cursor-pointer ${
                        selected
                          ? 'bg-white dark:bg-[#223654] text-slate-900 dark:text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {option.title}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <Label htmlFor="kyc-identity-number">
                {identityType === 'BVN'
                  ? 'Bank Verification Number (11 digits)'
                  : 'National Identification Number (11 digits)'}
              </Label>
              <Input
                id="kyc-identity-number"
                name="identityNumber"
                inputMode="numeric"
                autoComplete="off"
                maxLength={11}
                value={identityNumber}
                onChange={(e) =>
                  setIdentityNumber(
                    e.target.value.replace(/\D/g, '').slice(0, 11),
                  )
                }
                hasError={Boolean(identityFieldErrors['identityNumber'])}
                placeholder={
                  identityType === 'BVN'
                    ? 'Enter your 11-digit BVN'
                    : 'Enter your 11-digit NIN'
                }
                className="mt-1.5 font-mono tracking-wider tabular-nums"
                required
              />
              <FieldError messages={identityFieldErrors['identityNumber']} />
              {identityType === 'BVN' && (
                <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                  Need your BVN? Dial{' '}
                  <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                    *565*0#
                  </span>{' '}
                  from your registered Nigerian phone line.
                </p>
              )}
              <p className="mt-2 text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                <Lock className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500 shrink-0" aria-hidden="true" />
                <span>
                  Transmitted over TLS directly to {providerDisplayName} for
                  verification. PaySplit never stores your raw {identityType}{' '}
                  in the database.
                </span>
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-slate-100 dark:border-[#1E304A]">
              <Button
                type="button"
                variant="ghost"
                onClick={() => onNavigate('/dashboard')}
              >
                Save &amp; continue later
              </Button>
              <Button
                type="submit"
                disabled={!providerConfigured}
                isLoading={submittingIdentity}
                loadingLabel={`Verifying ${identityType}...`}
              >
                <span>{`Verify ${identityType}`}</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          </form>
        ) : (
          /* STEP 5: BIOMETRIC LIVENESS CAPTURE STAGE */
          <div className="space-y-6">
            <div className="rounded-lg border border-emerald-200/90 dark:border-emerald-800/70 bg-emerald-50/50 dark:bg-emerald-950/40 px-4 py-3 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 text-sm text-emerald-950 dark:text-emerald-100">
                <CheckCircle2
                  className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0"
                  aria-hidden="true"
                />
                <span>
                  <span className="font-semibold">
                    {kyc.identityType} verified
                  </span>{' '}
                  (
                  <span className="font-mono tabular-nums">
                    {kyc.identityMaskedValue}
                  </span>
                  ). Complete biometric liveness to unlock KYC approval.
                </span>
              </div>
            </div>

            {(kyc.livenessStatus === 'REJECTED' ||
              kyc.faceMatchStatus === 'REJECTED') &&
              kyc.rejectionReason && (
                <AlertBanner
                  tone="error"
                  title={
                    kyc.faceMatchStatus === 'REJECTED'
                      ? 'Previous face match was not approved'
                      : 'Previous liveness capture was not approved'
                  }
                >
                  <div className="space-y-3">
                    <p>{kyc.rejectionReason}</p>
                    <div className="flex flex-wrap items-center gap-2.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        isLoading={startingNewCheck}
                        loadingLabel="Resetting step..."
                        onClick={() =>
                          void handleStartNewIdentityCheck(
                            kyc.identityType === 'NIN' ? 'NIN' : 'BVN',
                          )
                        }
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Start a new BVN/NIN check</span>
                      </Button>
                    </div>
                  </div>
                </AlertBanner>
              )}

            {/* Zero-persistence re-confirmation input when returning after a page reload */}
            {needsIdentityReentryForFaceMatch && (
              <div className="rounded-lg border border-slate-200 dark:border-[#263B59] bg-slate-50/70 dark:bg-[#0B1424] p-4 space-y-2.5">
                <Label htmlFor="kyc-confirm-identity">
                  Confirm your 11-digit {kyc.identityType ?? 'BVN/NIN'} (
                  <span className="font-mono">{kyc.identityMaskedValue}</span>)
                </Label>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  Because PaySplit never stores your raw {kyc.identityType} in
                  the database, re-enter it here so {providerDisplayName} can
                  match your live biometric check against your official
                  government photo.
                </p>
                <div className="flex flex-wrap items-center gap-2.5">
                  <Input
                    id="kyc-confirm-identity"
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={11}
                    value={confirmIdentityNumber}
                    onChange={(e) => {
                      setConfirmIdentityNumber(
                        e.target.value.replace(/\D/g, '').slice(0, 11),
                      );
                      setConfirmIdentityError(null);
                    }}
                    hasError={Boolean(confirmIdentityError)}
                    placeholder={`Re-enter your 11-digit ${kyc.identityType ?? 'BVN/NIN'}`}
                    className="font-mono tracking-wider tabular-nums max-w-xs"
                  />
                  {sandboxGuide && selectedFixture && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        const match =
                          sandboxGuide.fixtures.find((f) => {
                            const candidate =
                              kyc.identityType === 'NIN'
                                ? f.ninTestNumber
                                : f.bvnTestNumber;
                            return (
                              kyc.identityMaskedValue &&
                              candidate.endsWith(
                                kyc.identityMaskedValue.slice(-4),
                              )
                            );
                          }) ?? selectedFixture;
                        const num =
                          kyc.identityType === 'NIN'
                            ? match.ninTestNumber
                            : match.bvnTestNumber;
                        setConfirmIdentityNumber(num);
                        setConfirmIdentityError(null);
                      }}
                    >
                      Fill sandbox {kyc.identityType ?? 'ID'}
                    </Button>
                  )}
                </div>
                {confirmIdentityError && (
                  <FieldError messages={[confirmIdentityError]} />
                )}
              </div>
            )}

            {isHostedActiveLiveness ? (
              /* HOSTED ACTIVE LIVENESS FLOW (BYTID) */
              <div className="space-y-5">
                <div className="space-y-2">
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    Hosted active liveness &amp; government-photo face match
                  </p>
                  <ul className="space-y-1.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    <li>
                      1. Launch a {providerDisplayName} active liveness session
                      below.
                    </li>
                    <li>
                      2.{' '}
                      {serverSandboxActive &&
                      statusData?.provider.supportsSandboxSimulation
                        ? `Choose either Option A (complete the camera check via the hosted ${providerDisplayName} URL and check status) or Option B (simulate a sandbox outcome via ${providerDisplayName}’s sandbox API).`
                        : `Complete the camera check via the hosted ${providerDisplayName} URL and return here to check status.`}
                    </li>
                    <li>
                      3. Once active liveness is approved, run face matching to
                      finish KYC.
                    </li>
                  </ul>
                </div>

                {kyc.livenessStatus === 'REVERIFICATION_REQUIRED' && (
                  <AlertBanner
                    tone="warning"
                    title="Previous liveness session expired"
                  >
                    {kyc.rejectionReason ??
                      'Your active liveness session expired before face matching completed. Launch a fresh session below.'}
                  </AlertBanner>
                )}

                <div className="rounded-xl border border-slate-200 dark:border-[#263B59] bg-slate-50/80 dark:bg-[#0B1424] p-5 space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold text-slate-900 dark:text-white">
                        {livenessApproved
                          ? 'Active liveness passed — ready for face match'
                          : hostedSession?.hostedUrl ||
                              kyc.livenessProviderReference
                            ? 'Active liveness session in progress'
                            : 'Ready to start active liveness'}
                      </p>
                      <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">
                        {livenessApproved
                          ? `Verified session (${hostedPoll?.sessionId ?? kyc.livenessProviderReference ?? 'active'}) is confirmed usable for face matching.`
                          : 'PaySplit never captures or stores raw selfie images during hosted active liveness.'}
                      </p>
                    </div>
                    <span
                      className={`text-xs font-semibold ${statusToneClass(kyc.livenessStatus)}`}
                    >
                      {formatVerificationStatus(kyc.livenessStatus)}
                    </span>
                  </div>

                  {/* Option A: Bytid Hosted Camera URL */}
                  <div className="pt-4 border-t border-slate-200 dark:border-[#22344D] space-y-3">
                    <p className="text-xs font-semibold text-slate-900 dark:text-white">
                      Option A. Complete hosted liveness via {providerDisplayName} URL
                    </p>

                    {hostedSession?.hostedUrl &&
                      hostedSession.hostedUrl.startsWith('https://') &&
                      !livenessApproved && (
                        <div className="rounded-lg border border-blue-200 dark:border-sky-800/70 bg-blue-50/60 dark:bg-sky-950/45 p-4 flex flex-wrap items-center justify-between gap-3">
                          <div className="text-xs text-blue-950 dark:text-sky-100 space-y-0.5">
                            <p className="font-semibold">
                              Continue on {providerDisplayName}’s secure camera
                              page
                            </p>
                            <p className="text-blue-900/80 dark:text-sky-200/80">
                              Session ID:{' '}
                              <span className="font-mono">
                                {hostedSession.sessionId ??
                                  hostedSession.providerReference}
                              </span>
                            </p>
                          </div>
                          <a
                            href={hostedSession.hostedUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0"
                          >
                            <span>Open Active Liveness Check</span>
                            <ExternalLink
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                          </a>
                        </div>
                      )}

                    <div className="flex flex-wrap items-center gap-2.5">
                      {!livenessApproved && (
                        <Button
                          type="button"
                          variant={
                            hostedSession?.hostedUrl ||
                            kyc.livenessProviderReference
                              ? 'outline'
                              : 'primary'
                          }
                          disabled={!providerConfigured}
                          isLoading={startingHostedLiveness}
                          loadingLabel="Creating session..."
                          onClick={() => void handleStartHostedLiveness()}
                        >
                          <Camera className="h-4 w-4" aria-hidden="true" />
                          <span>
                            {kyc.livenessProviderReference
                              ? 'Start new liveness session'
                              : 'Launch active liveness'}
                          </span>
                        </Button>
                      )}

                      {(kyc.livenessProviderReference ||
                        hostedSession?.sessionId) &&
                        !livenessApproved && (
                          <Button
                            type="button"
                            disabled={!providerConfigured}
                            isLoading={pollingHostedLiveness}
                            loadingLabel="Checking status..."
                            onClick={() => void pollHostedLivenessOnce()}
                          >
                            <RefreshCw
                              className="h-4 w-4"
                              aria-hidden="true"
                            />
                            <span>Check liveness status</span>
                          </Button>
                        )}
                    </div>
                  </div>

                  {/* Option B: Bytid Sandbox Simulation Controls (strictly server-gated) */}
                  {serverSandboxActive &&
                    statusData?.provider.supportsSandboxSimulation &&
                    !livenessApproved && (
                      <div className="pt-4 border-t border-slate-200 dark:border-[#22344D] space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs font-semibold text-slate-900 dark:text-white">
                            Option B. Simulate outcome via {providerDisplayName} sandbox API
                          </p>
                          <span className="text-[11px] font-medium text-[#0B6FB5] dark:text-[#55BCFB]">
                            Sandbox only
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                          Calls {providerDisplayName}’s genuine sandbox simulation endpoint and updates PaySplit only after validating {providerDisplayName}’s response.
                        </p>
                        {!(
                          kyc.livenessProviderReference ||
                          hostedSession?.sessionId
                        ) && (
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            Launch an active liveness session in Option A first to create a {providerDisplayName} session ID before simulating.
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={
                              !providerConfigured ||
                              !(
                                kyc.livenessProviderReference ||
                                hostedSession?.sessionId
                              ) ||
                              simulatingOutcome !== null
                            }
                            isLoading={simulatingOutcome === 'passed'}
                            loadingLabel="Simulating..."
                            onClick={() =>
                              void handleSimulateHostedLiveness('passed')
                            }
                          >
                            Simulate Passed
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={
                              !providerConfigured ||
                              !(
                                kyc.livenessProviderReference ||
                                hostedSession?.sessionId
                              ) ||
                              simulatingOutcome !== null
                            }
                            isLoading={simulatingOutcome === 'failed'}
                            loadingLabel="Simulating..."
                            onClick={() =>
                              void handleSimulateHostedLiveness('failed')
                            }
                          >
                            Simulate Failed
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={
                              !providerConfigured ||
                              !(
                                kyc.livenessProviderReference ||
                                hostedSession?.sessionId
                              ) ||
                              simulatingOutcome !== null
                            }
                            isLoading={simulatingOutcome === 'expired'}
                            loadingLabel="Simulating..."
                            onClick={() =>
                              void handleSimulateHostedLiveness('expired')
                            }
                          >
                            Simulate Expired
                          </Button>
                        </div>
                      </div>
                    )}

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-slate-200 dark:border-[#22344D]">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => onNavigate('/dashboard')}
                      >
                        Finish later
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        isLoading={startingNewCheck}
                        loadingLabel="Resetting..."
                        onClick={() =>
                          void handleStartNewIdentityCheck(
                            kyc.identityType === 'NIN' ? 'NIN' : 'BVN',
                          )
                        }
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Start a new BVN/NIN check</span>
                      </Button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      {livenessApproved && !faceMatchApproved && (
                        <>
                          <Button
                            type="button"
                            variant="outline"
                            disabled={submittingLiveness || !providerConfigured}
                            onClick={() => void handleStartHostedLiveness()}
                          >
                            <RotateCcw
                              className="h-4 w-4"
                              aria-hidden="true"
                            />
                            <span>Restart liveness</span>
                          </Button>
                          <Button
                            type="button"
                            disabled={!providerConfigured}
                            isLoading={submittingLiveness}
                            loadingLabel="Matching ID photo..."
                            onClick={() => void handleSubmitHostedFaceMatch()}
                          >
                            <span>Complete face match verification</span>
                            <ArrowRight
                              className="h-4 w-4"
                              aria-hidden="true"
                            />
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              /* PASSIVE CAMERA SELFIE FLOW (DOJAH) */
              <>
                {/* Liveness instructions */}
                <div className="space-y-2">
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    Live selfie capture guidelines (anti-spoof liveness &amp;
                    photo match)
                  </p>
                  <ul className="space-y-1.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    {livenessInstructions.map((item, idx) => (
                      <li key={idx}>
                        {idx + 1}. {item}
                      </li>
                    ))}
                  </ul>
                </div>

                {cameraError && (
                  <AlertBanner tone="warning" title="Camera access issue">
                    {cameraError}
                  </AlertBanner>
                )}

                {/* Camera viewport / Oval Guide */}
                <div className="flex flex-col items-center justify-center rounded-xl border border-slate-200 dark:border-[#263B59] bg-slate-950 p-6 min-h-[300px] relative overflow-hidden">
                  {cameraState === 'active' ? (
                    <div className="relative w-full max-w-sm aspect-square rounded-xl overflow-hidden bg-black flex items-center justify-center">
                      <video
                        ref={videoRef}
                        playsInline
                        muted
                        className="h-full w-full object-cover scale-x-[-1]"
                      />
                      {/* Figma P15 Green Oval Face Alignment Guide */}
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 flex items-center justify-center"
                      >
                        <div className="h-60 w-44 rounded-full border-4 border-emerald-500 shadow-[0_0_0_9999px_rgba(3,9,20,0.58)]" />
                      </div>
                      <p className="absolute bottom-3 left-0 right-0 text-center text-xs font-medium text-white">
                        Position your face inside the oval
                      </p>
                    </div>
                  ) : cameraState === 'captured' && capturedPreview ? (
                    <div className="relative w-full max-w-sm aspect-square rounded-xl overflow-hidden bg-black">
                      <img
                        src={capturedPreview}
                        alt="Captured selfie preview for biometric liveness"
                        className="h-full w-full object-cover scale-x-[-1]"
                      />
                      <p className="absolute bottom-3 left-0 right-0 text-center text-xs font-medium text-white bg-black/60 py-1.5">
                        Review clarity before submitting to{' '}
                        {providerDisplayName}
                      </p>
                    </div>
                  ) : (
                    <div className="text-center space-y-3 max-w-xs py-6">
                      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-slate-800 text-slate-200">
                        {cameraState === 'denied' ||
                        cameraState === 'unsupported' ? (
                          <VideoOff
                            className="h-6 w-6 text-amber-400"
                            aria-hidden="true"
                          />
                        ) : (
                          <Camera className="h-6 w-6" aria-hidden="true" />
                        )}
                      </div>
                      <p className="text-sm font-semibold text-white">
                        {cameraState === 'denied'
                          ? 'Camera permission needed'
                          : cameraState === 'unsupported'
                            ? 'Camera unavailable on this device'
                            : 'Ready for live selfie capture'}
                      </p>
                      <p className="text-xs text-slate-400 leading-relaxed">
                        Your live frame is sent directly to{' '}
                        {providerDisplayName} for anti-spoofing liveness
                        validation and is never stored on PaySplit servers.
                      </p>
                    </div>
                  )}
                  <canvas ref={canvasRef} className="hidden" />
                </div>

                {/* Liveness Controls */}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-slate-200 dark:border-[#22344D]">
                  {cameraState === 'active' ? (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={handleCancelCamera}
                      >
                        Cancel camera
                      </Button>
                      <Button type="button" onClick={handleCaptureFrame}>
                        <Camera className="h-4 w-4" aria-hidden="true" />
                        <span>Capture live selfie</span>
                      </Button>
                    </>
                  ) : cameraState === 'captured' ? (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void handleStartCamera()}
                        disabled={submittingLiveness}
                      >
                        <RotateCcw className="h-4 w-4" aria-hidden="true" />
                        <span>Retake photo</span>
                      </Button>
                      <Button
                        type="button"
                        onClick={() => void handleSubmitLiveness()}
                        isLoading={submittingLiveness}
                        loadingLabel="Verifying liveness..."
                      >
                        <span>Submit for liveness check</span>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => onNavigate('/dashboard')}
                      >
                        Finish later
                      </Button>
                      <Button
                        type="button"
                        disabled={!providerConfigured}
                        isLoading={cameraState === 'starting'}
                        loadingLabel="Starting camera..."
                        onClick={() => void handleStartCamera()}
                      >
                        <Camera className="h-4 w-4" aria-hidden="true" />
                        <span>
                          {cameraState === 'denied'
                            ? 'Retry camera access'
                            : 'Start live camera check'}
                        </span>
                      </Button>
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Verification Checkpoints Rail */}
      <div
        className={
          embedded
            ? 'grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-100 dark:border-[#1E304A]'
            : 'space-y-6'
        }
      >
        <Surface className="p-5 space-y-3.5">
          <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
            Verification Checkpoints
          </h3>
          <dl className="space-y-3 text-xs">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-[#1E304A]">
              <dt className="text-slate-500 dark:text-slate-400">Overall KYC</dt>
              <dd
                className={`font-semibold ${statusToneClass(kyc.overallStatus)}`}
              >
                {formatVerificationStatus(kyc.overallStatus)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-[#1E304A]">
              <dt className="text-slate-500 dark:text-slate-400">
                Identity ({kyc.identityType ?? 'BVN / NIN'})
              </dt>
              <dd
                className={`font-semibold ${statusToneClass(kyc.identityStatus)}`}
              >
                {formatVerificationStatus(kyc.identityStatus)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-[#1E304A]">
              <dt className="text-slate-500 dark:text-slate-400">
                Biometric Liveness
              </dt>
              <dd
                className={`font-semibold ${statusToneClass(kyc.livenessStatus)}`}
              >
                {formatVerificationStatus(kyc.livenessStatus)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-[#1E304A]">
              <dt className="text-slate-500 dark:text-slate-400">
                ID Photo Face Match
              </dt>
              <dd
                className={`font-semibold ${statusToneClass(kyc.faceMatchStatus)}`}
              >
                {formatVerificationStatus(kyc.faceMatchStatus)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-[#1E304A]">
              <dt className="text-slate-500 dark:text-slate-400">
                Masked Reference
              </dt>
              <dd className="font-mono text-slate-800 dark:text-slate-200 tabular-nums">
                {kyc.identityMaskedValue ?? 'Not submitted'}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-slate-500 dark:text-slate-400">
                Financial Execution
              </dt>
              <dd className="font-semibold text-slate-800 dark:text-slate-100">
                {financialEligibility.isEligible ? 'Eligible' : 'Locked'}
              </dd>
            </div>
          </dl>
        </Surface>

        <Surface className="p-6 space-y-3">
          <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
            Privacy &amp; Eligibility Safeguards
          </h3>
          <div className="space-y-2.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            <p>
              Identity validation (BVN or NIN),{' '}
              {isHostedActiveLiveness
                ? 'hosted active liveness'
                : 'anti-spoof liveness'}
              , and government-photo face matching must all pass before overall
              KYC becomes Approved.
            </p>
            <p>
              PaySplit never stores raw BVN, raw NIN, or raw biometric images in
              our database—only masked identifiers and provider trace
              references.
            </p>
            {identityApproved && (!livenessApproved || !faceMatchApproved) && (
              <p className="text-amber-800 dark:text-amber-200 font-medium flex items-start gap-1.5 pt-2 border-t border-slate-100 dark:border-[#1E304A]">
                <AlertTriangle
                  className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400"
                  aria-hidden="true"
                />
                <span>
                  Identity passed, but financial permissions remain locked until
                  both biometric liveness and ID photo face matching are
                  approved.
                </span>
              </p>
            )}
          </div>
        </Surface>
      </div>
    </div>
  );
}
