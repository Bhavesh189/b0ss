import { t } from '../i18n';

const keyByCode = {
  network: 'errors.network',
  timeout: 'errors.timeout',
  unauthorized: 'errors.unauthorized',
  not_found: 'errors.notFound',
  server: 'errors.server',
};

// Human message for any error the service layer throws
export function errorMessage(error) {
  if (!error) return '';
  const key = keyByCode[error.code];
  if (key) return t(key);
  return error.code === 'validation' && error.message ? error.message : t('errors.generic');
}

export const isAbortError = (error) => error?.code === 'aborted' || error?.name === 'AbortError';
