import { Link } from 'react-router-dom';
import Icon from '../../components/Icon';
import { HOME_STARTERS, ROUTES } from '../../config/app';
import { env } from '../../config/env';
import { useAuth } from '../../context/AuthContext';
import { useChats } from '../../context/ChatsContext';
import { t } from '../../i18n';
import { formatRelativeDate, getGreeting } from '../../utils/date';
import './HomeScreen.css';

const RECENT_COUNT = 3;

/*
  The calm start screen: greeting, six starters and the last few hunts.
  The composer is pinned to the bottom by NewChat (like the hunt view). The avatar is
  never in the middle or over the input: it lives on the right, as the side
  panel on wide screens or the small DP in the header elsewhere.
*/
export default function HomeScreen({ onStarter }) {
  const { user } = useAuth();
  const chats = useChats();
  // Only a real signed-in user gets a name; guests and pre-launch visitors get the greeting alone
  const firstName = !user?.isGuest && !env.isStandby ? user?.name?.trim().split(/\s+/)[0] : null;
  const recent = chats.items.slice(0, RECENT_COUNT);

  return (
    <div className="home">
      <div className="home__hero">
        <h1 className="home__title">
          <span className="home__greet">
            {getGreeting()}
            {firstName && ','}
          </span>
          {firstName && <span className="home__name">{firstName}</span>}
        </h1>
        <p className="home__subtitle">{t('home.subtitle')}</p>
      </div>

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

      {recent.length > 0 && (
        <section className="home__section" aria-labelledby="home-recent">
          <h2 id="home-recent" className="home__label">
            {t('home.recent')}
          </h2>
          <ul className="home__recent">
            {recent.map((chat) => (
              <li key={chat.id}>
                <Link to={ROUTES.chat(chat.id)} className="recent-hunt">
                  {chat.status === 'running' ? <span className="recent-hunt__live" aria-label={t('home.running')} /> : <Icon name="chat" size={15} />}
                  <span className="recent-hunt__title">{chat.title || t('chat.untitled')}</span>
                  <span className="recent-hunt__time">{formatRelativeDate(chat.updatedAt)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
