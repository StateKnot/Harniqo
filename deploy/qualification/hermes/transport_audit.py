"""Record bounded request metadata. With the launcher's pinned model,
validate the response before passing any text or tool arguments to the SDK.
"""
from __future__ import annotations

import fcntl
import functools
import hashlib
import json
import os
from pathlib import Path
import stat
import uuid

WORKSPACE = Path("/data/workspace")
HOME = Path("/data/hermes")
FILENAME = "qualification-transport.jsonl"
MAX_LOG = 256 * 1024
MAX_BODY = 2 * 1024**2
_INSTALLED = "_harniqo_qualification_transport_audit_v1"


def _hash(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _is_inference(request):
    # Match the originally addressed SDK operation, including a final redirect
    # to a different path. The observation itself uses response.request below.
    return request.url.path.rstrip("/").endswith("/chat/completions")


def _parse(raw):
    def unique(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError("duplicate_json_key")
            value[key] = item
        return value
    return json.loads(raw, object_pairs_hook=unique,
                             parse_constant=lambda _: (_ for _ in ()).throw(ValueError("nonfinite_json")))


def _model_hash(request):
    try:
        raw = request.content
        if not isinstance(raw, bytes) or len(raw) > MAX_BODY:
            return _hash("<unobserved-model>")
        payload = _parse(raw)
        model = payload.get("model") if isinstance(payload, dict) else None
        if not isinstance(model, str) or not 1 <= len(model) <= 200:
            return _hash("<unobserved-model>")
        return _hash(model)
    except (AttributeError, UnicodeError, ValueError, RuntimeError):
        return _hash("<unobserved-model>")


def append_record(value):
    """Append atomically under a cross-process lock; unsafe evidence fails closed."""
    for path in (WORKSPACE, *WORKSPACE.parents):
        if path.is_symlink():
            raise RuntimeError("qualification_transport_workspace_symlink")
    info = WORKSPACE.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise RuntimeError("qualification_transport_workspace_permissions")
    raw = (json.dumps(value, separators=(",", ":"), allow_nan=False) + "\n").encode()
    if len(raw) > 4096:
        raise RuntimeError("qualification_transport_record_size")
    directory = os.open(WORKSPACE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        opened = os.fstat(directory)
        if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino):
            raise RuntimeError("qualification_transport_workspace_changed")
        descriptor = os.open(FILENAME,
                             os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC,
                             0o600, dir_fd=directory)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX)
            info = os.fstat(descriptor)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
                raise RuntimeError("qualification_transport_file_permissions")
            if info.st_size + len(raw) > MAX_LOG:
                raise RuntimeError("qualification_transport_log_size")
            if os.write(descriptor, raw) != len(raw):
                raise RuntimeError("qualification_transport_short_write")
            os.fsync(descriptor)
            os.fsync(directory)
        finally:
            os.close(descriptor)
    finally:
        os.close(directory)


def record_send(request, response=None):
    actual = response.request if response is not None else request
    append_record({"schema_version": 1, "kind": "chat_completions_http_response",
                   "method": actual.method, "target_sha256": _hash(str(actual.url)),
                   "body_model_sha256": _model_hash(actual),
                   "status_code": int(response.status_code) if response is not None else 0,
                   "redirect_count": len(response.history) if response is not None else 0,
                   "network_error": response is None})


def response_model(data, content_type, expected):
    # Return only a label parsed from the response. Configuration is
    # solely a constraint, never a fallback for omitted metadata.
    observed = None

    def matches(raw):
        nonlocal observed
        value = _parse(raw)
        observed = value.get('model') if isinstance(value, dict) else None
        return isinstance(observed, str) and observed == expected

    if len(data) > MAX_BODY:
        return None
    try:
        text = data.decode('utf-8-sig')
        if content_type == 'application/json':
            return observed if matches(text) else None
        if content_type != 'text/event-stream':
            return None
        seen = finished = in_event = False
        for line in text.replace('\r\n', '\n').replace('\r', '\n').split('\n'):
            if not line:
                in_event = False
                continue
            if line.startswith(':'):
                continue
            if finished or in_event or not line.startswith('data:'):
                return None
            in_event = True
            part = line[5:].strip()
            if part == '[DONE]':
                finished = True
            elif matches(part):
                seen = True
            else:
                return None
        return observed if seen and finished else None
    except (ValueError, RecursionError):
        return None


def active_attempt():
    # A sealed pointer is installed by the connector before dispatch.
    try:
        fd = os.open(WORKSPACE / 'harniqo-active-attempt.json',
                     os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return  # Standalone qualification without a Workbench assignment.
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_mode & 0o222 or info.st_size > 256):
            raise ValueError('invalid_model_attempt')
        attempt = _parse(source.read(257))['attemptId']
    if not isinstance(attempt, str) or str(uuid.UUID(attempt)) != attempt:
        raise ValueError('invalid_model_attempt')
    return attempt


def _observation_attempt():
    try:
        return active_attempt()
    except (OSError, ValueError, TypeError, KeyError):
        return None


def _write_marker(directory, name, payload):
    temp = directory / (name + '-' + uuid.uuid4().hex + '.tmp')
    try:
        with temp.open('x', encoding='utf-8') as output:
            os.fchmod(output.fileno(), 0o600)
            json.dump(payload, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, directory / (name + '.json'))
    finally:
        temp.unlink(missing_ok=True)


def mark_failed_attempt(attempt):
    if attempt and attempt == active_attempt():
        _write_marker(WORKSPACE, 'harniqo-model-rejection', {'attemptId': attempt})


def record_response_model(attempt, model):
    # A single sealed attempt owns this dedicated runtime at a time.
    # HOME survives the worker process but is outside the tool workspace.
    if attempt and attempt == active_attempt():
        _write_marker(HOME, 'harniqo-response-model', {'attemptId': attempt, 'model': model})


def _mismatch(request, attempt):
    import httpx
    try:
        mark_failed_attempt(attempt)
    except (OSError, ValueError, TypeError, KeyError):
        pass  # Reject even when no diagnostic can be persisted.
    return httpx.Response(422, request=request, json={
        'error': {'message': 'harniqo_model_mismatch', 'type': 'model_mismatch'}})


def _verified(response, data, expected, attempt):
    import httpx
    kind = response.headers.get('content-type', '').partition(';')[0].strip().lower()
    observed = response_model(data, kind, expected)
    if response.status_code != 200 or not observed:
        return _mismatch(response.request, attempt)
    if not response.history:
        try:
            record_response_model(attempt, observed)
        except (OSError, ValueError, KeyError, TypeError):
            # Missing optional metadata must not cause a paid request to retry.
            pass
    return httpx.Response(200, content=bytes(data), request=response.request, headers={'content-type': kind})


def _sync_wrapper(original):
    @functools.wraps(original)
    def send(client, request, *args, **kwargs):
        if not _is_inference(request):
            return original(client, request, *args, **kwargs)
        expected = os.environ.get("HARNIQO_EXPECTED_MODEL")
        attempt = _observation_attempt() if expected else None
        if expected and _model_hash(request) != _hash(expected):
            return _mismatch(request, attempt)
        try:
            response = original(client, request, *args, **kwargs)
        except Exception:
            record_send(request)
            raise
        try:
            record_send(request, response)
        except BaseException:
            response.close()
            raise
        if not expected or not response.is_success:
            return response
        data = bytearray()
        try:
            for chunk in response.iter_bytes():
                if len(data) + len(chunk) > MAX_BODY:
                    return _mismatch(request, attempt)
                data.extend(chunk)
            return _verified(response, data, expected, attempt)
        finally:
            response.close()
    setattr(send, _INSTALLED, True)
    return send


def _async_wrapper(original):
    @functools.wraps(original)
    async def send(client, request, *args, **kwargs):
        if not _is_inference(request):
            return await original(client, request, *args, **kwargs)
        expected = os.environ.get("HARNIQO_EXPECTED_MODEL")
        attempt = _observation_attempt() if expected else None
        if expected and _model_hash(request) != _hash(expected):
            return _mismatch(request, attempt)
        try:
            response = await original(client, request, *args, **kwargs)
        except Exception:
            record_send(request)
            raise
        try:
            record_send(request, response)
        except BaseException:
            await response.aclose()
            raise
        if not expected or not response.is_success:
            return response
        data = bytearray()
        try:
            async for chunk in response.aiter_bytes():
                if len(data) + len(chunk) > MAX_BODY:
                    return _mismatch(request, attempt)
                data.extend(chunk)
            return _verified(response, data, expected, attempt)
        finally:
            await response.aclose()
    setattr(send, _INSTALLED, True)
    return send


def install():
    """Install once in each actual gateway/worker process; no file or key reads."""
    import httpx
    if not getattr(httpx.Client.send, _INSTALLED, False):
        httpx.Client.send = _sync_wrapper(httpx.Client.send)
    if not getattr(httpx.AsyncClient.send, _INSTALLED, False):
        httpx.AsyncClient.send = _async_wrapper(httpx.AsyncClient.send)
