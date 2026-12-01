/*
  Hands the first message of a brand-new chat from the "new chat" screen
  to the chat screen that opens after the chat is created.
*/
const pending = new Map();

export function queueFirstMessage(chatId, payload) {
  pending.set(chatId, payload);
}

export function takeFirstMessage(chatId) {
  const payload = pending.get(chatId);
  pending.delete(chatId);
  return payload;
}
