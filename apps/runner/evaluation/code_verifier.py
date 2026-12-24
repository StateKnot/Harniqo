"""Single-file Python I/O tests inside the offline grading guest."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import sys
import time
from uuid import UUID

REVISION = "53432448-8d75-4b38-a9e3-06ac5f749857"
MAX_FILE = 64 * 1024**2
MAX_SOURCE = 256 * 1024
MAX_STDOUT = 65536

# Only the trusted bootstrap goes on the command line. The new interpreter
# inherits no guest device, key, expected answer or other test cases.
BOOTSTRAP = r"""
import ctypes as c
import errno
import os
import resource
import sys
import encodings.utf_8_sig
import collections, decimal, fractions, functools, heapq, itertools, json, math, re, statistics, bisect, string

def restrict():
    if os.geteuid() == 0 or sys.version_info[:2] != (3, 12):
        raise RuntimeError()
    sec = c.CDLL('libseccomp.so.2')
    for kind, size in [(resource.RLIMIT_CORE,0), (resource.RLIMIT_FSIZE,0),
                       (resource.RLIMIT_AS,128*1024**2), (resource.RLIMIT_NOFILE,3)]:
        resource.setrlimit(kind,(size,size))
    resource.setrlimit(resource.RLIMIT_CPU,(1,2))
    sec.seccomp_init.restype = c.c_void_p
    ctx = c.c_void_p(sec.seccomp_init(0x00050000 | errno.EPERM))
    if not ctx:
        raise RuntimeError()
    for name in (b'read', b'write', b'close', b'exit', b'exit_group', b'brk', b'mmap',
                 b'munmap', b'mremap', b'madvise', b'futex', b'rt_sigreturn', b'rt_sigprocmask',
                 b'rt_sigaction', b'clock_gettime', b'getrandom', b'getpid', b'gettid'):
        number = sec.seccomp_syscall_resolve_name(name)
        if number < 0 or sec.seccomp_rule_add(ctx, 0x7fff0000, number, 0) != 0:
            raise RuntimeError()
    if sec.seccomp_load(ctx) != 0:
        raise RuntimeError()
    # Verify the filter is effective before reading even one candidate byte.
    try:
        os.open('/dev/null',os.O_RDONLY)
    except PermissionError as e:
        if e.errno != errno.EPERM:
            raise
    else:
        raise RuntimeError()

restrict()
source = sys.stdin.buffer.read(int(sys.argv[1]))
if len(source) != int(sys.argv[1]):
    raise RuntimeError()
sys.argv = ['solution.py']
os.write(1,b'R')
exec(compile(source.decode('utf-8-sig'),'solution.py','exec'),{'__name__':'__main__','__file__':'solution.py'})
"""


def test_case(source, case):
    # A sealed stdin lets the parent bound stdout independently of input size.
    with os.fdopen(os.memfd_create('case', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING), 'w+b') as data:
        data.write(source)
        data.write(case['stdin'].encode())
        data.seek(0)
        fcntl.fcntl(data,fcntl.F_ADD_SEALS,
                    fcntl.F_SEAL_SEAL | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE)
        with subprocess.Popen([sys.executable,'-I','-B','-S','-X','utf8','-c',BOOTSTRAP,str(len(source))],
                              cwd='/',env={},close_fds=True,stdin=data,stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as child:
            try:
                return collect(child, case['expected'].encode())
            finally:
                if child.poll() is None:
                    child.kill()
                child.wait()


def collect(child, expected):
    output = bytearray()
    deadline = time.monotonic()+4
    with selectors.DefaultSelector() as selector:
        selector.register(child.stdout, selectors.EVENT_READ)
        while True:
            remaining = deadline-time.monotonic()
            if remaining <= 0 or not selector.select(remaining):
                if not output:
                    raise RuntimeError('bootstrap_timeout')
                return 'time_limit'
            block = os.read(child.stdout.fileno(),8192)
            if not block:
                break
            if not output:
                if block[:1] != b'R':
                    raise RuntimeError('bootstrap_failure')
                deadline = time.monotonic()+3
            output.extend(block)
            if len(output)>MAX_STDOUT+1:
                return 'output_limit'
    if not output:
        raise RuntimeError('bootstrap_failure')
    try:
        status = child.wait(timeout=max(0,deadline-time.monotonic()))
    except subprocess.TimeoutExpired:
        return 'time_limit'
    if status == -signal.SIGXCPU:
        return 'time_limit'
    if status:
        return 'runtime_error'
    return 'passed' if output[1:] == expected else 'wrong_output'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def grade(material, stream):
    owner = material['owner']
    ids = [owner['trial_id'],owner['verification_attempt_id'],material['agent_attempt_id']]
    if owner['kind'] != 'verification_attempt' or len(set(ids)) != 3 or any(str(UUID(i)) != i for i in ids):
        raise ValueError()
    file = material['artifact']
    hashes = [material['output_sha256']] + ([file['sha256']] if file else [])
    base = dict(trial_id=ids[0],verification_attempt_id=ids[1],agent_attempt_id=ids[2],
                verifier_revision_id=material['verifier_revision_id'],
                input_artifact_sha256s=list(dict.fromkeys(hashes)),evidence_file_ids=[])

    def error(code):
        return dict(result=dict(base,outcome='verifier_error',error_code=code),reason=code)

    def failed(reason):
        return dict(result=dict(base,outcome='failed',score=0),reason=reason)

    if base['verifier_revision_id'] != REVISION or sha(Path(__file__).read_bytes()) != material['version_sha256']:
        return error('VERIFIER_VERSION_MISMATCH')
    spec = material['verifier']
    data = json.dumps([material['success_condition'],spec],sort_keys=True,ensure_ascii=False,separators=(',',':'))
    if (spec['kind'] != 'code' or material['kind'] != 'code' or spec.get('runtime') != 'python3.12'
            or sha(data.encode()) != material['verifier_sha256'] or not 1 <= len(spec.get('cases',[])) <= 8):
        return error('VERIFIER_MATERIAL_MISMATCH')
    if sha(material['output'].encode()) != hashes[0]:
        return error('OUTPUT_INTEGRITY')
    if file is None:
        return error('ARTIFACT_INTEGRITY') if stream.read(1) else failed('artifact_missing')
    if file['filename'] != spec['filename'] or not 0 <= file['size_bytes'] <= MAX_FILE:
        return error('ARTIFACT_INTEGRITY')
    source = stream.read(file['size_bytes'])
    if len(source) != file['size_bytes'] or sha(source) != file['sha256'] or stream.read(1):
        return error('ARTIFACT_INTEGRITY')
    if len(source)>MAX_SOURCE:
        return failed('source_limit')
    if sys.platform != 'linux' or sys.version_info[:2] != (3,12):
        return error('VERIFIER_UNSUPPORTED')
    try:
        verdicts = [test_case(source,case) for case in spec['cases']]
    except (OSError, RuntimeError, subprocess.SubprocessError):
        return error('VERIFIER_UNAVAILABLE')
    passed = all(v == 'passed' for v in verdicts)
    return dict(result=dict(base,outcome='passed' if passed else 'failed',score=int(passed),verdicts=verdicts),
                reason='matched' if passed else 'tests_failed')
