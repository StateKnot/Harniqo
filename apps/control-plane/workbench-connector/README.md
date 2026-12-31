# Hermes connector transport

`loadHermesConnector` supplies the existing `OpenAuthorizedExecution` interface over a dedicated HTTPS endpoint. The trusted worker config fixes the connector origin, CA, client certificate and private key paths. The private key is an absolute, non-symlink regular file owned by the worker account with mode `0600`. CA and certificate files must be regular files protected from group or public writes.

Each operation is a single POST to `/connector/v1/hermes` with `{version:1, operation, assignment, payload}`. The server returns `{version:1, assignment, result}`. `protocol.ts` validates the complete assignment, exact operation payload and exact result. Every response must retain the organization, project, principal, Run, Command, Attempt, workspace, target, immutable revisions, runtime identity, platform epoch and lease generation sent by the caller.

For native event observation, the worker sends `X-Harniqo-Event-Protocol: 3` during the existing readiness probe. A connector equipped with the Run SSE adapter advertises `eventProtocolVersion: 3` to that client. If the peers do not negotiate a shared version, native observation is disabled. Update both ends together for live progress. File transfer keeps its own protocol version. After successful negotiation, an authorized execution exposes `readNativeEvents(nativeRunId, after, signal)`. Send `null` for the first page or the last durably committed native sequence for subsequent pages. Each response binds the assignment and the native Run ID. The runner verifies its persisted start receipt and existing resource grant before contacting the native source.

Each page contains up to 32 consecutive sequence numbers and at most 256 KiB of encoded JSON. A message delta may carry text. Tool starts carry only a call ID and name. Child starts and completions carry only a subagent ID and bounded status. Goal, summary, reasoning, tool previews and raw arguments are filtered at the connector. A completed tool call may carry its ID, elapsed milliseconds, and success or failure when all three fields are available from Hermes. For these visible events, a bounded `record` preserves original Hermes field names, Run ID, sequence, event type, and allowed tool or subagent metadata before normalization. Message bodies stay outside the record. Other events carry only their sequence number. The runner waits up to 750 ms per page. Commit any returned prefix before consuming its state.

| State | Meaning |
|---|---|
| `more` | The page reached a bound. Continue from its last committed sequence. |
| `idle` | The collector reached its deadline on an established native stream. Poll again. |
| `closed` | Hermes sent its explicit stream-close marker. Query the Run for its outcome. |
| `truncated` | The retention window advanced or the source delivered a discontinuity. Preserve the observed prefix and record the gap. |
| `unavailable` | The source cannot currently supply the next event, for example after an unexpected EOF, an unrepresentable delta, or a stopped writer. Resuming observation preserves the original native ID. |

`open`, `assert_live` and `has_native_session` return the current grant and session facts. `attach`, `start`, `inspect` and `read_reply` carry the existing Hermes Adapter operations. `confirm_terminal` returns a matching native Run, observed writer exit and optional served-model evidence. The trusted connector rechecks its authority on each call. Native credentials remain at that connector.

The worker sends `X-Harniqo-Run-Tokens: 1` to receive optional, Run-scoped `tokens` in an `inspect` response. The observed Run stored in the SQLite journal retains these counters across worker stops and connector restarts. Older clients receive their original response shape. Workers can read replies from an older connector using the same request payload. [Hermes metering source](../../../packages/adapters/hermes/README.md)

`connector.lookupStart(assignment, requestSha256, signal)` sends `lookup_start` directly, without opening an execution grant. Its exact payload is `{requestSha256}`, the lowercase SHA-256 of `JSON.stringify([nativeSessionId, text, attemptId])` used by the original start. The exact response is `{nativeRunId: string | null}`. The connector authenticates the controller and matches the assignment against its durable journal; it does not authorize execution, admit an assignment, contact the native runtime or renew a grant. A missing receipt returns null, including an uncertain start, and cannot justify retrying the instruction or releasing its workspace. An existing receipt is available after grant expiry or connector restart. A changed persisted digest or assignment is rejected; a strict HTTP 409 `{error:"identity_mismatch"}` remains a typed `identity_mismatch` at the client.

Requests use direct mutually authenticated TLS connections with normal hostname and CA validation. Per-operation deadlines, cancellation and message byte limits apply to the whole response. Redirects and non-JSON results fail. The transport performs no automatic retry. The execution coordinator retains uncertain submission state and decides whether any follow-up is safe.

The loopback test exercises an actual mTLS server and the public transport interface. It verifies the operation round trip, exact identity, certificate rejection, absent client authentication, cancellation, response bounds and unsafe secret-file permissions. It uses controlled operation results. Production acceptance additionally requires the actual isolated connector, its current authorization and independent writer/model evidence.

```sh
node --test apps/control-plane/workbench-connector/index.test.ts
```
