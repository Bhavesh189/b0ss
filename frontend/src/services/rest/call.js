import { openSocket } from '../http/socket';
import { tokenStore } from '../http/tokenStore';

const AUDIO_CHUNK_MS = 250;

/*
  Real voice call:
    1. POST /calls            -> { callId, socketUrl? }
    2. open the WebSocket     -> server sends state / caption / audio events
    3. stream the microphone  -> binary webm/opus chunks every 250 ms
*/
export function createCallApi(http, { voiceSocketUrl }) {
  return {

    async connect({ voiceId, onEvent }) {
      onEvent({ type: 'state', state: 'connecting' });
      const { callId, socketUrl } = await http.post('/calls', { voiceId });

      // The session token never goes in the URL (URLs end up in proxy and server
      // logs). It is the first frame instead, queued until the socket opens.
      const url = new URL(socketUrl || voiceSocketUrl);
      url.searchParams.set('callId', callId);

      const player = createAudioPlayer();
      let recorder = null;
      let micStream = null;
      let endedByAgent = false;
      const stopMic = () => {
        if (recorder && recorder.state !== 'inactive') recorder.stop();
        micStream?.getTracks().forEach((track) => track.stop());
      };

      const socket = openSocket(url.toString(), {
        onMessage(message) {
          if (message.type === 'audio') player.enqueue(message.data, message.mimeType);
          else if (message.type === 'end_call') {
            // B0SS hung up because the user asked it to ("call kaat de", "bye").
            // Same as the End button: stop the mic now, let the goodbye finish
            // playing (max a few seconds), then leave the call.
            endedByAgent = true;
            stopMic();
            player.whenIdle(5000).then(() => {
              player.stop();
              onEvent({ type: 'end_call', reason: message.reason });
            });
          } else onEvent(message);
        },
        onClose: () => {
          if (!endedByAgent) onEvent({ type: 'ended' });
        },
        onError: () => onEvent({ type: 'error', error: { code: 'network' } }),
      });
      socket.send({ type: 'auth', token: tokenStore.get() });

      try {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        recorder = new MediaRecorder(micStream, { mimeType: 'audio/webm;codecs=opus' });
        recorder.ondataavailable = (event) => event.data.size && socket.sendBinary(event.data);
        recorder.start(AUDIO_CHUNK_MS);
      } catch {
        onEvent({ type: 'error', error: { code: 'mic_blocked' } });
      }

      return {
        setMuted(muted) {
          if (!recorder) return;
          if (muted && recorder.state === 'recording') recorder.pause();
          if (!muted && recorder.state === 'paused') recorder.resume();
          socket.send({ type: 'mute', muted });
        },
        setSpeaker(on) {
          player.setMuted(!on);
        },
        async end() {
          socket.send({ type: 'end' });
          stopMic();
          player.stop();
          socket.close();
          await http.post(`/calls/${callId}/end`).catch(() => {});
        },
      };
    },
  };
}

// Plays base64 audio chunks from the server one after another
function createAudioPlayer() {
  const queue = [];
  let current = null;
  let muted = false;

  const playNext = () => {
    if (current || queue.length === 0) return;
    current = new Audio(queue.shift());
    current.muted = muted;
    current.onended = () => {
      current = null;
      playNext();
      notifyIdle();
    };
    current.play().catch(() => {
      current = null;
      playNext();
      notifyIdle();
    });
  };

  const idleWaiters = [];
  const notifyIdle = () => {
    if (current || queue.length) return;
    while (idleWaiters.length) idleWaiters.shift()();
  };

  return {
    /** Resolves once everything queued has played (or after timeoutMs). */
    whenIdle(timeoutMs = 5000) {
      if (!current && !queue.length) return Promise.resolve();
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        setTimeout(resolve, timeoutMs);
      });
    },
    enqueue(base64, mimeType = 'audio/mpeg') {
      queue.push(`data:${mimeType};base64,${base64}`);
      playNext();
    },
    setMuted(value) {
      muted = value;
      if (current) current.muted = value;
    },
    stop() {
      queue.length = 0;
      current?.pause();
      current = null;
    },
  };
}
