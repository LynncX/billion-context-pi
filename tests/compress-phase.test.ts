import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { SessionStateStore } from "../src/state.js";
import { createInitialState } from "acp-kernel";

test("phase roundtrips in-memory for file-less sessions", async () => {
  const store = new SessionStateStore();
  await store.load(undefined, "s1");
  assert.equal(store.getPhase(undefined, "s1"), undefined);
  store.setPhase(undefined, "s1", "locate");
  assert.equal(store.getPhase(undefined, "s1"), "locate");
  store.setPhase(undefined, "s1", "modify-and-test");
  assert.equal(store.getPhase(undefined, "s1"), "modify-and-test");
});

test("phase persists into the sidecar and survives a reload", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-phase-"));
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, "{}\n");
  const store = new SessionStateStore();
  const state = await store.load(file, "sid");
  store.setPhase(file, "sid", "locate");
  await store.save(state, file, "sid");
  const raw = JSON.parse(await fs.readFile(file + ".acp.json", "utf8")) as { phase?: unknown };
  assert.equal(raw.phase, "locate");

  const store2 = new SessionStateStore();
  await store2.load(file, "sid");
  assert.equal(store2.getPhase(file, "sid"), "locate");
});

test("phase survives sibling-slot updates (liveRefOrigins / derivedFrom)", async () => {
  const store = new SessionStateStore();
  await store.load(undefined, "s2");
  store.setPhase(undefined, "s2", "locate");
  store.setLiveRefOrigins(undefined, "s2", [{ rawId: "a", identity: "b" }]);
  assert.equal(store.getPhase(undefined, "s2"), "locate");
  store.setDerivedFrom(undefined, "s2", { parentSessionId: "p", derivedAt: 1 });
  assert.equal(store.getPhase(undefined, "s2"), "locate");
});

test("load keeps activePack and phase independent", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-phase-"));
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, "{}\n");
  const store = new SessionStateStore();
  const state = await store.load(file, "sid");
  store.setPhase(file, "sid", "locate");
  store.setActivePack(file, "sid", "lean");
  await store.save(state, file, "sid");
  const raw = JSON.parse(await fs.readFile(file + ".acp.json", "utf8")) as { phase?: unknown; activePack?: unknown };
  assert.equal(raw.phase, "locate");
  assert.equal(raw.activePack, "lean");
});

test("phase survives a second save that no longer carries setPhase (regression: cache slot must not drop phase)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-phase-"));
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, "{}\n");
  const store = new SessionStateStore();
  const state = await store.load(file, "sid");
  store.setPhase(file, "sid", "locate");
  await store.save(state, file, "sid");
  // second save in a later turn — prev slot must still carry phase
  await store.save(state, file, "sid");
  const raw = JSON.parse(await fs.readFile(file + ".acp.json", "utf8")) as { phase?: unknown };
  assert.equal(raw.phase, "locate");
  // and the in-memory slot keeps it too, so a third save is also safe
  assert.equal(store.getPhase(file, "sid"), "locate");
});

test("state without phase stays untouched", () => {
  const store = new SessionStateStore();
  const state = createInitialState();
  assert.deepEqual(state.blocks, []);
});
