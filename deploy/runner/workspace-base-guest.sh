#!/bin/bash
# Only injected by workspace_vm_base.py into a fresh, networkless build VM.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 022
test "$#" = 3
payload=$1
image=$2
engine=$3
test "$(systemd-detect-virt --vm)" = kvm
test "$(findmnt -no SOURCE / | xargs readlink -f | cut -c1-8)" = /dev/vda
test "$(blockdev --getro /dev/vdb)" = 1
test "$(blockdev --getsize64 /dev/vdc)" = 65536
trap 'systemctl --no-block poweroff' EXIT
trap 'printf "{\"status\":\"failed\",\"line\":%d}" "$LINENO" | dd of=/dev/vdc conv=fsync,notrunc status=none' ERR
test "$(sha256sum /dev/vdb | cut -d' ' -f1)" = "$payload"
test "$(ls /sys/class/net)" = lo
cloud-init schema --config-file /var/lib/cloud/instance/user-data.txt
test -z "$(find /etc/ssh -name 'ssh_host_*' -print -quit)"
test ! -e /etc/harniqo-guest
test ! -e /opt/harniqo
test ! -e /var/lib/docker
. /etc/os-release
test "$ID" = ubuntu
test "$VERSION_ID" = 24.04
test "$(uname -m)" = x86_64
test "$(blockdev --getsize64 /dev/vda)" = 17179869184
test "$(df --output=avail -B1 / | tail -1)" -ge 10737418240
for tool in iptables ip6tables tar xz mkfs.ext4 losetup; do command -v "$tool" >/dev/null; done

# The workspace limit is enforced by its own non-sparse filesystem. Do not
# count /tmp (charged to the container memory cgroup) as workspace disk.
groupadd --system docker
groupadd --gid 10001 harniqo-guest
useradd --uid 10001 --gid harniqo-guest --groups docker --no-create-home --no-log-init \
  --home-dir /var/lib/harniqo-guest --shell /usr/sbin/nologin harniqo-guest
install -d -o harniqo-guest -g harniqo-guest -m 0700 /etc/harniqo-guest
install -d -m 0700 /var/lib/harniqo-data /var/lib/harniqo-disk
data=/var/lib/harniqo-disk/data.ext4
fallocate -l 8589934592 "$data"
chmod 0600 "$data"
mkfs.ext4 -q -F -m 0 -E nodiscard,lazy_itable_init=0,lazy_journal_init=0 "$data"
echo "$data /var/lib/harniqo-data ext4 loop,nodev,nosuid 0 0" >> /etc/fstab
systemctl daemon-reload
mount /var/lib/harniqo-data
mountpoint -q /var/lib/harniqo-data
chown harniqo-guest:harniqo-guest /var/lib/harniqo-data
chmod 0700 /var/lib/harniqo-data

member() { tar -xOf /dev/vdb "$1"; }
install -d /opt/node /opt/harniqo
member node.tar.xz | tar -xJf - --strip-components=1 --no-same-owner -C /opt/node
member release.tar | tar -xf - --no-same-owner -C /opt/harniqo
member engine.tgz | tar -xzf - --strip-components=1 --no-same-owner -C /usr/bin \
  docker/docker docker/dockerd docker/docker-init docker/docker-proxy docker/containerd \
  docker/containerd-shim-runc-v2 docker/runc docker/ctr
cd /opt/harniqo
node=/opt/node/bin/node
test "$("$node" -v)" = v24.22.1
runuser -u harniqo-guest -- "$node" --input-type=module -e \
  "import './deploy/runner/workspace-guest.mjs'; import './apps/runner/hermes-connector/index.ts'; import './apps/runner/hermes-connector/persistent.ts';"
"$node" --check apps/runner/hermes-connector/main.ts
"$node" --check apps/runner/hermes-connector/deadline-main.ts
cat >/etc/systemd/system/docker.service <<'UNIT'
[Unit]
Description=Workspace Docker Engine
After=local-fs.target
[Service]
Type=notify
ExecStart=/usr/bin/dockerd --host=unix:///var/run/docker.sock --group=docker
Restart=on-failure
RestartSec=2
Delegate=yes
KillMode=process
LimitNOFILE=1048576
TasksMax=infinity
[Install]
WantedBy=multi-user.target
UNIT
install -m 0644 deploy/runner/workspace-guest.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable docker.service workspace-guest.service
systemctl start docker.service
test "$(docker version --format '{{.Server.Version}}')" = "$engine"
member hermes.tar | docker image load --quiet
test "$(runuser -u harniqo-guest -- docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image")" = "$image linux/amd64"
# A previous launcher with the same upstream Hermes revision can reject the
# managed configuration or omit file tools. Check both copies without executing it.
probe=$(docker container create --network none --pull never "$image")
for path in /opt/harniqo/entrypoint.py /opt/hermes/tools/harniqo_qualification.py; do
    docker cp "$probe:$path" - | tar -xOf - | cmp - /opt/harniqo/deploy/qualification/hermes/entrypoint.py
done
docker container rm -v "$probe" >/dev/null
test -z "$(docker container ls -aq)"
systemctl stop docker.service
systemctl is-enabled workspace-guest.service
systemctl mask ssh.service ssh.socket
# cloud-init will consume a different, scoped NoCloud seed on each new slot.
printf 'datasource_list: [ NoCloud ]\nusers: []\nssh_keys: {}\nallow_public_ssh_keys: false\n' >/etc/cloud/cloud.cfg.d/99-harniqo.cfg
dpkg-query -W -f='${binary:Package}\t${Version}\n' > /opt/harniqo/guest-packages.tsv
systemctl stop systemd-random-seed.service
rm -f /etc/ssh/ssh_host_* /var/lib/docker/engine-id /etc/docker/key.json /var/lib/systemd/random-seed
cloud-init clean --logs --seed --machine-id
test ! -e /etc/harniqo-guest/guest.json
test ! -e /var/lib/cloud/instance
test ! -s /etc/machine-id || test "$(cat /etc/machine-id)" = uninitialized
sync
python3 - "$payload" "$image" "$engine" <<'PY'
import hashlib, json, os, sys
with open('guest-packages.tsv','rb') as fp:
    packages = hashlib.file_digest(fp,'sha256').hexdigest()
record = dict(status='sealed', profile='workspace-raw16g-q35-v1', kernel=os.uname().release,
              node='v24.22.1', image_id=sys.argv[2], docker_version=sys.argv[3], payload_sha256=sys.argv[1],
              packages_sha256=packages, data_bytes=os.stat('/var/lib/harniqo-disk/data.ext4').st_size)
with open('/dev/vdc','r+b') as out:
    out.write(json.dumps(record,sort_keys=True).encode().ljust(65536,b'\0'))
    out.flush()
    os.fsync(out.fileno())
PY
