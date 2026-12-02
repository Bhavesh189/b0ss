import { useNavigate } from 'react-router-dom';
import Button from './Button';
import Icon from './Icon';
import { ROUTES } from '../config/app';
import { useAuth } from '../context/AuthContext';
import { t } from '../i18n';
import './GuestNotice.css';

/*
  A calm heads-up on pages guests can see but not fully use (Armory, Wallet):
  the backend answers 403 guest_restricted there, so say why up front.
*/
export default function GuestNotice() {
  const { isGuestAccount } = useAuth();
  const navigate = useNavigate();
  if (!isGuestAccount) return null;

  return (
    <div className="guest-notice" role="note">
      <Icon name="lock" size={16} />
      <div className="guest-notice__text">
        <strong>{t('guest.noticeTitle')}</strong>
        <span>{t('guest.noticeBody')}</span>
      </div>
      <Button size="sm" variant="primary" onClick={() => navigate(ROUTES.settingsSection('general'))}>
        {t('guest.save')}
      </Button>
    </div>
  );
}
