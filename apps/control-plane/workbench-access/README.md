# Workbench access tokens

The control plane checks a signed access token from its configured HTTPS issuer against its own audience, the desktop OAuth client, a pinned signature algorithm, and the configured token profile. The JWKS URL is trusted startup configuration. Fetches use normal TLS trust, bounded responses and a rotation cache. For a private CA, provision its trust on the control-plane host.

- Use the `keycloak` profile for Keycloak access tokens containing `typ: Bearer` and the desktop client in `azp`. Configure an audience mapper on the desktop client so the access token includes the platform audience. The audience is a separate identifier from the desktop client ID. See [Keycloak audience mapper](https://www.keycloak.org/admin-api/protocol-mappers#oidc-audience-mapper).
- Use the `rfc9068` profile for external issuers that send signed JWT access tokens with the `at+jwt` media type and the desktop client in `client_id`. See [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068.html).

The migration owner applies `002-external-identities.sql` after the first-run storage migration and provisions the exact verified issuer and subject against an internal principal and first-workbench organization. Disable that mapping to revoke access for subsequent API requests. Runtime transactions resolve the mapping afresh. Project membership and permissions remain enforced by the workbench store. Identity and project membership are provisioned separately.

Run the tests from the repository root with the pinned Node release.

```sh
node --test apps/control-plane/workbench-access/index.test.ts
```

Set `HARNIQO_ACCESS_POSTGRES_URL` to the private administrative connection URL of a disposable PostgreSQL 17 instance on loopback with database `harniqo_access_test` to include the migration, role isolation and revocation test. The test creates the migration owner and runtime roles in that database cluster.

## Team authorization

Migration 117 adds explicit ownership and invitation management to an existing organization. Follow the [operator setup](../../../docs/operations/IDENTITY.md) after applying the schema. The control role has no direct write grant on these tables. Team mutations serialize on the organization revision, check the sender and recipient, and project role assignments onto the existing membership flags checked by the workbench. A demoted administrator regains the direct project roles held before promotion. Removing a member clears their direct grants. Records in `team_history` bind the action to its actor and revision without storing a plaintext invitation subject.

GET `/v1/workbench/team` accepts a section of `projects`, `members` or `invitations`, an optional project ID for member queries, and the last ID as `after`. Pages contain up to 40 entries. POST uses the reviewed organization, actor and revision plus an idempotency key. Acceptance takes only an invitation ID in addition to the common fields. The database obtains its recipient and role from the pending invitation. Expired or revoked invitations confer no membership. An invitation is visible in the app. The server does not send email.

The SQL regression in `team.integration.sql` expects all migrations applied to an empty disposable database by role `migrator` and a psql session able to switch to that role and `harniqo_control`. Use `psql -X -v ON_ERROR_STOP=1`. The separate `team-http.test.mjs` requires a fresh PostgreSQL 17 database named `harniqo_team_test` owned by `harniqo_migrator` and the normal workbench runtime roles. The isolated fixture logs in as `harniqo_migrator`, `harniqo_control` and `harniqo_provisioner` to verify that a previously claimed model check loses authority on revocation and a new draft can use its replacement. Set `HARNIQO_TEAM_TEST_SOCKET` to its private Unix socket directory on port 10087, then run `node --test apps/control-plane/workbench-access/team-http.test.mjs`. The test installs the full schema, injects requests with synthetic browser identities, and checks the runtime identity lookup, concurrent writes, grant removal and seed replay. The MCP regression covers project and version scoping, affected configuration and template withdrawal, pending consent cancellation, queued grant cleanup and prevention of reinstalling a withdrawn version.

### Change history

Migration 126 records the effect of a write in the same transaction as the
protected row. It covers identity mappings, organization roles, invitations,
project permissions, deployment revisions and options, templates, admission
and rollouts, MCP installations and authorizations, credential revocation,
budget and retention grants and policy revisions. New writes are projected
onto an explicit list of fields. Rollbacks and changes that leave all tracked
fields untouched produce no additional records. Historical rows are not
backfilled. The specialized command receipts and policy histories remain the
sources for policy values, requested actions and earlier changes.

Use [the desktop history](../../desktop/README.md#review-access-and-configuration-changes)
for routine diagnosis. A platform operator with separately authorized database
access can correlate an event ID with the database role, including initial
setup by the deployment operator. When a service account is shared, correlate
with the operator's own change log to identify the person. The recorded UTC
time is when the trigger ran. Changes only become visible after commit.

```sql
SELECT recorded_at, database_actor, actor_id, kind, target_id
FROM harniqo.access_changes
WHERE organization_id = $1 AND project_id IS NOT DISTINCT FROM $2::uuid AND id = $3;
```

The API role cannot query this table directly. Only the scoped read function
is exposed. Protect and retain the database history with the site's business
audit records, separately from the system journal. The disposable team HTTP
test also exercises the new migration, cross-organization cursor rejection,
same-project ID reuse, rollback, revocation and the read-only history.
