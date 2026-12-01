import { useEffect, useRef } from 'react';
import MessageBubble from './MessageBubble';
import Skeleton from '../../components/Skeleton';
import './MessageList.css';

export default function MessageList({ messages, isLoading }) {
  const endRef = useRef(null);
  const lastMessage = messages[messages.length - 1];

  // Keep the newest message in view, including while it streams in
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, lastMessage?.content]);

  if (isLoading) {
    return (
      <div className="message-list">
        <Skeleton count={3} height={56} />
      </div>
    );
  }

  return (
    <div className="message-list" role="log" aria-live="polite">
      {messages.map((message) => (
        <MessageBubble key={message.id} message={message} />
      ))}
      <div ref={endRef} />
    </div>
  );
}
