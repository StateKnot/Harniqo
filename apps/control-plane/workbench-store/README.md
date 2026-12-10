# First Hermes run persistence

This store persists a provisioned Hermes target, a principal's submission receipt, its Run and the first committed event. The normal caller resolves a verified OIDC issuer and subject to an internal principal ID, then passes the exact route scope and a schema-validated request.

Apply `001-first-run.sql` transactionally as the migration owner to a new Harniqo PostgreSQL database. Provision `harniqo_control` first as a separate `NOSUPERUSER NOBYPASSRLS` role with no migration role membership. The migration owner provisions project membership and an enabled target with a private session and isolated workspace. A changed target is provisioned with fresh binding IDs. Disable the old row to retain existing receipts and Run history.

`acceptRun` owns its transaction. The caller must implement the required callback using that same Kysely transaction for budget reservation and the pg-boss transactional adapter. Propagate quota and enqueue errors so they roll back command acceptance. A same-key replay checks current membership and returns the existing receipt. A distinct submission for a Session with a nonterminal Run returns `QUOTA_EXCEEDED` before invoking the callback.

After the existing migrations, apply `007-run-stop.sql` for durable stop requests. `requestRunStop` accepts the canonical stop body and idempotency key, checks current submit permission before replay, and commits a `request_stop` command with the `stopping` event in one transaction. Revision mismatch rejects a new nonterminal request; an existing key returns the same command ID and current state. Late requests retain the established terminal outcome. Ordinary users may request `user_requested` only; administrative and policy actions require their own authorized service flow.

Stop intake works without a live runtime lease. The history-inclusive deployment catalogue reports `can_stop` from permission independently of execution readiness. The coordinator is responsible for confirming the actual writer stopped, completing the command and settling its execution reservation; accepting a stop does none of those. Run snapshots contain empty pending-interaction lists until the interaction store is wired.

Apply `008-event-retention.sql` before using event-window recovery. The execution coordinator persists the complete terminal output alongside the final state. `readRunSnapshot` keeps `includePrompt` as its fourth argument and accepts `includeOutput` as its fifth. The API accepts `include_prompt=true` and `include_output=true` together; an available output is `{ text, through_seq }`, read with the Run and `last_seq` in one database snapshot. An empty string is a recorded empty result; an omitted output means the projection is unavailable. Legacy terminal Runs are backfilled only when bounded retention maintenance can verify their complete event history. Incomplete legacy histories retain their events.

`readRunEvents` reads the persisted retention watermark and event page in the same SQL statement. A cursor below `events_pruned_through` raises `CURSOR_EXPIRED`; the API returns HTTP 410 with `retry_class: after_reconciliation`. A cursor equal to the watermark remains valid, including when all events were pruned. The client must request the authorized output snapshot and replace its text and cursor with the projection and matching `last_seq`; appending the projection to a partial reply would duplicate text. The API and ordinary Worker have no event deletion permission. Bounded terminal-history maintenance owns projection backfill and atomic prefix deletion/watermark advancement; active streams and organization-wide deletion policy remain separate work.

Run the PostgreSQL regression against a disposable, otherwise empty PostgreSQL 17 instance on loopback with a database named `harniqo_workbench_test`. Supply its administrative connection URL through private environment configuration.

```sh
node --test apps/control-plane/workbench-store/index.test.ts
```

The test exercises forced RLS, scoped membership, resource isolation, concurrent submission, readback and rollback with a real transaction-side probe row. Production pg-boss, budget policy and native execution require separate acceptance.
