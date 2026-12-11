import test from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileMessageStore } from "../src/message-store.mjs";

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "aidcnet-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, filePath: path.join(directory, "messages.journal") };
}

test("reports journal capacity and durable state counts without mutating the store", async (t) => {
  const { filePath } = await fixture(t);
  const store = await new FileMessageStore({ filePath, maxJournalBytes: 4096, maxRecordBytes: 2048 }).open();
  await store.enqueue({ id: "pending-out", destination: "peer-b", payload: { value: 1 } });
  await store.enqueue({ id: "delivered-out", destination: "peer-b", payload: { value: 2 } });
  await store.markOutboxDelivered("delivered-out", { ok: true });
  await store.acceptInbox({ id: "pending-in", source: "peer-a", destination: "peer-b", payload: { value: 3 } });
  await store.acceptInbox({ id: "completed-in", source: "peer-a", destination: "peer-b", payload: { value: 4 } });
  await store.markInboxCompleted("completed-in", { handled: true });

  const stats = store.getStats();
  assert.equal(stats.journalBytes, (await stat(filePath)).size);
  assert.equal(stats.maxJournalBytes, 4096);
  assert.equal(stats.remainingJournalBytes, 4096 - stats.journalBytes);
  assert.equal(stats.utilization, stats.journalBytes / 4096);
  assert.deepEqual(stats.outbox, { total: 2, pending: 1, delivered: 1, pruned: 0, deadLetter: 0 });
  assert.deepEqual(stats.inbox, { total: 2, pending: 1, completed: 1, pruned: 0 });
  assert.equal(stats.writeFailed, false);

  await store.compact();
  const compactedStats = store.getStats();
  assert.equal(compactedStats.journalBytes, (await stat(filePath)).size);
  assert.equal(compactedStats.outbox.total, 2);
  assert.equal(compactedStats.inbox.total, 2);
  await store.close();
});

test("persists outbox and inbox state across close and reopen", async (t) => {
  const { filePath } = await fixture(t);
  let store = await new FileMessageStore({ filePath }).open();
  await store.enqueue({ id: "out-1", destination: "peer-b", payload: { value: 7 } });
  await store.acceptInbox({ id: "in-1", source: "peer-a", destination: "peer-b", payload: { value: 9 } });
  await store.markInboxCompleted("in-1", { stored: true });
  await store.close();

  store = await new FileMessageStore({ filePath }).open();
  assert.equal(store.listPendingOutbox().length, 1);
  assert.equal(store.listPendingOutbox()[0].message.payload.value, 7);
  assert.equal(store.listPendingInbox().length, 0);
  await store.markOutboxDelivered("out-1", { acknowledged: true });
  await store.close();

  store = await new FileMessageStore({ filePath }).open();
  assert.equal(store.listPendingOutbox().length, 0);
  await store.close();
});

test("deduplicates repeated inbox IDs and rejects conflicting content", async (t) => {
  const { filePath } = await fixture(t);
  const store = await new FileMessageStore({ filePath }).open();
  const message = { id: "same-id", source: "a", destination: "b", payload: { n: 1 } };
  assert.equal((await store.acceptInbox(message)).accepted, true);
  const duplicate = await store.acceptInbox(message);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, "pending");
  await assert.rejects(
    store.acceptInbox({ ...message, payload: { n: 2 } }),
    /different content/,
  );
  await store.close();
});

test("truncates a torn final journal record and preserves prior committed state", async (t) => {
  const { filePath } = await fixture(t);
  let store = await new FileMessageStore({ filePath }).open();
  await store.enqueue({ id: "durable-before-crash", destination: "b", payload: { ok: true } });
  await store.close();
  await writeFile(filePath, (await readFile(filePath, "utf8")) + '{"type":"outbox-put","message":');
  store = await new FileMessageStore({ filePath }).open();
  assert.equal(store.listPendingOutbox().length, 1);
  assert.equal(store.listPendingOutbox()[0].message.id, "durable-before-crash");
  await store.close();
});

test("fails closed on a corrupt complete journal record", async (t) => {
  const { filePath } = await fixture(t);
  await writeFile(filePath, '{"type":"unknown"}\n');
  await assert.rejects(new FileMessageStore({ filePath }).open(), /Unknown or malformed/);
});

test("requires an open store and validates message shape", async (t) => {
  const { filePath } = await fixture(t);
  const store = new FileMessageStore({ filePath });
  assert.throws(() => store.listPendingOutbox(), /not open/);
  await store.open();
  await assert.rejects(store.enqueue({ id: "", destination: "b", payload: {} }), /requires id/);
  await store.close();
});


test("contains a failed append and requires reopen before further writes", async (t) => {
  const { filePath } = await fixture(t);
  const store = await new FileMessageStore({ filePath }).open();
  const realHandle = store.handle;
  store.handle = {
    writeFile: async () => { throw new Error("simulated ENOSPC"); },
    sync: () => realHandle.sync(),
    close: () => realHandle.close(),
  };

  await assert.rejects(
    store.enqueue({ id: "failed-write", destination: "b", payload: { ok: true } }),
    /simulated ENOSPC/,
  );
  await assert.rejects(
    store.enqueue({ id: "must-not-append", destination: "b", payload: { ok: true } }),
    /write-failed; close and reopen/,
  );
  await store.close();

  const recovered = await new FileMessageStore({ filePath }).open();
  assert.equal(recovered.listPendingOutbox().length, 0);
  await recovered.close();
});

test("enforces per-record and total journal byte limits", async (t) => {
  const { filePath } = await fixture(t);
  const store = await new FileMessageStore({
    filePath,
    maxJournalBytes: 160,
    maxRecordBytes: 160,
  }).open();

  await assert.rejects(
    store.enqueue({ id: "oversized-record", destination: "peer-b", payload: { value: "x".repeat(100) } }),
    /maxRecordBytes/,
  );
  await store.enqueue({ id: "first", destination: "b", payload: { ok: true } });
  await assert.rejects(
    store.enqueue({ id: "second", destination: "b", payload: { ok: true } }),
    /maxJournalBytes/,
  );
  assert.equal(store.listPendingOutbox().length, 1);
  await store.close();
});

test("rejects a journal that already exceeds the configured size limit", async (t) => {
  const { filePath } = await fixture(t);
  const store = await new FileMessageStore({ filePath }).open();
  await store.enqueue({ id: "existing", destination: "b", payload: { ok: true } });
  await store.close();

  await assert.rejects(
    new FileMessageStore({ filePath, maxJournalBytes: 1, maxRecordBytes: 1 }).open(),
    /exceeds maxJournalBytes/,
  );
});


test("compacts journal history into a durable snapshot without losing message state", async (t) => {
  const { filePath } = await fixture(t);
  let store = await new FileMessageStore({ filePath }).open();
  await store.enqueue({ id: "out-pending", destination: "peer-b", payload: { value: 1 } });
  await store.enqueue({ id: "out-delivered", destination: "peer-b", payload: { value: 2 } });
  await store.markOutboxDelivered("out-delivered", { ack: true });
  await store.acceptInbox({ id: "in-pending", source: "peer-a", destination: "peer-b", payload: { value: 3 } });
  await store.acceptInbox({ id: "in-completed", source: "peer-a", destination: "peer-b", payload: { value: 4 } });
  await store.markInboxCompleted("in-completed", { handled: true });

  const result = await store.compact();
  const compacted = await readFile(filePath, "utf8");
  assert.equal(result.outboxEntries, 2);
  assert.equal(result.inboxEntries, 2);
  assert.equal(compacted.trim().split("\n").length, 1);
  assert.equal(compacted.trim().startsWith('{"type":"snapshot"'), true);

  await store.enqueue({ id: "after-compact", destination: "peer-c", payload: { value: 5 } });
  await store.close();

  store = await new FileMessageStore({ filePath }).open();
  assert.deepEqual(store.listPendingOutbox().map((item) => item.message.id).sort(), ["after-compact", "out-pending"]);
  assert.deepEqual(store.listPendingInbox().map((item) => item.message.id), ["in-pending"]);
  const duplicate = await store.acceptInbox({
    id: "in-completed", source: "peer-a", destination: "peer-b", payload: { value: 4 },
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, "completed");
  await assert.rejects(
    store.acceptInbox({ id: "in-completed", source: "peer-a", destination: "peer-b", payload: { value: 99 } }),
    /different content/,
  );
  await store.close();
});

test("does not replace the journal when the compacted snapshot exceeds record limits", async (t) => {
  const { filePath } = await fixture(t);
  const store = await new FileMessageStore({
    filePath,
    maxJournalBytes: 4096,
    maxRecordBytes: 300,
  }).open();
  await store.enqueue({ id: "one", destination: "peer-b", payload: { value: "x".repeat(40) } });
  await store.enqueue({ id: "two", destination: "peer-b", payload: { value: "y".repeat(40) } });
  const before = await readFile(filePath, "utf8");

  await assert.rejects(store.compact(), /snapshot exceeds maxRecordBytes/);
  assert.equal(await readFile(filePath, "utf8"), before);
  await store.enqueue({ id: "three", destination: "peer-b", payload: { ok: true } });
  await store.close();
});


test("persists bounded retry attempts, dead-letters, and supports explicit redrive", async (t) => {
  const { filePath } = await fixture(t);
  let store = await new FileMessageStore({ filePath }).open();
  await store.enqueue({ id: "will-dead-letter", destination: "peer-b", payload: { value: 1 } });

  const first = await store.recordOutboxFailure("will-dead-letter", {
    error: "connection refused",
    attemptedAt: 10_000,
    backoffMs: 500,
    maxAttempts: 2,
  });
  assert.equal(first.status, "pending");
  assert.equal(first.attempts, 1);
  assert.equal(first.nextAttemptAt, 10_500);
  assert.equal(store.listPendingOutbox().length, 1);

  const second = await store.recordOutboxFailure("will-dead-letter", {
    error: "still offline",
    attemptedAt: 10_500,
    backoffMs: 1,
    maxAttempts: 99,
  });
  assert.equal(second.status, "dead-letter");
  assert.equal(second.maxAttempts, 2);
  assert.equal(second.backoffMs, 500);
  assert.equal(second.attempts, 2);
  assert.equal(second.nextAttemptAt, null);
  assert.equal(store.listPendingOutbox().length, 0);
  assert.equal(store.listDeadLetterOutbox().length, 1);

  await store.compact();
  await store.close();
  store = await new FileMessageStore({ filePath }).open();
  assert.equal(store.listDeadLetterOutbox()[0].lastError, "still offline");
  assert.equal(store.listDeadLetterOutbox()[0].maxAttempts, 2);
  assert.equal(store.listDeadLetterOutbox()[0].backoffMs, 500);
  await assert.rejects(
    store.recordOutboxFailure("will-dead-letter", { error: "not allowed" }),
    /Only pending outbox messages/,
  );

  const redriven = await store.redriveDeadLetterOutbox("will-dead-letter");
  assert.equal(redriven.status, "pending");
  assert.equal(redriven.attempts, 0);
  assert.equal(redriven.lastError, null);
  assert.equal(redriven.nextAttemptAt, null);
  assert.equal(store.listDeadLetterOutbox().length, 0);
  await store.close();
});


test("creates and maintains a private journal file mode", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX file mode bits are not enforced on Windows");
  const { filePath } = await fixture(t);
  const store = await new FileMessageStore({ filePath }).open();
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  await store.enqueue({ id: "private", destination: "peer-b", payload: { secret: "not-public" } });
  await store.compact();
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  await store.close();
});


test("recovers committed messages after an abrupt child-process exit", async (t) => {
  const { filePath } = await fixture(t);
  const moduleUrl = new URL("../src/message-store.mjs", import.meta.url).href;
  const script = [
    `import { FileMessageStore } from ${JSON.stringify(moduleUrl)};`,
    `const store = await new FileMessageStore({ filePath: process.argv[1] }).open();`,
    `await store.enqueue({ id: "survives-process-exit", destination: "peer-b", payload: { durable: true } });`,
    "process.exit(0);",
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, filePath], {
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  const staleLock = JSON.parse(await readFile(`${filePath}.lock`, "utf8"));
  assert.equal(Number.isInteger(staleLock.pid), true);

  await assert.rejects(
    new FileMessageStore({ filePath }).open(),
    /already locked/,
  );

  // The child has exited, so manual stale-lock removal is now safe.
  await unlink(`${filePath}.lock`);
  const recovered = await new FileMessageStore({ filePath }).open();
  assert.deepEqual(
    recovered.listPendingOutbox().map((item) => item.message.id),
    ["survives-process-exit"],
  );
  await recovered.close();
});


test("recovers a compacted snapshot after abrupt process termination", async (t) => {
  const { filePath } = await fixture(t);
  const moduleUrl = new URL("../src/message-store.mjs", import.meta.url).href;
  const script = [
    `import { FileMessageStore } from ${JSON.stringify(moduleUrl)};`,
    `const store = await new FileMessageStore({ filePath: process.argv[1] }).open();`,
    `await store.enqueue({ id: "snapshot-pending-out", destination: "peer-b", payload: { value: 1 } });`,
    `await store.enqueue({ id: "snapshot-delivered-out", destination: "peer-b", payload: { value: 2 } });`,
    `await store.markOutboxDelivered("snapshot-delivered-out", { ok: true });`,
    `await store.acceptInbox({ id: "snapshot-pending-in", source: "peer-a", destination: "peer-b", payload: { value: 3 } });`,
    `await store.acceptInbox({ id: "snapshot-completed-in", source: "peer-a", destination: "peer-b", payload: { value: 4 } });`,
    `await store.markInboxCompleted("snapshot-completed-in", { handled: true });`,
    "await store.compact();",
    "process.exit(0);",
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, filePath], {
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);

  await unlink(`${filePath}.lock`);
  const recovered = await new FileMessageStore({ filePath }).open();
  assert.deepEqual(
    recovered.listPendingOutbox().map((item) => item.message.id),
    ["snapshot-pending-out"],
  );
  assert.deepEqual(
    recovered.listPendingInbox().map((item) => item.message.id),
    ["snapshot-pending-in"],
  );
  const duplicate = await recovered.acceptInbox({
    id: "snapshot-completed-in",
    source: "peer-a",
    destination: "peer-b",
    payload: { value: 4 },
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, "completed");
  await recovered.close();
});


test("fails closed on duplicate journal IDs and invalid state transitions", async (t) => {
  const { filePath } = await fixture(t);
  const records = [
    { type: "outbox-put", message: { id: "dup", destination: "peer-b", payload: { value: 1 } } },
    { type: "outbox-put", message: { id: "dup", destination: "peer-b", payload: { value: 2 } } },
  ];
  await writeFile(filePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  await assert.rejects(new FileMessageStore({ filePath }).open(), /invalid or duplicate outbox message/);
});

test("rejects delivery transitions from dead-letter state in the journal", async (t) => {
  const { filePath } = await fixture(t);
  const records = [
    { type: "outbox-put", message: { id: "dead", destination: "peer-b", payload: { value: 1 } } },
    { type: "outbox-attempt", id: "dead", attempts: 1, attemptedAt: 10, error: "offline", maxAttempts: 1, backoffMs: 1000, nextAttemptAt: null, status: "dead-letter" },
    { type: "outbox-delivered", id: "dead", receipt: { ok: true } },
  ];
  await writeFile(filePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  await assert.rejects(new FileMessageStore({ filePath }).open(), /non-pending outbox message/);
});

test("fails closed on duplicate inbox acceptance records", async (t) => {
  const { filePath } = await fixture(t);
  const message = { id: "dup-in", source: "peer-a", destination: "peer-b", payload: { value: 1 } };
  const records = [
    { type: "inbox-accept", message },
    { type: "inbox-accept", message: { ...message, payload: { value: 2 } } },
  ];
  await writeFile(filePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  await assert.rejects(new FileMessageStore({ filePath }).open(), /invalid or duplicate inbox message/);
});


test("prunes old terminal payloads into durable tombstones without weakening deduplication", async (t) => {
  const { filePath } = await fixture(t);
  let store = await new FileMessageStore({ filePath }).open();

  await store.enqueue({ id: "delivered-old", destination: "peer-b", payload: { value: 1 } });
  await store.markOutboxDelivered("delivered-old", { acknowledged: true }, { deliveredAt: 10 });
  await store.enqueue({ id: "pending-out", destination: "peer-b", payload: { value: 2 } });
  await store.enqueue({ id: "dead-out", destination: "peer-b", payload: { value: 3 } });
  await store.recordOutboxFailure("dead-out", { error: "offline", attemptedAt: 10, maxAttempts: 1 });

  const completedMessage = { id: "completed-old", source: "peer-a", destination: "peer-b", payload: { value: 4 } };
  await store.acceptInbox(completedMessage);
  await store.markInboxCompleted("completed-old", { handled: true }, { completedAt: 10 });
  await store.acceptInbox({ id: "pending-in", source: "peer-a", destination: "peer-b", payload: { value: 5 } });

  const result = await store.compact({ pruneCompletedBefore: 20 });
  assert.equal(result.prunedOutbox, 1);
  assert.equal(result.prunedInbox, 1);
  assert.equal(store.listPendingOutbox().length, 1);
  assert.equal(store.listDeadLetterOutbox().length, 1);
  assert.equal(store.listPendingInbox().length, 1);
  assert.equal(store.outbox.get("delivered-old").pruned, true);
  assert.equal("payload" in store.outbox.get("delivered-old").message, false);
  assert.equal(store.inbox.get("completed-old").pruned, true);
  assert.equal("payload" in store.inbox.get("completed-old").message, false);
  await store.close();

  store = await new FileMessageStore({ filePath }).open();
  const duplicateOutbox = await store.enqueue({ id: "delivered-old", destination: "peer-b", payload: { value: 1 } });
  assert.equal(duplicateOutbox.status, "delivered");
  assert.equal(duplicateOutbox.pruned, true);
  assert.deepEqual(duplicateOutbox.receipt, { acknowledged: true });
  await assert.rejects(
    store.enqueue({ id: "delivered-old", destination: "peer-b", payload: { value: 99 } }),
    /different content/,
  );

  const duplicateInbox = await store.acceptInbox(completedMessage);
  assert.equal(duplicateInbox.accepted, false);
  assert.equal(duplicateInbox.duplicate, true);
  assert.equal(duplicateInbox.status, "completed");
  await assert.rejects(
    store.acceptInbox({ ...completedMessage, payload: { value: 99 } }),
    /different content/,
  );
  assert.equal(store.listPendingOutbox().some((item) => item.message.id === "pending-out"), true);
  assert.equal(store.listDeadLetterOutbox().some((item) => item.message.id === "dead-out"), true);
  await store.close();
});

test("does not prune legacy terminal records without persisted completion timestamps", async (t) => {
  const { filePath } = await fixture(t);
  const records = [
    { type: "inbox-accept", message: { id: "legacy-in", source: "peer-a", destination: "peer-b", payload: { value: 1 } } },
    { type: "inbox-complete", id: "legacy-in", result: null },
    { type: "outbox-put", message: { id: "legacy-out", destination: "peer-b", payload: { value: 2 } } },
    { type: "outbox-delivered", id: "legacy-out", receipt: { ok: true } },
  ];
  await writeFile(filePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  const store = await new FileMessageStore({ filePath }).open();
  const result = await store.compact({ pruneCompletedBefore: Date.now() + 1 });
  assert.equal(result.prunedInbox, 0);
  assert.equal(result.prunedOutbox, 0);
  assert.equal(store.inbox.get("legacy-in").pruned, undefined);
  assert.equal(store.outbox.get("legacy-out").pruned, undefined);
  await store.close();
});
