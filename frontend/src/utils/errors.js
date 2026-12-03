import { t } from '../i18n';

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

// Human message for any error the service layer throws
export function errorMessage(error) {
  if (!error) return '';
  const key = keyByCode[error.code];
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
  return showsServerMessage.includes(error.code) && error.message ? error.message : t('errors.generic');
}

export const isAbortError = (error) => error?.code === 'aborted' || error?.name === 'AbortError';
