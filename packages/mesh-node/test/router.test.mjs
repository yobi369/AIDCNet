import test from "node:test";
import assert from "node:assert/strict";
import { MeshPeer } from "../src/peer.mjs";
import { MeshRouter } from "../src/router.mjs";
import { FileMessageStore } from "../src/message-store.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const secretAB = "alice-bob-shared-secret-with-32-bytes-minimum";
const secretBC = "bob-charlie-shared-secret-with-32-bytes";

async function makeLine() {
  const alice = new MeshPeer({ id: "alice", allowInsecure: true });
  const bob = new MeshPeer({ id: "bob", allowInsecure: true });
  const charlie = new MeshPeer({ id: "charlie", allowInsecure: true });
  const a = await alice.listen({ host: "127.0.0.1", port: 0 });
  const b = await bob.listen({ host: "127.0.0.1", port: 0 });
  const c = await charlie.listen({ host: "127.0.0.1", port: 0 });
  alice.registerPeer("bob", { ...b, secret: secretAB });
  bob.registerPeer("alice", { ...a, secret: secretAB });
  bob.registerPeer("charlie", { ...c, secret: secretBC });
  charlie.registerPeer("bob", { ...b, secret: secretBC });
  return {
    alice, bob, charlie,
    async close() { await Promise.all([alice.close(), bob.close(), charlie.close()]); },
  };
}

test("routes a message across three separate peer instances over two TCP hops", async (t) => {
  const peers = await makeLine(); t.after(() => peers.close());
  const charlieRouter = new MeshRouter({ peer: peers.charlie });
  const delivered = new Promise((resolve) => { charlieRouter.onDeliver = resolve; });
  charlieRouter.start();
  const errors = [];
  const bobRouter = new MeshRouter({ peer: peers.bob, routes: { charlie: "charlie" }, onError: (error) => errors.push(error) }).start();
  const aliceRouter = new MeshRouter({ peer: peers.alice, routes: { charlie: "bob" } }).start();

  const sent = await aliceRouter.send("charlie", { kind: "distributed-ping", sequence: 9 });
  let timeout;
  const result = await Promise.race([
    delivered,
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Multi-hop delivery timed out")), 2000);
    }),
  ]).finally(() => clearTimeout(timeout));
  assert.ok(sent.id);
  assert.equal(result.source, "alice");
  assert.equal(result.destination, "charlie");
  assert.deepEqual(result.body, { kind: "distributed-ping", sequence: 9 });
  assert.deepEqual(result.path, ["alice", "bob", "charlie"]);
  assert.deepEqual(errors, []);
  aliceRouter.stop();
  bobRouter.stop();
  charlieRouter.stop();
});

test("rejects a route whose next hop would revisit a peer", async (t) => {
  const peers = await makeLine(); t.after(() => peers.close());
  const errors = [];
  const bobRouter = new MeshRouter({ peer: peers.bob, routes: { charlie: "alice" }, onError: (error) => errors.push(error) }).start();
  const aliceRouter = new MeshRouter({ peer: peers.alice, routes: { charlie: "bob" } }).start();
  await assert.rejects(aliceRouter.send("charlie", { kind: "loop-test" }), /route loop/i);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(errors.some((error) => /route loop/i.test(error.message)));
  aliceRouter.stop();
  bobRouter.stop();
});

test("validates route configuration and message bodies", async (t) => {
  const peers = await makeLine(); t.after(() => peers.close());
  assert.throws(() => new MeshRouter({ peer: peers.alice, maxHops: 0 }), /maxHops/);
  const router = new MeshRouter({ peer: peers.alice });
  await assert.rejects(router.send("charlie", "not an object"), /JSON object/);
  await assert.rejects(router.send("charlie", { kind: "unroutable" }), /No route configured/);
});

test("enforces one active router per peer and restores the prior message handler", async () => {
  const messages = [];
  const peer = {
    id: "test-peer",
    emitMessage: (message) => messages.push(message),
    async send() {},
  };
  const first = new MeshRouter({ peer });
  const second = new MeshRouter({ peer });
  const originalHandler = peer.emitMessage;

  first.start();
  assert.throws(() => second.start(), /already attached/);
  await peer.emitMessage(null);
  assert.equal(messages.length, 1);

  first.stop();
  assert.equal(peer.emitMessage, originalHandler);
  await peer.emitMessage(null);
  assert.equal(messages.length, 2);

  second.start();
  second.stop();
  assert.equal(peer.emitMessage, originalHandler);
  await peer.emitMessage(null);
  assert.equal(messages.length, 3);
});

test("rejects non-function delivery and error callbacks", () => {
  const peer = { id: "test-peer", async send() {} };
  assert.throws(() => new MeshRouter({ peer, onDeliver: null }), /must be functions/);
  assert.throws(() => new MeshRouter({ peer, onError: "nope" }), /must be functions/);
});


test("propagates a relay's missing-route failure back to the original sender", async (t) => {
  const peers = await makeLine(); t.after(() => peers.close());
  const errors = [];
  const bobRouter = new MeshRouter({ peer: peers.bob, onError: (error) => errors.push(error) }).start();
  const aliceRouter = new MeshRouter({ peer: peers.alice, routes: { charlie: "bob" } }).start();

  await assert.rejects(
    aliceRouter.send("charlie", { kind: "must-not-be-acknowledged" }),
    /No route configured for destination/,
  );
  assert.ok(errors.some((error) => /No route configured/.test(error.message)));
  aliceRouter.stop();
  bobRouter.stop();
});

test("waits for asynchronous destination delivery before acknowledging the route", async (t) => {
  const peers = await makeLine(); t.after(() => peers.close());
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let delivered = false;
  const charlieRouter = new MeshRouter({
    peer: peers.charlie,
    onDeliver: async () => {
      await gate;
      delivered = true;
    },
  }).start();
  const bobRouter = new MeshRouter({ peer: peers.bob, routes: { charlie: "charlie" } }).start();
  const aliceRouter = new MeshRouter({ peer: peers.alice, routes: { charlie: "bob" } }).start();

  let settled = false;
  const sending = aliceRouter.send("charlie", { kind: "wait-for-delivery" }).finally(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false, "origin send must remain pending until destination handler completes");
  release();
  await sending;
  assert.equal(delivered, true);
  aliceRouter.stop();
  bobRouter.stop();
  charlieRouter.stop();
});


test("multi-hop router uses durable outboxes and inboxes when stores are configured", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "aidcnet-durable-route-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stores = await Promise.all(["alice", "bob", "charlie"].map((id) =>
    new FileMessageStore({ filePath: path.join(directory, id + ".journal") }).open()));
  t.after(() => Promise.all(stores.map((store) => store.close())));

  const alice = new MeshPeer({ id: "alice", allowInsecure: true, messageStore: stores[0] });
  const bob = new MeshPeer({ id: "bob", allowInsecure: true, messageStore: stores[1] });
  const charlie = new MeshPeer({ id: "charlie", allowInsecure: true, messageStore: stores[2] });
  const a = await alice.listen({ host: "127.0.0.1", port: 0 });
  const b = await bob.listen({ host: "127.0.0.1", port: 0 });
  const c = await charlie.listen({ host: "127.0.0.1", port: 0 });
  alice.registerPeer("bob", { ...b, secret: secretAB });
  bob.registerPeer("alice", { ...a, secret: secretAB });
  bob.registerPeer("charlie", { ...c, secret: secretBC });
  charlie.registerPeer("bob", { ...b, secret: secretBC });
  t.after(() => Promise.all([alice.close(), bob.close(), charlie.close()]));

  let delivered;
  const result = new Promise((resolve) => { delivered = resolve; });
  const charlieRouter = new MeshRouter({ peer: charlie, onDeliver: delivered }).start();
  const bobRouter = new MeshRouter({ peer: bob, routes: { charlie: "charlie" } }).start();
  const aliceRouter = new MeshRouter({ peer: alice, routes: { charlie: "bob" } }).start();
  const sent = await aliceRouter.send("charlie", { kind: "durable-multi-hop" });
  const received = await result;
  assert.equal(received.id, sent.id);
  assert.deepEqual(received.path, ["alice", "bob", "charlie"]);
  for (const store of stores) {
    assert.equal(store.listPendingOutbox().length, 0);
    assert.equal(store.listPendingInbox().length, 0);
  }
  aliceRouter.stop();
  bobRouter.stop();
  charlieRouter.stop();
});
