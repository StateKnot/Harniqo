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

## Export a drained revision

Start with the [rollout backup plan](runtime-catalog.md#back-up-offline-workspace-exports). This command runs on the non-root Linux preparation host with its existing preparation profile, pinned Node runtime, Python 3 at `/usr/bin/python3` and util-linux. Keep the private migrator credentials on the control host. The input file contains the complete JSON response including `plan`. Use mode 0600 and an absolute path. Select a fresh, encrypted destination outside all slots, reference and state directories with a private 0700 parent.

After the deployment reaches `awaiting_data`, confirm all Runs and Attempts are released. For dedicated hosts quiesce these connectors only, using the instance units in the preparation records. Keep all other writers offline for the duration of the operation. Never force a stop, edit a receipt or remove a ledger. An active connector holds exclusive SQLite locks and the command will refuse to run. Keep the deployment drained until the version procedure has finished. If cancelling the rollout, restart the original connector units and verify readiness before resuming admission.

```sh
node deploy/workbench/rollout-export.mjs "$profile" "$planfile" "$exports"
```

On dedicated hosts the exporter takes the host preparation lock and both connector ledger locks for every source workspace before archiving. It checks the immutable preparation identity, exact deployment and release, ownership, volume and Docker mounts, stopped writer receipt for the latest grant, and container state before and after the copy. It never stops or launches containers. A busy writer, unknown binding, unsupported profile or incomplete plan fails closed. Preserve failed directories privately for diagnosis and retry with a new destination.

For a workspace VM profile, use the same command on the source preparation host. Keep the broker services running and wait for normal lease release. The exporter holds the allocation lock and every affected broker journal lock. It checks the slot, guest identity, disk manifest, authenticated stop evidence and physical absence before copying, then checks idle state again before committing. The export requires all referenced slots on that host. The VM manifest records filesystem consistency. A separate restore and native startup qualification is mandatory before switching releases.

The Linux VM transfer path requires the [host guestfs bindings](../../docs/compliance/DEPENDENCIES.md#managed-vm-offline-transfer), a readable appliance kernel and access to the direct backend. Provide encrypted temporary storage for the appliance overlay and enough export space for all archives plus one 8 GiB workspace and 50 GiB reserve. The source raw disk is opened read-only with networking disabled. The appliance reads the nested ext4 data volume. Restoration writes only to an unpublished clone of the pinned base, checks every file by digest and sets guest ownership before QEMU access. The disk manifest pins the installation. A changed receipt or incomplete transfer cannot authorize binding. Keep the source slot and original backup until the rollback retention policy allows retirement.

Only Hermes HOME and workspace are archived. The archives contain private conversation and file data. Mounted secrets, connector tokens, ledgers and service definitions live outside those roots. Symlinks, hard-linked files, special files, nested mounts and known HOME credential paths block export. Preserve the printed `export_sha256` independently. The export manifest uses the SHA-256 of the compact UTF-8 JSON array `["harniqo.hermes.home-workspace.pax.v1",harness_release_id,adapter_release_id,image_digest]` as the pinned format identifier. The [backup and staging commands](runtime-catalog.md#back-up-offline-workspace-exports) recheck this job against the control plane. Extraction never replaces a live workspace or reassigns its history.

## Cleanup

The daemon authorizes cleanup against active Runs and removes the relevant worker target. The driver checks the pinned container and requires a stopped writer, stops the owning connector, checks the container a second time, and removes it by full ID without forced termination. It removes only the operation's private directories and unit, then atomically moves the ownership receipt into retained `cleaned/` history. The slot can accept another preparation. A late prepare for the cleaned ID is rejected. Platform Run history, published files and snapshots remain under their own retention policies; the instance's local HOME, native session files and writable Workspace are released by this cleanup.

## Workspace VM placement (migration 034)

Apply the full workbench migration set (through 055) and configure the [managed Linux host](#configure-the-linux-host) before enabling this mode on an isolated acceptance target. Keep live rollout gated on native acceptance. The dispatcher refuses to mix a VM profile and dedicated Docker claims. The desktop keeps its existing HTTP or HTTPS platform connection.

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
| model_limits | Optional [gateway limits](runner-api.md) with max_requests, max_request_tokens and max_output_tokens (defaults 32, 4096, 65536). Optional max_tool_steps and max_input_tokens default to 32 and 4194304. |

The desktop's existing member preparation operation requests capacity. The database reserves a 1-based slot on first claim. A new preparation receives a separate resource, template and workspace identity. Lease recovery reuses them. Slot reservations survive preparation errors, cleanup errors and missing receipts. If capacity is full, the member sees capacity_unavailable and can retry the original preparation after a slot is released.

The host returns only the slot command's managed_receipt projection. The provisioner binds that receipt, the private Session, the Runner route and the model budget atomically. A matching, live cold offer from the designated Runner is required before the lease holder can commit ready. Guest identity and the immutable runtime configuration are checked again at dispatch. Cleanup closes admission first. The slot becomes assignable again only after the host confirms cleanup. Retain Run history and published artifacts independently.

### Configure the Linux host

Use a stable, trusted Ubuntu 24.04 host with Python 3.12, Node 24.22.1, the installed workspace dependencies, OpenSSL, cloud-localds, acl, util-linux, systemd user services and the [workspace VM prerequisites](../runner/workspace-vm.md). Provide three separate non-root identities.

* The preparation account owns the Broker and its scoped libvirt access. Enable lingering and its user service manager. Grant the project preparation role to this host. Keep the operator-approved image release under images/, with QEMU traversal to images/vm and sufficient free space for each preallocated disk plus a 50 GiB host reserve. The state root is a durable private 0700 directory with trusted ancestors as required by the [Broker](../../apps/runner/resource_broker/SERVICE.md). Back up the state, disks and database consistently. The host never installs or modifies a bridge or a network filter.
* The [Supervisor](../runner/supervisor.md) owns its private platform identity and controller private key. Start once with an empty targets array to enroll the Runner. Register the host pins above. The Runner listener must have the corresponding issuer in its VM key manifest.
* The model gateway owns its database connection, upstream credentials, private TLS key and an independent private copy of each slot's random 32-byte master. Use the gateway database role from the [static gateway procedure](../runner/workspace-vm.md#bind-and-provision). The preparation account also needs the master for that slot. It derives a distinct model key for every resource. No upstream credential enters a guest.

For each slot reserve a distinct network UUID, a private /30 and two unused ports in 10000–10100 excluding 10023. Prepare a JSON file with network_id, guest_ip, gateway_ip, connector_port and model_port. Generate the definitions under the preparation account using the repository root as the working directory.

```sh
python3 -B -E -s -m scripts.deploy.workspace_pool network < "$SLOT" > "$PRIVATE/network.xml"
python3 -B -E -s -m scripts.deploy.workspace_pool nwfilter < "$SLOT" > "$PRIVATE/nwfilter.xml"
```

Have the authorized libvirt administrator install both definitions and activate the isolated network persistently before starting the services. Do not add routing, NAT or DNS. Each slot needs two separate, stable 0750 directories. The preparation account owns the IPC directory with a read group containing the Supervisor and gateway. Only the Supervisor UID and primary GID are authorized peers. The gateway owns the status directory with a read group containing the Supervisor. Owners must belong to their respective groups. Use no named or default ACLs there. Keep the full broker.sock path within 107 bytes.

Use canonical absolute paths. All service profiles and secret files are regular, owner-only 0600 files. Supply the public controller leaf and direct issuer and the public gateway issuer as individual 0600 PEM copies to the preparation account. The gateway leaf must be signed directly by that issuer with the gateway IP SAN. The generated guest leaf lasts 365 days. Drain and replace the placement before its leaf or the pinned controller expires. Do not rotate bindings in place.

| Process | Private configuration |
| --- | --- |
| apps/control-plane/main-preparer.ts | Set HARNIQO_PREPARATION_HOST_FILE to the host profile described below, HARNIQO_PREPARATION_DATABASE_URL_FILE to the provisioner database file and HARNIQO_PLATFORM_EPOCH to the same platform epoch. No shared worker target directory is used. |
| apps/control-plane/main-workspace-model.ts | Run one process per slot with HARNIQO_WORKSPACE_MODEL_FILE. Include kind `workspace-vm`, runnerId, brokerUid, networkId, directory, statusFile, host (gateway IP), guest (guest IP), port (model port), certFile, keyFile, caFile, databaseFile, modelKeyFile and routes. Each route has endpointRef, secretRef, providerBase and either providerTokenFile or [providerGrantFile](../private/README.md#跨机连接和按需签发). The HTTPS providerBase path must equal modelPath. |
| apps/runner/supervisor/service.mjs | Keep targets empty and omit workspaceBroker. Add managedWorkspaces with runnerId, brokerUid, brokerGid (Broker primary GID), gatewayUid, capacity, certFile, keyFile and slots. Use a positive capacity no greater than the enrollment or slot count. Each slot has networkId, directory, statusFile, guestIp and connectorPort. |

Host profile fields (camel case) map to the registration pins. Use kind `workspace-vm`, runnerId, organizationId, projectId, executionTargetId, platformEpoch, baseSha256, baseManifestSha256, adapterSha256, imageId, imagesRoot, stateRoot, issuerKeyFile, controllerCertFile, controllerCaFile, supervisorUid and supervisorGid. Add routes with endpointRef, secretRef and modelPath. Use an ordered slots array of networkId, guestIp, gatewayIp, connectorPort, modelPort, directory, gatewayCaFile and modelKeyFile. Keep slot order fixed and use the same IDs and paths across processes. Secret and key paths point to each process's own copies. Use the actual systemd service UIDs and primary GIDs.

The member chooses the published deployment and requests an instance. The host verifies the frozen release, generates a NoCloud seed, provisions an exclusive disk and enables an independent watch and serve service. Only a public target projection is published in the IPC directory. The gateway refreshes its acknowledgement every two seconds after binding the approved route. The Supervisor accepts an acknowledgement younger than 12 seconds for exactly that projection. It refreshes its catalog on heartbeat and retains claimed identities during withdrawal. An offer proves cold dispatch readiness. Run start still needs a signed lease and guest identity checks.

Use the existing instance retry and cleanup actions. Cleanup withdraws the offer and checks physical absence and the authenticated journal before releasing storage. The host disables the listener, checks again, stops the watcher and records the exact files before renaming and removing them. A retry after interruption resumes that retirement. The service retains the stop ledger, identity and tombstone. If identity, disk or journal checks fail, preserve the reservation and reconcile the original resources before retrying. Do not delete a lease or change network ownership to clear an error.
