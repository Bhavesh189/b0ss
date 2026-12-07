import Icon from '../../components/Icon';
import { HOME_STARTERS } from '../../config/app';
import { env } from '../../config/env';
import { useAuth } from '../../context/AuthContext';
import { t } from '../../i18n';
import { getGreeting } from '../../utils/date';
import OnboardingChecklist from '../onboarding/OnboardingChecklist';
import './HomeScreen.css';

/*
  The calm start screen: greeting and six starters. Past hunts live only in
  the Previous Hunts sidebar (desktop) and the drawer (mobile), not here.
  The composer is pinned to the bottom by NewChat (like the hunt view). The avatar is
  never in the middle or over the input: it lives on the right, as the side
  panel on wide screens or the small DP in the header elsewhere.
*/
export default function HomeScreen({ onStarter }) {
  const { user } = useAuth();
  // Only a real signed-in user gets a name; guests and pre-launch visitors get the greeting alone
  const firstName = !user?.isGuest && !env.isStandby ? user?.name?.trim().split(/\s+/)[0] : null;

  return (
    <div className="home">
      <div className="home__hero">
        <h1 className="home__title">
          <span className="home__greet">
            {getGreeting()}
            {firstName ? ',' : '.'}
          </span>
          {firstName && <span className="home__name">{firstName}.</span>}
        </h1>
        <p className="home__subtitle">{t('home.subtitle')}</p>
      </div>

      <OnboardingChecklist />

      <section className="home__section home__section--starters" aria-labelledby="home-starters">
        <h2 id="home-starters" className="home__label">
          {t('home.starters')}
        </h2>
        <div className="home__starters">
          {HOME_STARTERS.map((starter) => (
            <button key={starter.id} type="button" className="starter" onClick={() => onStarter(t(starter.promptKey))}>
              <Icon name={starter.icon} size={16} />
              <span>{t(starter.titleKey)}</span>
              <Icon name="arrowRight" size={14} className="starter__go" />
            </button>
          ))}
        </div>
        <p className="home__note">
          <Icon name="armory" size={13} />
          {t('home.scopeNote')}
        </p>
      </section>

    </div>
  );
}
