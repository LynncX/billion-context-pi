import { test } from "node:test";
import assert from "node:assert/strict";
import { createAcpExtension } from "../src/index.js";

// ToolsConfig (opt-in low-frequency tools): default = compress + acp_status only;
// decompress / search_context / acp_cache register only when toggled on; the
// /acp-cache slash command stays available regardless; the system prompt drops
// the disabled tools' lines.

const OPTIONAL = ["decompress", "search_context", "acp_cache"];
const ALWAYS = ["compress", "acp_status"];

function captureApi() {
    const handlers = new Map<string, ((e: any, ctx: any) => any)[]>();
    const tools: string[] = [];
    const commands = new Set<string>();
    const api = {
        on(event: string, handler: (e: any, ctx: any) => any) {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
        },
        registerTool(t: any) { tools.push(t.name ?? t.def?.name); },
        registerCommand(name: string) { commands.add(name); },
        tools: [] as any[],
        commands: new Map<string, any>(),
    };
    return { api, handlers, tools, commands };
}

async function boot(adapter: any) {
    const { api, handlers, tools, commands } = captureApi();
    createAcpExtension(adapter)(api as any);
    const ctx = {
        mode: "rpc", hasUI: false, cwd: "/tmp",
        ui: { notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => "", setStatus: () => {} },
        model: { contextWindow: 200_000, id: "test-model" },
        getContextUsage: () => null,
        sessionManager: {
            buildContextEntries: () => [],
            getSessionId: () => `tool-toggles-${Math.random().toString(36).slice(2)}`,
            getSessionFile: () => `/tmp/tool-toggles-${process.pid}.session.json`,
        },
    };
    let systemPrompt = "";
    for (const h of handlers.get("before_agent_start") ?? []) {
        const r = await h({ systemPrompt: "" }, ctx);
        if (r?.systemPrompt !== undefined) systemPrompt = r.systemPrompt;
    }
    return { tools, commands, systemPrompt };
}

test("default: only compress + acp_status register; optional tools are opt-in", async () => {
    const { tools, commands } = await boot({ modelContextLimit: 200_000 });
    for (const name of OPTIONAL) assert.ok(!tools.includes(name), `${name} must not register by default`);
    for (const name of ALWAYS) assert.ok(tools.includes(name), `${name} must always register`);
    assert.ok(commands.has("acp-cache"), "/acp-cache slash command stays available without the tool");
});

test("tools toggles register the requested optional tools", async () => {
    const { tools } = await boot({ modelContextLimit: 200_000, tools: { decompress: true, search_context: true, acp_cache: true } });
    for (const name of [...ALWAYS, ...OPTIONAL]) assert.ok(tools.includes(name), `${name} must register when toggled on`);
});

test("system prompt drops disabled tools' mentions (distilled lean surface)", async () => {
    const off = await boot({ modelContextLimit: 200_000 });
    assert.ok(!off.systemPrompt.includes("decompress"), "prompt must not mention decompress when off");
    assert.ok(!off.systemPrompt.includes("search_context"), "prompt must not mention search_context when off");

    const on = await boot({ modelContextLimit: 200_000, tools: { decompress: true, search_context: true, acp_cache: true } });
    assert.ok(on.systemPrompt.includes("Use search_context to locate unknown refs and decompress to retrieve originals."), "recall sentence survives when both tools are on");

    const scOnly = await boot({ modelContextLimit: 200_000, tools: { search_context: true } });
    assert.ok(scOnly.systemPrompt.includes("Use search_context to locate unknown refs."), "search_context-only wording when decompress is off");
    assert.ok(!scOnly.systemPrompt.includes("decompress"), "no decompress mention when off");

    const dcOnly = await boot({ modelContextLimit: 200_000, tools: { decompress: true } });
    assert.ok(dcOnly.systemPrompt.includes("Use decompress to retrieve originals."), "decompress-only wording when search_context is off");
    assert.ok(!dcOnly.systemPrompt.includes("search_context"), "no search_context mention when off");
});
