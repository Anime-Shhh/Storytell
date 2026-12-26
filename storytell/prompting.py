"""Request validation and prompt construction for spoiler-safe answers."""

from __future__ import annotations

from typing import Dict, List

MAX_QUESTION = 1000
MAX_PASSAGES = 10
MAX_PASSAGE_CHARS = 2400
MAX_HISTORY_TURNS = 8
MAX_HISTORY_CHARS = 2000
MAX_TITLE = 200


class BadRequest(ValueError):
    pass


def _clean(value, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit]


def _int(value, default: int = 0) -> int:
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return default


def parse_chat_request(payload) -> Dict:
    if not isinstance(payload, dict):
        raise BadRequest("Expected a JSON object.")

    question = _clean(payload.get("question"), MAX_QUESTION)
    if not question:
        raise BadRequest("Ask a question first.")

    passages = []
    for item in (payload.get("passages") or [])[:MAX_PASSAGES]:
        if not isinstance(item, dict):
            continue
        text = _clean(item.get("text"), MAX_PASSAGE_CHARS)
        if text:
            passages.append({"page": _int(item.get("page"), 0), "text": text})

    history = []
    for turn in (payload.get("history") or [])[-MAX_HISTORY_TURNS:]:
        if not isinstance(turn, dict) or turn.get("role") not in ("user", "assistant"):
            continue
        content = _clean(turn.get("content"), MAX_HISTORY_CHARS)
        if content:
            history.append({"role": turn["role"], "content": content})

    progress = payload.get("progress") if isinstance(payload.get("progress"), dict) else {}
    return {
        "question": question,
        "passages": passages,
        "history": history,
        "title": _clean(payload.get("title"), MAX_TITLE) or "this book",
        "page": _int(progress.get("page")),
        "total": _int(progress.get("total")),
        "chapter": _clean(progress.get("chapter"), 120),
    }


def system_prompt(req: Dict) -> str:
    where = ""
    if req["page"] and req["total"]:
        where = f" The reader has read up to page {req['page']} of {req['total']}"
        where += f" ({req['chapter']})." if req["chapter"] else "."
    return (
        f'You are Storytell, a spoiler-safe reading companion for "{req["title"]}".{where}\n'
        "You receive numbered excerpts taken only from the part the reader has already read.\n"
        "Rules:\n"
        "1. Answer from the excerpts and this conversation only. Do not use anything you may know "
        "about this book from elsewhere, because it could spoil what comes later.\n"
        "2. Never reveal, predict or hint at later events, twists, deaths or how things turn out. "
        "If a question needs later parts of the book, say so plainly and offer what is known so far.\n"
        "3. Cite the excerpts you rely on inline as [1], [2] and so on.\n"
        "4. If the excerpts do not contain the answer, say you could not find it in the pages read so far.\n"
        "5. Be warm and concise. Use short paragraphs, and lists only when they help."
    )


def build_messages(req: Dict) -> List[Dict]:
    if req["passages"]:
        excerpts = "\n\n".join(
            f"[{i}] (page {p['page']})\n{p['text']}" if p["page"] else f"[{i}]\n{p['text']}"
            for i, p in enumerate(req["passages"], 1)
        )
    else:
        excerpts = "(No matching excerpts were found in the pages read so far.)"
    user = f"Excerpts:\n\n{excerpts}\n\nQuestion: {req['question']}"
    return [{"role": "system", "content": system_prompt(req)}, *req["history"], {"role": "user", "content": user}]
