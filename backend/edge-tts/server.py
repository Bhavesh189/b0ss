"""
POST /speak {"text": "...", "voice": "en-US-AndrewMultilingualNeural", "rate": "+0%"}
  -> audio/mpeg (streamed as Edge sends it)
GET /health -> ok

Nothing is stored or logged: no text, no audio, no caller details.
"""
import re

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
    except Exception:
        if response is None:
            return web.Response(status=502, text="voice service unavailable")
    if response is None:
        return web.Response(status=502, text="no audio")
    await response.write_eof()
    return response


async def health(_request):
    return web.Response(text="ok")


app = web.Application(client_max_size=64 * 1024)
app.add_routes([web.post("/speak", speak), web.get("/health", health)])

if __name__ == "__main__":
    web.run_app(app, host="0.0.0.0", port=5050, access_log=None, print=None)
