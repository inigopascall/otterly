import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startApiServer, type ApiServerHandle } from "../../src/server/index.js";
import { createAgyQueryFn } from "../../src/agy.js";
import { CircuitBreaker } from "../../src/server/circuit-breaker.js";
import {
  AGY_CUT_POINTER,
  AGY_MIN_DESCRIPTION_CHARS,
  AGY_NATIVE_TOOL_PREFIX,
  AGY_TOOL_BUDGET_BYTES,
  agyNativeToolsIneligible,
  agyToolBytes,
  fitAgyTools,
  stripSchemaDescriptions,
} from "../../src/agy/native.js";
import { createNativeToolDir, nativeHistoryName, removeNativeToolDir } from "../../src/server/native-tools.js";
import { syntheticTools } from "../fixtures/agy-synthetic-tools.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-agy.mjs", import.meta.url));
const gemini = "gemini-4-hydrogen-low";
const target = "127.0.0.1";
const header = "---\nname: otterly\ndescription: Plain chat model with no tools.\ntools: []\nmainAgent: true\nsubagent: false\n---\n";
const settings = '{"toolPermission":"strict","disableSlashCommands":true,"permissions":{"allow":[],"ask":[],"deny":["read_file(*)","write_file(*)","read_url(*)","execute_url(*)","command(*)","mcp(*)"]}}';
/** The long argument the fake sends with NATIVE_MANY; the same literal as in fake-agy.mjs. */
const LONG = 'Line "quoted" \\ back\\slash ```fence``` ${x} naïve café — ü\n'.repeat(15);
/** The instruction the native agent file carries about the toolSummary argument. */
const SUMMARY_RULE = "Every tool call must include the toolSummary argument, a one-line summary of what the call is for.";

const TOOLS = [
  { type: "function", function: { name: "get_weather", description: "Get the weather in a city.", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } },
  { type: "function", function: { name: "file_write", description: "Write a file.", parameters: { type: "object", properties: { filePath: { type: "string" }, content: { type: "string" } }, required: ["filePath", "content"] } } },
];

let dir: string;
let bin: string;
let logfile: string;
let handle: ApiServerHandle | undefined;
let serial = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "otterly-agy-test-"));
  bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
  chmodSync(bin, 0o755);
});
beforeEach(() => {
  vi.stubEnv("OTTERLY_API_KEY", "");
  vi.stubEnv("OTTERLY_DISABLE_AGY_CLI", "0");
  vi.stubEnv("OTTERLY_AGY_BIN", bin);
  vi.stubEnv("FAKE_AGY_LOG", logfile = join(dir, `${++serial}.ndjson`));
});
afterEach(async () => {
  if (handle) {
    const closed = once(handle.server, "close");
    handle.close();
    await closed;
    handle = undefined;
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Rec = Record<string, any>;
function records(): Rec[] {
  return existsSync(logfile) ? readFileSync(logfile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}
const spawns = () => records().filter((r) => r.conversationId);
const prompts = () => records().filter((r) => r.stdin).map((r) => r.stdin.message.content as string);

async function start(verifyCli = false) {
  handle = await startApiServer({ engine: "agy", nativeTools: true, verifyCli, host: target, port: 0, workingDir: dir });
  return `http://${target}:${handle.port}`;
}

function chat(url: string, text: string, tools: unknown[] = TOOLS, messages?: unknown[]) {
  return fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: gemini, stream: true, tools, messages: messages ?? [{ role: "user", content: text }] }),
  });
}

/** The SSE body: streamed content, tool calls, the last finish reason and any in-stream error. */
async function sse(response: Response) {
  const events = (await response.text()).split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
  const calls: Array<{ name: string; args: string }> = [];
  for (const e of events) {
    for (const tc of e.choices?.[0]?.delta?.tool_calls ?? []) {
      calls[tc.index] ??= { name: "", args: "" };
      if (tc.function?.name) calls[tc.index].name = tc.function.name;
      calls[tc.index].args += tc.function?.arguments ?? "";
    }
  }
  return {
    content: events.map((e) => e.choices?.[0]?.delta?.content ?? "").join(""),
    calls,
    finish: events.map((e) => e.choices?.[0]?.finish_reason).filter(Boolean).at(-1),
    error: events.find((e) => e.error)?.error,
  };
}

/** A JSON Pointer (RFC 6901) of path segments: ~ is escaped as ~0 and / as ~1. */
const pointerOf = (path: string[]) => path.map((s) => "/" + s.replace(/~/g, "~0").replace(/\//g, "~1")).join("");

/** The description annotations in `original` that are gone from `fitted`, found by walking both (objects and arrays) in order, depth first. */
function removedNotes(original: unknown, fitted: unknown, path: string[] = []): Array<{ pointer: string; text: string }> {
  if (typeof original !== "object" || original === null) return [];
  const fit = (typeof fitted === "object" && fitted !== null ? fitted : {}) as Rec;
  const out: Array<{ pointer: string; text: string }> = [];
  for (const [key, value] of Object.entries(original)) {
    const here = [...path, key];
    if (key === "description" && typeof value === "string" && !(key in fit)) out.push({ pointer: pointerOf(here), text: value });
    else out.push(...removedNotes(value, fit[key], here));
  }
  return out;
}

/** The note line the reference holds for one removed annotation. */
const noteLine = (n: { pointer: string; text: string }) => `- ${JSON.stringify(n.pointer)}: ${JSON.stringify(n.text)}`;

/** The entries of a reference, each beginning with its "## " heading. */
const entriesOf = (reference: string) => reference.split("\n\n## ").slice(1).map((e) => "## " + e);

describe("fitting agy's tool-definition budget", () => {
  it("fits a list shaped like a real agent's under the cap, with a reference holding exactly what was left out of each altered tool", () => {
    const tools = syntheticTools();
    expect(tools).toHaveLength(77);
    const before = agyToolBytes(tools);
    expect(before).toBeGreaterThan(70_000);
    const fitted = fitAgyTools(tools)!;
    expect(fitted).not.toBeNull();
    console.log(`synthetic list: ${fitted.bytesBefore} bytes before, ${fitted.bytesAfter} after, ${fitted.altered.length} of ${tools.length} tools altered`);
    expect(fitted.bytesBefore).toBe(before);
    expect(fitted.bytesAfter).toBeLessThanOrEqual(AGY_TOOL_BUDGET_BYTES);
    expect(agyToolBytes(fitted.tools)).toBe(fitted.bytesAfter);
    expect(fitted.tools.map((t) => t.function.name)).toEqual(tools.map((t) => t.function.name));
    const altered = new Set(fitted.altered);
    expect(altered.size).toBeGreaterThan(0);
    expect(fitted.reference.split("\n\n## ")[0].startsWith("# Tool reference")).toBe(true);
    expect(fitted.reference).not.toMatch(/"(type|enum|required)":/);
    const entries = entriesOf(fitted.reference);
    expect(entries).toHaveLength(altered.size);
    expect(entries.map((e) => e.split("\n")[0])).toEqual(fitted.altered.map((n) => `## ${AGY_NATIVE_TOOL_PREFIX}${n}`));
    let rawBytes = 0;
    let sample: string | undefined;
    fitted.tools.forEach((t, i) => {
      const orig = tools[i].function as { name: string; description: string; parameters: unknown };
      const descChanged = t.function.description !== orig.description;
      const schemaChanged = JSON.stringify(t.function.parameters) !== JSON.stringify(orig.parameters);
      expect(altered.has(orig.name)).toBe(descChanged || schemaChanged);
      expect(t.function.parameters).toEqual(schemaChanged ? stripSchemaDescriptions(orig.parameters) : orig.parameters);
      const notes = removedNotes(orig.parameters, t.function.parameters);
      expect(notes.length > 0).toBe(schemaChanged);
      if (!descChanged && !schemaChanged) {
        expect(fitted.reference.includes(`## ${AGY_NATIVE_TOOL_PREFIX}${orig.name}\n`)).toBe(false);
        return;
      }
      const entry = entries[fitted.altered.indexOf(orig.name)];
      const kept = descChanged ? t.function.description.slice(0, -AGY_CUT_POINTER.length) : orig.description;
      if (descChanged) {
        expect(t.function.description.endsWith(AGY_CUT_POINTER)).toBe(true);
        expect(Array.from(t.function.description).length).toBeGreaterThanOrEqual(AGY_MIN_DESCRIPTION_CHARS);
        expect(orig.description.startsWith(kept)).toBe(true);
      }
      const suffix = descChanged ? orig.description.slice(kept.length) : "";
      const noteLines = notes.map(noteLine);
      const expected = [
        `## ${AGY_NATIVE_TOOL_PREFIX}${orig.name}`,
        ...(suffix ? [`Description continues: ${suffix}`] : []),
        ...(noteLines.length > 0 ? [noteLines.join("\n")] : []),
      ].join("\n\n");
      expect(entry).toBe(expected);
      // The suffix as emitted, read back out of the entry, completes the shortened description.
      const noteBlock = noteLines.length > 0 ? "\n\n" + noteLines.join("\n") : "";
      expect(entry.endsWith(noteBlock)).toBe(true);
      const body = entry.slice(0, entry.length - noteBlock.length);
      const marker = "\n\nDescription continues: ";
      let emitted = "";
      if (descChanged) {
        expect(body.includes(marker)).toBe(true);
        emitted = body.slice(body.indexOf(marker) + marker.length);
        expect(kept + emitted).toBe(orig.description);
      } else {
        expect(body).toBe(`## ${AGY_NATIVE_TOOL_PREFIX}${orig.name}`);
      }
      rawBytes += Buffer.byteLength(emitted, "utf8") + notes.reduce((sum, n) => sum + Buffer.byteLength(n.text, "utf8"), 0);
      if (schemaChanged) expect(fitted.reference).not.toContain(JSON.stringify(orig.parameters));
      if (!sample && descChanged && notes.length > 0) sample = entry;
    });
    expect(Buffer.byteLength(fitted.reference, "utf8")).toBeLessThanOrEqual(512 + 768 * altered.size + rawBytes);
    if (sample) console.log(`sample reference entry (synthetic):\n${sample.slice(0, 1500)}`);
  });

  /** One tool whose schema holds notes at escaped, nested and array paths; the cap fits it only with its notes removed. */
  const probe = {
    type: "function",
    function: {
      name: "probe",
      description: "Short.",
      parameters: {
        type: "object",
        description: "Root note.",
        properties: {
          city: { type: "string", description: 'City, "quoted".' },
          "a/b": { type: "string", description: "Slash." },
          "t~": { type: "string", description: "Tilde." },
          v: { anyOf: [{ type: "string", description: "First." }, { type: "number" }] },
        },
      },
    },
  };
  const strippedProbe = { ...probe, function: { ...probe.function, parameters: stripSchemaDescriptions(probe.function.parameters) } };

  it("pins the pointer and text of each removed note in a reference entry", () => {
    const fitted = fitAgyTools([probe], agyToolBytes([strippedProbe]))!;
    expect(fitted.altered).toEqual(["probe"]);
    const entries = entriesOf(fitted.reference);
    expect(entries).toEqual([
      [
        "## mcp_c_probe",
        "",
        '- "/description": "Root note."',
        '- "/properties/city/description": "City, \\"quoted\\"."',
        '- "/properties/a~1b/description": "Slash."',
        '- "/properties/t~0/description": "Tilde."',
        '- "/properties/v/anyOf/0/description": "First."',
      ].join("\n"),
    ]);
  });

  it("gives no entry to an unaltered tool in a mixed list", () => {
    const mixed = [TOOLS[0], probe];
    const fitted = fitAgyTools(mixed, agyToolBytes([TOOLS[0], strippedProbe]))!;
    expect(fitted.altered).toEqual(["probe"]);
    expect(entriesOf(fitted.reference).map((e) => e.split("\n")[0])).toEqual(["## mcp_c_probe"]);
    expect(fitted.reference).not.toContain("## mcp_c_get_weather");
    expect(fitted.tools[0]).toEqual(TOOLS[0]);
  });

  it("returns an empty reference when no tool is altered", () => {
    const fitted = fitAgyTools(TOOLS)!;
    expect(fitted.altered).toEqual([]);
    expect(fitted.reference).toBe("");
    expect(fitAgyTools(TOOLS, agyToolBytes(TOOLS))!.reference).toBe("");
  });

  it("removes description annotations but keeps a parameter named description, types, enums, required lists and nesting", () => {
    const tool = syntheticTools()[0].function.parameters;
    expect(stripSchemaDescriptions(tool)).toEqual({
      type: "object",
      properties: {
        query: { type: "string" },
        options: {
          type: "object",
          properties: { limit: { type: "integer", minimum: 1 }, mode: { type: "string", enum: ["fast", "full", "dry-run"] } },
        },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { description: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
            required: ["description"],
          },
        },
      },
      required: ["query"],
    });
  });

  it("refuses a list that cannot fit, and a tool with a toolSummary parameter", () => {
    const huge = [{ type: "function", function: { name: "pick", description: "Pick one.", parameters: { type: "object", properties: { v: { type: "string", enum: Array.from({ length: 6000 }, (_, i) => `value-${i}`) } } } } }];
    expect(fitAgyTools(huge)).toBeNull();
    expect(agyNativeToolsIneligible({ stream: true, messages: [], tools: huge } as never)).toMatch(/budget/);
    const summary = [{ type: "function", function: { name: "note", parameters: { type: "object", properties: { toolSummary: { type: "string" } } } } }];
    expect(agyNativeToolsIneligible({ stream: true, messages: [], tools: summary } as never)).toMatch(/toolSummary/);
    expect(agyNativeToolsIneligible({ stream: true, messages: [], tools: syntheticTools() } as never)).toBeNull();
  });

  it("names offered tools in the history as each engine's model sees them", () => {
    expect(nativeHistoryName(["get_weather"])("get_weather")).toBe("mcp__c__get_weather");
    expect(nativeHistoryName(["get_weather"], AGY_NATIVE_TOOL_PREFIX)("get_weather")).toBe("mcp_c_get_weather");
    expect(nativeHistoryName(["get_weather"], AGY_NATIVE_TOOL_PREFIX)("other")).toBe("other");
  });
});

describe("the agy adapter in native client-tool mode", () => {
  it("writes the eager MCP config, the hooks, deny-all settings and a tool-less agent into the run directory", async () => {
    const files = createNativeToolDir(TOOLS);
    try {
      const lines: Rec[] = [];
      const query = createAgyQueryFn(bin, { getDefaultModel: () => gemini });
      for await (const line of query({
        prompt: "NATIVE_NONE",
        options: { model: gemini, mcpServers: files.mcpServers, clientToolsNative: { serverName: "c", toolNames: ["get_weather", "file_write"] } },
      })) lines.push(line);
      const [run] = spawns();
      const server = JSON.parse(run.mcpConfig).mcpServers.c;
      expect(server.command).toBe(process.execPath);
      expect(server.args[0]).toBe(files.serverPath);
      expect(server.args[1]).toBe(join(run.cwd, "tools.json"));
      expect(server.args[2]).toBe(files.logPath);
      expect(server.tools).toEqual({ get_weather: { eager: true }, file_write: { eager: true } });
      const hooks = JSON.parse(run.hooks)["otterly-capture"];
      expect(hooks.PreToolUse[0].matcher).toBe("*");
      expect(hooks.PreToolUse[0].hooks[0].command).toMatch(new RegExp(`^${process.execPath} \\S+pre-tool\\.mjs \\S+hooks\\.ndjson$`));
      expect(hooks.PreInvocation[0].command).toMatch(new RegExp(`^${process.execPath} \\S+pre-invocation\\.mjs \\S+hooks\\.ndjson$`));
      expect(run.hookScriptsExist).toBe(true);
      expect(run.settings).toBe(settings);
      expect(run.agent).toBe(header + "You are a helpful assistant." + "\n\n" + SUMMARY_RULE);
      expect(run.servedTools).toEqual(TOOLS);
      expect(lines[0]).toMatchObject({ type: "system", subtype: "init", tools: ["mcp__c__get_weather", "mcp__c__file_write"], mcp_servers: [{ name: "c", status: "connected" }], permissionMode: "dontAsk" });
      expect(lines.at(-1)).toMatchObject({ type: "result", subtype: "success" });
      expect(existsSync(run.cwd)).toBe(false);
    } finally {
      removeNativeToolDir(files.dir);
    }
  });

  it("refuses MCP servers without native mode, and native mode in a Session", async () => {
    const query = createAgyQueryFn(bin, { getDefaultModel: () => gemini });
    expect(() => query({ prompt: "x", options: { mcpServers: { c: { command: "node", args: ["a", "b", "c"] } } } })).toThrow(/native client-tool/);
    const files = createNativeToolDir(TOOLS);
    try {
      const turns = (async function* () { yield { type: "user", message: { role: "user", content: "x" } }; })();
      expect(() => query({ prompt: turns, options: { mcpServers: files.mcpServers, clientToolsNative: { serverName: "c", toolNames: ["get_weather", "file_write"] } } }))
        .toThrow(/one-shot/);
    } finally {
      removeNativeToolDir(files.dir);
    }
    expect(spawns()).toHaveLength(0);
  });
});

describe("native client-tool mode through /v1/chat/completions on agy", () => {
  it("starts with native mode on and verifies it with a probe call", async () => {
    const banner = vi.spyOn(console, "log");
    await start(true);
    expect(banner.mock.calls.flat().join("\n")).toContain("Client tools  : native (isolation verified)");
    expect(prompts().some((p) => /^Call the tool otterly_probe once/.test(p))).toBe(true);
    const probeRun = spawns().find((s) => s.mcpConfig);
    expect(JSON.parse(probeRun!.mcpConfig).mcpServers.c.tools).toEqual({ otterly_probe: { eager: true } });
  });

  it("streams text before a call, then returns the call with the hook's arguments and finish_reason tool_calls", async () => {
    const out = await sse(await chat(await start(), "NATIVE_ONE"));
    expect(out.error).toBeUndefined();
    expect(out.content).toBe("Checking the weather.");
    expect(out.calls).toEqual([{ name: "get_weather", args: '{"city":"Lisbon"}' }]);
    expect(out.finish).toBe("tool_calls");
  });

  it("returns several calls in order, with full arguments where the stream's copy is trimmed, and no toolSummary", async () => {
    expect(LONG.length).toBeGreaterThan(500);
    const out = await sse(await chat(await start(), "NATIVE_MANY"));
    expect(out.calls.map((c) => c.name)).toEqual(["get_weather", "file_write"]);
    expect(JSON.parse(out.calls[0].args)).toEqual({ city: "Lisbon" });
    expect(JSON.parse(out.calls[1].args)).toEqual({ filePath: "notes/a.md", content: LONG });
    expect(out.finish).toBe("tool_calls");
  });

  it("ends a turn without calls with stop", async () => {
    const out = await sse(await chat(await start(), "NATIVE_NONE"));
    expect(out).toMatchObject({ content: "No tool needed.", calls: [], finish: "stop" });
  });

  it("lets a turn that touched only agy's own tool go on to its next model call", async () => {
    const out = await sse(await chat(await start(), "NATIVE_INTERNAL"));
    expect(out).toMatchObject({ content: "Done without tools.", calls: [], finish: "stop" });
    expect(records().find((r) => r.invocation === 1)?.output).toEqual({});
  });

  it.each(["NATIVE_MISMATCH", "NATIVE_TEXT_AFTER", "NATIVE_BAD_LOG"])("drops the stream for a retry on %s", async (sentinel) => {
    const url = await start();
    await expect((async () => (await chat(url, sentinel)).text())()).rejects.toThrow();
  });

  it("ends with an in-stream 502 when a call reached the placeholder server", async () => {
    const out = await sse(await chat(await start(), "NATIVE_REACH"));
    expect(out.error).toMatchObject({ code: 502 });
    expect(out.calls).toEqual([]);
  });

  it("ends with an isolation error when a client tool step is not refused", async () => {
    const out = await sse(await chat(await start(), "NATIVE_NOT_DENIED"));
    expect(out.error).toMatchObject({ code: 502, message: expect.stringMatching(/not refused/) });
  });

  it.each([
    ["NATIVE_REJECT_FOUR", 4, ""],
    ["NATIVE_REJECT_FIVE", 5, ""],
    ["NATIVE_REJECT_WITH_TEXT", 4, "Retrying with summaries."],
  ])("returns the hook's calls in order after agy rejects the client steps on %s", async (sentinel, count, text) => {
    const written = vi.spyOn(process.stdout, "write");
    const response = await chat(await start(), sentinel);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("data: [DONE]");
    const out = await sse(new Response(body));
    expect(out.error).toBeUndefined();
    expect(out.finish).toBe("tool_calls");
    expect(out.content).toBe(text);
    expect(out.calls.map((c) => c.name)).toEqual(Array.from({ length: count }, () => "file_write"));
    out.calls.forEach((c, i) => expect(JSON.parse(c.args)).toEqual({ filePath: `notes/${i + 1}.md`, content: LONG }));
    expect(spawns()).toHaveLength(1);
    const lines = written.mock.calls
      .map((c) => String(c[0]))
      .flatMap((s) => s.split("\n"))
      .filter((l) => l.includes("stream_dropped_for_retry"));
    expect(lines).toHaveLength(0);
  });

  it.each([
    ["NATIVE_MIXED_BATCH", "mixes hook-denied"],
    ["NATIVE_UNMATCHED_ERROR", "no hook record and no invalid-arguments rejection"],
    ["NATIVE_BAD_STEP_IDX", "has no matching client step"],
    ["NATIVE_DUP_STEP_IDX", "duplicate stepIdx"],
    ["NATIVE_DUP_CALL_ID", "duplicate toolCall.id"],
    ["NATIVE_MISSING_STEP_INDEX", "missing or invalid step index"],
    ["NATIVE_MISSING_HOOK_INDEX", "missing or invalid stepIdx"],
    ["NATIVE_HOOK_NAME_MISMATCH", "mcp_c_get_weather"],
  ])("drops the stream for a retry, naming the reason, on %s", async (sentinel, reason) => {
    const written = vi.spyOn(process.stdout, "write");
    const url = await start();
    await expect((async () => (await chat(url, sentinel)).text())()).rejects.toThrow();
    expect(spawns()).toHaveLength(1);
    const lines = written.mock.calls
      .map((c) => String(c[0]))
      .flatMap((s) => s.split("\n"))
      .filter((l) => l.includes("stream_dropped_for_retry"));
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]);
    expect(entry.message).toBe("stream_dropped_for_retry");
    expect(String(entry.reason)).toContain(reason);
    if (sentinel === "NATIVE_HOOK_NAME_MISMATCH") expect(String(entry.reason)).toContain("mcp_c_file_write");
  });

  it("carries the toolSummary instruction in a native agent file and not in a non-native one", async () => {
    const url = await start();
    await sse(await chat(url, "NATIVE_NONE"));
    const native = spawns().find((s) => s.mcpConfig)!;
    expect(native.agent).toContain(SUMMARY_RULE);
    await sse(await chat(url, "plain question", []));
    const plain = spawns().find((s) => s.mcpConfig === undefined)!;
    expect(plain.agent).not.toContain(SUMMARY_RULE);
  });

  it("serves a list that needed fitting whole, with the fitted reference in the agent file", async () => {
    const tools = syntheticTools();
    const fitted = fitAgyTools(tools)!;
    expect(fitted.reference).not.toBe("");
    const out = await sse(await chat(await start(), "NATIVE_NONE", tools));
    expect(out.finish).toBe("stop");
    const run = spawns().find((s) => s.mcpConfig)!;
    expect(run.servedTools.map((t: Rec) => t.function.name)).toEqual(tools.map((t) => t.function.name));
    expect(Object.keys(JSON.parse(run.mcpConfig).mcpServers.c.tools)).toHaveLength(tools.length);
    expect(run.agent).toContain(fitted.reference);
    expect(run.agent.split("# Tool reference")).toHaveLength(2);
    for (const t of tools) {
      expect(run.agent).not.toContain(JSON.stringify(t.function.parameters, null, 2));
    }
  });

  it.each([
    ["a toolSummary parameter", [{ type: "function", function: { name: "note", parameters: { type: "object", properties: { toolSummary: { type: "string" } } } } }]],
    ["a list that cannot fit", [{ type: "function", function: { name: "pick", parameters: { type: "object", properties: { v: { type: "string", enum: Array.from({ length: 6000 }, (_, i) => `value-${i}`) } } } } }]],
  ])("falls back to the text path for %s", async (label, tools) => {
    const out = await sse(await chat(await start(), "plain question", tools));
    if (label === "a list that cannot fit") {
      // The oversized list is served by the text path, which sends the fixed fallback prompt on stdin.
      expect(out.finish).toBe("stop");
      expect(prompts()).toEqual(["Respond to the last message of the conversation above."]);
      expect(spawns()[0].agent).toContain("\nCurrent message:\n");
      expect(spawns()[0].agent).toContain("=== USER REQUEST ===\nplain question");
      expect(spawns()[0].agent).toContain("=== REMINDER ===");
    } else {
      expect(out).toMatchObject({ content: "text-path reply\n", finish: "stop" });
    }
    expect(spawns().every((s) => s.mcpConfig === undefined)).toBe(true);
  });

  it("names offered tools in the history, held in the agent file, as mcp_c_x", async () => {
    const url = await start();
    const out = await sse(await chat(url, "", TOOLS, [
      { role: "user", content: "What is the weather in Lisbon?" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Lisbon"}' } }] },
      { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "Sunny, 21 C" },
      { role: "user", content: "NATIVE_NONE" },
    ]));
    expect(out.finish).toBe("stop");
    // The history travels in the spawned agent's file; stdin carries only the latest message.
    expect(prompts()).toEqual(["NATIVE_NONE"]);
    const agent = spawns().find((s) => s.mcpConfig)!.agent as string;
    expect(agent).toContain('called function(s):\n- mcp_c_get_weather({"city":"Lisbon"}) (call id call_1)');
    expect(agent).toContain("[Result of function mcp_c_get_weather (call id call_1)]: Sunny, 21 C");
    expect(agent).not.toContain("[Previous assistant response]: called function(s)");
    expect(agent).not.toContain("mcp__c__");
  });

  it("puts long native history after the Tool reference and sends only the latest turn", async () => {
    const tools = syntheticTools();
    const fitted = fitAgyTools(tools)!;
    expect(fitted.reference).not.toBe("");
    const earlierUser = "Earlier " + "x".repeat(200000);
    const out = await sse(await chat(await start(), "", tools, [
      { role: "system", content: "Answer tersely." },
      { role: "user", content: earlierUser },
      { role: "assistant", content: "Earlier reply" },
      { role: "user", content: "Another question" },
      { role: "assistant", content: "Another reply" },
      { role: "user", content: "NATIVE_NONE" },
    ]));
    expect(out.finish).toBe("stop");
    const run = spawns().find((s) => s.mcpConfig)!;
    expect(run.agent).toBe(
      header + "Answer tersely." + "\n\n" + SUMMARY_RULE + "\n\n" + fitted.reference + "\n\n# Previous conversation context\n" +
      [earlierUser, "[Previous assistant response]: Earlier reply", "Another question", "[Previous assistant response]: Another reply"].join("\n\n"),
    );
    expect(prompts()).toEqual(["NATIVE_NONE"]);
  });

  it("keeps consecutive trailing native tool results together on stdin", async () => {
    const out = await sse(await chat(await start(), "", TOOLS, [
      { role: "user", content: "Weather and a file, please." },
      { role: "assistant", content: null, tool_calls: [
        { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Lisbon"}' } },
        { id: "call_2", type: "function", function: { name: "file_write", arguments: '{"filePath":"a.md","content":"x"}' } },
      ] },
      { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "A" },
      { role: "tool", tool_call_id: "call_2", name: "file_write", content: "B" },
    ]));
    expect(out.error).toBeUndefined();
    expect(prompts()).toEqual(["[Result of function mcp_c_get_weather (call id call_1)]: A\n\n[Result of function mcp_c_file_write (call id call_2)]: B"]);
    const agent = spawns().find((s) => s.mcpConfig)!.agent as string;
    expect(agent).toContain("called function(s):\n- mcp_c_get_weather(");
    expect(agent).not.toContain("[Previous assistant response]: called function(s)");
    expect(agent).not.toContain("[Result of function");
  });

  it("ends with an in-stream 502 naming the tool when agy rejects a tool's schema, with no retry and no breaker failure", async () => {
    const failure = vi.spyOn(CircuitBreaker.prototype, "onFailure");
    const written = vi.spyOn(process.stdout, "write");
    const url = await start();
    const response = await chat(url, "NATIVE_SCHEMA_REJECTED");
    expect(response.status).toBe(200);
    const body = await response.text();
    const out = await sse(new Response(body));
    expect(out.error).toMatchObject({ code: 502, message: 'The Antigravity CLI rejected the schema for tool "get_weather".' });
    expect(out.calls).toEqual([]);
    expect(out.finish).toBeUndefined();
    expect(body).toContain("data: [DONE]");
    // One spawn: the request was neither retried nor dropped for a retry.
    expect(spawns()).toHaveLength(1);
    expect(failure).not.toHaveBeenCalled();
    const lines = written.mock.calls
      .map((c) => String(c[0]))
      .flatMap((s) => s.split("\n"))
      .filter((l) => l.includes("agy_tool_schema_rejected"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ level: "warn", message: "agy_tool_schema_rejected", tool: "get_weather" });
  });
});
