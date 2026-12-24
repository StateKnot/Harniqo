"""One-shot pipe protocol. The parent owns leases, native IO, cancellation and billing."""

import asyncio
from hashlib import sha256
from importlib.metadata import version
import json
import os
from pathlib import Path
import re
import sys
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parent))
from harniqo_harbor import Binding, Outcome, VERSION, run_attempt

PROTOCOL = "harniqo.harbor.v1"


def send(kind, **fields):
    sys.stdout.write(json.dumps(dict(protocol=PROTOCOL, kind=kind, **fields),
                                separators=(",", ":"), ensure_ascii=False) + "\n")
    sys.stdout.flush()


async def receive(reader, kind, fields):
    line = await reader.readline()
    if not line.endswith(b"\n"):
        raise ValueError("interrupted")
    msg = json.loads(line.decode("utf-8"))
    if (not isinstance(msg, dict) or set(msg) != {"protocol", "kind", *fields}
            or msg["protocol"] != PROTOCOL or msg["kind"] != kind):
        raise ValueError("invalid_frame")
    return msg


async def serve():
    reader = asyncio.StreamReader(limit=2**21)
    transport, _ = await asyncio.get_running_loop().connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer)
    try:
        start = await receive(reader, "assignment", {"binding", "prompt", "files", "timeout_seconds"})
        raw = start["binding"]
        binding = Binding(**{k: UUID(v) if k.endswith("_id") else v for k, v in raw.items()})
        prompt = start["prompt"]
        digest = sha256(json.dumps([prompt, start["files"]], ensure_ascii=False,
                                   sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        if (binding.metadata() != raw or type(binding.ordinal) is not int or not 1 <= binding.ordinal <= 4096
                or type(start["timeout_seconds"]) is not int or not isinstance(prompt, str) or not prompt.strip()
                or not isinstance(start["files"], list) or not re.fullmatch("[0-9a-f]{64}", binding.input_sha256)
                or binding.input_sha256 != digest):
            raise ValueError("frozen_input_changed")

        async def native(owner, instruction):
            send("dispatch", binding=owner.metadata(), executor=VERSION,
                 prompt_sha256=sha256(instruction.encode()).hexdigest())
            response = await receive(reader, "terminal", {"binding", "output", "state", "last_seq"})
            if response["binding"] != raw:
                raise ValueError("mismatched_terminal")
            return Outcome(owner.attempt_id, response["state"], response["output"], response["last_seq"])

        result, trace = await run_attempt(binding, prompt, native,
                                          timeout_seconds=start["timeout_seconds"], scratch=Path.cwd())
        send("result", binding=raw, executor=VERSION, state=result.state, last_seq=result.last_seq, trace=trace)
    finally:
        transport.close()


if __name__ == "__main__":
    os.umask(0o077)
    try:
        if sys.argv[1:] == ["--check"]:
            if version("harbor") != VERSION:
                raise RuntimeError("wrong_harbor_version")
            print(VERSION)
        else:
            asyncio.run(serve())
    except Exception:
        # A missing receipt must lead to platform reconciliation, never a second dispatch.
        sys.exit(1)
