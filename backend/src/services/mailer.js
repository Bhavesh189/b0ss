/**
 * Optional outgoing email (triage-reply alerts). Uses Resend's HTTP API when
 * RESEND_API_KEY and EMAIL_FROM are set; otherwise email is off and users get
 * in-app notifications only.
 */
import { config } from '../config/env.js';

export const emailConfigured = () => Boolean(config.RESEND_API_KEY && config.EMAIL_FROM);

export async function sendEmail({ to, subject, text }) {
  if (!emailConfigured()) return { sent: false, reason: 'email_not_configured' };
  const res = await fetch(`${config.RESEND_API_BASE.replace(/\/$/, '')}/emails`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: config.EMAIL_FROM, to: [to], subject: subject.slice(0, 200), text }),
    signal: AbortSignal.timeout(15000),
  });
  // The reply body is never read (status is the whole answer): cancel
  // it on both paths instead of holding the socket until timeout/GC.
  await res.body?.cancel?.().catch(() => {});
  if (!res.ok) throw new Error(`email provider answered ${res.status}`);
  return { sent: true };
}
