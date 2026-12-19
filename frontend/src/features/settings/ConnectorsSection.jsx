import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Button from '../../components/Button';
import Skeleton from '../../components/Skeleton';
import { ErrorState } from '../../components/StateMessage';
import { ROUTES } from '../../config/app';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import PlatformLogo from '../armory/PlatformLogo';
import { SettingsSectionHeader } from './SettingsBlocks';
import { connectorRows, usableConnectorId, withConnector, withDisconnected } from './connectorRows';
import { useSettingsAction } from './useSettingsAction';
import { goToSafeUrl } from '../../utils/url';

/*
  Services B0SS can work with. Bug bounty platforms are linked with API
  tokens on the Armory page; the rest use OAuth: the server returns the
  provider's consent URL and we send the browser there.
*/
export default function ConnectorsSection() {
  const navigate = useNavigate();
  const run = useSettingsAction();
  const connectors = useAsync(() => api.connectors.list(), []);
  const [busyId, setBusyId] = useState(null);
  const busy = useRef(false);
  const [params, setParams] = useSearchParams();
  const confirming = useRef(false);

  // Back from provider consent: the token is parked server-side and only
  // this authenticated session can confirm it into this account.
  useEffect(() => {
    const pending = params.get('pending');
    const connectorId = usableConnectorId(params.get('connector'));
    if (!pending || pending.length > 512 || !connectorId || confirming.current) return;
    confirming.current = true;
    (async () => {
      try {
        await api.connectors.confirm(connectorId, pending);
        connectors.reload();
      } catch { /* expired or not this account's link: list stays as-is */ }
      const next = new URLSearchParams(params);
      next.delete('pending');
      next.delete('status');
      next.delete('connector');
      setParams(next, { replace: true });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);

  const connect = async (connector) => {
    if (!connector.canAct || busy.current) return;
    if (connector.kind === 'armory') return navigate(ROUTES.armory);
    busy.current = true;
    setBusyId(connector.id);
    try {
      await run(async () => {
        const result = await api.connectors.connect(connector.id, { redirectUri: `${window.location.origin}${ROUTES.settingsSection('connectors')}` });
        if (result?.authUrl) goToSafeUrl(result.authUrl);
        else if (result) connectors.setData((list) => withConnector(list, result));
      });
    } finally {
      busy.current = false;
      setBusyId(null);
    }
  };

  const disconnect = async (connector) => {
    if (!connector.canAct || busy.current) return;
    busy.current = true;
    setBusyId(connector.id);
    try {
      const ok = await run(() => api.connectors.disconnect(connector.id), t('connectors.disconnected', { name: connector.name }));
      if (ok) connectors.setData((list) => withDisconnected(list, connector.id));
    } finally {
      busy.current = false;
      setBusyId(null);
    }
  };

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.connectors')} description={t('settings.descriptions.connectors')} />
      {connectors.isLoading ? (
        <Skeleton count={6} height={132} layout="grid" minWidth={240} />
      ) : connectors.error ? (
        <ErrorState error={connectors.error} onRetry={connectors.reload} />
      ) : (
        <div className="grid connector-grid" style={{ '--grid-min': '240px' }}>
          {connectorRows(connectors.data).map((connector) => (
            <ConnectorCard key={connector.key} connector={connector} isBusy={busyId === connector.id} onConnect={connect} onDisconnect={disconnect} />
          ))}
        </div>
      )}
    </>
  );
}

function ConnectorCard({ connector, isBusy, onConnect, onDisconnect }) {
  const isSoon = connector.availability !== 'available';
  const isConnected = connector.status === 'connected';

  return (
    <article className={`card connector-card ${isSoon ? 'connector-card--soon' : ''}`}>
      <div className="connector-card__top">
        <PlatformLogo platform={connector} size={36} />
        <div className="connector-card__title">
          <h3>{connector.name}</h3>
          <span className="connector-card__category">{connector.category}</span>
        </div>
        {isSoon ? <span className="tag">{t('armory.comingSoon')}</span> : isConnected && <span className="tag tag--accent">{t('connectors.connected')}</span>}
      </div>
      <p className="connector-card__body">{connector.description}</p>
      {connector.canAct && (
        <div className="connector-card__actions">
          {isConnected && connector.account && <span className="connector-card__account">{connector.account}</span>}
          {isConnected ? (
            connector.kind === 'armory' ? (
              <Button size="sm" onClick={() => onConnect(connector)}>
                {t('connectors.manage')}
              </Button>
            ) : (
              <Button size="sm" variant="ghost" onClick={() => onDisconnect(connector)} isLoading={isBusy}>
                {t('connectors.disconnect')}
              </Button>
            )
          ) : (
            <Button size="sm" variant="primary" onClick={() => onConnect(connector)} isLoading={isBusy}>
              {connector.kind === 'armory' ? t('connectors.linkInArmory') : t('connectors.connect')}
            </Button>
          )}
        </div>
      )}
    </article>
  );
}
