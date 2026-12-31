"""One exchange over the dedicated virtio port. No network or candidate filesystem."""
from hashlib import sha256
import hmac
import importlib.util
import json
import os
from pathlib import Path
import signal
import sys
import time


def exact(port, size):
    data = bytearray()
    while len(data) < size:
        piece = port.read(min(65536, size - len(data)))
        if not piece:
            raise EOFError()
        data.extend(piece)
    return bytes(data)


class Artifact:
    def __init__(self, port, remaining):
        self.port = port
        self.remaining = remaining

    def read(self, n):
        chunk = exact(self.port, min(self.remaining, n))
        self.remaining -= len(chunk)
        return chunk


def serve(port, key, resource, program, program_sha):
    if len(key) != 32 or sha256(program.read_bytes()).hexdigest() != program_sha:
        raise ValueError()
    spec = importlib.util.spec_from_file_location('verifier', program)
    verifier = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(verifier)
    challenge = exact(port, 32)

    def mac(label, body=b''):
        return hmac.digest(key, b'harniqo-grade-v1\0' + resource.encode('ascii') + b'\0' +
                           challenge + label + body, 'sha256')

    def send(data):
        while data:
            n = port.write(data)
            if not n:
                raise EOFError()
            data = data[n:]

    send(mac(b'guest'))
    length = int.from_bytes(exact(port, 4), 'big')
    if not 0 < length <= 4 * 1024 * 1024:
        raise ValueError()
    header = exact(port, length)
    if not hmac.compare_digest(mac(b'input', header), exact(port, 32)):
        raise ValueError()
    material = json.loads(header.decode('utf8'))
    if material["version_sha256"] != program_sha:
        raise ValueError()
    size = material["artifact"]["size_bytes"] if material["artifact"] is not None else 0
    if type(size) is not int or not 0 <= size <= verifier.MAX_FILE:
        raise ValueError()
    stream = Artifact(port, size)
    report = verifier.grade(material, stream)
    # Do not acknowledge bytes before the host has authenticated the full HTTP stream.
    while stream.remaining:
        stream.read(65536)
    if not hmac.compare_digest(mac(b'end'), exact(port, 32)):
        raise ValueError()
    data = json.dumps(report, separators=(',', ':')).encode()
    if len(data) > 8192:
        raise ValueError()
    send(len(data).to_bytes(4, 'big') + data + mac(b'report', data))


def main():
    signal.alarm(120)
    root = Path(__file__).resolve().parent
    binding = json.loads((root / 'binding.json').read_bytes())
    if set(os.listdir('/sys/class/net')) != {'lo'}:
        raise ValueError()
    device = Path('/dev/virtio-ports/org.harniqo.m0')
    for _ in range(100):
        if device.exists():
            break
        time.sleep(.1)
    with device.open('r+b', buffering=0) as port:
        os.setgroups([])
        os.setgid(65534)
        os.setuid(65534)
        serve(port, bytes.fromhex(binding['key']), binding['resource_id'],
              root / 'verifier.py', binding['program_sha256'])


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit(1)
