import { useState } from 'react';
import Icon from '../../components/Icon';
import BossOrb from '../../components/BossOrb';
import TypingIndicator from './TypingIndicator';
import { renderMarkdown } from '../../utils/markdown';
import { formatTime } from '../../utils/date';
import './MessageBubble.css';

export default function MessageBubble({ message }) {
  const isUser = message.role === 'user';
  const isWaiting = message.isStreaming && !message.content;

  if (isUser) {
    return (
      <div className="message message--user">
        <div className="message__bubble">{message.content}</div>
      </div>
    );
  }

  return (
    <div className="message message--assistant">
      <BossOrb size={26} state={message.isStreaming ? 'speaking' : 'idle'} />
      <div className="message__body">
        {isWaiting ? (
          <TypingIndicator />
        ) : (
          <div className="message__content">{renderMarkdown(message.content)}</div>
        )}
        {!message.isStreaming && <MessageActions message={message} />}
      </div>
    </div>
  );
}

function MessageActions({ message }) {
  const [copied, setCopied] = useState(false);

  const copyToClipboard = async () => {
    await navigator.clipboard?.writeText(message.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="message__actions">
      <button onClick={copyToClipboard} aria-label="Copy message">
        <Icon name={copied ? 'check' : 'copy'} size={15} />
      </button>
      <button aria-label="Read aloud">
        <Icon name="speaker" size={15} />
      </button>
      <button aria-label="Good reply">
        <Icon name="thumbsUp" size={15} />
      </button>
      <span className="message__time">{formatTime(message.createdAt)}</span>
    </div>
  );
}
