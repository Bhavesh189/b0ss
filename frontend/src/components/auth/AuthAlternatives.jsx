import Button from '../Button';
import Icon from '../Icon';
import { t } from '../../i18n';
import GoogleButton from './GoogleButton';
import './AuthAlternatives.css';

export default function AuthAlternatives({ onGoogle, onGuest, googleText, disabled, pending }) {
  return (
    <div className="auth-alt">
      <div className="auth-alt__divider" role="separator"><span>{t('auth.or')}</span></div>
      <div inert={disabled}>
        <GoogleButton text={googleText} onCredential={onGoogle} disabled={disabled} />
      </div>
      {pending === 'google' && <p role="status" className="auth-alt__hint">{t('auth.googleLoading')}</p>}
      <Button type="button" icon={<Icon name="user" size={17} />} onClick={onGuest}
        isLoading={pending === 'guest'} disabled={disabled}>
        {t('auth.guest')}
      </Button>
      <p className="auth-alt__hint">{t('auth.guestHint')}</p>
    </div>
  );
}
