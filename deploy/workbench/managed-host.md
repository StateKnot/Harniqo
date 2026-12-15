# Dedicated Hermes preparation host (M2-04)

The lifecycle daemon calls `prepareManagedHost(profilePath, claim, signal)` and `cleanupManagedHost(profilePath, claim, signal)`. The daemon and the shared worker run on the same Linux host. A project manager chooses a published revision and an eligible member in the desktop. The daemon obtains stable identities and authorized resource limits from the control plane. Only a local operator supplies host paths, Docker network, mTLS identities and slot capacity.

## Prepare the host pool once

Use the pinned Linux Node executable, repository, installed workspace dependencies, Docker Engine at `/var/run/docker.sock`, util-linux (`/usr/bin/flock`, `/usr/bin/findmnt`), and systemd user services. Run the lifecycle daemon and worker as the same dedicated non-root service account. This account must be allowed to control the local Docker daemon, access the runtime mount identities, and enable its own systemd units. Enable lingering for this service account so its connectors return after reboot. Use this Docker profile for workloads in the dedicated trusted environment. Production VM isolation is tracked under M2-02.

1. Load the pinned Hermes image from its archive under the deployment's `images/` directory. Use its immutable Docker image ID for the configuration option. The materializer invokes `docker container create --pull never`. Provide the full ID of a provisioned Docker network with the approved model egress policy.
2. Reserve two independent loopback TCP ports per slot in 10000–10100, excluding SSH port 10023 and all other service listeners. Docker publishes the native API to the first port. The connector listens with mTLS on the second port. Keep assignments exclusive across profiles on this host.
3. Mount one empty, dedicated block-backed filesystem for each slot. The block device's byte size must equal the option's `disk_mib × 1048576`. For example, an 8192 MiB slot can use a private 8 GiB loop image under `/home/ubuntu/design/images/managed/`, formatted as ext4, mounted persistently at the slot's `storageRoot`. Choose filesystem ownership and mount options for the deployment host. The mounted root must be owned by the service account with mode 0700. Mount it before the daemon starts at boot. A slot contains a single instance's HOME and Workspace. The driver checks the exact mountpoint, block size, filesystem UUID, identity and usable capacity on prepare and cleanup. Missing storage must be remounted with the same filesystem before recovery.
4. Prepare an owner-only durable `stateRoot` (0700), outside the slot mounts. Use one shared state root per host pool. Keep this state with its corresponding slot volumes and database during backups and restoration. It contains the host lock, per-preparation identity records, ledgers, config, native tokens, unit files and cleanup tombstones. Do not reuse a slot name for another mount or change its ports while its preparation exists.
5. Provision the current control worker's client certificate/key, a connector server certificate/key for each slot, and their CA trust bundle. The server certificate must verify for `127.0.0.1`. The connector pins the controller certificate fingerprint and the worker validates the server with the configured CA. Keep private keys 0600, owned by the service account. Follow the [connector TLS and state requirements](../../apps/runner/hermes-connector/README.md).
6. Prepare the private reference directory from the [workbench configuration binding guide](README.md#bind-a-published-hermes-configuration-to-a-private-session). The model endpoint lives in `endpoints/<endpoint_ref>/base-url`, the key in `secrets/<secret_ref>`, and the approved adapter SHA-256 in `adapters/<adapter_release_id>`. The endpoint directory is 0700; reference files are 0600. The driver materializes the matching option model file beside `base-url` and validates the frozen configuration digest. The server receives only UUID references.

An example target profile follows. Replace the IDs, network ID and filesystem paths with the actual approved values. Use a canonical absolute path and mode 0600, owned by the daemon account.

```json
{
  "organizationId": "00000000-0000-4000-8000-000000000001",
  "projectId": "00000000-0000-4000-8000-000000000002",
  "executionTargetId": "00000000-0000-4000-8000-000000000003",
  "stateRoot": "/home/ubuntu/design/.private/managed-host",
  "referenceDirectory": "/home/ubuntu/design/.private/runtime-references",
  "networkId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "caFile": "/home/ubuntu/design/.private/workbench/tls/ca.pem",
  "controllerCertFile": "/home/ubuntu/design/.private/workbench/tls/worker.pem",
  "controllerKeyFile": "/home/ubuntu/design/.private/workbench/tls/worker.key",
  "slots": [{
    "name": "hermes-a",
    "storageRoot": "/home/ubuntu/design/.state/managed-slots/a",
    "nativePort": 10060,
    "connectorPort": 10061,
    "serverCertFile": "/home/ubuntu/design/.private/workbench/tls/connector-a.pem",
    "serverKeyFile": "/home/ubuntu/design/.private/workbench/tls/connector-a.key"
  }]
}
```

Verify capacity with `findmnt -M /home/ubuntu/design/.state/managed-slots/a -o TARGET,UUID,MAJ:MIN`. The mount must have a filesystem UUID and a block device visible in `/sys/dev/block`. Preserve the service account's regular `XDG_RUNTIME_DIR` and user D-Bus environment when supervising the daemon.

## Prepare and recover

Under a kernel file lock, the driver reserves a matching slot and stores a random ownership token before it touches Docker. Each preparation retains its Session, Workspace, runtime ID, immutable option, operator-selected network and native token. The stopped container has a read-only root, a bounded memory cgroup and CPU limit, numeric non-root user, zero added capabilities and the exact private mounts. The driver initializes both SQLite ledgers, installs an instance-specific connector as a user service, then verifies the actual connector binding and configuration SHA-256 over mTLS. Only then can the daemon bind the personal Session and register its target with the shared worker. Admission still checks the worker's current proof. The connector starts the native runtime under a bounded grant when the user submits a command.

Retry from the desktop with the existing preparation. A lost create acknowledgement is recovered by exact container name, full ID, image, owner label and scoped identities. A missing managed container after the ID was recorded, a mismatched owner, a busy writer or storage identity change is surfaced as a diagnostic. Inspect the private per-instance unit's journal on the host to diagnose service startup. Correct the identified resource and retry the existing operation. Never reset the SQLite ledgers to resolve an uncertain run.

## Cleanup

The daemon authorizes cleanup against active Runs and removes the relevant worker target. The driver checks the pinned container and requires a stopped writer, stops the owning connector, checks the container a second time, and removes it by full ID without forced termination. It removes only the operation's private directories and unit, then atomically moves the ownership receipt into retained `cleaned/` history. The slot can accept another preparation. A late prepare for the cleaned ID is rejected. Platform Run history, published files and snapshots remain under their own retention policies; the instance's local HOME, native session files and writable Workspace are released by this cleanup.

## Workspace VM placement (control plane, migration 034)

This is the control-plane portion of M2-04. Apply 034 before starting the updated workbench. Keep this mode disabled on live targets until the Linux VM preparation and cleanup driver, Supervisor catalog updates and native acceptance are in place. A missing driver produces a host diagnostic. VM claims are excluded from the dedicated Docker path.

For a new, dedicated execution target, grant its preparation host and enroll a Runner first. The migration owner registers a private, immutable host profile with the existing bootstrap. The command derives organization, project, execution target, pool and platform epoch from the registered Runner. Registration affects new preparations for that target and epoch. Use a new target to change the approved base or Runner within an epoch. Drain existing placements through their original host.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIRECTORY" runner-vm-preparer "$PRIVATE_HOST_SPEC"
```

| JSON field | Operator source |
| --- | --- |
| runner_id | Enrolled Runner with a current certificate |
| slots | Number of private, separately provisionable workspaces on this host, 1 to 50 |
| image_digest, base_sha256, base_manifest_sha256, adapter_sha256 | Approved image_id, sha256, manifest_sha256 and adapter_sha256 from the [verified build](../runner/workspace-vm.md#prepare-a-clean-build) |
| issuer_id, recovery_generation | Broker issuer fingerprint and the host recovery generation |
| model_limits | Optional max_requests, max_request_tokens and max_output_tokens, defaulting to 32, 4096 and 65536 |

The desktop's existing member preparation operation requests capacity. The database reserves a 1-based slot on first claim. A new preparation receives a separate resource, template and workspace identity. Lease recovery reuses them. Slot reservations survive preparation errors, cleanup errors and missing receipts. If capacity is full, the member sees capacity_unavailable and can retry the original preparation after a slot is released.

The host returns only the slot command's managed_receipt projection. The provisioner binds that receipt, the private Session, the Runner route and the model budget atomically. A matching, live cold offer from the designated Runner is required before the lease holder can commit ready. Guest identity and the immutable runtime configuration are checked again at dispatch. Cleanup closes admission first. The slot becomes assignable again only after the host confirms cleanup. Retain Run history and published artifacts independently.
