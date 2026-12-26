"""LLM providers behind one streaming interface.

Every provider speaks the OpenAI-compatible chat-completions protocol (Groq and
Gemini both expose one), so a single client covers them. Providers are tried in
order; a provider whose quota is exhausted or whose model has been retired is
skipped and the next one answers, so a free-tier limit on one service does not
take the app down.
"""

from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass, field
from typing import Dict, Iterator, List, Optional

import requests


class ProviderError(Exception):
    """A provider failed. `code` is one of: quota, auth, model, upstream, config."""

    def __init__(self, message: str, code: str = "upstream", status: int = 502):
        super().__init__(message)
        self.code = code
        self.status = status


@dataclass
class Provider:
    name: str
    base_url: str
    api_key: str
    models: List[str]
    # Models that answered "not found" are skipped until the process restarts.
    dead_models: set = field(default_factory=set)
    # Unix time before which this provider is considered rate limited.
    cooldown_until: float = 0.0

    def live_models(self) -> List[str]:
        return [m for m in self.models if m not in self.dead_models]


PROVIDER_DEFAULTS = {
    "groq": {
        "base_url": "https://api.groq.com/openai/v1",
        "models": ["llama-3.3-70b-versatile", "openai/gpt-oss-120b", "llama-3.1-8b-instant"],
        "env_key": "GROQ_API_KEY",
        "env_models": "GROQ_MODELS",
    },
    "gemini": {
        "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
        "models": ["gemini-flash-lite-latest", "gemini-flash-latest", "gemini-2.5-flash-lite"],
        "env_key": "GEMINI_API_KEY",
        "env_models": "GEMINI_MODELS",
    },
}


def _models_from_env(var: str, default: List[str]) -> List[str]:
    raw = os.environ.get(var, "").strip()
    return [m.strip() for m in raw.split(",") if m.strip()] if raw else list(default)


def build_provider(name: str, api_key: str, models: Optional[List[str]] = None) -> Provider:
    spec = PROVIDER_DEFAULTS[name]
    return Provider(
        name=name,
        base_url=spec["base_url"],
        api_key=api_key,
        models=models or _models_from_env(spec["env_models"], spec["models"]),
    )


def providers_from_env() -> List[Provider]:
    order = os.environ.get("PROVIDER_ORDER", "groq,gemini").split(",")
    out = []
    for name in (n.strip() for n in order):
        spec = PROVIDER_DEFAULTS.get(name)
        if not spec:
            continue
        key = os.environ.get(spec["env_key"], "").strip()
        if key:
            out.append(build_provider(name, key))
    return out


def _extra_params(model: str) -> Dict:
    # gpt-oss models think before answering; keep that short so answers stream fast.
    return {"reasoning_effort": "low"} if "gpt-oss" in model else {}


def _stream_one(provider: Provider, model: str, messages: List[Dict], timeout: float) -> Iterator[str]:
    body = {
        "model": model,
        "messages": messages,
        "stream": True,
        "temperature": 0.4,
        "max_tokens": 900,
        **_extra_params(model),
    }
    try:
        resp = requests.post(
            f"{provider.base_url}/chat/completions",
            headers={"Authorization": f"Bearer {provider.api_key}", "Content-Type": "application/json"},
            json=body,
            stream=True,
            timeout=(10, timeout),
        )
    except requests.RequestException as exc:
        raise ProviderError(f"{provider.name}: network error ({exc.__class__.__name__})") from exc

    if resp.status_code != 200:
        text = resp.text[:500]
        resp.close()
        status = resp.status_code
        lowered = text.lower()
        if status == 429 or "quota" in lowered or "rate limit" in lowered:
            raise ProviderError(f"{provider.name}: free-tier limit reached", "quota", 429)
        if status in (401, 403):
            raise ProviderError(f"{provider.name}: API key rejected", "auth", 401)
        if status == 404 or "model" in lowered and ("not found" in lowered or "decommissioned" in lowered or "does not exist" in lowered):
            raise ProviderError(f"{provider.name}: model {model} unavailable", "model", 502)
        raise ProviderError(f"{provider.name}: HTTP {status}: {text[:200]}")

    with resp:
        for raw in resp.iter_lines(decode_unicode=True):
            if not raw or not raw.startswith("data:"):
                continue
            data = raw[5:].strip()
            if data == "[DONE]":
                break
            try:
                chunk = json.loads(data)
            except ValueError:
                continue
            if chunk.get("error"):
                raise ProviderError(f"{provider.name}: {chunk['error']}")
            for choice in chunk.get("choices") or []:
                piece = (choice.get("delta") or {}).get("content")
                if piece:
                    yield piece


def stream_chat(providers: List[Provider], messages: List[Dict], timeout: float = 60.0) -> Iterator[Dict]:
    """Yield {"text": ...} pieces, then one {"done": True, "provider", "model"}.

    Falls through providers and models until one starts answering. Once text has
    been sent to the client we cannot switch, so a mid-stream failure is raised.
    """
    if not providers:
        raise ProviderError("No language model is configured on the server.", "config", 503)

    errors: List[ProviderError] = []
    now = time.time()
    for provider in providers:
        if provider.cooldown_until > now:
            errors.append(ProviderError(f"{provider.name}: cooling down after rate limit", "quota", 429))
            continue
        for model in provider.live_models():
            started = False
            try:
                for piece in _stream_one(provider, model, messages, timeout):
                    started = True
                    yield {"text": piece}
                if started:
                    yield {"done": True, "provider": provider.name, "model": model}
                    return
                errors.append(ProviderError(f"{provider.name}: empty answer from {model}"))
            except ProviderError as err:
                if started:
                    raise
                errors.append(err)
                if err.code == "model":
                    provider.dead_models.add(model)
                    continue
                if err.code == "quota":
                    provider.cooldown_until = time.time() + 60
                break  # auth/quota/upstream problems apply to the whole provider

    # Pick the most useful error to show: quota beats auth beats the rest.
    for code in ("quota", "auth", "model", "upstream"):
        for err in errors:
            if err.code == code:
                raise ProviderError(
                    "; ".join(str(e) for e in errors), code, 429 if code == "quota" else 502
                )
    raise ProviderError("No provider could answer.")
