import AsyncContent from '../components/AsyncContent';
import PageHeader from '../components/PageHeader';
import { useAsync } from '../hooks/useAsync';
import { t } from '../i18n';
import { api } from '../services';
import UsageView from '../features/usage/UsageView';

// "See usage" (account menu): tokens used this month, per day and per hunt.
export default function UsagePage() {
  const usage = useAsync(() => api.auth.getUsage(), []);
  return (
    <div className="page">
      <PageHeader title={t('usage.title')} subtitle={t('usage.subtitle')} />
      <AsyncContent isLoading={usage.isLoading} error={usage.error} onRetry={usage.reload} isEmpty={!usage.data?.tokens} skeleton={{ count: 3, height: 120 }} empty={{ title: t('usage.noUsage'), description: t('usage.subtitle') }}>
        <UsageView tokens={usage.data?.tokens} />
      </AsyncContent>
    </div>
  );
}
