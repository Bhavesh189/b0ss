import Icon from '../../components/Icon';
import { t } from '../../i18n';
import './ScrollToBottomButton.css';

export default function ScrollToBottomButton({ isVisible, onClick }) {
  return (
    <button
      className={`scroll-bottom ${isVisible ? 'scroll-bottom--visible' : ''}`}
      onClick={onClick}
      aria-label={t('chat.scrollToBottom')}
      tabIndex={isVisible ? 0 : -1}
      aria-hidden={!isVisible}
    >
      <Icon name="arrowDown" size={18} />
    </button>
  );
}
