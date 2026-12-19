import { useState } from 'react';
import GuestNotice from '../components/GuestNotice';
import PageHeader from '../components/PageHeader';
import { EmptyState } from '../components/StateMessage';
import { t } from '../i18n';
import PlatformGrid from '../features/armory/PlatformGrid';
import ProgramList from '../features/armory/ProgramList';
import ReportList from '../features/armory/ReportList';
import TrustNotice from '../features/armory/TrustNotice';
import { useArmoryPlatforms } from '../features/armory/useArmory';
import { handleTabListKeyDown } from '../utils/tabKeys';

const TABS = ['programs', 'reports'];

/*
  /armory: link bug bounty platforms with API tokens, then browse the
  programs, scope and reports B0SS synced from them.
*/
export default function ArmoryPage() {
  const platforms = useArmoryPlatforms();
  const [tab, setTab] = useState('programs');
  const [platform, setPlatform] = useState('all');
  const linked = platforms.linked;

  return (
    <div className="page armory-page">
      <PageHeader title={t('armory.title')} subtitle={t('armory.subtitle')} />
      <GuestNotice />
      <TrustNotice />

      <section className="armory-page__section" aria-labelledby="armory-platforms">
        <h2 id="armory-platforms" className="section-title">
          {t('armory.platforms')}
        </h2>
        <PlatformGrid platforms={platforms} />
      </section>

      <section className="armory-page__section">
        {linked.length > 0 && (
        <div className="armory-toolbar">
          <div className="segmented segmented--tabs" role="tablist" onKeyDown={handleTabListKeyDown}>
            {TABS.map((id) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} className="segmented__item" onClick={() => setTab(id)}>
                {t(id === 'programs' ? 'armory.tabPrograms' : 'armory.tabReports')}
              </button>
            ))}
          </div>
          {linked.length > 1 && (
            <select className="input input--select armory-toolbar__filter" value={platform} onChange={(event) => setPlatform(event.target.value)} aria-label={t('armory.filterAll')}>
              <option value="all">{t('armory.filterAll')}</option>
              {linked.map((item) => (
                <option key={item.key} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          )}
        </div>
        )}
        {/* Nothing to browse until a platform is linked */}
        {linked.length === 0 && !platforms.isLoading ? (
          <EmptyState title={t('armory.emptyTitle')} description={t('armory.emptyBody')} />
        ) : tab === 'programs' ? (
          <ProgramList platform={platform} />
        ) : (
          <ReportList platform={platform} />
        )}
      </section>
    </div>
  );
}
