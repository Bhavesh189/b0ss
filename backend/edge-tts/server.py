"""
POST /speak {"text": "...", "voice": "en-US-AndrewMultilingualNeural", "rate": "+0%"}
  -> audio/mpeg (streamed as Edge sends it)
GET /health -> ok

Nothing is stored or logged: no text, no audio, no caller details. Only
failures are logged (one line: the exception type, never the text), and a
client that goes away mid-stream is silent - the API aborts slow first
sentences on purpose (its first-byte timeout), so a disconnect traceback
here used to fill the log on every real call.

Single-flight + disconnect cancellation (2026-12-18): the API aborts
fetches on purpose (first-byte timeout, hedge replacement, warm-up,
barge-in) and immediately retries, but this sidecar used to keep the
aborted request's upstream Microsoft connection alive until audio
arrived or a write failed. The orphan then ran in parallel with the
retry from the same IP, which is exactly what gets the IP throttled
(1006s, multi-second first audio, gaps). So now:

- One upstream synthesis at a time, process-wide. A request that
  cannot get the slot within SYNTHESIS_LOCK_WAIT_SECONDS is rejected
  503 instead of queueing (and stacking up upstream connections)
  forever.
- A watcher polls the client transport; when the caller disconnects
  - while queued for the slot or while upstream is silent - the
  request is abandoned and the upstream stream is closed promptly,
  freeing the slot for the caller's retry instead of competing
  with it.
"""
import asyncio
import contextlib
import re
import sys

from aiohttp import web
import edge_tts

DEFAULT_VOICE = "en-US-AndrewMultilingualNeural"
VOICE_RE = re.compile(r"^[a-z]{2,3}-[A-Z]{2}(-[A-Za-z]+)?-[A-Za-z]+Neural$")
RATE_RE = re.compile(r"^[+-]\d{1,2}%$")
MAX_CHARS = 3000

# How long a /speak may wait for the single synthesis slot before it is
# rejected 503. Longer than the API's first-byte budgets (4.5-8s on a
# call), so in practice a queued caller either gets the slot when the
# current synthesis ends / is abandoned, or disconnects first and is
# dropped by the watcher; the bound only bites for a caller that stays
# connected behind a stuck synthesis (e.g. the 15s voice-sample path).
SYNTHESIS_LOCK_WAIT_SECONDS = 10.0
# Client-disconnect poll interval. One synthesis at a time, so this is
# one tiny wakeup per interval; 50ms keeps abandonment prompt without
# measurable CPU.
DISCONNECT_POLL_SECONDS = 0.05
# Bound on closing the upstream stream while still holding the slot, so
# a hung Microsoft websocket close cannot block every later synthesis.
UPSTREAM_CLOSE_TIMEOUT_SECONDS = 2.0

# The single-flight slot. Module-level is safe on Python 3.12 (locks no
# longer bind to a loop at creation); it is only ever awaited inside
# the running app.
_synthesis_lock = asyncio.Lock()


async def _watch_disconnect(request, gone):
    """Set `gone` as soon as the caller's transport starts closing.

    aiohttp has no public on-disconnect callback for handlers, and the
    handler task is not cancelled on disconnect by default, so poll
    the transport. A caller that aborted its fetch (the API does this
    on purpose) shows up here within one poll interval.
    """
    transport = request.transport
    if transport is None:
        return
    while not gone.is_set():
        if transport.is_closing():
            gone.set()
            return
        await asyncio.sleep(DISCONNECT_POLL_SECONDS)


async def _close_upstream(stream):
    """Close the edge_tts stream (its Microsoft websocket) promptly.

    Awaited while the synthesis slot is still held, so the next
    synthesis never starts while this upstream connection is still
    tearing down. Bounded and silent: close failures are not caller
    failures and must not mask the real result.
    """
    aclose = getattr(stream, "aclose", None)
    if aclose is None:
        return
    with contextlib.suppress(Exception):
        await asyncio.wait_for(aclose(), UPSTREAM_CLOSE_TIMEOUT_SECONDS)


def _client_gone(response):
    """Result for an abandoned request: the caller is already gone, so
    this is never delivered; 499 just keeps the handler contract (and
    the tests) honest about what happened. If audio already started,
    hand back the prepared response as before."""
    if response is not None:
        return response
    return web.Response(status=499, text="client disconnected")


async def _synthesize(request, text, voice, rate, gone):
    # --- take the single-flight slot, with a bounded wait ---
    acquire = asyncio.ensure_future(_synthesis_lock.acquire())
    gone_wait = asyncio.ensure_future(gone.wait())
    try:
        done, _pending = await asyncio.wait(
            {acquire, gone_wait},
            timeout=SYNTHESIS_LOCK_WAIT_SECONDS,
            return_when=asyncio.FIRST_COMPLETED,
        )
    except asyncio.CancelledError:
        # Shutdown while queued: never leave a pending acquire behind
        # to take (and leak) the slot after this handler is gone.
        acquire.cancel()
        raise
    finally:
        gone_wait.cancel()
    if acquire not in done:
        # Timed out, or the caller disconnected while queued. Cancel
        # the pending acquire so this waiter can never take the slot
        # later and start an upstream synthesis nobody is waiting for.
        acquire.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await acquire
        if gone.is_set():
            return _client_gone(None)
        print("edge-tts: busy, rejected queued request", file=sys.stderr, flush=True)
        return web.Response(
            status=503,
            text="voice service busy",
            headers={"Retry-After": "1"},
        )

    # --- slot held: exactly one upstream synthesis from here ---
    try:
        if gone.is_set():
            return _client_gone(None)
        response = None
        stream = edge_tts.Communicate(text, voice, rate=rate).stream()
        try:
            iterator = stream.__aiter__()
            while True:
                if gone.is_set():
                    return _client_gone(response)
                # Race the next upstream chunk against the caller
                # going away: upstream silence is exactly when an
                # aborted request used to linger as an orphan.
                next_chunk = asyncio.ensure_future(iterator.__anext__())
                gone_wait = asyncio.ensure_future(gone.wait())
                try:
                    done, _pending = await asyncio.wait(
                        {next_chunk, gone_wait},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                except asyncio.CancelledError:
                    next_chunk.cancel()
                    raise
                finally:
                    gone_wait.cancel()
                if next_chunk not in done:
                    # Caller gone while upstream silent: cancel the
                    # pending chunk fetch, which throws into the
                    # edge_tts generator and closes its websocket;
                    # _close_upstream in the finally finishes the
                    # teardown before the slot is released.
                    next_chunk.cancel()
                    with contextlib.suppress(
                        asyncio.CancelledError, StopAsyncIteration
                    ):
                        await next_chunk
                    return _client_gone(response)
                try:
                    chunk = next_chunk.result()
                except StopAsyncIteration:
                    break
                if chunk.get("type") != "audio":
                    continue
                if response is None:
                    response = web.StreamResponse(headers={"Content-Type": "audio/mpeg", "Cache-Control": "no-store"})
                    await response.prepare(request)
                await response.write(chunk["data"])
        except ConnectionResetError:
            # The caller went away mid-stream (e.g. the API's
            # first-byte timeout): nothing more to send, no traceback.
            return _client_gone(response)
        except asyncio.CancelledError:
            # Only a client disconnect is swallowed; a cancellation
            # from server shutdown still propagates.
            if gone.is_set():
                return _client_gone(response)
            raise
        except Exception as exc:
            # A failure before any audio went out used to return a
            # bare 502 with no trace of why (an invalid voice name did
            # exactly that): log the cause, one line, never the text.
            print(f"edge-tts: synthesis failed: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
            if response is None:
                return web.Response(status=502, text="voice service unavailable")
        finally:
            # Every exit path - complete, failed, abandoned - closes
            # upstream before the slot is released. Shielded so an
            # external cancellation cannot stop the teardown; it then
            # finishes in the background.
            closing = asyncio.ensure_future(_close_upstream(stream))
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.shield(closing)
        if response is None:
            return web.Response(status=502, text="no audio")
        try:
            await response.write_eof()
        except (ConnectionResetError, asyncio.CancelledError):
            pass  # client gone after the last chunk: already sent everything
        return response
    finally:
        _synthesis_lock.release()


async def speak(request):
    try:
        body = await request.json()
    except Exception:
        return web.Response(status=400, text="json body required")
    text = str(body.get("text") or "").strip()[:MAX_CHARS]
    voice = str(body.get("voice") or DEFAULT_VOICE)
    rate = str(body.get("rate") or "+0%")
    if not text:
        return web.Response(status=400, text="text required")
    if not VOICE_RE.match(voice):
        return web.Response(status=400, text="bad voice")
    if not RATE_RE.match(rate):
        rate = "+0%"
    gone = asyncio.Event()
    watcher = asyncio.ensure_future(_watch_disconnect(request, gone))
    try:
        return await _synthesize(request, text, voice, rate, gone)
    finally:
        watcher.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await watcher


async def health(_request):
    # Never queued behind a synthesis: deploy/health checks must stay
    # instant even while a call is speaking.
    return web.Response(text="ok")


app = web.Application(client_max_size=64 * 1024)
app.add_routes([web.post("/speak", speak), web.get("/health", health)])

if __name__ == "__main__":
    web.run_app(app, host="0.0.0.0", port=5050, access_log=None, print=None)
