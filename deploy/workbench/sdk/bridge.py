"""Run one provider-owned SDK in its own sandbox. Reserve stdout for the reply."""
import asyncio
import inspect
import os
import sys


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
    if not isinstance(text, str) or not text.strip() or key in text:
        raise ValueError("invalid_provider_reply")
    reply.write(text)
    reply.flush()
