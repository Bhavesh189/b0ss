import Icon from '../../components/Icon';
import { t } from '../../i18n';

export default function TrustNotice() {
  return (
    <aside className="trust-notice">
      <span className="trust-notice__icon">
        <Icon name="lock" size={18} />
      </span>
      <div>
        <h2 className="trust-notice__title">{t('armory.trustTitle')}</h2>
        <p className="trust-notice__body">{t('armory.trustBody')}</p>
      </div>
    </aside>
  );
}
