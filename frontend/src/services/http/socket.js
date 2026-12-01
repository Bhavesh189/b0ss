/*
  Thin WebSocket wrapper for the voice call.
  JSON messages go through send(); raw audio goes through sendBinary().

    const socket = openSocket(url, { onMessage, onClose });
    socket.send({ type: 'mute', muted: true });
    socket.close();
*/
export function openSocket(url, { onOpen, onMessage, onClose, onError } = {}) {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const queue = [];

  socket.addEventListener('open', () => {
    // Anything sent before the connection opened goes out now
    while (queue.length) socket.send(queue.shift());
    onOpen?.();
  });

  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') {
      onMessage?.({ type: 'binary', data: event.data });
      return;
    }
    try {
      onMessage?.(JSON.parse(event.data));
    } catch {
      onMessage?.({ type: 'text', text: event.data });
    }
  });

  socket.addEventListener('close', (event) => onClose?.(event));
  socket.addEventListener('error', (event) => onError?.(event));

  const transmit = (payload) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(payload);
    else if (socket.readyState === WebSocket.CONNECTING) queue.push(payload);
  };

  return {
    send: (message) => transmit(JSON.stringify(message)),
    sendBinary: (data) => transmit(data),
    close: () => socket.close(1000, 'client closed'),
    get isOpen() {
      return socket.readyState === WebSocket.OPEN;
    },
  };
}
