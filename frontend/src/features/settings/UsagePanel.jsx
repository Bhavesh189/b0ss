import Skeleton from '../../components/Skeleton';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatBytes } from '../../utils/format';
import { SettingsGroup, SettingsNote, UsageMeter } from './SettingsBlocks';
import UsageView from '../usage/UsageView';
import { usagePanelView } from '../usage/usageRows';
import { Link } from 'react-router-dom';
import { ROUTES } from '../../config/app';

// This billing period's usage (GET /me/usage). Null before launch / when signed out.
export default function UsagePanel() {
  const usage = useAsync(() => api.auth.getUsage().catch(() => null), []);
  const data = usagePanelView(usage.data);

  return (
    <SettingsGroup title={t('settings.usage')} description={t('settings.usageHint')}>
      {usage.isLoading ? (
        <Skeleton count={2} height={36} />
      ) : !data ? (
        <SettingsNote>{t('settings.usageEmpty')}</SettingsNote>
      ) : (
        <>
        {data.tokens && <UsageView tokens={usage.data.tokens} compact />}
        <div className="usage-grid">
          <UsageMeter label={t('settings.usageHunts')} used={data.hunts.used} limit={data.hunts.limit} />
          <UsageMeter label={t('settings.usageMessages')} used={data.messages.used} limit={data.messages.limit} />
          <UsageMeter label={t('settings.usageStorage')} used={data.storage.used} limit={data.storage.limit} format={formatBytes} />
        </div>
        <Link to={ROUTES.usage} className="text-link">{t('account.seeUsage')} →</Link>
        </>
      )}
    </SettingsGroup>
  );
}
