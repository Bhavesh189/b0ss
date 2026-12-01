import { useState } from 'react';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatRelativeDate } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import PlatformLogo from './PlatformLogo';

const STATUS_KEY = {
  connected: 'armory.statusConnected',
  disconnected: 'armory.statusDisconnected',
  syncing: 'armory.statusSyncing',
  error: 'armory.statusError',
};

// One platform: status, account, last sync and the link / test / unlink actions
export default function PlatformCard({ platform, onConnect, onDisconnect, onUpdated }) {
  const toast = useToast();
  const [isTesting, setIsTesting] = useState(false);
  const isComingSoon = platform.availability !== 'available';
  const isLinked = !isComingSoon && platform.status !== 'disconnected';

  const test = async () => {
    setIsTesting(true);
    try {
      const updated = await api.armory.test(platform.id);
      onUpdated(updated);
      toast.success(t('armory.tested', { platform: platform.name }));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsTesting(false);
    }
  };

  return (
    <article className={`card platform-card ${isLinked ? 'platform-card--linked' : ''} ${isComingSoon ? 'platform-card--soon' : ''}`}>
      <div className="platform-card__top">
        <PlatformLogo platform={platform} />
        <div className="platform-card__title">
          <h3>{platform.name}</h3>
          {isComingSoon ? (
            <span className="tag">{t('armory.comingSoon')}</span>
          ) : (
            <span className={`platform-card__status platform-card__status--${platform.status}`}>
              <span className="dot" />
              {t(STATUS_KEY[platform.status] ?? STATUS_KEY.disconnected)}
            </span>
          )}
        </div>
      </div>

      <p className="platform-card__pitch">
        {platform.description || (isComingSoon ? t('armory.comingSoonBody') : t('armory.pitchDefault'))}
      </p>

      {isLinked && (
        <dl className="platform-card__meta">
          {platform.account?.handle && (
            <div>
              <dt>{t('armory.accountLabel')}</dt>
              <dd className="mono">{platform.account.handle}</dd>
            </div>
          )}
          {platform.maskedKey && (
            <div>
              <dt>{t('armory.keyLabel')}</dt>
              <dd className="mono">{platform.maskedKey}</dd>
            </div>
          )}
          <div>
            <dt>{t('armory.syncLabel')}</dt>
            <dd>{platform.lastSyncedAt ? formatRelativeDate(platform.lastSyncedAt) : t('armory.neverSynced')}</dd>
          </div>
          {platform.counts && (
            <div>
              <dt>{t('armory.dataLabel')}</dt>
              <dd>{t('armory.counts', platform.counts)}</dd>
            </div>
          )}
        </dl>
      )}

      {platform.lastError && <p className="platform-card__error">{platform.lastError.message}</p>}

      {!isComingSoon && (
        <div className="platform-card__actions">
          {isLinked ? (
            <>
              <Button size="sm" icon={<Icon name="refresh" size={15} />} onClick={test} isLoading={isTesting}>
                {t('armory.test')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onDisconnect(platform)}>
                {t('armory.disconnect')}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="primary" icon={<Icon name="link" size={15} />} onClick={() => onConnect(platform)}>
              {t('armory.connectPlatform', { platform: platform.name })}
            </Button>
          )}
        </div>
      )}
    </article>
  );
}
