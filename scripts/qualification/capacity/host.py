"""Read-only sampling on a dedicated Linux execution host. No domain changes."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import time
from uuid import UUID


def ticks(line):
    # guest and guest_nice are already included in user and nice. Do not
    # treat iowait or steal as idle CPU available for additional VMs.
    fields = line.split()
    if len(fields) < 9 or fields[0] != 'cpu':
        raise ValueError('missing aggregate CPU counters')
    values = list(map(int, fields[1:9]))
    return sum(values), values[3]


def idle(previous, current):
    total = current[0] - previous[0]
    free = current[1] - previous[1]
    if total <= 0 or not 0 <= free <= total:
        raise ValueError('invalid CPU interval')
    return free / total


def memory(text):
    fields = {line.split(':')[0]: int(line.split()[1]) * 1024 for line in text.splitlines()
              if line.startswith(('MemTotal:', 'MemAvailable:'))}
    return fields['MemAvailable'], fields['MemTotal']


def resources(directory):
    result = subprocess.run(['virsh', '--readonly', '--connect', 'qemu:///system', 'list', '--uuid'],
                            check=True, text=True, capture_output=True, timeout=3)
    domains = sorted(str(UUID(value)) for value in result.stdout.split())
    disk = os.statvfs(directory)
    available, total = memory(Path('/proc/meminfo').read_text())
    return dict(domains=domains, available=available, memory=total,
                free=disk.f_bavail * disk.f_frsize, disk=disk.f_blocks * disk.f_frsize)


def cpu():
    with open('/proc/stat') as source:
        return ticks(source.readline())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('images', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--seconds', type=int, default=1200)
    args = parser.parse_args()
    if not args.images.is_dir() or not 1 <= args.seconds <= 86400:
        parser.error('specify the active images directory and 1..86400 seconds')
    os.umask(0o077)
    with args.output.open('x', encoding='utf-8') as output:
        previous = cpu()
        start = time.monotonic()
        for step in range(1, args.seconds + 1):
            time.sleep(max(0, start + step - time.monotonic()))
            row = resources(args.images)
            current = cpu()
            row.update(at=time.time_ns() // 1_000_000, idle=idle(previous, current))
            print(json.dumps(row), file=output, flush=True)
            previous = current


if __name__ == '__main__':
    main()
