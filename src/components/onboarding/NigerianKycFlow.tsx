import * as React from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  CheckCircle2,
  Clock,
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
  BytidDocumentSandboxOutcome,
  KycLivenessSessionDTO,
  KycLivenessSessionPollDTO,
  KycPassportMode,
  KycStatusResponseDTO,
  NigerianIdentityType,
  VerificationStatus,
} from '../../shared/types/domain.ts';
import {
  AlertBanner,
  Button,
  FieldError,
  Input,
  Label,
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

const SANDBOX_DOCUMENT_OUTCOMES: Array<{
  value: BytidDocumentSandboxOutcome;
  label: string;
}> = [
  { value: 'verified', label: 'verified (document checks pass)' },
  { value: 'unreadable', label: 'unreadable (blurry/unreadable image)' },
  { value: 'expired', label: 'expired (expired passport)' },
  { value: 'tampered', label: 'tampered (suspected alteration)' },
  { value: 'not_in_registry', label: 'not_in_registry' },
  { value: 'other_person', label: 'other_person (holder mismatch)' },
  { value: 'face_mismatch', label: 'face_mismatch (photo mismatch)' },
];

// Minimal valid PNG payload used strictly in sandbox mode when testing Bytid sandbox_outcome
const SANDBOX_PLACEHOLDER_DOC_BASE64 =
  'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVQI12P4//8/AwAI/AL+X2z4AAAAAElFTkSuQmCC'.padEnd(
    140,
    'A',
  );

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

  // Step 1 & 2: Identity form state (BVN, NIN, Nigerian Passport, or Intl Passport Document Inspection)
  const [identityType, setIdentityType] = React.useState<NigerianIdentityType>(
    authContext?.kyc.identityType ?? 'BVN',
  );
  const [passportMode, setPassportMode] = React.useState<KycPassportMode>(
    authContext?.kyc.providerReference?.startsWith('doc:')
      ? 'document_inspection'
      : 'nigerian_registry',
  );
  const [identityNumber, setIdentityNumber] = React.useState('');
  const [documentImageBase64, setDocumentImageBase64] = React.useState('');
  const [documentFileName, setDocumentFileName] = React.useState<string | null>(
    null,
  );
  const [sandboxOutcome, setSandboxOutcome] = React.useState<
    BytidDocumentSandboxOutcome | ''
  >('');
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
  const ephemeralDocumentRef = React.useRef<string>('');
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
      ephemeralDocumentRef.current = '';
      stopCameraTracks();
    };
  }, [stopCameraTracks]);

  const loadKycStatus = React.useCallback(async () => {
    setLoadingStatus(true);
    try {
      const response = await kycApi.getStatus();
      setStatusData(response.data);
      if (response.data.kyc.identityType) {
        setIdentityType(response.data.kyc.identityType);
        if (response.data.kyc.identityType === 'PASSPORT') {
          setPassportMode(
            response.data.kyc.providerReference?.startsWith('doc:')
              ? 'document_inspection'
              : 'nigerian_registry',
          );
        }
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
  const supportsPassportDocumentSandbox = Boolean(
    statusData?.provider.supportsPassportDocumentSandbox,
  );

  // Auto-select international document inspection for non-NG profiles when Bytid sandbox supports it
  React.useEffect(() => {
    if (
      !authContext ||
      loadingStatus ||
      !canonicalCountry ||
      isNigeriaProfile ||
      !supportsPassportDocumentSandbox ||
      authContext.kyc.identityStatus === 'APPROVED'
    ) {
      return;
    }
    if (!(identityType === 'PASSPORT' && passportMode === 'document_inspection')) {
      setIdentityType('PASSPORT');
      setPassportMode('document_inspection');
    }
  }, [
    authContext,
    canonicalCountry,
    identityType,
    isNigeriaProfile,
    loadingStatus,
    passportMode,
    supportsPassportDocumentSandbox,
  ]);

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
  const isHostedActiveLiveness =
    statusData?.provider.livenessMode === 'hosted_active_liveness';
  const supportsSandboxSimulation = Boolean(
    statusData?.provider.supportsSandboxSimulation,
  );
  const supportsPassportRegistry = Boolean(
    statusData?.provider.supportsPassportRegistry,
  );
  const isDocumentInspectionStep1 =
    identityType === 'PASSPORT' && passportMode === 'document_inspection';
  const isDocumentInspectionKyc =
    kyc.identityType === 'PASSPORT' &&
    Boolean(kyc.providerReference?.startsWith('doc:'));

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

  // Non-Nigeria region guard when international passport sandbox document inspection is unavailable
  if (!isNigeriaProfile && !supportsPassportDocumentSandbox) {
    return (
      <Surface className="p-6 sm:p-8 space-y-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-300">
            <ShieldAlert className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              Nigerian Registry KYC Active · International KYC Restricted
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              Your profile operating country is currently set to{' '}
              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                {canonicalCountry}
              </span>
              . Nigerian BVN, NIN, and Nigerian International Passport registry
              verification require Nigeria (NG).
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

  const handlePassportFileSelect = (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!/^image\/(jpeg|png|webp)$/i.test(file.type)) {
      setIdentityFieldErrors({
        documentImageBase64: ['Select a JPEG, PNG, or WebP passport photo.'],
      });
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      setIdentityFieldErrors({
        documentImageBase64: ['Passport image must be 8 MB or smaller.'],
      });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setDocumentImageBase64(reader.result);
        setDocumentFileName(file.name);
        setIdentityFieldErrors((prev) => {
          const next = { ...prev };
          delete next['documentImageBase64'];
          return next;
        });
        setConfirmIdentityError(null);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSubmitIdentity = async (e: React.FormEvent) => {
    e.preventDefault();
    setProviderBanner(null);
    setIdentityFieldErrors({});

    const rawPayload = isDocumentInspectionStep1
      ? {
          identityType: 'PASSPORT' as const,
          passportMode: 'document_inspection' as const,
          documentImageBase64,
          ...(identityNumber.trim() ? { identityNumber: identityNumber.trim() } : {}),
          ...(supportsSandboxSimulation && sandboxOutcome
            ? { sandboxOutcome }
            : {}),
        }
      : {
          identityType,
          ...(identityType === 'PASSPORT'
            ? { passportMode: 'nigerian_registry' as const }
            : {}),
          identityNumber,
        };

    const parsed = submitNigerianIdentitySchema.safeParse(rawPayload);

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
        if (isDocumentInspectionStep1) {
          ephemeralDocumentRef.current = documentImageBase64;
          ephemeralIdentityRef.current = '';
        } else {
          ephemeralIdentityRef.current = parsed.data.identityNumber ?? '';
          ephemeralDocumentRef.current = '';
        }
      } else {
        ephemeralIdentityRef.current = '';
        ephemeralDocumentRef.current = '';
      }
      setDocumentImageBase64('');
      setDocumentFileName(null);
      setAuthContext(response.data);
      await loadKycStatus();

      const nextIdentityStatus = response.data.kyc.identityStatus;
      if (nextIdentityStatus === 'APPROVED') {
        setProviderBanner({
          tone: 'success',
          title: isDocumentInspectionStep1
            ? 'Passport document inspection passed (not registry-verified)'
            : `${parsed.data.identityType === 'PASSPORT' ? 'Nigerian Passport' : parsed.data.identityType} validated`,
          message: isDocumentInspectionStep1
            ? 'Visual document inspection passed. Complete hosted active liveness below to match your face to the passport photo (note: document inspection routes to compliance review and does not perform global registry lookup).'
            : isHostedActiveLiveness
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
          title: `${parsed.data.identityType === 'PASSPORT' ? 'Passport' : parsed.data.identityType} could not be verified`,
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

    let payload: {
      identityNumber?: string;
      documentImageBase64?: string;
      sandboxOutcome?: BytidDocumentSandboxOutcome;
      livenessSessionId?: string;
    };

    if (isDocumentInspectionKyc) {
      const candidateDoc = (
        ephemeralDocumentRef.current || documentImageBase64
      ).trim();
      if (!candidateDoc) {
        setConfirmIdentityError(
          'Re-upload your passport biodata page image (or select the sandbox sample image) to match against your active liveness session.',
        );
        return;
      }
      payload = {
        documentImageBase64: candidateDoc,
        ...(supportsSandboxSimulation && sandboxOutcome
          ? { sandboxOutcome }
          : {}),
        livenessSessionId: sessionIdToSubmit,
      };
    } else if (kyc.identityType === 'PASSPORT') {
      const candidatePassport = (
        ephemeralIdentityRef.current || confirmIdentityNumber
      )
        .replace(/[^a-zA-Z0-9]/g, '')
        .toUpperCase()
        .trim();
      if (!/^[A-Z]\d{8}$/.test(candidatePassport)) {
        setConfirmIdentityError(
          `Re-enter your Nigerian passport number (${kyc.identityMaskedValue ?? 'A****'}) — 1 letter + 8 digits — so ${providerDisplayName} can match your active liveness session against your official passport photo.`,
        );
        return;
      }
      payload = {
        identityNumber: candidatePassport,
        livenessSessionId: sessionIdToSubmit,
      };
    } else {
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
      payload = {
        identityNumber: candidateNumber,
        livenessSessionId: sessionIdToSubmit,
      };
    }

    setSubmittingLiveness(true);
    try {
      const response = await kycApi.submitLiveness(payload);

      setConfirmIdentityNumber('');
      setDocumentImageBase64('');
      setDocumentFileName(null);
      if (
        response.data.kyc.overallStatus === 'APPROVED' ||
        response.data.kyc.overallStatus === 'PENDING_REVIEW'
      ) {
        ephemeralIdentityRef.current = '';
        ephemeralDocumentRef.current = '';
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
          title:
            response.data.kyc.failureCode ===
            'DOCUMENT_INSPECTION_ONLY_NOT_REGISTRY_VERIFIED'
              ? 'Passport document & liveness checks submitted for compliance review'
              : 'Face match submitted for review',
          message:
            response.data.kyc.failureCode ===
            'DOCUMENT_INSPECTION_ONLY_NOT_REGISTRY_VERIFIED'
              ? 'International passport document inspection does not perform global government registry lookup. Your submission is in compliance review and NGN salary account provisioning remains locked.'
              : 'Your active liveness session was matched and flagged for secondary review.',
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
  const needsIdentityReentryForFaceMatch = isDocumentInspectionKyc
    ? identityApproved && !ephemeralDocumentRef.current
    : identityApproved && !ephemeralIdentityRef.current;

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
                      : 'Select Verification Region & Identity'}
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

        {/* Provider unconfigured / unavailable warning */}
        {!loadingStatus && !providerConfigured && (
          <AlertBanner
            tone="warning"
            title={`${providerDisplayName} credentials not configured on server`}
          >
            <p>
              {providerNameRaw === 'bytid' ? (
                <>
                  Server-side Bytid credentials (<code>BYTID_API_KEY</code>) are
                  not configured in this environment yet.
                </>
              ) : providerNameRaw === 'dojah' ? (
                <>
                  Server-side Dojah credentials (<code>DOJAH_APP_ID</code> and{' '}
                  <code>DOJAH_PRIVATE_KEY</code>) are not configured in this
                  environment yet.
                </>
              ) : (
                <>
                  An unsupported KYC provider (<code>{providerNameRaw}</code>)
                  is configured via <code>KYC_PROVIDER</code>.
                </>
              )}{' '}
              PaySplit will not simulate or auto-approve KYC verification
              without a verified provider response.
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
                {kyc.rejectionReason} You may double-check your identifier or
                switch between BVN and NIN to retry.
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

            {/* Region Selection Cards: Nigeria Registry vs International Passport Document Sandbox */}
            <div>
              <Label>Verification Region</Label>
              <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  disabled={!isNigeriaProfile}
                  onClick={() => {
                    if (!isNigeriaProfile) return;
                    setPassportMode('nigerian_registry');
                    if (identityType === 'PASSPORT') {
                      setIdentityType('BVN');
                    }
                    setIdentityNumber('');
                    setDocumentImageBase64('');
                    setDocumentFileName(null);
                    setSandboxOutcome('');
                    setIdentityFieldErrors({});
                    setProviderBanner(null);
                  }}
                  className={`text-left rounded-xl border p-3.5 transition-colors ${
                    !isDocumentInspectionStep1 && isNigeriaProfile
                      ? 'border-[#2DA9F8] bg-[#EDF6FF]/70 dark:bg-[#132944] ring-1 ring-[#2DA9F8] cursor-pointer'
                      : isNigeriaProfile
                        ? 'border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] hover:border-slate-300 dark:hover:border-slate-600 cursor-pointer'
                        : 'border-slate-200 dark:border-[#263B59] bg-slate-50/80 dark:bg-[#0B1424] opacity-65 cursor-not-allowed'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-900 dark:text-white">
                      Nigeria Registry (BVN · NIN
                      {supportsPassportRegistry ? ' · NG Passport' : ''})
                    </span>
                    {!isDocumentInspectionStep1 && isNigeriaProfile && (
                      <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[#2DA9F8]">
                        <span className="h-1.5 w-1.5 rounded-full bg-white" />
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
                    {isNigeriaProfile
                      ? `Official Nigerian registry verification via ${providerDisplayName}.`
                      : `Requires Nigeria (NG) operating country (currently ${canonicalCountry}).`}
                  </p>
                </button>

                <button
                  type="button"
                  disabled={!supportsPassportDocumentSandbox}
                  onClick={() => {
                    if (!supportsPassportDocumentSandbox) return;
                    setIdentityType('PASSPORT');
                    setPassportMode('document_inspection');
                    setIdentityNumber('');
                    setIdentityFieldErrors({});
                    setProviderBanner(null);
                  }}
                  className={`text-left rounded-xl border p-3.5 transition-colors ${
                    isDocumentInspectionStep1
                      ? 'border-[#2DA9F8] bg-[#EDF6FF]/70 dark:bg-[#132944] ring-1 ring-[#2DA9F8] cursor-pointer'
                      : supportsPassportDocumentSandbox
                        ? 'border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] hover:border-slate-300 dark:hover:border-slate-600 cursor-pointer'
                        : 'border-slate-200 dark:border-[#263B59] bg-slate-50/80 dark:bg-[#0B1424] opacity-65 select-none cursor-not-allowed'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-900 dark:text-white">
                      International Passport (Sandbox Doc Check)
                    </span>
                    {isDocumentInspectionStep1 ? (
                      <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[#2DA9F8]">
                        <span className="h-1.5 w-1.5 rounded-full bg-white" />
                      </span>
                    ) : (
                      <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                        {supportsPassportDocumentSandbox
                          ? 'Sandbox only'
                          : 'Coming soon'}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    {supportsPassportDocumentSandbox
                      ? 'Document inspection only (no global registry lookup). Routes to review.'
                      : 'International document inspection is not enabled in this environment.'}
                  </p>
                </button>
              </div>
              {!isNigeriaProfile && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/40 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200">
                  <span>
                    Profile country is <span className="font-mono font-semibold">{canonicalCountry}</span>.
                    Need Nigerian BVN, NIN, or Nigerian Passport verification?
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      onEditProfileBasics
                        ? onEditProfileBasics()
                        : onNavigate('/settings')
                    }
                    className="font-semibold underline hover:no-underline cursor-pointer"
                  >
                    Switch country to Nigeria (NG)
                  </button>
                </div>
              )}
            </div>

            {!isDocumentInspectionStep1 ? (
              <>
                <div>
                  <Label>Choose One Nigerian Identity Method</Label>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Select one Nigerian identity method (BVN, NIN
                    {supportsPassportRegistry
                      ? ', or Nigerian International Passport'
                      : ''}
                    ). You do not need to submit more than one.
                  </p>

                  <div
                    className={`mt-3 grid gap-1.5 rounded-xl bg-slate-100 dark:bg-[#152338] p-1 ${
                      supportsPassportRegistry ? 'grid-cols-3' : 'grid-cols-2'
                    }`}
                    role="radiogroup"
                    aria-label="Nigerian identity verification type"
                  >
                    {(
                      [
                        { id: 'BVN' as const, title: 'BVN' },
                        { id: 'NIN' as const, title: 'NIN' },
                        ...(supportsPassportRegistry
                          ? [
                              {
                                id: 'PASSPORT' as const,
                                title: 'NG Passport',
                              },
                            ]
                          : []),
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
                            setPassportMode('nigerian_registry');
                            setIdentityNumber('');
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
                      : identityType === 'NIN'
                        ? 'National Identification Number (11 digits)'
                        : 'Nigerian International Passport Number (1 letter + 8 digits)'}
                  </Label>
                  <Input
                    id="kyc-identity-number"
                    name="identityNumber"
                    inputMode={identityType === 'PASSPORT' ? 'text' : 'numeric'}
                    autoComplete="off"
                    maxLength={identityType === 'PASSPORT' ? 9 : 11}
                    value={identityNumber}
                    onChange={(e) =>
                      setIdentityNumber(
                        identityType === 'PASSPORT'
                          ? e.target.value
                              .replace(/[^a-zA-Z0-9]/g, '')
                              .toUpperCase()
                              .slice(0, 9)
                          : e.target.value.replace(/\D/g, '').slice(0, 11),
                      )
                    }
                    hasError={Boolean(identityFieldErrors['identityNumber'])}
                    placeholder={
                      identityType === 'BVN'
                        ? 'Enter your 11-digit BVN'
                        : identityType === 'NIN'
                          ? 'Enter your 11-digit NIN'
                          : 'e.g. A12345678'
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
                  {identityType === 'PASSPORT' && (
                    <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-300">
                      Covers <strong>Nigerian international passports only</strong>{' '}
                      via the NIS registry (matched against your profile surname:{' '}
                      <span className="font-semibold">{profile.lastName}</span>).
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
              </>
            ) : (
              /* International Passport Document Inspection (Bytid Sandbox) */
              <div className="space-y-4">
                <AlertBanner
                  tone="info"
                  title="Document Inspection Only — No Global Passport Registry Lookup"
                >
                  This sandbox workflow uses Bytid <code>/v1/documents/verify</code>{' '}
                  with <code>verify_with_registry: false</code>. It inspects the
                  uploaded passport biodata page and matches your active liveness
                  session, but does <strong>not</strong> verify against foreign
                  government registries and routes completed checks to compliance
                  review (NGN salary account remains locked).
                </AlertBanner>

                <div>
                  <Label htmlFor="kyc-passport-document">
                    Passport Biodata Page Photo (JPEG, PNG, or WebP)
                  </Label>
                  <div className="mt-1.5 flex flex-wrap items-center gap-3">
                    <input
                      id="kyc-passport-document"
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={handlePassportFileSelect}
                      className="block w-full max-w-sm text-xs text-slate-600 dark:text-slate-300 file:mr-3 file:rounded-lg file:border file:border-slate-300 dark:file:border-[#263B59] file:bg-white dark:file:bg-[#152338] file:px-3 file:py-2 file:text-xs file:font-semibold file:text-slate-700 dark:file:text-slate-200 hover:file:bg-slate-50 cursor-pointer"
                    />
                    {supportsSandboxSimulation && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setDocumentImageBase64(SANDBOX_PLACEHOLDER_DOC_BASE64);
                          setDocumentFileName('sandbox-passport-sample.png');
                          setIdentityFieldErrors({});
                        }}
                      >
                        Use sandbox sample image
                      </Button>
                    )}
                  </div>
                  {documentFileName && (
                    <p className="mt-1.5 text-xs text-emerald-700 dark:text-emerald-300 font-medium">
                      Ready to transmit (held in memory only): {documentFileName}
                    </p>
                  )}
                  <FieldError
                    messages={identityFieldErrors['documentImageBase64']}
                  />
                </div>

                {supportsSandboxSimulation && (
                  <div>
                    <Label htmlFor="kyc-sandbox-outcome">
                      Sandbox Test Outcome (Optional — Sandbox Only)
                    </Label>
                    <select
                      id="kyc-sandbox-outcome"
                      value={sandboxOutcome}
                      onChange={(e) =>
                        setSandboxOutcome(
                          e.target.value as BytidDocumentSandboxOutcome | '',
                        )
                      }
                      className="mt-1.5 w-full rounded-xl border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0B1424] px-3.5 py-2.5 text-sm text-slate-900 dark:text-white focus:border-[#2DA9F8] focus:outline-hidden"
                    >
                      <option value="">Default Bytid sandbox behavior</option>
                      {SANDBOX_DOCUMENT_OUTCOMES.map((item) => (
                        <option key={item.value} value={item.value}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                    <FieldError
                      messages={identityFieldErrors['sandboxOutcome']}
                    />
                  </div>
                )}
              </div>
            )}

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
                loadingLabel={
                  isDocumentInspectionStep1
                    ? 'Inspecting passport...'
                    : `Verifying ${identityType}...`
                }
              >
                <span>
                  {isDocumentInspectionStep1
                    ? 'Inspect Passport Document'
                    : identityType === 'PASSPORT'
                      ? 'Verify Nigerian Passport'
                      : `Verify ${identityType}`}
                </span>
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
                  {kyc.rejectionReason}
                </AlertBanner>
              )}

            {/* Zero-persistence re-confirmation input when returning after a page reload */}
            {needsIdentityReentryForFaceMatch && (
              <div className="rounded-lg border border-slate-200 dark:border-[#263B59] bg-slate-50/70 dark:bg-[#0B1424] p-4 space-y-2.5">
                {isDocumentInspectionKyc ? (
                  <>
                    <Label htmlFor="kyc-confirm-passport-doc">
                      Re-select your passport biodata page photo
                    </Label>
                    <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                      Because PaySplit never stores raw passport photos on our
                      servers, re-select your passport biodata page image so{' '}
                      {providerDisplayName} can match it against your active
                      liveness session.
                    </p>
                    <div className="flex flex-wrap items-center gap-2.5">
                      <input
                        id="kyc-confirm-passport-doc"
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        onChange={handlePassportFileSelect}
                        className="block w-full max-w-xs text-xs text-slate-600 dark:text-slate-300 file:mr-3 file:rounded-lg file:border file:border-slate-300 dark:file:border-[#263B59] file:bg-white dark:file:bg-[#152338] file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-slate-700 dark:file:text-slate-200 cursor-pointer"
                      />
                      {supportsSandboxSimulation && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setDocumentImageBase64(
                              SANDBOX_PLACEHOLDER_DOC_BASE64,
                            );
                            setDocumentFileName('sandbox-passport-sample.png');
                            setConfirmIdentityError(null);
                          }}
                        >
                          Use sandbox sample
                        </Button>
                      )}
                    </div>
                    {documentFileName && (
                      <p className="text-xs text-emerald-700 dark:text-emerald-300 font-medium">
                        Selected: {documentFileName}
                      </p>
                    )}
                    {supportsSandboxSimulation && (
                      <select
                        aria-label="Sandbox face match outcome"
                        value={sandboxOutcome}
                        onChange={(e) =>
                          setSandboxOutcome(
                            e.target.value as BytidDocumentSandboxOutcome | '',
                          )
                        }
                        className="w-full max-w-xs rounded-lg border border-slate-200 dark:border-[#263B59] bg-white dark:bg-[#0F1A2B] px-3 py-2 text-xs text-slate-900 dark:text-white"
                      >
                        <option value="">Default sandbox face-match outcome</option>
                        {SANDBOX_DOCUMENT_OUTCOMES.map((item) => (
                          <option key={item.value} value={item.value}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </>
                ) : (
                  <>
                    <Label htmlFor="kyc-confirm-identity">
                      Confirm your{' '}
                      {kyc.identityType === 'PASSPORT'
                        ? 'Nigerian Passport'
                        : `11-digit ${kyc.identityType}`}{' '}
                      (<span className="font-mono">{kyc.identityMaskedValue}</span>)
                    </Label>
                    <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                      Because PaySplit never stores your raw {kyc.identityType} in
                      the database, re-enter it here so {providerDisplayName} can
                      match your live biometric check against your official
                      government photo.
                    </p>
                    <Input
                      id="kyc-confirm-identity"
                      inputMode={
                        kyc.identityType === 'PASSPORT' ? 'text' : 'numeric'
                      }
                      autoComplete="off"
                      maxLength={kyc.identityType === 'PASSPORT' ? 9 : 11}
                      value={confirmIdentityNumber}
                      onChange={(e) => {
                        setConfirmIdentityNumber(
                          kyc.identityType === 'PASSPORT'
                            ? e.target.value
                                .replace(/[^a-zA-Z0-9]/g, '')
                                .toUpperCase()
                                .slice(0, 9)
                            : e.target.value.replace(/\D/g, '').slice(0, 11),
                        );
                        setConfirmIdentityError(null);
                      }}
                      hasError={Boolean(confirmIdentityError)}
                      placeholder={
                        kyc.identityType === 'PASSPORT'
                          ? 'Re-enter passport (e.g. A12345678)'
                          : `Re-enter your 11-digit ${kyc.identityType}`
                      }
                      className="font-mono tracking-wider tabular-nums max-w-xs"
                    />
                  </>
                )}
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
                      1. Launch a secure {providerDisplayName} active liveness
                      session and complete the guided camera check.
                    </li>
                    <li>
                      2. Return to PaySplit and confirm your active liveness
                      session status has passed.
                    </li>
                    <li>
                      3. Run government-photo face matching backed by your
                      verified active liveness session to unlock KYC approval.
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

                <div className="rounded-xl border border-slate-200 dark:border-[#263B59] bg-slate-50/80 dark:bg-[#0B1424] p-5 space-y-4">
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
                          className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 transition-colors"
                        >
                          <span>Open Active Liveness Check</span>
                          <ExternalLink
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                        </a>
                      </div>
                    )}

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-200 dark:border-[#22344D]">
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => onNavigate('/dashboard')}
                    >
                      Finish later
                    </Button>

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
