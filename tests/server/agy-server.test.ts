import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startApiServer, type ApiServerHandle } from "../../src/server/index.js";
import { parseAgyModels } from "../../src/agy/models.js";
import { createAgyQueryFn } from "../../src/agy.js";
import { ClaudeEngine } from "../../src/engine.js";
import { apiSessions } from "../../src/server/session-store.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-agy.mjs", import.meta.url));
const gemini = "gemini-4-hydrogen-low";
const geminiBase = "gemini-4-hydrogen";
const target = "127.0.0.1";
const future = "2099-01-01T01:00:00Z";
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
  vi.unstubAllEnvs();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function start(verifyCli = false) {
  handle = await startApiServer({ engine: "agy", verifyCli, host: target, port: 0, workingDir: dir });
  return `http://${target}:${handle.port}`;
}
function chat(url: string, text: string, stream = false) {
  return fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: text }], stream }),
  });
}
function records(): { argv?: string[]; agent?: string; conversationId?: string; stdin?: {message:{content:string}} }[] {
  return existsSync(logfile) ? readFileSync(logfile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}
function usage(groups: unknown[]) {
  vi.stubEnv("FAKE_AGY_USAGE", JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } }));
}
const weekly = { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: .914, reset_time: future };
const five = { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "session", remaining_fraction: .75, reset_time: future };
const group = (buckets: unknown[], name = "Gemini Models") => ({ name, description: `${name} description`, buckets });
const window = (utilization: number, resets_at: string | null = new Date(future).toISOString()) => ({ utilization, resets_at });
const bucket = (b: {id:string; name:string; window:string}, utilization: number, reset?: string | null) => ({ id: b.id, name: b.name, window: b.window, ...window(utilization, reset) });
const meta = (groups: unknown[]) => ({ engine: "agy", source: "usage_command", observed_at: expect.any(String), status: null, limited_until: null, live_error: null, config_dir: null, account: null, groups });

it("rejects an invalid OTTERLY_ENGINE before touching the agy CLI", async () => {
  await expect(startApiServer({ engine: "bogus", verifyCli: false })).rejects.toThrow(/OTTERLY_ENGINE/);
  expect(records()).toEqual([]);
});

it("parses agy models and exposes the same catalog in OpenAI and Ollama discovery", async () => {
  expect(parseAgyModels(`Fetching available models...\r\nnope\r\n${gemini}\tGemini Low\r\n${gemini}\tDuplicate\r\n${geminiBase}\tGemini\r\n`)).toEqual([
    { id: gemini, label: "Gemini Low", contextWindow: 1_048_576 },
    { id: geminiBase, label: "Gemini", contextWindow: 1_048_576 },
  ]);
  const url = await start();
  const models = await (await fetch(`${url}/v1/models`)).json();
  expect(models).toEqual({ object: "list", data: [gemini, geminiBase].map((id) => ({ id, object: "model", created: expect.any(Number), owned_by: "google" })) });
  const tags = await (await fetch(`${url}/api/tags`)).json();
  expect(tags.models.map((m: { model: string }) => m.model)).toEqual([gemini, geminiBase]);
});

it("verifies startup through an isolated low-turn probe and seeds quota", async () => {
  const url = await start(true);
  expect((await (await fetch(`${url}/api/quota`)).json()).seven_day.utilization).toBe(8.6);
  expect(records().filter((e) => e.argv?.[0] === "usage")).toHaveLength(1);
  expect(records().find((e) => e.stdin)?.stdin?.message.content).toBe("Reply with only the word OK.");
});

it("refuses startup when usage is unparseable", async () => {
  vi.stubEnv("FAKE_AGY_USAGE", "not json");
  await expect(start(true)).rejects.toThrow(/startup check failed: agy usage printed no JSON/);
  expect(records().filter((e) => e.conversationId)).toHaveLength(0);
});

it("sends a non-exhaustion error in-stream instead of a success finish", async () => {
  const url = await start();
  const response = await chat(url, "ERROR", true);
  expect(response.status).toBe(200);
  const events = (await response.text()).split("\n").filter((s) => s.startsWith("data: {")).map((s) => JSON.parse(s.slice(6)));
  expect(events.find((e) => e.error)?.error).toMatchObject({ message: "Agy test failure", code: 500 });
  expect(events.some((e) => e.choices?.[0].finish_reason === "stop")).toBe(false);
});

it.each([true, false])("starts an exhaustion hold when streamed=%s and gates subsequent requests", async (stream) => {
  const url = await start(true);
  if (stream) {
    await expect((async () => (await chat(url, "EXHAUSTED", true)).text())()).rejects.toThrow();
  } else {
    const exhausted = await chat(url, "EXHAUSTED");
    expect(exhausted.status).toBe(429);
    expect((await exhausted.json()).error.message).toBe("Antigravity API error 429: 5-hour usage limit reached");
  }
  const blocked = await chat(url, "no new model run");
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
  const body = await blocked.json();
  expect(body.error.message).toMatch(/^Antigravity usage limit reached \(unknown\); resets at \d{4}-.*Z\.$/);
  expect(records().filter((e) => e.stdin).map((e) => e.stdin!.message.content)).toEqual(["Reply with only the word OK.", "EXHAUSTED"]);
});

it("returns exact weekly-only quota and leaves unrelated groups intact", async () => {
  usage([group([weekly])]);
  const url = await start();
  const res = await fetch(`${url}/api/quota`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ seven_day: window(8.6), otterly: meta([{ ...group([]), buckets: [bucket(weekly, 8.6)] }]) });
});

it("chooses the Gemini primary group, reports both windows and clears an expired reset", async () => {
  const other = { ...weekly, id: "other", remaining_fraction: .5 };
  const expired = { ...five, reset_time: "2000-01-01T00:00:00Z" };
  usage([group([other], "Other Models"), group([expired, weekly], "gEmInI Models")]);
  const url = await start();
  expect(await (await fetch(`${url}/api/quota`)).json()).toEqual({
    five_hour: window(0, null), seven_day: window(8.6), otterly: meta([
      { ...group([], "Other Models"), buckets: [bucket(other, 50)] },
      { ...group([], "gEmInI Models"), buckets: [bucket(expired, 0, null), bucket(weekly, 8.6)] },
    ]),
  });
});

it("returns only otterly with a diagnostic before any good quota result and preserves auth", async () => {
  vi.stubEnv("OTTERLY_API_KEY", "fake-test-key");
  vi.stubEnv("FAKE_AGY_USAGE", "not json");
  const url = await start();
  expect((await fetch(`${url}/api/quota`)).status).toBe(401);
  const res = await fetch(`${url}/api/quota`, { headers: { authorization: "Bearer fake-test-key" } });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ otterly: {
    engine: "agy", source: "none", observed_at: null, status: null, limited_until: null, live_error: "agy usage printed no JSON: not json", config_dir: null, account: null, groups: [],
  } });
});

it("keeps text-bridge instructions on stdin but sends its conversation history through the agent", async () => {
  const url = await start();
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [
        { role: "user", content: "Earlier user" },
        { role: "assistant", content: "Earlier reply" },
        { role: "user", content: "plain question" },
      ],
      tools: [{ type: "function", function: { name: "get_weather", description: "Weather", parameters: { type: "object", properties: {} } } }],
      stream: false,
    }),
  });
  expect(res.status).toBe(200);
  const spawns = records().filter((e) => e.conversationId);
  expect(spawns).toHaveLength(1);
  expect(spawns[0].agent).toMatch(/\n\n# Previous conversation context\nEarlier user\n\n\[Previous assistant response\]: Earlier reply$/);
  const text = records().find((e) => e.stdin)!.stdin!.message.content;
  expect(text).toContain("get_weather");
  expect(text).toContain("=== USER REQUEST ===\nplain question");
  expect(text).toContain("=== REMINDER ===");
  expect(text).not.toContain("Earlier user");
  expect(text).not.toContain("Earlier reply");
});

it("returns HTTP 413 before SSE headers for an oversized later agy Session turn", async () => {
  const url = await start();
  const session = new ClaudeEngine(undefined, createAgyQueryFn(bin, { getDefaultModel: () => gemini })).session();
  apiSessions.create("cap-fixture", { session });
  try {
    await session.send("short first");
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        session_id: "cap-fixture",
        stream: true,
        messages: [
          { role: "user", content: "Earlier user" },
          { role: "assistant", content: "Earlier reply" },
          { role: "user", content: "é".repeat(80_000) },
        ],
      }),
    });
    expect(res.status).toBe(413);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await res.json();
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toContain("150000");
    expect(records().filter((e) => e.conversationId)).toHaveLength(1);
    expect(records().filter((e) => e.stdin).map((e) => e.stdin!.message.content)).toEqual(["short first"]);
  } finally {
    apiSessions.delete("cap-fixture");
  }
});
