import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ROUTES } from '../../config/app';
import { useChats } from '../../context/ChatsContext';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { errorMessage } from '../../utils/errors';
import ChatHeader from './ChatHeader';
import Composer from './Composer';
import WelcomeScreen from './WelcomeScreen';
import { queueFirstMessage } from './outbox';
import './ChatPage.css';

// Empty chat: greeting + suggestions. The chat is only created on the first send.
export default function NewChat() {
  const navigate = useNavigate();
  const location = useLocation();
  const chats = useChats();
  const toast = useToast();
  const [isCreating, setIsCreating] = useState(false);

  const start = async (payload) => {
    setIsCreating(true);
    try {
      const chat = await chats.create({});
      queueFirstMessage(chat.id, payload);
      navigate(ROUTES.chat(chat.id), { replace: true });
    } catch (error) {
      toast.error(errorMessage(error));
      setIsCreating(false);
    }
  };

  return (
    <section className="chat-page">
      <ChatHeader title={t('chat.untitled')} />
      <div className="chat-page__body">
        <WelcomeScreen onPick={(content) => start({ content })} isBusy={isCreating} />
      </div>
      <Composer onSend={start} isBusy={isCreating} initialText={location.state?.draft ?? ''} autoFocus />
    </section>
  );
}
