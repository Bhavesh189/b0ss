import { useState } from 'react';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatRelativeDate } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import PlatformLogo from './PlatformLogo';

const STATUS_KEY = Object.assign(Object.create(null), {
  connected: 'armory.statusConnected',
  disconnected: 'armory.statusDisconnected',
  syncing: 'armory.statusSyncing',
  error: 'armory.statusError',
});

// One platform: status, account, last sync and the link / test / unlink actions.
// `platform` is a coerced armoryRows row; actions stay disabled
// without a usable id so junk never reaches the API.
export default function PlatformCard({ platform, onConnect, onDisconnect, onUpdated, onAddLogin, onLoginRemoved }) {
  const toast = useToast();
  const [isTesting, setIsTesting] = useState(false);
  const isComingSoon = platform.availability !== 'available';
  const isLinked = !isComingSoon && platform.status !== 'disconnected';

  const [isRemoving, setIsRemoving] = useState(false);
  const removeLogin = async () => {
    if (!platform.idUsable) return;
    setIsRemoving(true);
    try {
      await api.armory.deleteLogin(platform.id);
      toast.success(t('armory.loginRemoved'));
      onLoginRemoved?.();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsRemoving(false);
    }
  };

  const test = async () => {
    if (!platform.idUsable) return;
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
    <article className={`platform-card ${isLinked ? 'platform-card--linked' : ''} ${isComingSoon ? 'platform-card--soon' : ''}`}>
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
              <dd>
                {t('armory.countsPrograms', { programs: platform.counts.programs })} · {t('armory.countsReports', { reports: platform.counts.reports })}
              </dd>
            </div>
          )}
        </dl>
      )}

      {platform.lastError && <p className="platform-card__error">{platform.lastError.message}</p>}

      {!isComingSoon && platform.login?.supported && (
        <div className="platform-card__login">
          <div className="platform-card__login-text">
            <span className="platform-card__login-title">{t('armory.loginOptional')}</span>
            <span className="platform-card__login-sub">
              {platform.login.saved ? t('armory.loginSavedAs', { username: platform.login.username ?? '' }) : t('armory.loginHint')}
            </span>
            {platform.login.agentLogin === 'coming_soon' && <span className="tag platform-card__login-soon">{t('armory.loginAgentSoon')}</span>}
          </div>
          {platform.login.saved ? (
            <Button size="sm" variant="ghost" onClick={removeLogin} isLoading={isRemoving} disabled={!platform.idUsable}>
              {t('armory.loginRemove')}
            </Button>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => onAddLogin?.(platform)} disabled={!platform.idUsable}>
              {t('armory.loginAdd')}
            </Button>
          )}
        </div>
      )}

      {!isComingSoon && (
        <div className="platform-card__actions">
          {isLinked ? (
            <>
              <Button size="sm" icon={<Icon name="refresh" size={15} />} onClick={test} isLoading={isTesting} disabled={!platform.idUsable}>
                {t('armory.test')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onDisconnect(platform)} disabled={!platform.idUsable}>
                {t('armory.disconnect')}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="primary" icon={<Icon name="link" size={15} />} onClick={() => onConnect(platform)} disabled={!platform.idUsable}>
              {t('armory.connectPlatform', { platform: platform.name })}
            </Button>
          )}
        </div>
      )}
    </article>
  );
}
