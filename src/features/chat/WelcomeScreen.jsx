import BossOrb from '../../components/BossOrb';
import Icon from '../../components/Icon';
import { useSettings } from '../../context/SettingsContext';
import { getSuggestions } from '../../services/api';
import { getGreeting } from '../../utils/date';
import './WelcomeScreen.css';

// Shown in an empty chat: a greeting plus a few one-tap starter prompts.
export default function WelcomeScreen({ onPick }) {
  const { settings } = useSettings();
  const suggestions = getSuggestions();

  return (
    <div className="welcome">
      <BossOrb size={84} state="listening" />
      <h1 className="welcome__title">
        {getGreeting()}, {settings.userName}
      </h1>
      <p className="welcome__subtitle">What should we get done today?</p>

      <div className="welcome__suggestions">
        {suggestions.map((suggestion) => (
          <button key={suggestion} className="welcome__suggestion" onClick={() => onPick(suggestion)}>
            <Icon name="sparkle" size={16} />
            {suggestion}
          </button>
        ))}
      </div>
    </div>
  );
}
