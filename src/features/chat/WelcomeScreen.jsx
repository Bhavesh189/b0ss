import BossOrb from '../../components/BossOrb';
import Icon from '../../components/Icon';
import { SHORTCUTS } from '../../config/app';
import { useAuth } from '../../context/AuthContext';
import { useAsync } from '../../hooks/useAsync';
import { shortcutLabel } from '../../hooks/useHotkeys';
import { t } from '../../i18n';
import { api } from '../../services';
import { getGreeting } from '../../utils/date';
import './WelcomeScreen.css';

// Shown in an empty chat: a greeting plus one-tap starter prompts from the API
export default function WelcomeScreen({ onPick, isBusy }) {
  const { user } = useAuth();
  const suggestions = useAsync(() => api.chats.getSuggestions(), []);
  const firstName = user?.name?.split(' ')[0];

  return (
    <div className="welcome">
      <div className="welcome__orb">
        <BossOrb size={92} state="listening" />
      </div>
      <h1 className="welcome__title">
        {getGreeting()}
        {firstName && (
          <>
            , <span className="welcome__name">{firstName}</span>
          </>
        )}
      </h1>
      <p className="welcome__subtitle">{t('chat.welcomeSubtitle')}</p>

      <div className="welcome__suggestions stagger">
        {suggestions.isLoading &&
          Array.from({ length: 4 }, (_, index) => <div key={index} className="welcome__suggestion welcome__suggestion--loading" />)}
        {suggestions.data?.map((suggestion) => (
          <button key={suggestion} className="welcome__suggestion" onClick={() => onPick(suggestion)} disabled={isBusy}>
            <Icon name="sparkle" size={16} />
            <span>{suggestion}</span>
            <Icon name="arrowRight" size={15} className="welcome__suggestion-arrow" />
          </button>
        ))}
      </div>

      <p className="welcome__tip">{t('palette.hint', { keys: shortcutLabel(SHORTCUTS.commandPalette) })}</p>
    </div>
  );
}
