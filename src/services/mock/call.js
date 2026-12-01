import { callScript } from './fixtures/callScript';
import { clone, delay } from './utils';
import { db } from './db';

const SPEAK_MS = 3200;
const LISTEN_MS = 4000;
const THINK_MS = 900;

/*
  Fake call: the assistant speaks a line, listens, thinks, speaks again.
  Emits the same events as the real WebSocket call.
*/
export const mockCallApi = {
  async getVoices() {
    await delay(100);
    return clone(db.voices);
  },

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
      onEvent({ type: 'caption', role: 'assistant', text: callScript[turn % callScript.length], final: true });
      turn += 1;
      schedule(listen, SPEAK_MS);
    };
    const listen = () => {
      onEvent({ type: 'state', state: 'listening' });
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
      async end() {
        ended = true;
        clearTimeout(timer);
        onEvent({ type: 'ended' });
        await delay(150);
      },
    };
  },
};
