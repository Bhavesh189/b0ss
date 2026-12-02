import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ROUTES } from '../../config/app';
import { useChats } from '../../context/ChatsContext';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { errorMessage } from '../../utils/errors';
import ChatHeader from './ChatHeader';
import Composer from './Composer';
import HomeScreen from './HomeScreen';
import { queueFirstMessage } from './outbox';
import './ChatPage.css';

// "/" — a new hunt. The chat is only created on the first send.
export default function NewChat() {
  const navigate = useNavigate();
  const location = useLocation();
  const chats = useChats();
  const toast = useToast();
  const [isCreating, setIsCreating] = useState(false);
  const [draft, setDraft] = useState(null);

  const start = async (payload) => {
    setIsCreating(true);
    try {
      const chat = await chats.create({});
      queueFirstMessage(chat.id, payload);
      navigate(ROUTES.chat(chat.id), { replace: true });
    } catch (error) {
      // Pre-launch this is the calm "opens at launch" note, not an error
      toast.error(errorMessage(error));
      setIsCreating(false);
    }
  };

  return (
    <section className="chat-page chat-page--home">
      <ChatHeader title={t('chat.untitled')} />
      <div className="chat-page__body">
        <HomeScreen onStarter={(text) => setDraft({ text })} />
      </div>
      {/* Input pinned to the bottom, like the hunt view (and every chat app) */}
      <div className="chat-page__footer chat-page__footer--home">
        <Composer
          onSend={start}
          isBusy={isCreating}
          initialText={location.state?.draft ?? ''}
          draft={draft}
          placeholder={t('home.placeholder')}
          showHint={false}
          autoFocus
        />
      </div>
    </section>
  );
}
