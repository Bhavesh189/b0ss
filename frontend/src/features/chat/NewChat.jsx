import { useEffect, useState } from 'react';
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
import { resetAvatarSteps } from '../avatar';
import { consumeComposerDraft, useComposerDraft } from './composerDraftStore';
import { chatToRestore } from './lastChat';
import './ChatPage.css';

// "/" — a new hunt. The chat is only created on the first send.
export default function NewChat() {
  const navigate = useNavigate();
  const location = useLocation();
  const chats = useChats();
  const toast = useToast();
  const [isCreating, setIsCreating] = useState(false);
  const [draft, setDraft] = useState(null);
  // Cycle 22: "Change avatar" (Settings/panel) drops its draft here too.
  const composerDraft = useComposerDraft();

  // A new hunt starts with an empty side panel: no steps carried over from
  // the hunt that was open before ("Finding bug bounty programs" etc.).
  useEffect(() => {
    resetAvatarSteps(null);
    // Browser reopened: go back to the hunt that was open last time
    const restore = location.pathname === ROUTES.home ? chatToRestore() : null;
    if (restore) navigate(ROUTES.chat(restore), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
          draft={composerDraft ?? draft}
          onDraftApplied={consumeComposerDraft}
          placeholder={t('home.placeholder')}
          showHint={false}
          autoFocus
        />
      </div>
    </section>
  );
}
