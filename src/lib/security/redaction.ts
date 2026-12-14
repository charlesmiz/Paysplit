const SENSITIVE_KEY_PATTERN =
  /(bvn|nin|vnin|id_number|selfie|image|photo|video|biometric|authorization|private[_-]?key|api[_-]?key|secret|password|token|otp|challenge[_-]?code|app[_-]?id)/i;

/**
 * Masks an 11-digit Nigerian BVN or NIN so only the final 4 digits are visible.
 * Never returns raw identity digits.
 */
export function maskIdentityNumber(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 4) {
    return '***********';
  }
  const last4 = digits.slice(-4);
  return `${'*'.repeat(Math.max(7, digits.length - 4))}${last4}`;
}

/**
 * Redacts raw 11-digit Nigerian identity numbers, Bytid API keys, and base64 image payloads from free-form text.
 */
export function redactSensitiveText(text: string): string {
  return text
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[REDACTED_BIOMETRIC_IMAGE]')
    .replace(/\buvk_(?:test|live)_[A-Za-z0-9_-]+\b/g, '[REDACTED_API_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/\b\d{11}\b/g, (match) => maskIdentityNumber(match));
}

/**
 * Deeply clones and redacts sensitive fields before logging or storing diagnostic summaries.
 */
export function redactSensitiveObject(value: unknown, depth = 0): unknown {
  if (depth > 6) {
    return '[REDACTED_DEPTH]';
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > 256 && /^[A-Za-z0-9+/=]+$/.test(value)) {
      return '[REDACTED_BINARY_PAYLOAD]';
    }
    return redactSensitiveText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveObject(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        if (
          typeof entry === 'string' &&
          /^(bvn|nin)$/i.test(key) &&
          /^\d{11}$/.test(entry.trim())
        ) {
          out[key] = maskIdentityNumber(entry);
        } else {
          out[key] = '[REDACTED]';
        }
      } else {
        out[key] = redactSensitiveObject(entry, depth + 1);
      }
    }
    return out;
  }
  return '[REDACTED]';
}
