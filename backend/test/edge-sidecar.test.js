/**
 * Edge TTS sidecar single-flight + disconnect cancellation (2026-12-18).
 *
 * Live failure: the API aborts fetches on purpose (first-byte timeout,
 * hedge replacement, warm-up, barge-in) and retries at once, but the
 * sidecar kept the aborted request's upstream Microsoft connection
 * alive until audio/write-fail. Orphans ran parallel to the retry from
 * the same IP -> throttling (1006s, 5-9s first audio, 6.3s gaps).
 *
 * aiohttp/edge_tts are not installed in this environment, so the
 * behavioural half runs server.py under python3 with both modules
 * stubbed: a fake Communicate whose stream can delay, block, hang,
 * fail, or yield audio, and fake requests whose transport can start
 * closing mid-flight. That exercises the real lock/watcher/race code
 * in server.py; only the network edges are fake. Skips gracefully if
 * python3 is unavailable.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPy = path.join(here, '..', 'edge-tts', 'server.py');
const source = fs.readFileSync(serverPy, 'utf8');

test('sidecar source invariants: single-flight, bounded wait, disconnect watcher, no text/audio logging', () => {
  assert.match(source, /_synthesis_lock = asyncio\.Lock\(\)/, 'one process-wide synthesis lock');
  assert.match(source, /SYNTHESIS_LOCK_WAIT_SECONDS = 10\.0/, 'bounded lock wait');
  assert.match(source, /status=503/, 'queued-too-long is rejected 503, not stacked upstream');
  assert.match(source, /transport\.is_closing\(\)/, 'client-disconnect watcher polls the transport');
  assert.match(source, /aclose/, 'upstream stream is closed explicitly on abandonment');
  assert.match(source, /web\.get\("\/health", health\)/, '/health kept');
  assert.match(source, /access_log=None/, 'no access log (no caller details)');
  assert.doesNotMatch(source, /print\([^)]*\btext\b/, 'never logs the spoken text');
  assert.doesNotMatch(source, /print\([^)]*\bchunk\b/, 'never logs audio chunks');
});

const python = spawnSync('python3', ['--version'], { encoding: 'utf8' });
const havePython = !python.error && python.status === 0;

test('sidecar server.py is valid Python', { skip: !havePython && 'python3 unavailable' }, () => {
  const check = spawnSync(
    'python3',
    ['-c', 'import sys; compile(open(sys.argv[1]).read(), sys.argv[1], "exec")', serverPy],
    { encoding: 'utf8' },
  );
  assert.equal(check.status, 0, check.stderr);
});

const HARNESS = `
import asyncio, importlib.util, sys, time, types

# ---- stub aiohttp ----
class Response:
    def __init__(self, status=200, text=None, headers=None):
        self.status = status; self.text = text; self.headers = headers or {}
class StreamResponse:
    def __init__(self, headers=None):
        self.status = 200; self.headers = headers or {}
        self.chunks = []; self.prepared = False; self.eof = False
    async def prepare(self, request): self.prepared = True
    async def write(self, data): self.chunks.append(data)
    async def write_eof(self): self.eof = True
class Application:
    def __init__(self, **kw): self.routes = []
    def add_routes(self, routes): self.routes.extend(routes)
web = types.SimpleNamespace(
    Response=Response, StreamResponse=StreamResponse, Application=Application,
    post=lambda p, h: (p, h), get=lambda p, h: (p, h),
    run_app=lambda *a, **k: None,
)
sys.modules["aiohttp"] = types.SimpleNamespace(web=web)

# ---- stub edge_tts ----
class FakeCommunicate:
    scripts = []; calls = []; active = 0; max_active = 0
    def __init__(self, text, voice, rate="+0%"):
        self.text = text; self.voice = voice; self.closed = False
        self.index = len(FakeCommunicate.calls)
        FakeCommunicate.calls.append(self)
    def stream(self):
        return self._gen()
    async def _gen(self):
        FakeCommunicate.active += 1
        FakeCommunicate.max_active = max(FakeCommunicate.max_active, FakeCommunicate.active)
        try:
            async for chunk in FakeCommunicate.scripts[self.index](self):
                yield chunk
        finally:
            FakeCommunicate.active -= 1
            self.closed = True
sys.modules["edge_tts"] = types.SimpleNamespace(Communicate=FakeCommunicate)

sys.dont_write_bytecode = True  # keep __pycache__ out of the worktree
spec = importlib.util.spec_from_file_location("edge_sidecar", sys.argv[1])
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
server.DISCONNECT_POLL_SECONDS = 0.01

def audio(data): return {"type": "audio", "data": data}
def delay_audio(delay, data):
    async def script(comm):
        await asyncio.sleep(delay)
        yield audio(data)
    return script
def block_audio(event, data):
    async def script(comm):
        await event.wait()
        yield audio(data)
    return script
def hang(comm):
    async def script(c):
        await asyncio.Event().wait()
        yield audio(b"never")
    return script(comm)
def audio_then_hang(data):
    async def script(comm):
        yield audio(data)
        await asyncio.Event().wait()
        yield audio(b"never")
    return script
def fail(comm):
    async def script(c):
        raise RuntimeError("upstream 1006")
        yield audio(b"never")
    return script(comm)
def no_audio(comm):
    async def script(c):
        yield {"type": "WordBoundary"}
    return script(comm)

class Transport:
    def __init__(self): self.closing = False
    def is_closing(self): return self.closing
class Request:
    def __init__(self, body, transport=None):
        self._body = body; self.transport = transport or Transport()
    async def json(self): return self._body

def reset(scripts):
    assert not server._synthesis_lock.locked(), "lock leaked from previous scenario"
    FakeCommunicate.scripts = scripts
    FakeCommunicate.calls = []
    FakeCommunicate.active = 0
    FakeCommunicate.max_active = 0
    server.SYNTHESIS_LOCK_WAIT_SECONDS = 10.0

async def speak(text="hello", transport=None, **body):
    req = Request({"text": text, **body}, transport)
    return await asyncio.wait_for(server.speak(req), 5)

async def main():
    # 1. Concurrent requests never overlap upstream.
    reset([delay_audio(0.15, b"a0"), delay_audio(0.15, b"a1"), delay_audio(0.15, b"a2")])
    results = await asyncio.gather(speak("one"), speak("two"), speak("three"))
    assert FakeCommunicate.max_active == 1, "max upstream concurrency was %s" % FakeCommunicate.max_active
    assert sorted(r.chunks[0] for r in results) == [b"a0", b"a1", b"a2"]
    assert all(r.eof for r in results)
    print("PASS concurrent requests are single-flight upstream")

    # 2. Bounded wait: queued caller gets 503; /health stays instant.
    gate = asyncio.Event()
    reset([block_audio(gate, b"first"), delay_audio(0, b"second")])
    first = asyncio.ensure_future(speak("first"))
    await asyncio.sleep(0.05)
    health = await asyncio.wait_for(server.health(None), 0.5)
    assert health.text == "ok", "health blocked behind synthesis"
    server.SYNTHESIS_LOCK_WAIT_SECONDS = 0.15
    queued = await speak("second")
    assert queued.status == 503, "expected 503, got %s" % queued.status
    assert len(FakeCommunicate.calls) == 1, "rejected request must not start upstream"
    gate.set()
    assert (await first).chunks == [b"first"]
    print("PASS bounded wait rejects 503 and /health never queues")

    # 3. Disconnect while upstream silent: abandoned promptly, upstream
    #    closed, slot freed for the retry (the orphan bug).
    reset([hang, delay_audio(0, b"retry")])
    transport = Transport()
    orphan = asyncio.ensure_future(speak("slow", transport))
    await asyncio.sleep(0.1)
    started = time.monotonic()
    transport.closing = True
    result = await asyncio.wait_for(orphan, 2)
    elapsed = time.monotonic() - started
    assert result.status == 499, "expected 499, got %s" % result.status
    assert elapsed < 1.0, "abandonment took %.2fs" % elapsed
    assert FakeCommunicate.calls[0].closed, "upstream stream not closed on disconnect"
    assert FakeCommunicate.active == 0
    retry = await speak("retry")
    assert retry.chunks == [b"retry"], "slot not freed after abandonment"
    print("PASS disconnect during upstream silence cancels upstream and frees slot")

    # 4. Disconnect while queued: never starts upstream, slot untouched.
    gate = asyncio.Event()
    # Only two scripts: the queued request must never consume one.
    reset([block_audio(gate, b"first"), delay_audio(0, b"third")])
    first = asyncio.ensure_future(speak("first"))
    await asyncio.sleep(0.05)
    transport = Transport()
    queued = asyncio.ensure_future(speak("queued", transport))
    await asyncio.sleep(0.05)
    transport.closing = True
    result = await asyncio.wait_for(queued, 2)
    assert result.status == 499, "expected 499, got %s" % result.status
    assert len(FakeCommunicate.calls) == 1, "disconnected queued request started upstream"
    gate.set()
    assert (await first).chunks == [b"first"]
    assert (await speak("third")).chunks == [b"third"]
    print("PASS disconnect while queued never reaches upstream")

    # 5. Disconnect after audio started: prepared response handed back,
    #    upstream still closed, slot freed.
    reset([audio_then_hang(b"part"), delay_audio(0, b"next")])
    transport = Transport()
    task = asyncio.ensure_future(speak("part", transport))
    await asyncio.sleep(0.1)
    transport.closing = True
    result = await asyncio.wait_for(task, 2)
    assert result.chunks == [b"part"]
    assert FakeCommunicate.calls[0].closed
    assert (await speak("next")).chunks == [b"next"]
    print("PASS disconnect after first audio closes upstream and frees slot")

    # 6. Existing failure contract preserved.
    reset([fail, no_audio])
    assert (await speak("boom")).status == 502
    assert (await speak("silent")).status == 502
    assert (await speak("x", voice="not a voice")).status == 400
    assert (await speak("   ")).status == 400
    assert len(FakeCommunicate.calls) == 2, "invalid requests must not start upstream"
    print("PASS 502/400 contract preserved")

    # 7. Normal streaming: non-audio chunks skipped, order kept, EOF sent.
    async def mixed(comm):
        yield {"type": "WordBoundary"}
        yield audio(b"one")
        yield audio(b"two")
    reset([mixed])
    result = await speak("mixed")
    assert result.chunks == [b"one", b"two"] and result.eof
    assert result.headers.get("Content-Type") == "audio/mpeg"
    print("PASS normal streaming unchanged")
    print("ALL PASS")

asyncio.run(main())
`;

test('sidecar behaviour under stubbed aiohttp/edge_tts', { skip: !havePython && 'python3 unavailable' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-sidecar-'));
  try {
    const harness = path.join(dir, 'harness.py');
    fs.writeFileSync(harness, HARNESS);
    const run = spawnSync('python3', [harness, serverPy], { encoding: 'utf8', timeout: 30000 });
    assert.equal(run.status, 0, `harness failed\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert.match(run.stdout, /ALL PASS/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
