# One Hermes workspace per VM

This M2-02 execution path uses an operator-provisioned Linux KVM slot for a single authorized workspace. A member submits text and optional [file inputs](../workbench/runner-api.md) to the published deployment through the ordinary HTTP or HTTPS workbench. A cold offer reserves the slot. The Supervisor verifies the live connector and the exact published configuration before delivering input. Both the writer exit and a separately signed host stop receipt are required for a successful result. Native VM, model, file transfer and recovery acceptance remain open.

## Prepare a clean build

Use an approved, clean Git checkout on Ubuntu Noble amd64 with Python 3.12, KVM, cloud-localds, qemu-img, qemu-system-x86_64, gpgv and Canonical's cloud image keyring. Run as the non-root image owner. Set IMAGES to the absolute project images directory. Use a dedicated owner with private directories for bases and toolchains. The two parent directories images and images/vm can use Ubuntu's single-user primary group. Retain at least 50 GiB free beyond the installation workspace. Serialize image catalog changes during import.

The [offline exporter](../../scripts/deploy/workspace_engine.py) uses the eight executable hashes and three installed package versions pinned in source. Keep its archive and provenance private. Check its returned sha256 against the approved toolchain digest in [image policy](../../images/README.md). Select the approved Hermes archive under images/containers/hermes, its independent file digest and the matching Docker image ID. The default Ubuntu digest selects the signed Noble inputs under images/vm/base/ubuntu/noble/amd64. The builder verifies those inputs again before conversion. Node v24.22.1 uses the pinned Linux x64 archive.

```sh
set -eu
umask 077
df -h "$IMAGES"
python3 -B scripts/deploy/workspace_engine.py --images-root "$IMAGES"
python3 -B scripts/deploy/workspace_vm_base.py build \
  --images-root "$IMAGES" --docker-version 29.9.0 --docker-sha256 "$ENGINE_SHA" \
  --hermes-archive "$HERMES_TAR" --hermes-sha256 "$HERMES_SHA" \
  --image-id "$IMAGE_ID" > "$PRIVATE_BUILD_RECEIPT"
```

Build the Hermes archive with the [recipe from the same checkout](../qualification/hermes/README.md). The upstream Hermes commit alone does not identify the Harniqo tool protocol. During sealing the installer creates a stopped, networkless container and compares both the launcher and the registered tool module with the committed `deploy/qualification/hermes/entrypoint.py`. A mismatch stops the build. Keep the old deployment running on its pinned release until the replacement has passed qualification. A disk without the launcher in its release inventory fails admission with `guest_release_mismatch`. Build a new disk from a matching archive.

If the image owner already manages `qemu:///system` and has no direct access to `/dev/kvm`, append `--libvirt` to the build command. This requires the system Python libvirt bindings, setfacl and a separate libvirt-qemu user. The existing parents through images/vm must allow that user to traverse, and the build and catalog must share a filesystem. Only the fresh temporary directory and its four build devices receive temporary named ACLs. The libvirt domain has no network interface, runs with auto-destroy on disconnect and is never defined persistently. Neither backend changes the execution service identities. A timeout, management failure or missing Guest seal prevents publication.

The builder copies only committed runtime modules, starts a temporary q35 VM without a network adapter and runs the [guest installer](workspace-base-guest.sh). The disk has no backing chain. The 16 GiB system disk includes an 8 GiB preallocated ext4 filesystem for HOME and workspace data. A dedicated non-login guest user runs [workspace-guest.service](workspace-guest.service). The guest loads the pinned image and records its identity, kernel, package inventory digest and payload digest before shutdown. Slot identities, signing keys and provider credentials stay outside this build.

Successful publication adds the toolchain and base to the private inventory and returns sha256, manifest_sha256, image_id and adapter_sha256. Retain these four values as trusted release pins separate from the disk. Verify each imported release before provisioning. Run the command below from the candidate release before draining a host for an in-place upgrade. Verification and slot creation compare every pinned Guest file with the installed runtime. A different Git revision with identical Guest files is allowed. On `guest_runtime_mismatch`, retain the old deployment and follow the [execution host upgrade instructions](../private/execution.md#执行机原位升级). A build receipt leaves qualification_passed false. Keep production rollout gated on real boot, execution, stop and isolation acceptance.

```sh
python3 -B scripts/deploy/workspace_vm_base.py verify \
  --images-root "$IMAGES" --base-sha256 "$BASE_SHA" --base-manifest-sha256 "$MANIFEST_SHA" \
  --image-id "$IMAGE_ID" --adapter-sha256 "$ADAPTER_SHA"
```

The outer VM has two vCPUs, 4096 MiB RAM and a 5120 MiB host memory ceiling without swap. The Hermes container uses one vCPU and 1024 MiB. No host Docker socket, controller key, platform database, provider credential or Broker authority may be mounted into the VM.

## Check the cold boot before provisioning a slot

On Ubuntu 24.04, `cloud-final.service` starts after `multi-user.target`. A workspace service waiting for cloud-final must not also be pulled in by multi-user. Enable it under `cloud-init.target`, which NoCloud activates. Run `python3 -IB scripts/qualification/verify_workspace_boot.py` on Linux to verify the dependency graph. Rebuild the base after a Guest unit change. The old disk cannot pick up a host-side unit edit.

To verify a newly sealed disk on the KVM qualification host, use a trusted build receipt and the same release checkout. Reserve at least 90 GiB free under images/vm and capacity for two disposable 4 GiB VMs. The image owner needs the same libvirt and ACL prerequisites as the transient builder, OpenSSL and the pinned Node on PATH. Check that loopback UDP 10081 and 10082 are available and reserved for this run. No host bridge, external route or model credential is required.

```sh
df -h "$IMAGES"
python3 -IB scripts/qualification/workspace_pair.py \
  --images-root "$IMAGES" --receipt "$PRIVATE_BUILD_RECEIPT"
```

The check hashes both working copies, uses the production seed and connector on the workspace VM and puts the controller and scripted HTTPS provider on the other VM. After staging 17 bytes, the peer checks that changing the organization, project, principal or workspace individually prevents reopening the assignment. The original assignment must recover its byte offset, reject conflicting bytes at the same position and finish the file. Hermes must return the random marker from that file. The peer checks the original native run ID and writer exit. Both domains must be released before a successful result is printed. After any interruption check the exact printed domain identities and staging paths before another run. Keep this evidence separate from isolation between two tenant VMs, the signed Broker stop, live gateway, actual provider and desktop acceptance.

The peer verifies the temporary certificates with strict OpenSSL checks before boot. During the run it returns 403 for the pinned Hermes metadata probes, including the model-name lookup. The report counts these as `deniedDiscovery`. No metadata request is forwarded. Unexpected requests, excessive probes, a failed tool step or any count other than two inference calls and one tool step fail the check.

## Bind and provision

For workspaces requested from the desktop, follow the [managed Linux host procedure](../workbench/managed-host.md#configure-the-linux-host) after verifying the base. The steps below describe an individually pinned static route.

1. Apply all workbench migrations from the same checkout, including 034 for managed placement and 035 for spending controls. Use the [configuration binding command](../workbench/README.md#bind-a-published-hermes-configuration-to-a-private-session) for a fresh personal Session. Publish the actual inner image ID and matching resource limits. Reserve a unique resource UUID, private /30 and two permitted ports in 10000–10100 excluding 10023. Do not add an external route, DNS or NAT to that bridge.
2. In a fresh, owner-only directory under images/vm, prepare mode-0600 files guest.pem and guest.key (server certificate with guest IP SAN), controller.pem and controller-ca.pem (the Supervisor's public leaf and direct issuer), gateway-ca.pem (the public trust root for the model gateway), model.key (unique 32 random bytes shared with this slot's host gateway) and guest.json. Set the JSON fields as follows.

| Field | Source |
|---|---|
| resourceId | Broker resource UUID |
| profile | Only binding, imageId, runDeadlineMs and configurationProfile from the successful receipt, excluding the CLI ok field |
| adapterSha256 | Lowercase SHA-256 of packages/adapters/hermes/adapter.ts from the sealed release |
| network | guest_ip, gateway_ip, connector_port and model_port using both usable addresses in that /30 |
| model, modelPath | Published model and the provider base path, e.g. /compatible-mode/v1 |

3. As the dedicated Broker account, use absolute paths and a private umask. The host needs cloud-localds, setfacl, getfacl and a libvirt-qemu user. Confirm the existing trusted ancestors of the slot permit QEMU traversal. The preparer grants named traversal on newly created directories only. Keep the seed and slot private, including cloud-init data and backups.

```sh
umask 077
SEED_SHA=$(node deploy/runner/workspace-seed.mjs "$SOURCE") || exit 1
python3 -B scripts/deploy/workspace_vm_slot.py \
  --images-root "$IMAGES" --base-sha256 "$BASE_SHA" --base-manifest-sha256 "$MANIFEST_SHA" \
  --image-id "$IMAGE_ID" --adapter-sha256 "$ADAPTER_SHA" \
  --seed "$SOURCE/seed.iso" --seed-sha256 "$SEED_SHA" \
  --organization-id "$ORG" --workspace-id "$WORKSPACE" \
  --resource-id "$RESOURCE" --template-id "$TEMPLATE" \
  --guest-ip "$GUEST" --gateway-ip "$HOST" \
  --connector-port "$CONNECTOR_PORT" --model-port "$MODEL_PORT" > "$PRIVATE_SLOT_RECEIPT"
```

For gateway trust the seed carries only the public CA certificate. The guest mounts it read-only at /run/config/gateway-ca.pem for Hermes. Both SSL_CERT_FILE and REQUESTS_CA_BUNDLE must reference that file. An existing slot that predates this trust binding needs a separate freshly provisioned slot. The seed command refuses replacement. On restart use the original verified seed and digest. The slot command checks the existing manifest and never overwrites mutable workspace data. Provision the generated network.xml and nwfilter.xml from images/vm/instances/<workspace-id> using the authorized libvirt administrator. Define and start only the dedicated isolated network and enable it at boot. The Broker verifies its live definition and filter. The Supervisor has no authority to change them.

4. Set the dedicated workspace Broker images root to the absolute images/vm/instances directory. Install the receipt's template in the [Broker catalog](README.md) with an exact resource/organization/workspace peer grant to the Supervisor. Supply distinct issuer_key_file and journal_key_file paths, each Broker-owned 0600 with 32 independent bytes. Retain the local journal key on this host only. Enroll the Supervisor and [register the VM route](../workbench/runner-api.md#bind-a-sealed-workspace-vm) with the receipt's configuration_sha256. This is distinct from the published runtime configuration digest.
5. Set workspaceBroker in the [Supervisor configuration](supervisor.md) to the Broker socket directory (directory), numeric Broker uid and gid. Use the guest HTTPS origin and its mTLS files for the runtime target. Add workspaceVm to that target with workspaceId, configurationSha256 (published runtime), resourceId, templateId and brokerConfigurationSha256 (slot receipt).
6. Run one host gateway per slot under its own restricted service identity. Set HARNIQO_WORKSPACE_MODEL_FILE to an owner-only JSON file and execute Node on apps/control-plane/main-workspace-model.ts after the bridge is active. Use host, guest and port from gateway_ip, guest_ip and model_port. Set resourceId, endpointRef, secretRef and providerBase from that route. Supply certFile and keyFile for the gateway IP, modelKeyFile for the slot key, providerTokenFile for the approved upstream (or providerGrantFile for a [private OpenBao grant](../private/README.md#授权模型网关)), and databaseFile for the private model_gateway.database-url created by bootstrap. The gateway authorizes only the current Attempt, model and chat completion path and rechecks authority while streaming. Do not place these host files in the guest directory.
7. Verify the model path from a running guest before admitting the slot. A heartbeat and a successful host-side model check leave the guest-to-host path untested. Check the host input policy and any drop logs for the exact slot bridge, guest_ip, gateway_ip and TCP model_port. The libvirt filter and host firewall both apply. If a rule is required, restrict it to that bridge and tuple, keep forwarding disabled and remove the rule when retiring the slot. Confirm one authorized request at the upstream, then stop the Run and verify stream closure, host absence and the signed stop receipt in the control plane.

Keep the same disk for consecutive Runs in the same workspace. On uncertain stop or missing receipt retain the disk, service ledgers, keys and reservation. Use the original scoped recovery procedure. A new tenant, Trial or candidate requires a separate slot. A VM reboot destroys that physical execution. Guest startup creates fresh per-boot authority while keeping the workspace filesystem. After native writer exit the Supervisor transfers and verifies declared artifacts before requesting a normal VM stop. Preserve the slot for reconciliation if the lease expires during transfer. Static routes require explicit retirement. Only the managed host owns automatic allocation and cleanup for its own placements.

### Comparison and Trial workspaces

Migration 127 gives every managed candidate and Trial its own session, workspace, input identity and runtime. The dispatch worker queues single-use workspaces for cleanup after cancellation before admission or after a terminal Run. A live preparation lease, unreleased writer, outstanding Runner result or missing VM stop receipt prevents reclamation. Investigate the original assignment before retrying any failed cleanup. Ordinary interactive workspaces keep their state.

While slots are occupied, a managed matrix entry keeps its assigned identity and waits within the existing preparation deadline. The host must acknowledge cleanup before a slot can be reassigned. A reused slot number still requires a fresh resource ID and writable layer. Size the host for interactive sessions plus concurrent matrix work.

## Check workspace isolation before admission

Build the Guest from the same release as the connector. A previously built disk does not acquire new checks by updating the control plane. Keep the template, adapter, base, release and manifest digests with the test record. On a dedicated acceptance host, use the [managed host setup](../workbench/managed-host.md#configure-the-linux-host) with two independently authorized workspaces and the [isolation drill](../operations/isolation-drill.md).

* Compare the installed [per-slot network](../../apps/runner/resource_broker/workspace_network.py) with its approved definition. Match the model request to the [current Attempt](../../apps/control-plane/workspace-model.ts), observe a permitted request and revoke the test authorization during a response. Record gateway and provider observations, including any unknown spend. Check that the prior Attempt can no longer dispatch or receive new data after revocation.
* For configured Hermes, the writable binds must be the configured `workspace` directory and its sibling `home`. The [connector](../../apps/runner/hermes-connector/configuration.ts) requires the exact read-only native token, model configuration, model key and VM CA sources. During a live run, compare mounted device and inode identities without collecting file contents. In a separate test slot with synthetic fixtures, a mismatched home or token source must fail inspection before execution.
* Check the [data filesystem](workspace-base-guest.sh), container limits and [host cgroup](../../apps/runner/resource_broker/resources.py) separately under the [resource and failure workloads](../../scripts/qualification/capacity/README.md). Confirm work in the other slot continues. Preserve [the Runner ledger](supervisor.md#full-state-volume) across a controlled interruption. Retain the VM identity and independent host stop receipt before releasing a reservation.
