import nodemailer, { type Transporter } from 'nodemailer';

export type TransactionalEmailKind =
  | 'email_verification'
  | 'password_reset'
  | 'security_notice'
  | 'kyc_status_update'
  | 'salary_received'
  | 'disbursement_receipt'
  | 'failed_transfer_alert'
  | 'monthly_split_summary';

export interface TransactionalEmailPayload {
  to: string;
  subject: string;
  text: string;
  html?: string;
  actionUrl?: string;
  kind: TransactionalEmailKind;
}

export interface EmailDeliveryResult {
  delivered: boolean;
  mode: 'smtp' | 'preview';
  messageId?: string;
}

export interface EmailAdapter {
  send(payload: TransactionalEmailPayload): Promise<EmailDeliveryResult>;
  isSmtpConfigured(): boolean;
}

let cachedTransporter: Transporter | null = null;
let cachedTransportKey: string | null = null;

function getSmtpConfig() {
  const host = process.env['SMTP_HOST']?.trim();
  const port = Number(process.env['SMTP_PORT'] ?? '587');
  const user = process.env['SMTP_USER']?.trim();
  const pass = process.env['SMTP_PASS']?.trim();
  const from = process.env['SMTP_FROM']?.trim() || 'no-reply@paysplit.app';
  const secure =
    process.env['SMTP_SECURE'] === 'true' || port === 465;

  if (!host || !user || !pass) {
    return null;
  }

  return { host, port, secure, user, pass, from };
}

function getTransporter(): { transporter: Transporter; from: string } | null {
  const cfg = getSmtpConfig();
  if (!cfg) return null;

  const key = `${cfg.host}:${cfg.port}:${cfg.secure}:${cfg.user}`;
  if (!cachedTransporter || cachedTransportKey !== key) {
    cachedTransporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: {
        user: cfg.user,
        pass: cfg.pass,
      },
    });
    cachedTransportKey = key;
  }

  return { transporter: cachedTransporter, from: cfg.from };
}

/**
 * Provider-agnostic transactional email adapter.
 * Uses Nodemailer SMTP transport when SMTP_HOST/SMTP_USER/SMTP_PASS are configured.
 * Never prints SMTP credentials or secrets to logs.
 */
export class NodemailerEmailAdapter implements EmailAdapter {
  isSmtpConfigured(): boolean {
    return Boolean(getSmtpConfig());
  }

  async send(payload: TransactionalEmailPayload): Promise<EmailDeliveryResult> {
    const smtp = getTransporter();
    if (smtp) {
      const info = await smtp.transporter.sendMail({
        from: smtp.from,
        to: payload.to,
        subject: payload.subject,
        text: payload.text,
        ...(payload.html ? { html: payload.html } : {}),
      });

      return {
        delivered: true,
        mode: 'smtp',
        messageId: info.messageId,
      };
    }

    if (
      process.env['NODE_ENV'] === 'production' &&
      (payload.kind === 'email_verification' || payload.kind === 'password_reset')
    ) {
      throw new Error(
        'Transactional SMTP email delivery is not configured in production.',
      );
    }

    // Non-production preview fallback: never log password reset tokens or secrets
    if (payload.kind === 'password_reset') {
      console.info(
        `[PaySplit Email][Preview] Issued ${payload.kind} request (token redacted from logs)`,
      );
    } else {
      console.info(
        `[PaySplit Email][Preview] Issued ${payload.kind} email for ${payload.to}`,
      );
    }

    return { delivered: true, mode: 'preview' };
  }
}

const defaultEmailAdapter: EmailAdapter = new NodemailerEmailAdapter();
let activeEmailAdapter: EmailAdapter = defaultEmailAdapter;

export function setEmailAdapterForTest(adapter: EmailAdapter): void {
  activeEmailAdapter = adapter;
}

export function resetEmailAdapterForTest(): void {
  activeEmailAdapter = defaultEmailAdapter;
}

export const emailAdapter: EmailAdapter = {
  send(payload: TransactionalEmailPayload): Promise<EmailDeliveryResult> {
    return activeEmailAdapter.send(payload);
  },
  isSmtpConfigured(): boolean {
    return activeEmailAdapter.isSmtpConfigured();
  },
};

function formatNgnMinorForEmail(minor: number): string {
  const naira = minor / 100;
  return `NGN ${naira.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Best-effort non-blocking transactional notification sender for optional financial
 * & KYC lifecycle events (PRD v1.2 FR-24). Never fails a financial or KYC transaction
 * if SMTP delivery experiences a transient network issue.
 */
export async function sendTransactionalNotificationEmailSafe(input: {
  to: string;
  firstName: string;
  kind: Exclude<
    TransactionalEmailKind,
    'email_verification' | 'password_reset' | 'security_notice'
  >;
  subject: string;
  headline: string;
  bodyLines: string[];
  amountMinor?: number;
  reference?: string;
}): Promise<void> {
  try {
    const amountLine =
      typeof input.amountMinor === 'number'
        ? `Amount: ${formatNgnMinorForEmail(input.amountMinor)}`
        : null;
    const refLine = input.reference ? `Reference: ${input.reference}` : null;
    const detailLines = [amountLine, refLine, ...input.bodyLines].filter(
      (line): line is string => Boolean(line),
    );

    const text = [
      `Hi ${input.firstName || 'there'},`,
      '',
      input.headline,
      '',
      ...detailLines,
      '',
      'You can manage your optional notification preferences anytime in PaySplit Settings.',
      '— PaySplit Team',
    ].join('\n');

    await emailAdapter.send({
      to: input.to,
      subject: input.subject,
      text,
      kind: input.kind,
    });
  } catch (err) {
    console.warn(
      `[PaySplit Notification] Non-blocking ${input.kind} email skipped:`,
      err instanceof Error ? err.message : 'Unknown error',
    );
  }
}

/**
 * Mandatory security & account-state notification sender (PRD v1.2 FR-24).
 * Always sent for critical security events (password change, account closure)
 * regardless of optional marketing/activity notification toggles. Never blocks
 * or rolls back the committed security mutation if SMTP experiences a transient outage.
 */
export async function sendMandatorySecurityNotificationSafe(input: {
  to: string;
  firstName: string;
  subject: string;
  headline: string;
  bodyLines: string[];
}): Promise<void> {
  try {
    const text = [
      `Hi ${input.firstName || 'there'},`,
      '',
      input.headline,
      '',
      ...input.bodyLines,
      '',
      'This is a mandatory account security notice and cannot be disabled.',
      '— PaySplit Security Team',
    ].join('\n');

    await emailAdapter.send({
      to: input.to,
      subject: input.subject,
      text,
      kind: 'security_notice',
    });
  } catch (err) {
    console.warn(
      '[PaySplit Security Notice] Non-blocking security notice delivery failed:',
      err instanceof Error ? err.message : 'Unknown error',
    );
  }
}
