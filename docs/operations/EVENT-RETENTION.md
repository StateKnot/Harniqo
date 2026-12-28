# Terminal event replay retention

M2-06 separates the terminal reply from the shorter event replay window. Apply
`008-event-retention.sql` with the existing deployment migration runner before
starting the new API and Worker. The migration adds nullable `output_text` and an
event watermark; it does not delete or rewrite existing histories. New terminal
transitions commit their complete reply, state and final sequence together.

The maintenance entry point is a bounded, explicit operator command. It uses the
existing non-superuser schema-owner credential; neither the control API nor the
execution Worker receives deletion privileges. Keep that credential outside the
service runtime in an owner-readable file containing a PostgreSQL URL, as for
other workbench database configuration.

From the repository root using the pinned Node toolchain:

```sh
node apps/control-plane/workbench-retention.ts \
  /absolute/private/owner.database-url ORGANIZATION_UUID PROJECT_UUID PRINCIPAL_UUID --dry-run
```

The default is a dry run. After checking the exact scope, backup and organization
retention requirements, the same command with `--apply` processes at most 25
terminal Runs and deletes at most 1,000 events older than the 30-day terminal-age
cutoff. It does not schedule itself or process other principals. The library
operation accepts bounded retention-days and batch options for the later
organization policy integration. The CLI outputs counts, never credentials or
reply bodies. Its dry-run counters describe eligible planned changes.

Use the writable primary for the preview. On policy-managed sites with legacy
Runs, the planner must see the validated reply before it can decide whether
the corresponding events may expire. The preview stages that reply under a
savepoint and rolls it back immediately after checking the policy, including
when the policy prevents expiry. No event is deleted and no reply or watermark
change is committed by the preview. A busy session is skipped. Recheck the
scope if writers, policy or the retention cutoff change before applying.

When `hasMore` is true, pass the returned `nextAfter` Run UUID as the final
argument after `--apply` (or `--dry-run`) to continue the bounded scan. If it is
null, repeat without the final argument: the first Run was only partially
pruned. The cursor advances past skipped legacy rows but never past a partially
pruned Run. After a sweep completes, begin the next sweep without a cursor so
previously locked or newly eligible records are revisited.

For each selected Run, maintenance locks the Run, preserves the complete output,
deletes a contiguous event prefix and advances the watermark in one transaction.
The next pass can continue a partially pruned history. Active Runs and recent
terminal Runs are excluded. Legacy terminal Runs, including those finished by an
old Worker after migration, are backfilled only when their complete contiguous
history and bounded text can be verified. Missing or oversized legacy histories
are skipped and counted; they are retained for operator reconciliation. Cursor
continuation lets later healthy histories proceed. A deletion gap aborts the transaction.

An expired replay cursor returns `410 CURSOR_EXPIRED` with retry class
`after_reconciliation`. The desktop requests one authorized output snapshot,
checks its Run identity, terminal state, revision and `through_seq === last_seq`,
then replaces the partially assembled text and cursor. A missing or inconsistent
projection produces an explicit read failure, not an empty successful reply.
Queries at the exact watermark remain valid, even after all events are deleted.

This operation expires replay events only. It retains Run metadata, instructions
and terminal text. On policy-managed sites, event expiry additionally requires
an effective trace retention period, no hold and an eligible workspace. Without
that policy, applying the command can backfill complete legacy replies while
retaining every event. The command does not schedule deletion. To downgrade,
stop maintenance and deploy a compatible reader. Already pruned events require
a verified backup restore. Do not drop the output projection or reset its
watermark while retained histories depend on it.
