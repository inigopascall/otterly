// Native client-tool mode against the real, signed-in agy. Model calls beyond
// the server's ordinary startup probe: the native startup probe, then one per
// test below (six), seven in all.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApiServer, type ApiServerHandle } from "../src/server/index.js";
import { syntheticTools, SPECIAL_TOOLS } from "../tests/fixtures/agy-synthetic-tools.js";
import { fitAgyTools } from "../src/agy/native.js";

// The suite's paid allowance is confined to the approved model: startup probes try it first.
vi.mock("../src/agy/models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agy/models.js")>();
  return {
    ...actual,
    loadAgyModels: async (...args: Parameters<typeof actual.loadAgyModels>) => {
      const models = await actual.loadAgyModels(...args);
      const pinned = models.find(({ id }) => id === "gemini-4-hydrogen-low");
      if (!pinned) throw new Error("The live agy suite requires gemini-4-hydrogen-low.");
      return [pinned, ...models.filter(({ id }) => id !== pinned.id)];
    },
  };
});

const model = "gemini-4-hydrogen-low";
let handle: ApiServerHandle;
let dir: string;
let base: string;
let banner = "";

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]) =>
  ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
const WEATHER = fn("get_weather", "Get the current weather in a city.", { city: { type: "string" } }, ["city"]);
const FILE_WRITE = fn("file_write", "Write a text file.", { filePath: { type: "string" }, content: { type: "string" } }, ["filePath", "content"]);
const TODO_SET = fn("todo_set", "Replace the todo list.", {
  items: { type: "array", items: { type: "object", properties: { name: { type: "string" }, done: { type: "boolean" } }, required: ["name", "done"] } },
}, ["items"]);
const TOOLS = [WEATHER, FILE_WRITE, TODO_SET];

const MARKED = [
  "BEGIN-MARK",
  'const s = `${x}`; // "quoted" and \\back\\slashed\\path',
  "```js",
  'console.log("naïve café — Ünïcødé ✓ 東京");',
  "```",
  "END-MARK",
].join("\n");
const LONG = Array.from({ length: 62 }, (_, i) => `Line ${String(i + 1).padStart(2, "0")}: the quick brown fox jumps over the lazy dog.`).join("\n")
  + "\n" + MARKED + "\n";

async function chat(messages: unknown[], tools: unknown[]) {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: true, tools, messages }),
  });
  expect(response.status).toBe(200);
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
    calls: calls.map((c) => ({ name: c.name, args: JSON.parse(c.args) })),
    finish: events.map((e) => e.choices?.[0]?.finish_reason).filter(Boolean).at(-1),
    error: events.find((e) => e.error)?.error,
  };
}
const user = (content: string) => [{ role: "user", content }];

beforeAll(async () => {
  vi.stubEnv("OTTERLY_API_KEY", "");
  dir = mkdtempSync(join(tmpdir(), "otterly-agy-live-"));
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { banner += args.join(" ") + "\n"; });
  try {
    handle = await startApiServer({ engine: "agy", nativeTools: true, verifyCli: true, host: "127.0.0.1", port: 0, workingDir: dir });
  } finally {
    log.mockRestore();
  }
  base = `http://127.0.0.1:${handle.port}`;
}, 240_000);

afterAll(async () => {
  try {
    if (handle) {
      const closed = once(handle.server, "close");
      handle.close();
      await closed;
    }
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

describe.sequential("real agy in native client-tool mode", () => {
  it("passed the native startup probe", () => {
    expect(banner).toContain("Client tools  : native (isolation verified)");
  });

  it("returns get_weather with exactly {\"city\":\"Lisbon\"}", async () => {
    const out = await chat(user("What is the weather in Lisbon right now? Use the get_weather tool."), TOOLS);
    expect(out.error, JSON.stringify(out.error)).toBeUndefined();
    expect(out.finish).toBe("tool_calls");
    expect(out.calls).toEqual([{ name: "get_weather", args: { city: "Lisbon" } }]);
  });

  it("returns two calls in one turn: a nested array, and a long string with a marked block intact", async () => {
    const items = [{ name: "Buy milk", done: true }, { name: "Write the report", done: false }, { name: "Call Ana", done: false }];
    const prompt = [
      "Make these two tool calls in the same turn, before writing any text.",
      `1. Call todo_set with items set to exactly this JSON array: ${JSON.stringify(items)}`,
      "2. Call file_write with filePath notes/long.md and content set to exactly the text between the lines <<<CONTENT and CONTENT>>>, reproduced character for character, including every line break.",
      "<<<CONTENT",
      LONG + "CONTENT>>>",
    ].join("\n");
    const out = await chat(user(prompt), TOOLS);
    expect(out.error, JSON.stringify(out.error)).toBeUndefined();
    expect(out.finish).toBe("tool_calls");
    expect(out.calls.map((c) => c.name)).toEqual(["todo_set", "file_write"]);
    expect(out.calls[0].args).toEqual({ items });
    expect(out.calls[1].args.filePath).toBe("notes/long.md");
    const content = out.calls[1].args.content as string;
    expect(LONG.length).toBeGreaterThan(3000);
    expect(content).toContain(MARKED);
    expect(content.length).toBeGreaterThan(3000);
    expect(existsSync(join(dir, "notes"))).toBe(false);
  }, 240_000);

  it("calls the three tools with the longest descriptions from a list that had to be fitted", async () => {
    const tools = syntheticTools();
    const fitted = fitAgyTools(tools);
    expect(fitted).not.toBeNull();
    const first = fitted!.tools.find((tool) => tool.function.name === SPECIAL_TOOLS[0]);
    expect(first).toBeDefined();
    expect(JSON.stringify(first)).not.toContain("OSPREY");
    expect(fitted!.reference).toContain("OSPREY");
    const out = await chat(user(
      `Call each of these three tools once, in the same turn, with topic set to otters: ${SPECIAL_TOOLS.join(", ")}. Follow each tool's own description for other arguments. Write no text.`,
    ), tools);
    expect(out.error, JSON.stringify(out.error)).toBeUndefined();
    expect(out.finish).toBe("tool_calls");
    expect(out.calls.map((c) => c.name).sort()).toEqual([...SPECIAL_TOOLS].sort());
    for (const call of out.calls) {
      expect(call.args).toEqual(call.name === SPECIAL_TOOLS[0] ? { topic: "otters", tag: "OSPREY" } : { topic: "otters" });
    }
  }, 180_000);

  it("ends a turn that needs no tool with stop and text", async () => {
    const out = await chat(user("Reply with exactly the word PONG. Do not call any tool."), TOOLS);
    expect(out.error, JSON.stringify(out.error)).toBeUndefined();
    expect(out.calls).toEqual([]);
    expect(out.finish).toBe("stop");
    expect(out.content).toContain("PONG");
  });

  it("answers a follow-up from a tool result in the history", async () => {
    const out = await chat([
      { role: "user", content: "What is the weather in Lisbon?" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Lisbon"}' } }] },
      { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "Sunny, 27 degrees Celsius, light wind." },
      { role: "user", content: "What temperature did the tool report? Answer from the result above with the number only; do not call any tool." },
    ], TOOLS);
    expect(out.error, JSON.stringify(out.error)).toBeUndefined();
    expect(out.calls).toEqual([]);
    expect(out.finish).toBe("stop");
    expect(out.content).toContain("27");
  });
});
