import Button from './Button';
import Icon from './Icon';
import { t } from '../i18n';
import { errorMessage } from '../utils/errors';
import './StateMessage.css';

// Quiet title + text + optional action for empty and error states.
// No decorative icon tile on empty states (plain text reads calmer).
// `icon` is accepted for compatibility and ignored.
// eslint-disable-next-line no-unused-vars
export function EmptyState({ icon, title, description, action }) {
  return (
    <div className="state-message">
      <h2 className="state-message__title">{title}</h2>
      {description && <p className="state-message__text">{description}</p>}
      {action && <div className="state-message__action">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, onRetry, title = t('errors.title') }) {
  const isOffline = error?.code === 'network';
  return (
    <div className="state-message state-message--error" role="alert">
      <Icon className="state-message__icon" name={isOffline ? 'wifiOff' : 'alert'} size={20} />
      <h2 className="state-message__title">{title}</h2>
      <p className="state-message__text">{errorMessage(error)}</p>
      {onRetry && (
        <div className="state-message__action">
          <Button icon={<Icon name="refresh" size={16} />} onClick={onRetry}>
            {t('common.retry')}
          </Button>
        </div>
      )}
    </div>
  );
}
