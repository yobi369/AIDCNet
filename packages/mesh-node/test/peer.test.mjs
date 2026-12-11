import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { MeshPeer } from "../src/peer.mjs";
import { FileMessageStore } from "../src/message-store.mjs";

const sharedSecret = "local-development-secret-at-least-32-bytes";
function makeTlsMaterial() {
  const dir = mkdtempSync(join(tmpdir(), "aidcnet-mtls-"));
  const run = (args) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca-key.pem", "-out", "ca.pem", "-days", "2", "-subj", "/CN=AIDCNet Test CA"]);
  const peers = {};
  for (const id of ["alice", "bob"]) {
    run(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", id + "-key.pem", "-out", id + ".csr", "-subj", "/CN=" + id]);
    writeFileSync(join(dir, id + ".ext"), ["subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:" + id, "extendedKeyUsage=serverAuth,clientAuth", "keyUsage=digitalSignature,keyEncipherment", ""].join(String.fromCharCode(10)));
    run(["x509", "-req", "-in", id + ".csr", "-CA", "ca.pem", "-CAkey", "ca-key.pem", "-CAcreateserial", "-out", id + "-cert.pem", "-days", "2", "-extfile", id + ".ext"]);
    peers[id] = { cert: readFileSync(join(dir, id + "-cert.pem")), key: readFileSync(join(dir, id + "-key.pem")) };
  }
  const ca = readFileSync(join(dir, "ca.pem"));
  return { dir, ca, peers, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function securePair(material) {
  const alice = new MeshPeer({ id: "alice", tlsOptions: { ...material.peers.alice, ca: material.ca } });
  const bob = new MeshPeer({ id: "bob", tlsOptions: { ...material.peers.bob, ca: material.ca } });
  const aliceAddress = await alice.listen(); const bobAddress = await bob.listen();
  alice.registerPeer("bob", { ...bobAddress, secret: sharedSecret });
  bob.registerPeer("alice", { ...aliceAddress, secret: sharedSecret });
  return { alice, bob, async close() { await Promise.all([alice.close(), bob.close()]); } };
}

test("mutual TLS encrypts transport and peers still authenticate envelopes", async (t) => {
  const material = makeTlsMaterial(); t.after(() => material.cleanup());
  const peers = await securePair(material); t.after(() => peers.close());
  const received = new Promise((resolve) => { peers.bob.emitMessage = resolve; });
  const ack = await peers.alice.send("bob", { kind: "confidential-test", sequence: 1 });
  assert.equal(ack.ok, true);
  assert.deepEqual(await received.then((message) => message.payload), { kind: "confidential-test", sequence: 1 });
});

test("mutual TLS listener rejects clients without a trusted certificate", async (t) => {
  const material = makeTlsMaterial(); t.after(() => material.cleanup());
  const peers = await securePair(material); t.after(() => peers.close());
  await assert.rejects(new Promise((resolve, reject) => {
    const socket = tls.connect({ host: peers.bob.address.host, port: peers.bob.address.port, ca: material.ca, rejectUnauthorized: true, minVersion: "TLSv1.2" });
    let received = false;
    socket.setTimeout(1500, () => { socket.destroy(); reject(new Error("No application response from TLS peer")); });
    socket.once("secureConnect", () => { const header = Buffer.alloc(4); header.writeUInt32BE(0, 0); socket.write(header); });
    socket.on("data", () => { received = true; resolve(); });
    socket.once("close", () => { if (!received) reject(new Error("TLS peer closed unauthenticated client connection")); });
    socket.once("error", reject);
  }), /closed unauthenticated|TLS|certificate|socket|alert|application response/i);
});

async function pair() {
  const alice = new MeshPeer({ id: "alice", allowInsecure: true }); const bob = new MeshPeer({ id: "bob", allowInsecure: true });
  const aliceAddress = await alice.listen(); const bobAddress = await bob.listen();
  alice.registerPeer("bob", { ...bobAddress, secret: sharedSecret });
  bob.registerPeer("alice", { ...aliceAddress, secret: sharedSecret });
  return { alice, bob, async close() { await Promise.all([alice.close(), bob.close()]); } };
}
function signedEnvelope(from, to, secret, payload) {
  const envelope = { version: 1, id: randomUUID(), from, to, timestamp: Date.now(), nonce: randomBytes(16).toString("hex"), payload };
  const canonical = JSON.stringify({ version: envelope.version, id: envelope.id, from: envelope.from, to: envelope.to, timestamp: envelope.timestamp, nonce: envelope.nonce, payload: envelope.payload });
  envelope.signature = createHmac("sha256", secret).update(canonical).digest("hex");
  return envelope;
}
function sendRaw(address, value) {
  const body = Buffer.from(JSON.stringify(value)); const header = Buffer.alloc(4); header.writeUInt32BE(body.length, 0);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(address); let buffer = Buffer.alloc(0);
    socket.once("error", reject);
    socket.once("connect", () => socket.write(Buffer.concat([header, body])));
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]); if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0); if (buffer.length < length + 4) return;
      try { resolve(JSON.parse(buffer.subarray(4, length + 4).toString("utf8"))); } catch (error) { reject(error); }
      socket.destroy();
    });
  });
}

test("two TCP peers deliver an authenticated JSON message", async (t) => {
  const peers = await pair(); t.after(() => peers.close());
  const received = new Promise((resolve) => { peers.bob.emitMessage = resolve; });
  const ack = await peers.alice.send("bob", { kind: "ping", sequence: 7 });
  assert.equal(ack.ok, true);
  assert.deepEqual(await received.then((message) => message.payload), { kind: "ping", sequence: 7 });
});

test("rejects a sender that has not been allowlisted", async (t) => {
  const peers = await pair(); t.after(() => peers.close());
  const intruder = new MeshPeer({ id: "intruder", allowInsecure: true }); const address = await intruder.listen();
  intruder.registerPeer("bob", { ...peers.bob.address, secret: sharedSecret });
  try { await assert.rejects(intruder.send("bob", { kind: "unexpected" }), /Unauthorised sender/); }
  finally { await intruder.close(); }
});

test("rejects a payload modified after signing", async (t) => {
  const peers = await pair(); t.after(() => peers.close());
  const envelope = signedEnvelope("alice", "bob", sharedSecret, { kind: "safe" });
  envelope.payload.kind = "tampered";
  const response = await sendRaw(peers.bob.address, envelope);
  assert.equal(response.ok, false); assert.match(response.error, /authentication failed/i);
});

test("rejects a repeated nonce as a replay", async (t) => {
  const peers = await pair(); t.after(() => peers.close());
  const envelope = signedEnvelope("alice", "bob", sharedSecret, { kind: "once" });
  const first = await sendRaw(peers.bob.address, envelope);
  const second = await sendRaw(peers.bob.address, envelope);
  assert.equal(first.ok, true); assert.equal(second.ok, false); assert.match(second.error, /replay/i);
});

test("rejects malformed zero-length frames", async (t) => {
  const peers = await pair(); t.after(() => peers.close());
  const response = await new Promise((resolve, reject) => {
    const socket = net.createConnection(peers.bob.address); let buffer = Buffer.alloc(0);
    socket.once("error", reject); socket.once("connect", () => { const header = Buffer.alloc(4); socket.write(header); });
    socket.on("data", (chunk) => { buffer = Buffer.concat([buffer, chunk]); if (buffer.length < 4) return; const length = buffer.readUInt32BE(0); if (buffer.length >= length + 4) { resolve(JSON.parse(buffer.subarray(4, length + 4).toString("utf8"))); socket.destroy(); } });
  });
  assert.equal(response.ok, false); assert.match(response.error, /frame length/i);
});

test("refuses unencrypted transport unless explicitly opted in", async () => {
  const peer = new MeshPeer({ id: "secure-by-default" });
  await assert.rejects(peer.listen(), /TLS is required/);
  peer.registerPeer("bob", { host: "127.0.0.1", port: 1234, secret: sharedSecret });
  await assert.rejects(peer.send("bob", { kind: "ping" }), /TLS is required/);
});

test("rejects weak secrets and invalid peer IDs", () => {
  const peer = new MeshPeer({ id: "test-peer" });
  assert.throws(() => peer.registerPeer("bob", { host: "127.0.0.1", port: 1234, secret: "short" }), /at least 32/);
  assert.throws(() => new MeshPeer({ id: "not a safe id" }), /safe identifier/);
});

test("rejects non-object payloads before opening a connection", async () => {
  const peer = new MeshPeer({ id: "alice" });
  peer.registerPeer("bob", { host: "127.0.0.1", port: 1234, secret: sharedSecret });
  await assert.rejects(peer.send("bob", "not-an-object"), /JSON object/);
});


test("rejects stale signed envelopes before message delivery", async (t) => {
  const peers = await pair(); t.after(() => peers.close());
  let delivered = false;
  peers.bob.emitMessage = () => { delivered = true; };
  const envelope = signedEnvelope("alice", "bob", sharedSecret, { kind: "stale" });
  envelope.timestamp -= 60_000;
  const response = await sendRaw(peers.bob.address, envelope);
  assert.equal(response.ok, false);
  assert.match(response.error, /timestamp outside allowed window/i);
  assert.equal(delivered, false);
});

test("rejects frames larger than the configured maximum", async (t) => {
  const peers = await pair(); t.after(() => peers.close());
  const envelope = signedEnvelope("alice", "bob", sharedSecret, { kind: "oversize", data: "x".repeat(70 * 1024) });
  const response = await sendRaw(peers.bob.address, envelope);
  assert.equal(response.ok, false);
  assert.match(response.error, /frame too large|invalid frame length/i);
});


test("rejects a trusted TLS certificate whose peer identity disagrees with envelope sender", async (t) => {
  const material = makeTlsMaterial(); t.after(() => material.cleanup());
  const peers = await securePair(material); t.after(() => peers.close());
  const imposter = new MeshPeer({ id: "imposter", tlsOptions: { ...material.peers.alice, ca: material.ca } });
  peers.bob.registerPeer("imposter", { host: "127.0.0.1", port: 1, secret: sharedSecret });
  imposter.registerPeer("bob", { ...peers.bob.address, secret: sharedSecret });
  try {
    await assert.rejects(imposter.send("bob", { kind: "identity-spoof" }), /certificate identity does not match envelope sender/i);
  } finally {
    await imposter.close();
  }
});


test("enforces a bounded number of active peer connections", async (t) => {
  const peer = new MeshPeer({ id: "connection-limited", allowInsecure: true, maxConnections: 1 });
  const address = await peer.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => peer.close());
  const first = net.createConnection(address);
  await new Promise((resolve, reject) => { first.once("connect", resolve); first.once("error", reject); });
  await new Promise((resolve) => setTimeout(resolve, 25));
  const second = net.createConnection(address);
  const secondClosed = await Promise.race([
    new Promise((resolve) => second.once("close", () => resolve(true))),
    new Promise((resolve) => setTimeout(() => resolve(false), 500)),
  ]);
  first.destroy();
  second.destroy();
  assert.equal(secondClosed, true, "the server should close connections above its configured cap");
});

test("validates resource-budget constructor options", () => {
  assert.throws(() => new MeshPeer({ id: "bad-limit", maxConnections: 0 }), /maxConnections/);
  assert.throws(() => new MeshPeer({ id: "bad-timeout", socketTimeoutMs: 0 }), /socketTimeoutMs/);
});


test("waits for asynchronous message handlers before acknowledging delivery", async (t) => {
  const peers = await pair(); t.after(() => peers.close());
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let handled = false;
  peers.bob.emitMessage = async () => {
    await gate;
    handled = true;
  };

  let settled = false;
  const sending = peers.alice.send("bob", { kind: "async-handler" }).finally(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false, "sender must not receive an ack while handler work is pending");
  release();
  const ack = await sending;
  assert.equal(ack.ok, true);
  assert.equal(handled, true);
});

test("returns a negative acknowledgement when an asynchronous handler fails", async (t) => {
  const peers = await pair(); t.after(() => peers.close());
  peers.bob.emitMessage = async () => {
    throw new Error("downstream unavailable");
  };
  await assert.rejects(peers.alice.send("bob", { kind: "handler-failure" }), /downstream unavailable/);
});


test("durable send persists before transport and receiver deduplicates completed inbox IDs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aidcnet-durable-peer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const aliceStore = await new FileMessageStore({ filePath: join(dir, "alice.journal") }).open();
  const bobStore = await new FileMessageStore({ filePath: join(dir, "bob.journal") }).open();
  t.after(async () => { await Promise.all([aliceStore.close(), bobStore.close()]); });

  const alice = new MeshPeer({ id: "alice", allowInsecure: true, messageStore: aliceStore });
  const bob = new MeshPeer({ id: "bob", allowInsecure: true, messageStore: bobStore });
  const aliceAddress = await alice.listen();
  const bobAddress = await bob.listen();
  alice.registerPeer("bob", { ...bobAddress, secret: sharedSecret });
  bob.registerPeer("alice", { ...aliceAddress, secret: sharedSecret });
  t.after(() => Promise.all([alice.close(), bob.close()]));

  let handled = 0;
  bob.emitMessage = async () => { handled += 1; };
  const payload = { kind: "durable-test", sequence: 4 };
  const receipt = await alice.sendDurable("bob", payload, { id: "durable-message-1" });
  assert.equal(receipt.ok, true);
  assert.equal(aliceStore.listPendingOutbox().length, 0);
  assert.equal(bobStore.listPendingInbox().length, 0);
  assert.equal(handled, 1);

  await bobStore.compact({ pruneCompletedBefore: Date.now() + 1 });
  assert.equal(bobStore.inbox.get("durable-message-1").pruned, true);

  const duplicateReceipt = await alice.send("bob", payload, { id: "durable-message-1" });
  assert.equal(duplicateReceipt.ok, true);
  assert.equal(handled, 1, "a completed durable inbox message must not invoke the handler twice");
});

test("recovers pending inbox work after reopening the message journal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aidcnet-inbox-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "bob.journal");
  let store = await new FileMessageStore({ filePath }).open();
  await store.acceptInbox({ id: "recover-me", source: "alice", destination: "bob", payload: { kind: "recover" } });
  await store.close();

  store = await new FileMessageStore({ filePath }).open();
  t.after(() => store.close());
  const bob = new MeshPeer({ id: "bob", allowInsecure: true, messageStore: store });
  let recovered = 0;
  bob.emitMessage = async (message) => {
    assert.equal(message.id, "recover-me");
    assert.deepEqual(message.payload, { kind: "recover" });
    recovered += 1;
  };
  const results = await bob.recoverPendingInbox();
  assert.deepEqual(results, [{ id: "recover-me", status: "completed" }]);
  assert.equal(recovered, 1);
  assert.equal(store.listPendingInbox().length, 0);
});


test("retries a persisted outbound message after the destination becomes reachable", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aidcnet-outbox-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await new FileMessageStore({ filePath: join(dir, "alice.journal") }).open();
  t.after(() => store.close());
  const alice = new MeshPeer({ id: "alice", allowInsecure: true, messageStore: store });
  await alice.listen();
  t.after(() => alice.close());
  alice.registerPeer("bob", { host: "127.0.0.1", port: 1, secret: sharedSecret });

  await assert.rejects(alice.sendDurable("bob", { kind: "retry-me" }, { id: "retry-message-1" }));
  assert.equal(store.listPendingOutbox().length, 1);
  assert.equal(store.listPendingOutbox()[0].attempts, 1);
  assert.ok(store.listPendingOutbox()[0].nextAttemptAt > Date.now());
  assert.deepEqual(await alice.retryPendingOutbox(), []);

  const bob = new MeshPeer({ id: "bob", allowInsecure: true });
  const bobAddress = await bob.listen();
  t.after(() => bob.close());
  bob.registerPeer("alice", { host: "127.0.0.1", port: alice.address.port, secret: sharedSecret });
  alice.registerPeer("bob", { ...bobAddress, secret: sharedSecret });
  let handled = 0;
  bob.emitMessage = async () => { handled += 1; };

  const results = await alice.retryPendingOutbox({ now: Date.now() + 2_000 });
  assert.deepEqual(results, [{ id: "retry-message-1", status: "delivered" }]);
  assert.equal(handled, 1);
  assert.equal(store.listPendingOutbox().length, 0);
});


test("dead-letters exhausted durable sends and requires explicit redrive", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aidcnet-dead-letter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await new FileMessageStore({ filePath: join(dir, "alice.journal") }).open();
  t.after(() => store.close());

  const alice = new MeshPeer({ id: "alice", allowInsecure: true, messageStore: store });
  await alice.listen();
  t.after(() => alice.close());
  alice.registerPeer("bob", { host: "127.0.0.1", port: 1, secret: sharedSecret });

  await assert.rejects(
    alice.sendDurable("bob", { kind: "dead-letter-test" }, { id: "dead-letter-1", maxAttempts: 1 }),
  );
  assert.equal(store.listPendingOutbox().length, 0);
  assert.equal(store.listDeadLetterOutbox()[0].attempts, 1);

  const bob = new MeshPeer({ id: "bob", allowInsecure: true });
  const bobAddress = await bob.listen();
  t.after(() => bob.close());
  bob.registerPeer("alice", { host: "127.0.0.1", port: alice.address.port, secret: sharedSecret });
  alice.registerPeer("bob", { ...bobAddress, secret: sharedSecret });

  assert.deepEqual(await alice.retryPendingOutbox(), []);
  await store.redriveDeadLetterOutbox("dead-letter-1");
  let handled = 0;
  bob.emitMessage = async () => { handled += 1; };
  const results = await alice.retryPendingOutbox();
  assert.deepEqual(results, [{ id: "dead-letter-1", status: "delivered" }]);
  assert.equal(handled, 1);
  assert.equal(store.listDeadLetterOutbox().length, 0);
  assert.equal(store.listPendingOutbox().length, 0);
});


test("durable send returns the original receipt without retransmitting after outbox pruning", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aidcnet-outbox-tombstone-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await new FileMessageStore({ filePath: join(dir, "sender.journal") }).open();
  t.after(() => store.close());

  const peer = new MeshPeer({ id: "alice", allowInsecure: true, messageStore: store });
  peer.registerPeer("bob", { port: 12345, secret: sharedSecret });
  let sends = 0;
  const receipt = { ok: true, id: "stable-send-id", remoteStatus: "completed" };
  peer.send = async (_to, _payload, { id }) => {
    sends += 1;
    return { ...receipt, id };
  };

  const payload = { kind: "retention-test", value: 42 };
  const first = await peer.sendDurable("bob", payload, { id: "stable-send-id" });
  assert.deepEqual(first, receipt);
  assert.equal(sends, 1);

  await store.compact({ pruneCompletedBefore: Date.now() + 1 });
  const replay = await peer.sendDurable("bob", payload, { id: "stable-send-id" });
  assert.deepEqual(replay, receipt);
  assert.equal(sends, 1, "a pruned delivered tombstone must prevent a second transport send");
  await assert.rejects(
    peer.sendDurable("bob", { kind: "retention-test", value: 99 }, { id: "stable-send-id" }),
    /different content/,
  );
  assert.equal(sends, 1);
});
