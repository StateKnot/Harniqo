"""Run one provider-owned SDK in its own sandbox. Reserve stdout for the reply."""
import asyncio
import inspect
import json
import os
import sys
from typing import NamedTuple


class TurnReply(NamedTuple):
    text: str
    usage: object


def serve(load_turn):
    model = os.environ["OPENAI_MODEL_NAME"]
    base = os.environ["OPENAI_BASE_URL"]
    key = os.environ["OPENAI_API_KEY"]
    if not model or not base or not key:
        raise ValueError("missing_provider_configuration")
    os.environ["OPENAI_API_BASE"] = base
    # CrewAI also prints progress from its exit hook. Keep stdout reserved
    # through shutdown, including after the returned coroutine has completed.
    reply = sys.stdout
    sys.stdout = sys.stderr
    receipt = sys.argv[1:] == ["--receipt-v1"]
    if receipt:
        # Frameworks that inspect argv must see the same arguments as before.
        sys.argv.pop()
    turn = load_turn()
    if not callable(turn):
        raise ValueError("invalid_provider_entrypoint")
    if sys.argv[1:] == ["--check"]:
        return
    prompt = sys.stdin.read()
    if not prompt.strip():
        raise ValueError("empty_prompt")
    text = turn(prompt, model, base, key)
    if inspect.isawaitable(text):
        text = asyncio.run(text)
    usage = None
    if isinstance(text, TurnReply):
        text, usage = text
    if not isinstance(text, str) or not text.strip() or key in text:
        raise ValueError("invalid_provider_reply")
    if receipt:
        result = {"output": text}
        if isinstance(usage, dict):
            counts = {k: usage.get(k + "_tokens") for k in ("input", "output", "total")}
            if all(type(v) is int and 0 < v <= 2**53 - 1 for v in counts.values()) and (
                counts["input"] + counts["output"] == counts["total"]
            ):
                result["tokens"] = counts
        reply.write(json.dumps(result, ensure_ascii=False))
    else:
        reply.write(text)
    reply.flush()
