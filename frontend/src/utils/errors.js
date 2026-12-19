import { t } from '../i18n/index.js';
import { truncateText } from './format.js';

const keyByCode = {
  network: 'errors.network',
  timeout: 'errors.timeout',
  unauthorized: 'errors.unauthorized',
  not_found: 'errors.notFound',
  server: 'errors.server',
  not_live: 'errors.notLive',
  payments_unavailable: 'errors.paymentsUnavailable',
  ai_not_configured: 'errors.aiNotConfigured',
  guest_restricted: 'errors.guestRestricted',
  google_not_configured: 'errors.googleNotConfigured',
  google_token_invalid: 'errors.googleFailed',
  google_login_required: 'errors.googleRequired',
  recharge_required: 'errors.rechargeRequired',
};

// Human message for any error the service layer throws. Codes and
// messages arrive from API payloads and stored chat messages, so junk
// shapes must never crash the screen showing the error: a code like
// "constructor" must not resolve through Object.prototype into t(),
// and a non-string message must not reach React as a child.
export function errorMessage(error) {
  if (!error || typeof error !== 'object') return error ? t('errors.generic') : '';
  const key = Object.hasOwn(keyByCode, error.code) ? keyByCode[error.code] : null;
  if (key) return t(key);
  // These codes carry a message written for people, so show it as is
  const showsServerMessage = [
    'validation',
    'invalid_credentials',
    'conflict',
    'email_taken',
    'not_a_guest',
    'google_taken',
    'google_email_unverified',
    'rate_limited',
    'not_available',
    'not_connected',
    'budget_exceeded',
    'platform_not_connected',
    'duplicate_utr',
    'already_submitted',
    'already_reviewed',
    'region_unavailable',
    'test_mode',
  ];
  if (!showsServerMessage.includes(error.code)) return t('errors.generic');
  const message = typeof error.message === 'string' ? error.message.trim() : '';
  if (!message) return t('errors.generic');
  // A human sentence, not a payload dump: cap what a toast/alert shows.
  return truncateText(message, 500);
}

export const isAbortError = (error) => error?.code === 'aborted' || error?.name === 'AbortError';
