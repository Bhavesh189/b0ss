import { useState } from 'react';
import Button from '../../components/Button';
import Skeleton from '../../components/Skeleton';
import { EmptyState, ErrorState } from '../../components/StateMessage';
import { usePagedList } from '../../hooks/usePagedList';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatBounty } from './format';
import ScopeModal from './ScopeModal';

// Programs synced from linked platforms (GET /armory/programs)
export default function ProgramList({ platform }) {
  const programs = usePagedList((options) => api.armory.listPrograms({ platform: platform === 'all' ? undefined : platform, ...options }), [platform]);
  const [open, setOpen] = useState(null);

  if (programs.isLoading && programs.items.length === 0) return <Skeleton count={3} height={64} />;
  if (programs.error) return <ErrorState error={programs.error} onRetry={programs.reload} />;
  if (programs.items.length === 0) return <EmptyState icon="scope" title={t('armory.noProgramsTitle')} description={t('armory.noProgramsBody')} />;

  return (
    <>
      <ul className="armory-list">
        {programs.items.map((program) => (
          <li key={program.id}>
            <button type="button" className="armory-row" onClick={() => setOpen(program)}>
              <span className="armory-row__main">
                <span className="armory-row__title">{program.name}</span>
                <span className="armory-row__meta">
                  <span className="mono">{program.platform}</span>
                  <span>{t(`armory.state.${program.state}`)}</span>
                  <span>{t('armory.inScope', { count: program.scopeCounts?.inScope ?? 0 })}</span>
                </span>
              </span>
              <span className="armory-row__side">{program.offersBounties ? formatBounty(program.bountyRange) : t('armory.noBounty')}</span>
            </button>
          </li>
        ))}
      </ul>
      {programs.hasMore && (
        <Button variant="ghost" onClick={programs.loadMore}>
          {t('common.loadMore')}
        </Button>
      )}
      <ScopeModal program={open} onClose={() => setOpen(null)} />
    </>
  );
}
