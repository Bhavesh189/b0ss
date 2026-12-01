import Icon from './Icon';
import { t } from '../i18n';
import './Toaster.css';

const iconByTone = { success: 'check', error: 'alert', info: 'sparkle' };

// Renders the toast stack. Use the useToast() hook to show one.
export default function Toaster({ toasts, onDismiss }) {
  return (
    <div className="toaster" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast--${toast.tone}`} role={toast.tone === 'error' ? 'alert' : 'status'}>
          <Icon name={iconByTone[toast.tone]} size={17} />
          <span className="toast__message">{toast.message}</span>
          <button className="toast__close" onClick={() => onDismiss(toast.id)} aria-label={t('common.close')}>
            <Icon name="close" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
