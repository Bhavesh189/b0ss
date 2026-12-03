// Avatar status "Connecting…" when the live stream drops; "Connected" briefly after.
import test from 'node:test';
import assert from 'node:assert/strict';

test('a short blip never shows; a real drop shows Connecting, then Connected, then normal', async () => {
  const { setStreamUp, connectionPhase } = await import('../src/services/connectionStatus.js');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  setStreamUp(false);
  setStreamUp(true);
  await wait(1000);
  assert.equal(connectionPhase(), 'ok', 'a blip under the grace time stays normal');
  setStreamUp(false);
  await wait(1000);
  assert.equal(connectionPhase(), 'connecting');
  setStreamUp(true);
  assert.equal(connectionPhase(), 'connected');
  await wait(1700);
  assert.equal(connectionPhase(), 'ok');
});
