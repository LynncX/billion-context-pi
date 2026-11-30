import { test } from "node:test";
import assert from "node:assert/strict";
import { rm, readFile } from "node:fs/promises";
import { createAcpExtension } from "../src/index.js";
import { tmpPath } from "./tmp-path.js";

// A non-emergency nudge (growth or 75% pressure band) must never interrupt a
// running task. It is injected only at the FIRST context event of a user turn
// — right after the user's message, which the model sees alongside the nudge.
// A mid-turn decision is deferred: nothing is injected, and the stamps the
// kernel advanced are restored so the deferral does not swallow growth.
// Emergency nudges (>= 95%) still inject into the context on every LLM call.

const LIMIT = 180_000;

function captureApi() {
  const handlers = new Map<string, ((event: any, ctx: any) => any)[]>();
  const api = {
    on(event: string, handler: (e: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    tools: [] as any[],
    commands: new Map<string, any>(),
    registerTool(tool: any) { this.tools.push(tool); },
    registerCommand(name: string, options: any) { this.commands.set(name, options); },
  };
  return { api, handlers };
}

function msg(id: string, role: string, text: string, over: Record<string, unknown> = {}) {
  return { type: "message", id, parentId: null, timestamp: "", message: { role, content: text, timestamp: Date.now(), ...over } };
}

const MID = "lorem ".repeat(3000);

let branchEntries: any[] = [];
let stateFile = "";

function fakeCtx(tokens: number) {
  return {
    mode: "rpc" as const,
    hasUI: false,
    ui: { notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => "", setStatus: () => {} },
    model: { contextWindow: LIMIT },
    sessionManager: {
      getBranch: () => branchEntries as any[],
      getSessionId: () => "turn-start",
      getSessionFile: () => stateFile,
    },
    getContextUsage: () => ({ tokens, percent: tokens / LIMIT, contextWindow: LIMIT }),
  };
}

// ~33K of compressible mass ending in the anchor assistant; the LAST USER
// message (u5) is the turn and stays fixed across events within it.
function bulk(): any[] {
  const entries: any[] = [msg("u0", "user", "start " + MID)];
  entries.push(msg("a1", "assistant", "f1 " + MID));
  entries.push(msg("u2", "user", "f2 " + MID));
  entries.push(msg("a3", "assistant", "f3 " + MID));
  entries.push(msg("u4", "user", "f4 " + MID));
  entries.push(msg("u5", "user", "f5 " + MID));
  return entries;
}

function anchor(input: number) {
  return msg("an", "assistant", "tail " + MID, { usage: { input, cacheRead: 0, cacheWrite: 0 } });
}

const NUDGE = /compress/i;
const nudgeCount = (rebuilt: any[]) =>
  rebuilt.filter((m: any) => m.role === "user" && NUDGE.test(JSON.stringify(m.content))).length;

type Harness = ReturnType<typeof captureApi>;

async function fire(h: Harness, entries: any[], tokens: number) {
  branchEntries = entries;
  const r = await h.handlers.get("context")![0]!({ type: "context", messages: entries.map((e) => e.message) }, fakeCtx(tokens));
  return (r?.messages ?? []) as any[];
}

async function setup(name: string): Promise<Harness> {
  stateFile = tmpPath(`pai-acp-${name}.session.json`);
  await rm(`${stateFile}.acp.json`, { force: true });
  const h = captureApi();
  createAcpExtension({ modelContextLimit: LIMIT })(h.api as any);
  return h;
}

const savedShown = async () => (JSON.parse(await readFile(`${stateFile}.acp.json`, "utf8")) as any).nudge.lastNudgeShownTokens;

test("a mid-turn pressure decision is deferred to the next user turn's first event", async () => {
  const h = await setup("turn-start-a");

  // Turn 1 starts quiet (33%, no growth): the turn's slot is consumed here.
  const r1 = await fire(h, [...bulk(), anchor(60_000)], 60_000);
  assert.equal(nudgeCount(r1), 0, "nothing to nudge at turn start");

  // Mid-turn the task grows into the pressure band (78%).
  const r2 = await fire(h, [...bulk(), anchor(140_000)], 140_000);
  assert.equal(nudgeCount(r2), 0, "mid-task: no nudge in the sent view");
  assert.equal(await savedShown(), 0, "mid-task: the kernel's growth stamps are restored");

  // Still the same turn: stays deferred.
  const r3 = await fire(h, [...bulk(), anchor(150_000)], 150_000);
  assert.equal(nudgeCount(r3), 0, "later events of the same turn stay deferred");

  // The user sends a new message: the deferred decision goes out right after it.
  const r4 = await fire(h, [...bulk(), anchor(150_000), msg("u6", "user", "next task")], 150_000);
  assert.equal(nudgeCount(r4), 1, "nudge injected at the next user turn's first event");

  const r5 = await fire(h, [...bulk(), anchor(150_000), msg("u6", "user", "next task")], 150_000);
  assert.equal(nudgeCount(r5), 0, "at most one nudge per user turn");
});

test("emergency (95%) still injects mid-task and is never deferred", async () => {
  const h = await setup("turn-start-b");
  const r1 = await fire(h, [...bulk(), anchor(60_000)], 60_000);
  assert.equal(nudgeCount(r1), 0);

  const r2 = await fire(h, [...bulk(), anchor(175_000)], 175_000);
  assert.ok(nudgeCount(r2) >= 1, "emergency injects mid-task");
  const r3 = await fire(h, [...bulk(), anchor(175_000)], 175_000);
  assert.ok(nudgeCount(r3) >= 1, "emergency keeps injecting without a growth floor");
});

const hasContinuityNote = (rebuilt: any[]) =>
  rebuilt.some((m: any) => m.role === "user" && JSON.stringify(m.content).includes("continues the uncompressed work"));

test("non-emergency nudges carry the continuity note; emergency ones do not", async () => {
  const h = await setup("turn-start-c");
  await fire(h, [...bulk(), anchor(60_000)], 60_000);
  const deferred = await fire(h, [...bulk(), anchor(150_000)], 150_000);
  const r = await fire(h, [...bulk(), anchor(150_000), msg("u6", "user", "next task")], 150_000);
  assert.equal(hasContinuityNote(r), true, "turn-start nudge carries the note");
  assert.equal(hasContinuityNote(deferred), false);

  const e = await fire(h, [...bulk(), anchor(175_000), msg("u7", "user", "more")], 175_000);
  assert.ok(nudgeCount(e) >= 1, "emergency injects");
  assert.equal(hasContinuityNote(e), false, "emergency nudge omits the note");
});
