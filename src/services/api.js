/*
  API layer.

  Every screen talks to the backend only through the functions in this file.
  Right now they return mock data. When the Node.js backend is ready, set
  VITE_API_BASE_URL in .env and replace each mock body with a real request
  (the `request` helper below is already there for that).
*/

import * as mock from './mockData';

const BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Small fetch wrapper for when the real backend is connected.
// eslint-disable-next-line no-unused-vars
async function request(path, options = {}) {
  const response = await fetch(`${BASE_URL}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });

  if (!response.ok) {
    throw new Error(`Request failed: ${response.status}`);
  }
  return response.json();
}

/* ---------- Chats ---------- */

export async function getChats() {
  await wait(150);
  return mock.chats;
}

export async function getMessages(chatId) {
  await wait(200);
  return mock.messagesByChat[chatId] ?? [];
}

/*
  Streams the assistant reply one chunk at a time through `onChunk`.
  With a real backend this would read a Server-Sent Events or fetch stream.
*/
export async function sendMessage({ text, onChunk, signal }) {
  const reply = buildMockReply(text);
  const words = reply.split(/(\s+)/);

  await wait(600);
  for (const word of words) {
    if (signal?.aborted) return;
    onChunk(word);
    await wait(28);
  }
}

function buildMockReply(text) {
  const lower = text.toLowerCase();

  if (lower.includes('code') || lower.includes('react')) {
    return "Sure! Ye ek chhota sa example hai:\n\n```jsx\nfunction Greeting({ name }) {\n  return <p>Hello, {name}!</p>;\n}\n```\n\nBackend connect hote hi main asli code bhi likh dunga.";
  }
  if (lower.includes('plan')) {
    return 'Theek hai, plan ready karta hoon:\n\n- **Subah:** sabse important kaam pehle\n- **Dopahar:** meetings aur review\n- **Shaam:** thoda break, phir gym\n\nKuch change karna ho to bata dena.';
  }
  return `Samajh gaya: "${text}". Abhi main demo mode me hoon, isliye ye sample reply hai. Backend API judte hi asli jawab milega.`;
}

/* ---------- Voice ---------- */

export async function startVoiceCall() {
  await wait(800);
  return { callId: `call-${Date.now()}` };
}

export async function endVoiceCall() {
  await wait(200);
  return { ok: true };
}

/* ---------- Everything else ---------- */

export async function getGoals() {
  await wait(200);
  return mock.goals;
}

export async function getFeed() {
  await wait(200);
  return mock.feedPosts;
}

export async function getIdeas() {
  await wait(200);
  return mock.ideas;
}

export async function getLibrary() {
  await wait(200);
  return mock.libraryFiles;
}

export async function getSpaces() {
  await wait(200);
  return mock.spaces;
}

export function getVoices() {
  return mock.voices;
}

export function getSuggestions() {
  return mock.suggestions;
}
