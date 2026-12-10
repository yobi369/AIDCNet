# Durable delivery journal — design and current scope

## First implementation slice

`FileMessageStore` is an append-only, newline-delimited JSON journal for the mesh-node package. It uses Node's filesystem APIs and calls `fsync` (`FileHandle.sync`) before resolving each state-changing operation.

The journal currently persists two independent state machines:

- **Outbox:** `pending` after `enqueue`; `delivered` after `markOutboxDelivered`.
- **Inbox:** `pending` after `acceptInbox`; `completed` after `markInboxCompleted`.

A message ID is unique within each journal state machine. Repeating an inbox ID with identical content is reported as a duplicate; reusing it with different content is rejected. On startup, complete records are replayed. An incomplete final line is treated as a torn append and truncated. A corrupt complete record fails startup closed rather than silently discarding history.

## Deliberate constraints

- One process must own a journal path. This first implementation does not provide inter-process locking, distributed coordination, compaction, encryption at rest, or multi-host replication.
- The journal is a local durability primitive, not a transport integration. `MeshPeer.send` and `MeshRouter.send` do not yet automatically enqueue, retry, or recover messages.
- The outbox/inbox methods are state primitives; a worker, retry scheduler, expiry policy, and bounded queue policy are not implemented yet.
- A pending inbox record can be replayed after restart, but a crash after an application side effect and before `markInboxCompleted` can repeat that side effect. Consumers must make side effects idempotent or commit their own effect and inbox completion in one database transaction. This file journal cannot provide that cross-system transaction.
- A successful outbox completion must be written only after the sender has received a valid completion acknowledgement. A lost acknowledgement can leave a message pending even if the receiver already performed the work.

## Delivery semantics target

The intended next layer is **at-least-once attempts with stable message IDs and idempotent consumer processing**, not exactly-once execution. Retry policy must be bounded by attempt count, expiry/dead-letter handling, and backoff. An acknowledgement is only as durable as the receiver's persistence and application transaction boundary.

Before production consideration, this design needs crash-injection tests, filesystem and disk-full behavior tests, journal compaction and size limits, secure file permissions, multi-process ownership enforcement, and independent review.
