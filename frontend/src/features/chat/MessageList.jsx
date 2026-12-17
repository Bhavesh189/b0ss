import { useCallback, useMemo, useState } from 'react';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { libraryFileName } from './menuOptions';
import Button from '../../components/Button';
import { useSettings } from '../../context/SettingsContext';
import { useSpeechSynthesis } from '../../hooks/useSpeechSynthesis';
import { t } from '../../i18n';
import { formatRelativeDate } from '../../utils/date';
import { groupMessages } from './groupMessages';
import MessageBubble from './MessageBubble';
import SecureCard from '../cards/SecureCard';
import { placeCards } from './threadCards';
import './MessageList.css';

export default function MessageList({ messages, cards = [], isReplying, hasEarlier, onLoadEarlier, onEdit, onRegenerate, onFeedback, onReact, onReply, onDelete, onCardResolved, onChoice, showDaySeparators = true }) {
  const { settings } = useSettings();
  const speech = useSpeechSynthesis();
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  const toast = useToast();

  // Message menu -> Save to Library: the reply goes to your Library as a .md file
  const saveToLibrary = useCallback(
    async (message) => {
      try {
        const file = new File([message.content], libraryFileName(message.content), { type: 'text/markdown' });
        await api.library.upload(file);
        toast.success(t('messageMenu.saved'));
      } catch (error) {
        toast.error(errorMessage(error) || t('messageMenu.saveFailed'));
      }
    },
    [toast],
  );

  const deleteMessage = useCallback(
    async (messageId) => {
      try {
        await onDelete(messageId);
        toast.show(t('messageMenu.deleted'));
      } catch (error) {
        toast.error(errorMessage(error) || t('messageMenu.deleteFailed'));
      }
    },
    [onDelete, toast],
  );
  // Connect / Secure Vault cards are part of the conversation, placed by time.
  const rows = useMemo(() => placeCards(groupMessages(messages), cards).filter((row) => showDaySeparators || row.type !== 'day'), [messages, cards, showDaySeparators]);

  const lastAssistantId = [...messages].reverse().find((message) => message.role === 'assistant')?.id;
  // Reply buttons ("Start hunt" / "Not now") only on the newest message, while nothing is running
  const choicesId = !isReplying && onChoice && messages.at(-1)?.role === 'assistant' ? messages.at(-1).id : null;
  const lastUserId = [...messages].reverse().find((message) => message.role === 'user')?.id;

  const loadEarlier = async () => {
    setIsLoadingEarlier(true);
    try {
      await onLoadEarlier();
    } finally {
      setIsLoadingEarlier(false);
    }
  };

  return (
    <div className="message-list" role="log" aria-live="polite" aria-relevant="additions" aria-label={settings.assistantName}>
      {hasEarlier && (
        <div className="message-list__earlier">
          <Button size="sm" variant="ghost" onClick={loadEarlier} isLoading={isLoadingEarlier}>
            {t('common.loadMore')}
          </Button>
        </div>
      )}

      {rows.map((row) =>
        row.type === 'day' ? (
          <div key={row.key} className="message-list__day" role="separator">
            <span>{formatRelativeDate(row.date)}</span>
          </div>
        ) : row.type === 'card' ? (
          <div key={row.key} className="message-list__card">
            <SecureCard card={{ ...row.card, approvalId: row.card.id }} onResolved={(update) => onCardResolved?.(row.card.id, update)} />
          </div>
        ) : (
          <MessageBubble
            key={row.key}
            message={row.message}
            assistantName={settings.assistantName}
            isFirstInGroup={row.isFirstInGroup}
            isLastInGroup={row.isLastInGroup}
            canEdit={!isReplying && row.message.id === lastUserId}
            canRegenerate={!isReplying && row.message.id === lastAssistantId}
            canChange={!isReplying}
            onEdit={onEdit}
            onDelete={onDelete ? deleteMessage : undefined}
            onSaveToLibrary={saveToLibrary}
            onRegenerate={onRegenerate}
            onFeedback={onFeedback}
            onReact={onReact}
            onReply={onReply}
            onChoice={row.message.id === choicesId ? onChoice : undefined}
            speech={speech}
          />
        ),
      )}
    </div>
  );
}
