import net from "node:net";
import tls from "node:tls";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const PROTOCOL_VERSION = 1;
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_CLOCK_SKEW_MS = 30_000;
const DEFAULT_SOCKET_TIMEOUT_MS = 5_000;
const MAX_REPLAY_ENTRIES = 10_000;

function stableEnvelope(envelope) {
  return JSON.stringify({ version: envelope.version, id: envelope.id, from: envelope.from, to: envelope.to, timestamp: envelope.timestamp, nonce: envelope.nonce, payload: envelope.payload });
}
function sign(secret, envelope) { return createHmac("sha256", secret).update(stableEnvelope(envelope)).digest("hex"); }
function safeEqualHex(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || !/^[a-f0-9]{64}$/i.test(left) || !/^[a-f0-9]{64}$/i.test(right)) return false;
  const a = Buffer.from(left, "hex"); const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length > MAX_FRAME_BYTES) throw new Error("Frame exceeds maximum allowed size");
  const header = Buffer.alloc(4); header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}
function sendFrame(socket, value) { socket.write(encodeFrame(value)); }
function isPlainObject(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }

/**
 * Experimental authenticated TCP peer. In TLS mode, the certificate DNS name
 * is checked against the destination peer ID and the client certificate CN is
 * bound to the envelope sender ID. This is an interim identity profile, not a
 * substitute for a reviewed SAN-based identity and certificate lifecycle.
 */
export class MeshPeer {
  constructor({ id, host = "127.0.0.1", maxClockSkewMs = MAX_CLOCK_SKEW_MS, socketTimeoutMs = DEFAULT_SOCKET_TIMEOUT_MS, maxConnections = 128, tlsOptions = null, allowInsecure = false, messageStore = null } = {}) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(id)) throw new TypeError("Peer id must be 1-64 safe identifier characters");
    if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 4096) throw new RangeError("maxConnections must be an integer between 1 and 4096");
    if (!Number.isInteger(socketTimeoutMs) || socketTimeoutMs < 1 || socketTimeoutMs > 300_000) throw new RangeError("socketTimeoutMs must be an integer between 1 and 300000");
    this.id = id; this.host = host; this.maxClockSkewMs = maxClockSkewMs; this.socketTimeoutMs = socketTimeoutMs; this.maxConnections = maxConnections;
    this.peers = new Map(); this.replays = new Map(); this.activeSockets = new Set(); this.server = null; this.address = null; this.emitMessage = null; this.tlsOptions = tlsOptions; this.allowInsecure = allowInsecure;
    if (messageStore !== null && (!messageStore || typeof messageStore.enqueue !== "function" || typeof messageStore.markOutboxDelivered !== "function" || typeof messageStore.listPendingOutbox !== "function" || typeof messageStore.recordOutboxFailure !== "function" || typeof messageStore.listDeadLetterOutbox !== "function" || typeof messageStore.redriveDeadLetterOutbox !== "function" || typeof messageStore.acceptInbox !== "function" || typeof messageStore.markInboxCompleted !== "function" || typeof messageStore.listPendingInbox !== "function")) throw new TypeError("messageStore must implement the FileMessageStore interface");
    this.messageStore = messageStore; this.inflightInbox = new Map();
  }

  registerPeer(id, { host = "127.0.0.1", port, secret, tlsOptions: peerTlsOptions = null } = {}) {
    if (id === this.id) throw new TypeError("A peer cannot register itself");
    if (typeof id !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(id)) throw new TypeError("Invalid peer id");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError("Peer port must be between 1 and 65535");
    if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) throw new TypeError("Peer secret must contain at least 32 UTF-8 bytes");
    this.peers.set(id, { id, host, port, secret, tlsOptions: peerTlsOptions });
  }

  async listen({ port = 0, host = this.host } = {}) {
    if (!this.tlsOptions && !this.allowInsecure) throw new Error("TLS is required unless allowInsecure is explicitly enabled");
    if (this.server) throw new Error("Peer is already listening");
    const server = this.tlsOptions
      ? tls.createServer({ ...this.tlsOptions, requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.2" }, (socket) => {
        if (!socket.authorized) return socket.destroy();
        const peerCertificate = socket.getPeerCertificate();
        const certificatePeerId = peerCertificate?.subject?.CN;
        if (typeof certificatePeerId !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(certificatePeerId)) return socket.destroy();
        this.#handleSocket(socket, certificatePeerId);
      })
      : net.createServer((socket) => this.#handleSocket(socket));
    // Enforce a server-level cap during connection acceptance, including TLS handshakes.
    server.maxConnections = this.maxConnections;
    this.server = server;
    await new Promise((resolve, reject) => {
      const onError = (error) => { server.off("listening", onListening); reject(error); };
      const onListening = () => { server.off("error", onError); resolve(); };
      server.once("error", onError); server.once("listening", onListening); server.listen({ port, host });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unable to determine listening address");
    this.address = { host, port: address.port }; return this.address;
  }

  async close() {
    if (!this.server) return;
    const server = this.server; this.server = null; this.address = null;
    // Do not let idle/partial clients hold shutdown open indefinitely.
    for (const socket of this.activeSockets) socket.destroy();
    this.activeSockets.clear();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }

  async send(to, payload, { id = randomUUID() } = {}) {
    const target = this.peers.get(to); if (!target) throw new Error("Unknown destination peer");
    if (!isPlainObject(payload)) throw new TypeError("Payload must be a JSON object");
    if (typeof id !== "string" || id.length < 1 || id.length > 128) throw new TypeError("Message id must be a non-empty string of at most 128 characters");
    if (!this.tlsOptions && !this.allowInsecure) throw new Error("TLS is required unless allowInsecure is explicitly enabled");
    const unsigned = { version: PROTOCOL_VERSION, id, from: this.id, to, timestamp: Date.now(), nonce: randomBytes(16).toString("hex"), payload };
    const envelope = { ...unsigned, signature: sign(target.secret, unsigned) }; const frame = encodeFrame(envelope);
    return await new Promise((resolve, reject) => {
      const connectionOptions = { host: target.host, port: target.port };
      const socket = this.tlsOptions
        ? tls.connect({ ...this.tlsOptions, ...(target.tlsOptions ?? {}), ...connectionOptions, servername: target.id, rejectUnauthorized: true, minVersion: "TLSv1.2" })
        : net.createConnection(connectionOptions);
      let buffer = Buffer.alloc(0); let settled = false;
      const finish = (error, result) => { if (settled) return; settled = true; socket.destroy(); if (error) reject(error); else resolve(result); };
      socket.setTimeout(this.socketTimeoutMs, () => finish(new Error("Peer connection timed out")));
      socket.once("error", (error) => finish(error));
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]); if (buffer.length < 4) return;
        const length = buffer.readUInt32BE(0); if (length > MAX_FRAME_BYTES) return finish(new Error("Peer response frame too large"));
        if (buffer.length < length + 4) return;
        try { const response = JSON.parse(buffer.subarray(4, length + 4).toString("utf8"));
          if (response?.ok !== true || response.id !== envelope.id) return finish(new Error(response?.error || "Peer rejected message"));
          finish(null, response);
        } catch { finish(new Error("Invalid peer response")); }
      });
      socket.once(this.tlsOptions ? "secureConnect" : "connect", () => socket.write(frame));
    });
  }

  /**
   * Persist before sending. A successful return means the remote handler
   * completed and the local delivered transition was fsynced.
   */
  async sendDurable(to, payload, { id = randomUUID(), maxAttempts = 5, backoffMs = 1000 } = {}) {
    if (!this.messageStore) throw new Error("A messageStore is required for durable sending");
    if (!this.peers.has(to)) throw new Error("Unknown destination peer");
    if (!isPlainObject(payload)) throw new TypeError("Payload must be a JSON object");
    if (typeof id !== "string" || id.length < 1 || id.length > 128) throw new TypeError("Message id must be a non-empty string of at most 128 characters");
    if (!this.tlsOptions && !this.allowInsecure) throw new Error("TLS is required unless allowInsecure is explicitly enabled");
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) throw new RangeError("maxAttempts must be an integer between 1 and 100");
    if (!Number.isSafeInteger(backoffMs) || backoffMs < 0 || backoffMs > 3_600_000) throw new RangeError("backoffMs must be an integer between 0 and 3600000");
    const queued = await this.messageStore.enqueue({ id, destination: to, payload });
    if (queued.status === "delivered") return queued.receipt;
    if (queued.status === "dead-letter") throw new Error("Outbox message is dead-lettered; explicitly redrive it before sending");
    if (queued.nextAttemptAt && queued.nextAttemptAt > Date.now()) throw new Error("Outbox message is waiting for its retry backoff window");
    let receipt;
    try {
      receipt = await this.send(to, payload, { id });
    } catch (error) {
      try {
        await this.messageStore.recordOutboxFailure(id, {
          error: error instanceof Error ? error.message : String(error),
          maxAttempts: queued.maxAttempts ?? maxAttempts,
          backoffMs: queued.backoffMs ?? backoffMs,
        });
      } catch (storeError) {
        throw new AggregateError([error, storeError], "Send failed and its retry state could not be persisted");
      }
      throw error;
    }
    await this.messageStore.markOutboxDelivered(id, receipt);
    return receipt;
  }

  /**
   * Retry one attempt for each pending outbox item. Scheduling, backoff,
   * expiry, and dead-letter policy remain the caller's responsibility.
   */
  async retryPendingOutbox({ limit = 100, maxAttempts = 5, backoffMs = 1000, now = Date.now() } = {}) {
    if (!this.messageStore) throw new Error("A messageStore is required for durable sending");
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new RangeError("limit must be an integer between 1 and 10000");
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) throw new RangeError("maxAttempts must be an integer between 1 and 100");
    if (!Number.isSafeInteger(backoffMs) || backoffMs < 0 || backoffMs > 3_600_000) throw new RangeError("backoffMs must be an integer between 0 and 3600000");
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("now must be a non-negative safe integer");
    const results = [];
    const dueItems = this.messageStore.listPendingOutbox()
      .filter((item) => !item.nextAttemptAt || item.nextAttemptAt <= now)
      .slice(0, limit);
    for (const item of dueItems) {
      let receipt;
      try {
        receipt = await this.send(item.message.destination, item.message.payload, { id: item.message.id });
      } catch (error) {
        const updated = await this.messageStore.recordOutboxFailure(item.message.id, {
          error: error instanceof Error ? error.message : String(error),
          attemptedAt: now,
          maxAttempts: item.maxAttempts ?? maxAttempts,
          backoffMs: item.backoffMs ?? backoffMs,
        });
        results.push({
          id: item.message.id,
          status: updated.status,
          attempts: updated.attempts,
          nextAttemptAt: updated.nextAttemptAt,
        });
        continue;
      }
      await this.messageStore.markOutboxDelivered(item.message.id, receipt);
      results.push({ id: item.message.id, status: "delivered" });
    }
    return results;
  }
  /**
   * Re-run pending inbox handlers after the application has installed
   * emitMessage. Failed handlers remain pending for a later recovery attempt.
   */
  async recoverPendingInbox({ limit = 100 } = {}) {
    if (!this.messageStore) throw new Error("A messageStore is required for durable inbox recovery");
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new RangeError("limit must be an integer between 1 and 10000");
    const results = [];
    for (const item of this.messageStore.listPendingInbox().slice(0, limit)) {
      try {
        await this.#dispatchMessage({
          id: item.message.id,
          from: item.message.source,
          to: item.message.destination,
          payload: item.message.payload,
        });
        results.push({ id: item.message.id, status: "completed" });
      } catch (error) {
        results.push({ id: item.message.id, status: "pending", error: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  }

  async #dispatchMessage(message) {
    if (!this.messageStore) {
      if (typeof this.emitMessage === "function") await this.emitMessage(message);
      return;
    }
    const active = this.inflightInbox.get(message.id);
    if (active) return active;
    const operation = (async () => {
      const accepted = await this.messageStore.acceptInbox({
        id: message.id,
        source: message.from,
        destination: message.to,
        payload: message.payload,
      });
      if (accepted.status === "completed") return;
      if (typeof this.emitMessage !== "function") throw new Error("No message handler configured for durable inbox delivery");
      await this.emitMessage(message);
      await this.messageStore.markInboxCompleted(message.id);
    })();
    this.inflightInbox.set(message.id, operation);
    try {
      return await operation;
    } finally {
      if (this.inflightInbox.get(message.id) === operation) this.inflightInbox.delete(message.id);
    }
  }

  #acceptEnvelope(envelope, certificatePeerId = null) {
    if (!isPlainObject(envelope) || envelope.version !== PROTOCOL_VERSION || typeof envelope.id !== "string" || typeof envelope.from !== "string" || envelope.to !== this.id || typeof envelope.timestamp !== "number" || typeof envelope.nonce !== "string" || !/^[a-f0-9]{32}$/.test(envelope.nonce) || !isPlainObject(envelope.payload)) throw new Error("Malformed or unsupported envelope");
    const peer = this.peers.get(envelope.from); if (!peer) throw new Error("Unauthorised sender");
    if (certificatePeerId !== null && certificatePeerId !== envelope.from) throw new Error("TLS certificate identity does not match envelope sender");
    if (Math.abs(Date.now() - envelope.timestamp) > this.maxClockSkewMs) throw new Error("Message timestamp outside allowed window");
    if (!safeEqualHex(envelope.signature, sign(peer.secret, envelope))) throw new Error("Message authentication failed");
    const now = Date.now();
    for (const [peerId, entries] of this.replays) {
      for (const [nonce, seenAt] of entries) if (now - seenAt > this.maxClockSkewMs) entries.delete(nonce);
      if (entries.size === 0) this.replays.delete(peerId);
    }
    const seen = this.replays.get(envelope.from) ?? new Map();
    if (seen.has(envelope.nonce)) throw new Error("Replay detected");
    if (seen.size >= MAX_REPLAY_ENTRIES) throw new Error("Replay cache capacity reached");
    seen.set(envelope.nonce, now); this.replays.set(envelope.from, seen);
    return { id: envelope.id, from: envelope.from, to: envelope.to, payload: envelope.payload };
  }

  #handleSocket(socket, certificatePeerId = null) {
    if (this.activeSockets.size >= this.maxConnections) return socket.destroy();
    this.activeSockets.add(socket);
    socket.once("close", () => this.activeSockets.delete(socket));
    socket.setTimeout(this.socketTimeoutMs, () => socket.destroy()); let buffer = Buffer.alloc(0); let handled = false;
    socket.on("data", async (chunk) => {
      if (handled) return socket.destroy(); buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_FRAME_BYTES + 4) return this.#replyError(socket, "Frame too large");
      if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0); if (length === 0 || length > MAX_FRAME_BYTES) return this.#replyError(socket, "Invalid frame length");
      if (buffer.length < length + 4) return; if (buffer.length !== length + 4) return this.#replyError(socket, "Unexpected trailing data");
      handled = true;
      try { const envelope = JSON.parse(buffer.subarray(4).toString("utf8")); const message = this.#acceptEnvelope(envelope, certificatePeerId);
        await this.#dispatchMessage(message);
        if (!socket.destroyed) sendFrame(socket, { ok: true, id: message.id, receivedAt: Date.now() });
      } catch (error) { this.#replyError(socket, error instanceof Error ? error.message : "Invalid message"); }
    });
    socket.on("error", () => {});
  }

  #replyError(socket, message) { if (!socket.destroyed) { try { sendFrame(socket, { ok: false, error: message }); } catch {} socket.end(); } }
}
