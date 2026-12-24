#!/usr/bin/env python3
"""Generate a private gateway identity or render a loopback-only SSH link."""
import argparse
from hashlib import sha256
from ipaddress import IPv4Address
import os
from pathlib import Path
import re
import secrets
import ssl
import subprocess
import sys

from bundle import require


def identity(directory):
    require(directory.is_absolute() and directory.resolve() == directory
            and directory.parent.stat().st_uid == os.getuid()
            and not directory.parent.stat().st_mode & 0o022, 'use a protected parent directory')
    directory.mkdir(mode=0o700)
    key, public = directory/'gateway.key', directory/'gateway.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:3072', '-noenc', '-days', '90',
                    '-subj', '/CN=harniqo-'+secrets.token_hex(16),
                    '-addext', 'basicConstraints=critical,CA:FALSE',
                    '-addext', 'keyUsage=critical,digitalSignature',
                    '-addext', 'extendedKeyUsage=critical,clientAuth',
                    '-keyout', key, '-out', public], stderr=subprocess.DEVNULL, check=True)
    return sha256(ssl.PEM_cert_to_DER_cert(public.read_text())).hexdigest()


def link(host, ssh_port, account, bao_port, database_port):
    ip = IPv4Address(host)
    require(str(ip) == host and not (ip.is_reserved or ip.is_unspecified or ip.is_multicast or ip.is_loopback),
            'invalid control address')
    require(re.fullmatch('[a-z_][a-z0-9_-]{0,30}', account) and account != 'root'
            and 1 <= ssh_port <= 65535, 'invalid SSH account or port')
    ports = [bao_port] if database_port is None else [bao_port, database_port]
    require(len(set(ports)) == len(ports) and all(10000 <= p <= 10100 and p != 10023 for p in ports),
            'invalid loopback forwarding ports')
    forwards = ' '.join(f'-L 127.0.0.1:{p}:127.0.0.1:{p}' for p in ports)
    return f"""[Unit]
Description=Harniqo private gateway link
Wants=network-online.target
After=network-online.target
[Service]
DynamicUser=yes
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
UMask=0077
LoadCredential=link.key:/etc/harniqo-link/link.key
LoadCredential=known_hosts:/etc/harniqo-link/known_hosts
ExecStart=/usr/bin/ssh -F /dev/null -NT -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile=%d/known_hosts -o UpdateHostKeys=no -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=8 -i %d/link.key -p {ssh_port} {forwards} {account}@{host}
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target"""


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest='action', required=True)
    client = commands.add_parser('identity')
    client.add_argument('directory', type=Path)
    unit = commands.add_parser('link')
    unit.add_argument('--host', required=True)
    unit.add_argument('--account', required=True)
    unit.add_argument('--ssh-port', type=int, default=22)
    unit.add_argument('--bao-port', type=int, required=True)
    unit.add_argument('--database-port', type=int)
    args = cli.parse_args()
    if args.action == 'identity':
        print(identity(args.directory))
    else:
        print(link(args.host, args.ssh_port, args.account, args.bao_port, args.database_port))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError):
        sys.exit('Gateway preparation failed. Check paths, permissions, openssl and ports.')
