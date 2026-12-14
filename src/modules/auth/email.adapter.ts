import nodemailer, { type Transporter } from 'nodemailer';

export interface TransactionalEmailPayload {
  to: string;
  subject: string;
  text: string;
  html?: string;
  actionUrl: string;
  kind: 'email_verification' | 'password_reset';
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

    if (process.env['NODE_ENV'] === 'production') {
      throw new Error(
        'Transactional SMTP email delivery is not configured in production.',
      );
    }

    // Non-production preview fallback: never log password reset tokens or secrets
    if (payload.kind === 'email_verification') {
      console.info(
        `[PaySplit Email][Preview] Issued ${payload.kind} email for ${payload.to}`,
      );
    } else {
      console.info(
        `[PaySplit Email][Preview] Issued ${payload.kind} request (token redacted from logs)`,
      );
    }

    return { delivered: true, mode: 'preview' };
  }
}

export const emailAdapter: EmailAdapter = new NodemailerEmailAdapter();
