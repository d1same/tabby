import { EventEmitter } from 'node:events';

export interface IncomingNotificationEvent {
  id: string;
  notifId?: string;
  serviceId: string;
  serviceName: string;
  title: string;
  body: string;
  otpCode: string | null;
  timestamp: string;
}

const MAX_RECENT = 25;

/**
 * Extracts 4–8 digit MFA / 2FA / OTP verification codes from SMS, email, or chat notifications.
 * Avoids false positives on phone numbers, years, or currency amounts.
 */
export function extractOtpCode(title: string, body: string): string | null {
  const combined = `${title || ''} ${body || ''}`.trim();
  if (!combined) return null;

  // High-confidence explicit prefixes like "G-482910" or "code: 123-456"
  const googlePrefixed = combined.match(/\bG-(\d{6})\b/i);
  if (googlePrefixed) return googlePrefixed[1];

  const hasOtpContext =
    /\b(code|otp|verif(?:y|ication)|passcode|pin|2fa|mfa|login|sign[- ]?in|auth(?:entication)?|security|one[- ]?time|confirm(?:ation)?|token)\b/i.test(
      combined
    );
  if (!hasOtpContext) return null;

  // Match 6-digit split codes like "123 456" or "123-456"
  const splitMatch = combined.match(/(?<![\d+$€£¥])(\d{3})[-\s](\d{3})(?!\d)/);
  if (splitMatch) return `${splitMatch[1]}${splitMatch[2]}`;

  // Match contiguous 4–8 digit codes not part of a decimal number, currency amount, or phone '+'
  const digitMatches = [...combined.matchAll(/(?<![\d+$€£¥])(?<!\d\.)(\d{4,8})(?!\d|\.\d)/g)];
  for (const m of digitMatches) {
    const candidate = m[1];
    // Skip plausible standalone years (1990-2035) when length is 4
    if (candidate.length === 4 && Number(candidate) >= 1990 && Number(candidate) <= 2035) {
      continue;
    }
    return candidate;
  }

  return null;
}

export class NotificationHub extends EventEmitter {
  private readonly recent: IncomingNotificationEvent[] = [];

  public publish(input: {
    notifId?: string;
    serviceId?: string;
    serviceName?: string;
    title?: string;
    body?: string;
    otpCode?: string | null;
    otpEligible?: boolean;
  }): IncomingNotificationEvent {
    const title = String(input.title || '').slice(0, 180);
    const body = String(input.body || '').slice(0, 500);
    const notifId = typeof input.notifId === 'string' && input.notifId.trim() ? input.notifId.trim().slice(0, 64) : undefined;
    const otpEligible = input.otpEligible !== false;
    const otpCode = !otpEligible
      ? null
      : typeof input.otpCode === 'string' && /^\d{4,8}$/.test(input.otpCode)
        ? input.otpCode
        : extractOtpCode(title, body);

    const event: IncomingNotificationEvent = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      ...(notifId ? { notifId } : {}),
      serviceId: String(input.serviceId || 'unknown').slice(0, 80),
      serviceName: String(input.serviceName || 'Tabby').slice(0, 80),
      title: title || String(input.serviceName || 'New Message'),
      body,
      otpCode,
      timestamp: new Date().toISOString(),
    };

    this.recent.unshift(event);
    if (this.recent.length > MAX_RECENT) {
      this.recent.length = MAX_RECENT;
    }
    this.emit('notification', event);
    return event;
  }

  public getRecent(): IncomingNotificationEvent[] {
    return [...this.recent];
  }

  public clearRecent(): void {
    this.recent.length = 0;
  }
}
