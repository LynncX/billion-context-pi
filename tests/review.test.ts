import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewToggle, reviewEnabled, runCompressReview, type ReviewRange } from "../src/review.js";

const RANGES: ReviewRange[] = [
  { startId: "m00001", endId: "m00010", summary: "alpha summary", topic: "alpha" },
  { startId: "b1", endId: "b2", summary: "beta summary" },
];

function confirm(port: number, token: string, body: unknown): Promise<void> {
  return fetch(`http://127.0.0.1:${port}/review/${token}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(() => undefined);
}

function reject(port: number, token: string): Promise<void> {
  return fetch(`http://127.0.0.1:${port}/review/${token}/reject`, { method: "POST", body: "" }).then(() => undefined);
}

test("review confirm applies edited summaries/topics", async () => {
  let url = "";
  const p = runCompressReview(RANGES, { config: { timeoutSec: 5 }, sid: "t", open: (u) => { url = u; } });
  await new Promise((r) => setTimeout(r, 100));
  const m = /^http:\/\/127\.0\.0\.1:(\d+)\/review\/([0-9a-f]+)$/.exec(url);
  assert.ok(m, "opener received the review URL");
  const page = await fetch(url).then((r) => r.text());
  assert.match(page, /alpha summary/);
  assert.match(page, /m00001 .. m00010/);
  await confirm(Number(m![1]), m![2], { ranges: [{ topic: "ALPHA", summary: "edited alpha" }] });
  const out = await p;
  assert.equal(out.action, "confirmed");
  assert.equal(out.ranges[0]!.summary, "edited alpha");
  assert.equal(out.ranges[0]!.topic, "ALPHA");
  assert.equal(out.ranges[1]!.summary, "beta summary", "ranges without edits pass through");
});

test("review reject reports rejected", async () => {
  let url = "";
  const p = runCompressReview(RANGES, { config: { timeoutSec: 5 }, sid: "t", open: (u) => { url = u; } });
  await new Promise((r) => setTimeout(r, 100));
  const m = /:(\d+)\/review\/([0-9a-f]+)$/.exec(url)!;
  await reject(Number(m[1]), m[2]);
  const out = await p;
  assert.equal(out.action, "rejected");
});

test("review timeout proceeds unedited", async () => {
  const out = await runCompressReview(RANGES, { config: { timeoutSec: 1 }, sid: "t", open: () => {} });
  assert.equal(out.action, "timeout");
  assert.deepEqual(out.ranges, RANGES);
});

test("review toggle: slash override wins over config default", () => {
  const cfg = { enabled: false };
  assert.equal(reviewEnabled(cfg), false);
  assert.equal(reviewToggle("on", cfg), true);
  assert.equal(reviewEnabled(cfg), true);
  assert.equal(reviewToggle("off", cfg), false);
  assert.equal(reviewToggle("", cfg), true, "empty arg toggles");
  assert.equal(reviewToggle("", cfg), false);
});
