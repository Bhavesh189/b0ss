import Button from './Button';
import Icon from './Icon';
import { t } from '../i18n';
import { errorMessage } from '../utils/errors';
import './StateMessage.css';

// Centered icon + title + text + optional action, used for empty and error states
export function EmptyState({ icon = 'inbox', title, description, action }) {
  return (
    <div className="state-message">
      <span className="state-message__icon">
        <Icon name={icon} size={24} />
      </span>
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
      <span className="state-message__icon">
        <Icon name={isOffline ? 'wifiOff' : 'alert'} size={24} />
      </span>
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
