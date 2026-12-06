"""
POST /speak {"text": "...", "voice": "en-US-AndrewMultilingualNeural", "rate": "+0%"}
  -> audio/mpeg (streamed as Edge sends it)
GET /health -> ok

Nothing is stored or logged: no text, no audio, no caller details. Only
failures are logged (one line: the exception type, never the text), and a
client that goes away mid-stream is silent - the API aborts slow first
sentences on purpose (its first-byte timeout), so a disconnect traceback
here used to fill the log on every real call.
"""
import asyncio
import re
import sys

from aiohttp import web
import edge_tts

DEFAULT_VOICE = "en-US-AndrewMultilingualNeural"
VOICE_RE = re.compile(r"^[a-z]{2,3}-[A-Z]{2}(-[A-Za-z]+)?-[A-Za-z]+Neural$")
RATE_RE = re.compile(r"^[+-]\d{1,2}%$")
MAX_CHARS = 3000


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
    response = None
    try:
        async for chunk in edge_tts.Communicate(text, voice, rate=rate).stream():
            if chunk.get("type") != "audio":
                continue
            if response is None:
                response = web.StreamResponse(headers={"Content-Type": "audio/mpeg", "Cache-Control": "no-store"})
                await response.prepare(request)
            await response.write(chunk["data"])
    except (ConnectionResetError, asyncio.CancelledError):
        # The caller went away mid-stream (e.g. the API's first-byte timeout):
        # nothing more to send, and no traceback.
        return response
    except Exception as exc:
        # A failure before any audio went out used to return a bare 502 with
        # no trace of why (an invalid voice name did exactly that): log the
        # cause, one line, never the text.
        print(f"edge-tts: synthesis failed: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
        if response is None:
            return web.Response(status=502, text="voice service unavailable")
    if response is None:
        return web.Response(status=502, text="no audio")
    try:
        await response.write_eof()
    except (ConnectionResetError, asyncio.CancelledError):
        pass  # client gone after the last chunk: already sent everything
    return response


async def health(_request):
    return web.Response(text="ok")


app = web.Application(client_max_size=64 * 1024)
app.add_routes([web.post("/speak", speak), web.get("/health", health)])

if __name__ == "__main__":
    web.run_app(app, host="0.0.0.0", port=5050, access_log=None, print=None)
