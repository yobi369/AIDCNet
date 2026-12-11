import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

function validId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 128;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function messageFingerprint(message) {
  return createHash("sha256").update(canonicalJson(message)).digest("hex");
}

function isFingerprint(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/**
 * Single-process append-only journal for experimental durable delivery.
 *
 * Every state transition is appended and fsynced before its promise resolves.
 * An exclusive adjacent lock file prevents concurrent local writers. This is
 * not a distributed lock; stale locks after a hard crash require manual review.
 */
export class FileMessageStore {
  constructor({ filePath, maxJournalBytes = 64 * 1024 * 1024, maxRecordBytes = 1024 * 1024 } = {}) {
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw new TypeError("filePath must be a non-empty path");
    }
    if (!Number.isSafeInteger(maxJournalBytes) || maxJournalBytes < 1) throw new RangeError("maxJournalBytes must be a positive safe integer");
    if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1 || maxRecordBytes > maxJournalBytes) throw new RangeError("maxRecordBytes must be a positive safe integer no larger than maxJournalBytes");
    this.filePath = path.resolve(filePath);
    this.lockPath = `${this.filePath}.lock`;
    this.lockToken = randomUUID();
    this.lockHandle = null;
    this.lockReady = false;
    this.maxJournalBytes = maxJournalBytes;
    this.maxRecordBytes = maxRecordBytes;
    this.journalBytes = 0;
    this.writeFailed = false;
    this.handle = null;
    this.outbox = new Map();
    this.inbox = new Map();
    this.writeChain = Promise.resolve();
  }

  async open() {
    if (this.handle) return this;
    await mkdir(path.dirname(this.filePath), { recursive: true });

    try {
      this.lockHandle = await open(this.lockPath, "wx", 0o600);
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw new Error(`Message journal is already locked: ${this.lockPath}`, { cause: error });
      }
      throw error;
    }

    try {
      await this.lockHandle.writeFile(JSON.stringify({
        pid: process.pid,
        token: this.lockToken,
        acquiredAt: new Date().toISOString(),
      }) + "\n");
      await this.lockHandle.sync();
      this.lockReady = true;
      this.handle = await open(this.filePath, "a+", 0o600);
      await this.handle.chmod(0o600);
      const data = await this.handle.readFile({ encoding: "utf8" });
      const lastNewline = data.lastIndexOf("\n");
      const complete = lastNewline === -1 ? "" : data.slice(0, lastNewline + 1);
      this.journalBytes = Buffer.byteLength(complete, "utf8");
      if (this.journalBytes > this.maxJournalBytes) throw new RangeError("Existing message journal exceeds maxJournalBytes");
      if (complete.length !== data.length) {
        await this.handle.truncate(this.journalBytes);
        await this.handle.sync();
      }
      this.writeFailed = false;
      this.outbox.clear();
      this.inbox.clear();
      for (const line of complete.split("\n")) {
        if (!line) continue;
        if (Buffer.byteLength(line, "utf8") > this.maxRecordBytes) throw new RangeError("Existing message journal record exceeds maxRecordBytes");
        let event;
        try { event = JSON.parse(line); } catch {
          throw new Error("Message journal contains a corrupt complete record; refusing unsafe recovery");
        }
        this.#apply(event);
      }
      return this;
    } catch (error) {
      if (this.handle) {
        await this.handle.close();
        this.handle = null;
      }
      await this.#releaseLock();
      throw error;
    }
  }

  async close() {
    await this.writeChain;
    if (!this.handle) return;
    const handle = this.handle;
    this.handle = null;
    try {
      await handle.close();
    } finally {
      await this.#releaseLock();
    }
  }

  async #releaseLock() {
    if (!this.lockHandle) return;
    const handle = this.lockHandle;
    this.lockHandle = null;
    await handle.close();
    if (!this.lockReady) {
      try { await unlink(this.lockPath); } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      return;
    }
    this.lockReady = false;
    try {
      const lock = JSON.parse(await readFile(this.lockPath, "utf8"));
      if (lock.token === this.lockToken) await unlink(this.lockPath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }


  async compact({ pruneCompletedBefore = null } = {}) {
    this.#assertWritable();
    if (pruneCompletedBefore !== null && (!Number.isSafeInteger(pruneCompletedBefore) || pruneCompletedBefore < 0)) {
      throw new RangeError("pruneCompletedBefore must be a non-negative safe integer or null");
    }
    const operation = this.writeChain.then(async () => {
      this.#assertWritable();
      const prune = (item, kind) => {
        const timestamp = kind === "outbox" ? item.deliveredAt : item.completedAt;
        const terminal = kind === "outbox" ? item.status === "delivered" : item.status === "completed";
        if (pruneCompletedBefore === null || !terminal || !Number.isSafeInteger(timestamp) || timestamp >= pruneCompletedBefore || item.pruned) return cloneJson(item);
        const message = item.message;
        const fingerprint = item.fingerprint ?? messageFingerprint(message);
        const metadata = kind === "outbox"
          ? { id: message.id, destination: message.destination }
          : { id: message.id, source: message.source, destination: message.destination };
        return { ...cloneJson(item), message: metadata, fingerprint, pruned: true, ...(kind === "inbox" ? { result: null } : {}) };
      };
      const nextOutbox = new Map([...this.outbox].map(([id, item]) => [id, prune(item, "outbox")]));
      const nextInbox = new Map([...this.inbox].map(([id, item]) => [id, prune(item, "inbox")]));
      const prunedOutbox = [...nextOutbox.values()].filter((item, index) => item.pruned && ![...this.outbox.values()][index]?.pruned).length;
      const prunedInbox = [...nextInbox.values()].filter((item, index) => item.pruned && ![...this.inbox.values()][index]?.pruned).length;
      const snapshot = {
        type: "snapshot",
        outbox: [...nextOutbox.values()].map(cloneJson),
        inbox: [...nextInbox.values()].map(cloneJson),
      };
      const line = JSON.stringify(snapshot) + "\n";
      const bytes = Buffer.byteLength(line, "utf8");
      if (bytes > this.maxRecordBytes) throw new RangeError("Compacted journal snapshot exceeds maxRecordBytes");
      if (bytes > this.maxJournalBytes) throw new RangeError("Compacted journal snapshot exceeds maxJournalBytes");

      const tempPath = `${this.filePath}.compact-${randomUUID()}.tmp`;
      let tempHandle;
      let replaced = false;
      const oldHandle = this.handle;
      try {
        tempHandle = await open(tempPath, "wx", 0o600);
        await tempHandle.writeFile(line);
        await tempHandle.sync();
        await tempHandle.close();
        tempHandle = null;
        this.handle = null;
        await oldHandle.close();
        await rename(tempPath, this.filePath);
        replaced = true;
        this.handle = await open(this.filePath, "a+", 0o600);
        await this.handle.chmod(0o600);
        this.journalBytes = bytes;
        this.outbox = nextOutbox;
        this.inbox = nextInbox;
        const directoryHandle = await open(path.dirname(this.filePath), "r");
        try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
        return { journalBytes: bytes, outboxEntries: this.outbox.size, inboxEntries: this.inbox.size, prunedOutbox, prunedInbox };
      } catch (error) {
        if (replaced) this.writeFailed = true;
        if (tempHandle) await tempHandle.close().catch(() => {});
        await unlink(tempPath).catch(() => {});
        if (!this.handle) {
          try {
            this.handle = await open(this.filePath, "a+", 0o600);
            await this.handle.chmod(0o600);
            this.journalBytes = (await this.handle.stat()).size;
          } catch {
            this.writeFailed = true;
          }
        }
        if (!this.handle) this.writeFailed = true;
        throw error;
      }
    });
    this.writeChain = operation.catch(() => {});
    return operation;
  }

  async enqueue(message) {
    this.#assertOpen();
    if (!message || !validId(message.id) || typeof message.destination !== "string" || !message.destination ||
        !message.payload || typeof message.payload !== "object" || Array.isArray(message.payload)) {
      throw new TypeError("message requires id, destination, and an object payload");
    }
    const record = { id: message.id, destination: message.destination, payload: cloneJson(message.payload) };
    const existing = this.outbox.get(record.id);
    if (existing) {
      if ((existing.fingerprint ?? messageFingerprint(existing.message)) !== messageFingerprint(record)) {
        throw new Error("Outbox message ID already exists with different content");
      }
      return cloneJson(existing);
    }
    await this.#append({ type: "outbox-put", message: record });
    return cloneJson(this.outbox.get(record.id));
  }

  async recordOutboxFailure(id, { error, attemptedAt = Date.now(), backoffMs = 1000, maxAttempts = 5 } = {}) {
    this.#assertOpen();
    if (!validId(id)) throw new TypeError("id must be a non-empty string");
    if (typeof error !== "string" || error.length === 0) throw new TypeError("error must be a non-empty string");
    if (!Number.isSafeInteger(attemptedAt) || attemptedAt < 0) throw new RangeError("attemptedAt must be a non-negative safe integer");
    if (!Number.isSafeInteger(backoffMs) || backoffMs < 0 || backoffMs > 3_600_000) throw new RangeError("backoffMs must be an integer between 0 and 3600000");
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) throw new RangeError("maxAttempts must be an integer between 1 and 100");
    const current = this.outbox.get(id);
    if (!current) throw new Error("Unknown outbox message");
    if (current.status !== "pending") throw new Error("Only pending outbox messages can record a failed attempt");
    const effectiveMaxAttempts = current.maxAttempts ?? maxAttempts;
    const effectiveBackoffMs = current.backoffMs ?? backoffMs;
    const attempts = (current.attempts ?? 0) + 1;
    const status = attempts >= effectiveMaxAttempts ? "dead-letter" : "pending";
    const delay = Math.min(effectiveBackoffMs * (2 ** Math.min(attempts - 1, 20)), 3_600_000);
    const nextAttemptAt = status === "pending" ? attemptedAt + delay : null;
    if (nextAttemptAt !== null && !Number.isSafeInteger(nextAttemptAt)) throw new RangeError("next retry timestamp exceeds the safe integer range");
    await this.#append({
      type: "outbox-attempt",
      id,
      attempts,
      attemptedAt,
      error: error.slice(0, 1024),
      maxAttempts: effectiveMaxAttempts,
      backoffMs: effectiveBackoffMs,
      nextAttemptAt,
      status,
    });
    return cloneJson(this.outbox.get(id));
  }

  listDeadLetterOutbox() {
    this.#assertOpen();
    return [...this.outbox.values()].filter((item) => item.status === "dead-letter").map(cloneJson);
  }

  async redriveDeadLetterOutbox(id) {
    this.#assertOpen();
    if (!validId(id)) throw new TypeError("id must be a non-empty string");
    const current = this.outbox.get(id);
    if (!current || current.status !== "dead-letter") throw new Error("Unknown dead-letter outbox message");
    await this.#append({ type: "outbox-redrive", id });
    return cloneJson(this.outbox.get(id));
  }

  async markOutboxDelivered(id, receipt = null, { deliveredAt = Date.now() } = {}) {
    this.#assertOpen();
    if (!validId(id)) throw new TypeError("id must be a non-empty string");
    if (!Number.isSafeInteger(deliveredAt) || deliveredAt < 0) throw new RangeError("deliveredAt must be a non-negative safe integer");
    const current = this.outbox.get(id);
    if (!current) throw new Error("Unknown outbox message");
    if (current.status === "delivered") return cloneJson(current);
    await this.#append({ type: "outbox-delivered", id, receipt: receipt === null ? null : cloneJson(receipt), deliveredAt });
    return cloneJson(this.outbox.get(id));
  }

  listPendingOutbox() {
    this.#assertOpen();
    return [...this.outbox.values()].filter((item) => item.status === "pending").map(cloneJson);
  }

  async acceptInbox(message) {
    this.#assertOpen();
    if (!message || !validId(message.id) || typeof message.source !== "string" || !message.source ||
        typeof message.destination !== "string" || !message.destination ||
        !message.payload || typeof message.payload !== "object" || Array.isArray(message.payload)) {
      throw new TypeError("inbox message requires id, source, destination, and an object payload");
    }
    const record = {
      id: message.id,
      source: message.source,
      destination: message.destination,
      payload: cloneJson(message.payload),
    };
    const existing = this.inbox.get(record.id);
    if (existing) {
      if ((existing.fingerprint ?? messageFingerprint(existing.message)) !== messageFingerprint(record)) {
        throw new Error("Inbox message ID already exists with different content");
      }
      return { accepted: false, duplicate: true, status: existing.status, message: cloneJson(existing.message) };
    }
    await this.#append({ type: "inbox-accept", message: record });
    return { accepted: true, duplicate: false, status: "pending", message: cloneJson(record) };
  }

  async markInboxCompleted(id, result = null, { completedAt = Date.now() } = {}) {
    this.#assertOpen();
    if (!validId(id)) throw new TypeError("id must be a non-empty string");
    if (!Number.isSafeInteger(completedAt) || completedAt < 0) throw new RangeError("completedAt must be a non-negative safe integer");
    const current = this.inbox.get(id);
    if (!current) throw new Error("Unknown inbox message");
    if (current.status === "completed") return cloneJson(current);
    await this.#append({ type: "inbox-complete", id, result: result === null ? null : cloneJson(result), completedAt });
    return cloneJson(this.inbox.get(id));
  }

  listPendingInbox() {
    this.#assertOpen();
    return [...this.inbox.values()].filter((item) => item.status === "pending").map(cloneJson);
  }

  getStats() {
    this.#assertOpen();
    const count = (items, status) => [...items.values()].filter((item) => item.status === status).length;
    const usedBytes = this.journalBytes;
    return {
      journalBytes: usedBytes,
      maxJournalBytes: this.maxJournalBytes,
      remainingJournalBytes: Math.max(0, this.maxJournalBytes - usedBytes),
      utilization: usedBytes / this.maxJournalBytes,
      maxRecordBytes: this.maxRecordBytes,
      outbox: {
        total: this.outbox.size,
        pending: count(this.outbox, "pending"),
        delivered: count(this.outbox, "delivered"),
        pruned: [...this.outbox.values()].filter((item) => item.pruned).length,
        deadLetter: count(this.outbox, "dead-letter"),
      },
      inbox: {
        total: this.inbox.size,
        pending: count(this.inbox, "pending"),
        completed: count(this.inbox, "completed"),
        pruned: [...this.inbox.values()].filter((item) => item.pruned).length,
      },
      writeFailed: this.writeFailed,
    };
  }

  #assertOpen() {
    if (!this.handle) throw new Error("Message store is not open");
  }

  #assertWritable() {
    this.#assertOpen();
    if (this.writeFailed) throw new Error("Message store is write-failed; close and reopen it to recover the journal");
  }

  async #append(event) {
    const operation = this.writeChain.then(async () => {
      this.#assertWritable();
      const line = JSON.stringify(event) + "\n";
      const bytes = Buffer.byteLength(line, "utf8");
      if (bytes > this.maxRecordBytes) throw new RangeError("Message journal record exceeds maxRecordBytes");
      if (this.journalBytes + bytes > this.maxJournalBytes) throw new RangeError("Message journal exceeds maxJournalBytes");
      try {
        await this.handle.writeFile(line);
        await this.handle.sync();
      } catch (error) {
        // A failed write or sync may leave a partial or non-durable tail.
        // Refuse further appends until startup recovery inspects the journal.
        this.writeFailed = true;
        throw error;
      }
      this.journalBytes += bytes;
      this.#apply(event);
    });
    this.writeChain = operation.catch(() => {});
    return operation;
  }

  #apply(event) {
    if (!event || typeof event !== "object") throw new Error("Invalid message journal event");
    if (event.type === "snapshot" && Array.isArray(event.outbox) && Array.isArray(event.inbox)) {
      const outbox = new Map();
      const inbox = new Map();
      for (const item of event.outbox) {
        if (!item?.message?.id || !validId(item.message.id) || !["pending", "delivered", "dead-letter"].includes(item.status) ||
            (item.pruned !== undefined && item.pruned !== true) ||
            (item.deliveredAt !== undefined && (!Number.isSafeInteger(item.deliveredAt) || item.deliveredAt < 0)) ||
            (item.pruned ? (!isFingerprint(item.fingerprint) || item.status !== "delivered" ||
              typeof item.message.destination !== "string" || !item.message.destination ||
              !Number.isSafeInteger(item.deliveredAt) || "payload" in item.message) :
              (!item.message.payload || typeof item.message.payload !== "object" || Array.isArray(item.message.payload)))) {
          throw new Error("Invalid outbox entry in message journal snapshot");
        }
        if (outbox.has(item.message.id)) throw new Error("Duplicate outbox ID in message journal snapshot");
        outbox.set(item.message.id, item);
      }
      for (const item of event.inbox) {
        if (!item?.message?.id || !validId(item.message.id) || !["pending", "completed"].includes(item.status) ||
            (item.pruned !== undefined && item.pruned !== true) ||
            (item.completedAt !== undefined && (!Number.isSafeInteger(item.completedAt) || item.completedAt < 0)) ||
            (item.pruned ? (!isFingerprint(item.fingerprint) || item.status !== "completed" ||
              typeof item.message.source !== "string" || !item.message.source ||
              typeof item.message.destination !== "string" || !item.message.destination ||
              !Number.isSafeInteger(item.completedAt) || "payload" in item.message) :
              (!item.message.payload || typeof item.message.payload !== "object" || Array.isArray(item.message.payload)))) {
          throw new Error("Invalid inbox entry in message journal snapshot");
        }
        if (inbox.has(item.message.id)) throw new Error("Duplicate inbox ID in message journal snapshot");
        inbox.set(item.message.id, item);
      }
      this.outbox = outbox;
      this.inbox = inbox;
      return;
    }
    if (!event || typeof event !== "object") throw new Error("Invalid message journal event");
    if (event.type === "outbox-put" && event.message?.id) {
      const message = event.message;
      if (!validId(message.id) || typeof message.destination !== "string" || !message.destination ||
          !message.payload || typeof message.payload !== "object" || Array.isArray(message.payload) ||
          this.outbox.has(message.id)) {
        throw new Error("Journal contains an invalid or duplicate outbox message");
      }
      this.outbox.set(message.id, { message, status: "pending", receipt: null, attempts: 0, lastAttemptAt: null, lastError: null, nextAttemptAt: null });
      return;
    }
    if (event.type === "outbox-attempt" && event.id) {
      const item = this.outbox.get(event.id);
      if (!item || item.status !== "pending" || !Number.isInteger(event.attempts) || event.attempts !== (item.attempts ?? 0) + 1 ||
          !Number.isSafeInteger(event.attemptedAt) || typeof event.error !== "string" ||
          !Number.isInteger(event.maxAttempts) || event.maxAttempts < 1 || event.maxAttempts > 100 ||
          event.attempts > event.maxAttempts ||
          !Number.isSafeInteger(event.backoffMs) || event.backoffMs < 0 || event.backoffMs > 3_600_000 ||
          !["pending", "dead-letter"].includes(event.status) ||
          event.status !== (event.attempts >= event.maxAttempts ? "dead-letter" : "pending") ||
          (event.status === "pending" && !Number.isSafeInteger(event.nextAttemptAt)) ||
          (event.status === "dead-letter" && event.nextAttemptAt !== null)) {
        throw new Error("Journal contains an invalid outbox attempt transition");
      }
      item.attempts = event.attempts;
      item.lastAttemptAt = event.attemptedAt;
      item.lastError = event.error;
      item.maxAttempts = event.maxAttempts;
      item.backoffMs = event.backoffMs;
      item.nextAttemptAt = event.nextAttemptAt ?? null;
      item.status = event.status;
      return;
    }
    if (event.type === "outbox-redrive" && event.id) {
      const item = this.outbox.get(event.id);
      if (!item || item.status !== "dead-letter") throw new Error("Journal redrives an unknown or non-dead-letter message");
      item.status = "pending";
      item.attempts = 0;
      item.lastAttemptAt = null;
      item.lastError = null;
      item.nextAttemptAt = null;
      return;
    }
    if (event.type === "outbox-delivered" && event.id) {
      const item = this.outbox.get(event.id);
      if (!item || item.status !== "pending") {
        throw new Error("Journal delivers an unknown or non-pending outbox message");
      }
      if (event.deliveredAt !== undefined && (!Number.isSafeInteger(event.deliveredAt) || event.deliveredAt < 0)) throw new Error("Journal contains an invalid delivery timestamp");
      item.status = "delivered";
      item.deliveredAt = event.deliveredAt;
      item.receipt = event.receipt ?? null;
      item.nextAttemptAt = null;
      return;
    }
    if (event.type === "inbox-accept" && event.message?.id) {
      const message = event.message;
      if (!validId(message.id) || typeof message.source !== "string" || !message.source ||
          typeof message.destination !== "string" || !message.destination ||
          !message.payload || typeof message.payload !== "object" || Array.isArray(message.payload) ||
          this.inbox.has(message.id)) {
        throw new Error("Journal contains an invalid or duplicate inbox message");
      }
      this.inbox.set(message.id, { message, status: "pending", result: null });
      return;
    }
    if (event.type === "inbox-complete" && event.id) {
      const item = this.inbox.get(event.id);
      if (!item || item.status !== "pending") {
        throw new Error("Journal completes an unknown or non-pending inbox message");
      }
      if (event.completedAt !== undefined && (!Number.isSafeInteger(event.completedAt) || event.completedAt < 0)) throw new Error("Journal contains an invalid completion timestamp");
      item.status = "completed";
      item.completedAt = event.completedAt;
      item.result = event.result ?? null;
      return;
    }
    throw new Error("Unknown or malformed message journal event");
  }
}
