import * as http from "node:http";
import * as crypto from "node:crypto";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { logInfo, logWarn } from "./log.js";

export interface ReviewRange {
  startId: string;
  endId: string;
  summary: string;
  topic?: string;
}

export interface ReviewConfig {
  /** Show every compress call in the browser (answer-show window) for
   *  edit + confirm before the session is modified. Default: off. */
  enabled?: boolean;
  /** Seconds to wait for Confirm/Reject before proceeding unedited.
   *  Default: 600. */
  timeoutSec?: number;
  /** Command that opens the review URL as a tab in the shared browser
   *  window. Default: ~/bin/answer-show. */
  showCommand?: string;
}

export type ReviewAction = "confirmed" | "rejected" | "timeout";

export interface ReviewOutcome {
  action: ReviewAction;
  ranges: ReviewRange[];
}

// Session-scoped toggle state. null = never touched this session → the
// acp.json `review.enabled` default applies; on/off = explicit slash toggle.
let sessionOverride: boolean | null = null;

export function reviewEnabledDefault(config: ReviewConfig | undefined): boolean {
  return config?.enabled === true;
}

export function reviewToggle(args: string, config: ReviewConfig | undefined): boolean {
  const arg = args.trim().toLowerCase();
  const current = sessionOverride ?? reviewEnabledDefault(config);
  const next = arg === "on" ? true : arg === "off" ? false : !current;
  sessionOverride = next;
  return next;
}

export function reviewEnabled(config: ReviewConfig | undefined): boolean {
  return sessionOverride ?? reviewEnabledDefault(config);
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function page(ranges: ReviewRange[]): string {
  const cards = ranges
    .map((r, i) => `
  <fieldset data-i="${i}">
    <legend>Range ${i + 1}: ${esc(r.startId)} .. ${esc(r.endId)}</legend>
    <label>topic <input class="topic" value="${esc(r.topic ?? "")}" placeholder="(optional)"></label>
    <textarea class="summary">${esc(r.summary)}</textarea>
  </fieldset>`)
    .join("\n");
  return `<!doctype html><meta charset="utf-8"><title>ACP compress review</title>
<style>
body{font-family:system-ui,sans-serif;margin:24px;background:#111;color:#eee}
fieldset{border:1px solid #444;border-radius:8px;margin-bottom:16px;padding:12px}
legend{color:#8cf;font-weight:600}
input{width:40%}
textarea{width:100%;min-height:180px;background:#1b1b1b;color:#eee;border:1px solid #444;border-radius:6px;font:13px/1.5 ui-monospace,monospace;padding:8px;box-sizing:border-box}
button{font-size:15px;padding:8px 24px;margin-right:12px;border-radius:6px;border:none;cursor:pointer}
#confirm{background:#2e7d32;color:#fff}#reject{background:#c62828;color:#fff}
#status{margin-left:12px;color:#aaa}
</style>
<h2>ACP compress review</h2>
<p>Boundaries are fixed; edit summaries/topics, then Confirm. Reject aborts the compress call.</p>
<div id="ranges">${cards}</div>
<button id="confirm">Confirm</button><button id="reject">Reject</button><span id="status"></span>
<script>
const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const gather = () => [...document.querySelectorAll("fieldset")].map((f) => ({
  topic: f.querySelector(".topic").value.trim(),
  summary: f.querySelector(".summary").value,
}));
const done = (text) => { document.getElementById("status").textContent = text; [...document.querySelectorAll("button")].forEach((b) => b.disabled = true); };
document.getElementById("confirm").onclick = async () => { const r = await post("confirm", { ranges: gather() }); done(r.ok ? "Confirmed ✓ — you can close this tab." : "POST failed"); };
document.getElementById("reject").onclick = async () => { const r = await post("reject", {}); done(r.ok ? "Rejected ✗ — you can close this tab." : "POST failed"); };
</script>`;
}

export interface ReviewOptions {
  config: ReviewConfig | undefined;
  sid: string;
  signal?: AbortSignal;
  /** Injectable opener for tests. */
  open?: (url: string) => void;
}

/**
 * Run the interactive compress review: serve an editable page for the given
 * ranges, open it in the shared browser window, and block until the user
 * confirms (possibly edited summaries), rejects, the timeout elapses, or the
 * tool call is aborted. Timeout proceeds unedited; reject reports "rejected";
 * abort closes the server and rethrows so the tool call ends.
 */
export function runCompressReview(ranges: ReviewRange[], opts: ReviewOptions): Promise<ReviewOutcome> {
  return new Promise((resolve, reject) => {
    const token = crypto.randomBytes(12).toString("hex");
    const timeoutSec = Math.max(1, opts.config?.timeoutSec ?? 600);
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1`);
      if (url.pathname !== `/review/${token}` && url.pathname !== `/review/${token}/confirm` && url.pathname !== `/review/${token}/reject`) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader("Access-Control-Allow-Origin", "*");
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(page(ranges));
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const confirm = url.pathname.endsWith("/confirm");
      let body = "";
      req.on("data", (c: Buffer) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
        finish(confirm ? "confirmed" : "rejected", confirm ? parseEdits(body, ranges) : ranges);
      });
    });
    let settled = false;
    const finish = (action: ReviewAction, out: ReviewRange[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      server.close();
      logInfo("review", { sid: opts.sid, event: `review-${action}`, ranges: out.length });
      resolve({ action, ranges: out });
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      server.close();
      reject(new Error("compress aborted during review"));
    };
    const timer = setTimeout(() => {
      logWarn("review", { sid: opts.sid, event: "review-timeout", timeoutSec });
      finish("timeout", ranges);
    }, timeoutSec * 1000);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    server.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      logWarn("review", { sid: opts.sid, event: "review-server-error", error: String(e) });
      resolve({ action: "timeout", ranges });
    });
    const port = 0;
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        onAbort();
        return;
      }
      const url = `http://127.0.0.1:${addr.port}/review/${token}`;
      logInfo("review", { sid: opts.sid, event: "review-open", url, ranges: ranges.length });
      if (opts.open) {
        opts.open(url);
        return;
      }
      const show = (opts.config?.showCommand ?? "~/bin/answer-show").replace(/^~/, homedir());
      const child = spawn(show, [url], { detached: true, stdio: "ignore" });
      child.on("error", (e) => logWarn("review", { sid: opts.sid, event: "review-open-failed", command: show, error: String(e), url }));
      child.unref();
    });
  });
}

// Apply the browser edits: per-range topic/summary replacement keyed by
// fieldset index. Boundary fields are not editable, so an index mismatch can
// only come from a tampered client — fall back to the originals per index.
function parseEdits(body: string, ranges: ReviewRange[]): ReviewRange[] {
  let edits: Array<{ topic?: string; summary?: string }>;
  try {
    const parsed = JSON.parse(body) as { ranges?: Array<{ topic?: string; summary?: string }> };
    edits = Array.isArray(parsed.ranges) ? parsed.ranges : [];
  } catch {
    return ranges;
  }
  return ranges.map((r, i) => {
    const e = edits[i];
    if (!e) return r;
    const summary = typeof e.summary === "string" && e.summary.trim() !== "" ? e.summary : r.summary;
    const topic = typeof e.topic === "string" && e.topic !== "" ? e.topic : r.topic;
    return { ...r, summary, topic };
  });
}
