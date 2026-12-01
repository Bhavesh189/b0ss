/*
  Reads a Server-Sent Events stream from a fetch Response and calls
  onEvent({ type, ...data }) for every event.

  Expected wire format (see docs/API_CONTRACT.md):
    event: delta
    data: {"text":"Hello"}
*/
export async function readEventStream(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // Events are separated by a blank line
    let boundary;
    while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const rawEvent = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
      const event = parseEvent(rawEvent);
      if (event) onEvent(event);
    }
  }

  const last = parseEvent(buffer);
  if (last) onEvent(last);
}

function parseEvent(rawEvent) {
  let type = 'message';
  const dataLines = [];

  for (const line of rawEvent.split(/\r?\n/)) {
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;

  const rawData = dataLines.join('\n');
  try {
    const data = JSON.parse(rawData);
    return { type: data.type ?? type, ...data };
  } catch {
    return { type, text: rawData };
  }
}
