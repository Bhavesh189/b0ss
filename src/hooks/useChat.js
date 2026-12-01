import { useCallback, useEffect, useRef, useState } from 'react';
import { getMessages, sendMessage } from '../services/api';

const createId = () => Math.random().toString(36).slice(2, 10);

export function useChat(chatId) {
  const [messages, setMessages] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isReplying, setIsReplying] = useState(false);
  const abortRef = useRef(null);

  useEffect(() => {
    let isActive = true;
    setIsLoading(true);

    getMessages(chatId).then((loaded) => {
      if (!isActive) return;
      setMessages(loaded);
      setIsLoading(false);
    });

    return () => {
      isActive = false;
      abortRef.current?.abort();
    };
  }, [chatId]);

  const send = useCallback(async (text) => {
    const trimmed = text.trim();
    if (!trimmed) return;

    const now = new Date().toISOString();
    const userMessage = { id: createId(), role: 'user', content: trimmed, createdAt: now };
    const replyId = createId();

    setMessages((current) => [
      ...current,
      userMessage,
      { id: replyId, role: 'assistant', content: '', createdAt: now, isStreaming: true },
    ]);
    setIsReplying(true);

    const controller = new AbortController();
    abortRef.current = controller;

    const appendToReply = (chunk) =>
      setMessages((current) =>
        current.map((message) =>
          message.id === replyId ? { ...message, content: message.content + chunk } : message,
        ),
      );

    try {
      await sendMessage({ text: trimmed, onChunk: appendToReply, signal: controller.signal });
    } finally {
      setMessages((current) =>
        current.map((message) =>
          message.id === replyId ? { ...message, isStreaming: false } : message,
        ),
      );
      setIsReplying(false);
    }
  }, []);

  const stop = useCallback(() => abortRef.current?.abort(), []);

  return { messages, isLoading, isReplying, send, stop };
}
