# Durable delivery — implementation and current limits

## Implemented transport integration

`FileMessageStore` is an append-only, newline-delimited JSON journal for one mesh-node process. It calls `FileHandle.sync()` before a state-changing operation resolves.

The optional store is passed to `new MeshPeer({ ..., messageStore })`:

- **Outbound:** `sendDurable(to, payload, { id, maxAttempts, backoffMs })` writes the outbox record before opening a connection. It marks the record delivered only after receiving a valid positive acknowledgement carrying the same message ID. A failed initial send is persisted as an attempt before the error is returned.
- **Retry:** `retryPendingOutbox({ limit, maxAttempts, backoffMs, now })` makes one attempt for each due pending record. The default is five total failed attempts and a one-second exponential-backoff base, capped at one hour. The caller owns scheduling and repeated invocation; there is no background worker.
- **Inbound:** the peer persists the inbox record before calling `emitMessage`. It marks the inbox completed only after the handler resolves. A handler failure leaves the record pending and returns a negative acknowledgement.
- **Duplicate suppression:** a repeated message ID with identical content is not passed to a handler again after its inbox state is completed. Reusing an ID with different content is rejected.
- **Restart recovery:** after opening the same journal and installing `emitMessage`, call `recoverPendingInbox({ limit })` to replay pending inbox work.
- **Routing:** when a `MeshRouter` uses a peer configured with a message store, forwarding uses `sendDurable` and preserves the route ID across hops.

The retry and recovery methods are explicit APIs. There is no background worker or automatic startup scheduler.

## Journal state and recovery

The journal persists two state machines:

- **Outbox:** `pending` after enqueue; each failed attempt persists its count, last error, timestamp, and next eligible retry time; `dead-letter` after the configured attempt ceiling; `delivered` after a successful remote completion acknowledgement. An operator can inspect `listDeadLetterOutbox()` and explicitly requeue an item with `redriveDeadLetterOutbox(id)`, which resets its attempt history.
- **Inbox:** `pending` after durable acceptance; `completed` after the application handler resolves.

A message ID is unique within each journal state machine. On startup, complete records are replayed. An incomplete final line is treated as a torn append and truncated; the truncation is synced before the store becomes available. A corrupt complete record fails startup closed rather than silently discarding history. Existing journals are checked against configured storage and record limits during recovery.

`store.getStats()` returns a point-in-time, read-only view of journal bytes, configured byte ceilings, remaining journal capacity, utilization, outbox/inbox state counts, and the write-failed flag. Read it before and after compaction or before scheduling more work to make storage pressure observable. It does not reserve capacity: concurrent appends can consume the reported headroom, so the append operation remains the authoritative quota check. `maxRecordBytes` and `maxJournalBytes` reject oversized writes without dropping existing messages; callers must handle the error and apply an explicit operational response.\n\n`await store.compact()` serializes behind queued writes and atomically replaces append history with one synced snapshot. By default it preserves all entries and payloads. An operator may explicitly call `await store.compact({ pruneCompletedBefore: epochMs })` to prune only delivered/completed entries whose persisted terminal timestamp is strictly older than the supplied Unix-millisecond cutoff. Pruning replaces payload and inbox-result data with a SHA-256 fingerprint tombstone and minimal routing metadata. Duplicate IDs with identical content remain suppressed; reusing an ID with different content is rejected, including after restart. Pending and dead-letter entries are never pruned. Legacy terminal entries without a persisted timestamp are retained. The temporary snapshot is written in the same directory, synced, renamed over the journal, and followed by a directory sync. The active journal handle is reopened before compaction resolves. If replacement succeeds but a later durability step fails, the store becomes write-failed and must be closed and reopened for recovery. A crash may leave an unused `.compact-*.tmp` file; it is not treated as journal data.

## Delivery semantics

This provides **at-least-once processing attempts**, not exactly-once execution.

If the receiver completes an application side effect but crashes before persisting inbox completion, recovery may invoke the handler again. Application handlers must therefore be idempotent using the stable message ID, or atomically commit their side effect and inbox completion in an application database transaction. The file journal cannot create a transaction spanning an unrelated application database.

If the receiver completes work but the acknowledgement is lost, the sender may retain a pending outbox record. Retrying the same stable ID lets the receiver suppress a duplicate after its inbox state is completed.

## Deliberate constraints and remaining work

- The journal file, compaction temporary files, and adjacent `<journal>.lock` file are created or reset to POSIX mode `0600` (owner read/write only). The containing directory remains the operator's responsibility; it must not be writable by untrusted users.
- The store creates an adjacent `<journal>.lock` file with exclusive-create semantics and keeps it for the lifetime of the open store. A second process opening the same path fails rather than sharing the journal. The lock is released on normal close and on startup failure.
- Child-process crash tests verify that both an fsynced append and a completed compacted snapshot survive abrupt process exit, and that the stale lock blocks reopening until manually cleared. A hard process crash can leave a stale lock file. Recovery is deliberately manual: verify that the recorded process is no longer running, then remove the lock file before reopening. Never remove a lock file while its owner may still be active. This is local-filesystem single-writer protection, not a distributed lock or a guarantee for arbitrary network filesystems.
- Retry attempts, exponential backoff, and a dead-letter state are persisted. There is still no automatic retry worker, expiry policy, alerting, or operator UI; callers must schedule `retryPendingOutbox()` and explicitly redrive dead-letter items after investigating the cause.
- Compaction rewrites historical transitions into a single current-state snapshot. Optional age-based pruning is explicit and operator-triggered; it removes terminal payload and inbox-result content but retains SHA-256 fingerprints as tombstones. This preserves ID deduplication and conflicting-content rejection, but tombstones themselves continue to consume storage and are intentionally not automatically expired. Pending and dead-letter entries are never pruned, and legacy terminal records without timestamps are retained. If the snapshot itself exceeds `maxRecordBytes` or `maxJournalBytes`, compaction rejects without replacing the original journal. There is no retention policy or multi-generation rotation.
- No encryption at rest. POSIX mode `0600` protects file access from other local users but does not protect against the owning account, privileged processes, backups, or compromised hosts.
- Unit coverage simulates an append I/O failure and verifies that the store refuses further writes until reopen. This is not a full disk-full or power-loss test matrix.
- The transport nonce replay cache remains in memory and resets on restart; durable inbox IDs provide a separate duplicate check but do not replace a durable cryptographic replay database.
- No multi-host replication, consensus, or cross-system transactional guarantee.
- Route metadata remains hop-by-hop and is not an end-to-end signed application protocol.

Before production consideration, add crash-injection and filesystem-failure tests, snapshot size/retention policy, stale-lock recovery policy and crash testing, expiry/alerting for dead-letter items, and independent security review.
