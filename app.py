"""Storytell web server.

The browser does the heavy lifting: it parses the book, embeds passages
on-device and searches them. This server only serves the site and relays a
question plus the few retrieved passages to a free LLM tier, streaming the
answer back. It keeps no state about books or conversations.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, Response, jsonify, redirect, request, send_from_directory, stream_with_context

from storytell.prompting import BadRequest, build_messages, parse_chat_request
from storytell.providers import PROVIDER_DEFAULTS, ProviderError, build_provider, providers_from_env, stream_chat
from storytell.ratelimit import RateLimiter

load_dotenv()

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / "public"

app = Flask(__name__, static_folder=str(PUBLIC), static_url_path="")
app.config["MAX_CONTENT_LENGTH"] = 256 * 1024  # questions + passages only; books never reach the server

limiter = RateLimiter(
    per_minute=int(os.environ.get("RATE_PER_MINUTE", "12")),
    per_day=int(os.environ.get("RATE_PER_DAY", "150")),
)
PROVIDERS = providers_from_env()
MOCK = os.environ.get("STORYTELL_MOCK") == "1"


def client_ip() -> str:
    forwarded = request.headers.get("X-Forwarded-For", "")
    return forwarded.split(",")[0].strip() or request.remote_addr or "unknown"


@app.after_request
def security_headers(resp):
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    resp.headers.setdefault("X-Frame-Options", "DENY")
    # Cross-origin isolation lets the in-browser embedding model use multithreaded WASM.
    resp.headers.setdefault("Cross-Origin-Opener-Policy", "same-origin")
    resp.headers.setdefault("Cross-Origin-Embedder-Policy", "credentialless")
    return resp


# ---------- pages ----------

@app.get("/")
def landing():
    return send_from_directory(PUBLIC, "index.html")


@app.get("/app")
def reader():
    return send_from_directory(PUBLIC, "app.html")


@app.get("/chatbot")
def old_reader_link():
    return redirect("/app", code=301)


# ---------- api ----------

@app.get("/api/health")
def health():
    return jsonify(
        ok=True,
        llm=bool(PROVIDERS) or MOCK,
        providers=[p.name for p in PROVIDERS] + (["mock"] if MOCK else []),
        byok=sorted(PROVIDER_DEFAULTS),
    )


def sse(obj) -> str:
    return f"data: {json.dumps(obj, ensure_ascii=False)}\n\n"


def mock_stream(req):
    pages = ", ".join(str(p["page"]) for p in req["passages"]) or "none"
    text = (
        f"(Mock mode) You asked: “{req['question']}”. I received {len(req['passages'])} "
        f"excerpts from pages {pages}, all within the first {req['page'] or '?'} pages [1]."
    )
    for word in text.split(" "):
        yield {"text": word + " "}
    yield {"done": True, "provider": "mock", "model": "echo"}


@app.post("/api/chat")
def chat():
    try:
        req = parse_chat_request(request.get_json(silent=True))
    except BadRequest as err:
        return jsonify(error=str(err), code="bad_request"), 400

    # A visitor's own key (kept in their browser) bypasses the shared quota.
    user_key = request.headers.get("X-Provider-Key", "").strip()
    user_provider = request.headers.get("X-Provider", "").strip().lower()
    if user_key:
        if user_provider not in PROVIDER_DEFAULTS:
            return jsonify(error="Unknown provider for your key.", code="bad_request"), 400
        providers = [build_provider(user_provider, user_key)]
    else:
        allowed, retry = limiter.check(client_ip())
        if not allowed:
            return jsonify(
                error=f"You're asking quickly! Try again in {retry}s, or add your own free API key in Settings.",
                code="rate_limited",
            ), 429
        providers = PROVIDERS

    messages = build_messages(req)

    if MOCK and not user_key:
        source = mock_stream(req)
    else:
        source = stream_chat(providers, messages)
        # Fail fast with a proper status code if no provider can start answering.
        try:
            first = next(source)
        except ProviderError as err:
            return jsonify(error=friendly_error(err, bool(user_key)), code=err.code), err.status
        except StopIteration:
            return jsonify(error="The model returned nothing.", code="upstream"), 502
        source = _prepend(first, source)

    def generate():
        try:
            for event in source:
                yield sse(event)
        except ProviderError as err:
            yield sse({"error": friendly_error(err, bool(user_key)), "code": err.code})

    return Response(
        stream_with_context(generate()),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


def _prepend(first, rest):
    yield first
    yield from rest


def friendly_error(err: ProviderError, own_key: bool) -> str:
    app.logger.warning("provider error: %s", err)
    if err.code == "quota":
        return (
            "Your API key has hit its rate limit. Wait a minute and try again."
            if own_key
            else "Storytell's shared free AI quota is used up for now. Add your own free Groq or Gemini key in Settings to keep chatting."
        )
    if err.code == "auth":
        return "That API key was rejected. Check it in Settings." if own_key else "The server's AI key is invalid."
    if err.code == "config":
        return "No AI provider is configured on this server yet. Add your own free key in Settings."
    return "The AI service had a problem answering. Please try again."


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    print(f"Storytell on http://localhost:{port}")
    app.run(host="0.0.0.0", port=port, debug=os.environ.get("FLASK_DEBUG") == "1", threaded=True)
