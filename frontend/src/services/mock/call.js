import { callScript } from './fixtures/callScript';
import { delay } from './utils';
import { env } from '../../config/env';

const SPEAK_MS = 3200;
const LISTEN_MS = 4000;
const THINK_MS = 900;

/*
  Dev-only call: the assistant speaks a line, listens, thinks, speaks again.
  Emits the same events as the real WebSocket call.
*/
export const mockCallApi = {
  async connect({ onEvent }) {
    onEvent({ type: 'state', state: 'connecting' });
    await delay(800);

    let turn = 0;
    let timer = null;
    let ended = false;

    const schedule = (fn, ms) => {
      timer = setTimeout(() => !ended && fn(), ms);
    };

    const speak = () => {
      onEvent({ type: 'state', state: 'speaking' });
      // Captions only in a seeded dev session; a real call streams them from the server
      const text = callScript[turn % callScript.length];
      if (env.mockSeed) {
        onEvent({ type: 'caption', role: 'assistant', text, final: true });
        onEvent({ type: 'speech', state: 'start', text, durationMs: SPEAK_MS - 200 });
      }
      turn += 1;
      schedule(() => {
        if (env.mockSeed) onEvent({ type: 'speech', state: 'end', text });
        listen();
      }, SPEAK_MS);
    };
    const listen = () => {
      onEvent({ type: 'state', state: 'listening' });
      // Live caption of the user (seeded dev session only)
      if (env.mockSeed) setTimeout(() => !ended && onEvent({ type: 'caption', role: 'user', text: 'Check the login page', final: false }), 1200);
      if (env.mockSeed) setTimeout(() => !ended && onEvent({ type: 'caption', role: 'user', text: 'Check the login page first', final: true }), 2600);
      schedule(think, LISTEN_MS);
    };
    const think = () => {
      onEvent({ type: 'state', state: 'thinking' });
      schedule(speak, THINK_MS);
    };

    speak();

    return {
      setMuted() {},
      setSpeaker() {},
      // Same interface as the real session: the call screen calls these
      // unconditionally (via `?.`), and a mock missing them hides real
      // wiring bugs in dev.
      setVoice() {},
      setOutput() {},
      async end() {
        ended = true;
        clearTimeout(timer);
        onEvent({ type: 'ended' });
        await delay(150);
      },
    };
  },
};
