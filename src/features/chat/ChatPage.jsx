import { useParams } from 'react-router-dom';
import { useChat } from '../../hooks/useChat';
import ChatHeader from './ChatHeader';
import MessageList from './MessageList';
import Composer from './Composer';
import WelcomeScreen from './WelcomeScreen';
import './ChatPage.css';

const chatTitles = {
  main: 'Main chat',
  new: 'New chat',
  portfolio: 'Portfolio redesign',
  'trip-goa': 'Goa trip',
  gym: 'Workout plan',
};

export default function ChatPage() {
  const { chatId = 'main' } = useParams();
  const { messages, isLoading, isReplying, send, stop } = useChat(chatId);

  const showWelcome = !isLoading && messages.length === 0;

  return (
    <section className="chat-page">
      <ChatHeader title={chatTitles[chatId] ?? 'Chat'} />

      <div className="chat-page__body">
        {showWelcome ? (
          <WelcomeScreen onPick={send} />
        ) : (
          <MessageList messages={messages} isLoading={isLoading} />
        )}
      </div>

      <Composer onSend={send} onStop={stop} isReplying={isReplying} />
    </section>
  );
}
