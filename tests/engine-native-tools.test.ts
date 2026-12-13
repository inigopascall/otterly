import { describe, it, expect } from "vitest";
import { ClaudeEngine, type QueryFn } from "../src/engine.js";
import { AgentError } from "../src/errors.js";
import type { AgentEvent, ClientToolCallEvent, EngineOptions } from "../src/types.js";

// Hand-written lines in the shapes the Claude CLI prints in a native
// client-tool run (stream-json with partial messages).

const NATIVE: EngineOptions = {
  permissionMode: "dontAsk",
  maxTurns: 1,
  mcpServers: { c: { type: "stdio", command: "node", args: ["server.mjs", "tools.json", "mcp.log.ndjson"] } },
  clientToolsNative: { serverName: "c", toolNames: ["read_files", "run_task"] },
};

type Line = Record<string, unknown>;

const init = (over: Line = {}): Line => ({
  type: "system",
  subtype: "init",
  cwd: "/work",
  session_id: "session-1",
  tools: ["mcp__c__read_files", "mcp__c__run_task"],
  mcp_servers: [{ name: "c", status: "connected", source: "dynamic" }],
  model: "claude-test",
  permissionMode: "dontAsk",
  slash_commands: [],
  skills: [],
  plugins: [],
  ...over,
});


const se = (event: Line): Line => ({ type: "stream_event", event, session_id: "session-1", parent_tool_use_id: null });
const messageStart = (): Line => se({
  type: "message_start",
  message: { id: "msg_1", type: "message", role: "assistant", content: [], stop_reason: null, usage: { input_tokens: 2, output_tokens: 1 } },
});
const blockStart = (index: number, content_block: Line): Line => se({ type: "content_block_start", index, content_block });
const toolStart = (index: number, id: string, name: string): Line => blockStart(index, { type: "tool_use", id, name, input: {}, caller: { type: "direct" } });
const delta = (index: number, d: Line): Line => se({ type: "content_block_delta", index, delta: d });
const jsonDelta = (index: number, partial_json: string): Line => delta(index, { type: "input_json_delta", partial_json });
const textDelta = (index: number, text: string): Line => delta(index, { type: "text_delta", text });
const thinkingDelta = (index: number, thinking: string): Line => delta(index, { type: "thinking_delta", thinking });
const blockStop = (index: number): Line => se({ type: "content_block_stop", index });
const messageDelta = (stop_reason: string): Line => se({ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 99 } });
const messageStop = (): Line => se({ type: "message_stop" });
const assistantToolUse = (id: string, name: string, input: Line): Line => ({
  type: "assistant",
  message: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "tool_use", id, name, input, caller: { type: "direct" } }], stop_reason: null },
  parent_tool_use_id: null,
  session_id: "session-1",
});
const toolResult = (id: string, isError: boolean): Line => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", content: "Permission to use this tool has been denied.", is_error: isError, tool_use_id: id }] },
  parent_tool_use_id: null,
  session_id: "session-1",
  tool_use_result: "Error: Permission to use this tool has been denied.",
});
const USAGE = { input_tokens: 2, cache_creation_input_tokens: 1132, cache_read_input_tokens: 0, output_tokens: 99 };
const maxTurnsResult = (): Line => ({
  type: "result",
  subtype: "error_max_turns",
  is_error: true,
  num_turns: 2,
  stop_reason: "tool_use",
  session_id: "session-1",
  total_cost_usd: 0.0123,
  duration_ms: 2100,
  usage: USAGE,
  permission_denials: [{ tool_name: "mcp__c__read_files", tool_use_id: "toolu_a" }, { tool_name: "mcp__c__run_task", tool_use_id: "toolu_b" }],
  terminal_reason: "max_turns",
  errors: ["Reached maximum number of turns (1)"],
});

// Call A's arguments hold a literal backslash-u escape, split mid-token. The
// assistant line shows it already turned into the character it names.
const BS = String.fromCharCode(92); // one backslash character
const A_FRAGMENTS = ["", '{"comm', `and": "printf '${BS}${BS}u20`, `19s'", "paths": ["/tmp/a.txt"]}`];
const B_FRAGMENTS = ["", '{"subagentId": "code-', `runner", "prompt": "Run ${BS}"ls`, `${BS}""}`];

const toolTurn = (): Line[] => [
  init(),
  { type: "system", subtype: "status", status: "requesting", session_id: "session-1" },
  messageStart(),
  blockStart(0, { type: "thinking", thinking: "" }),
  thinkingDelta(0, "Reading the "),
  thinkingDelta(0, "files."),
  blockStop(0),
  blockStart(1, { type: "text", text: "" }),
  textDelta(1, "Let me "),
  textDelta(1, "look."),
  blockStop(1),
  toolStart(2, "toolu_a", "mcp__c__read_files"),
  ...A_FRAGMENTS.map((f) => jsonDelta(2, f)),
  assistantToolUse("toolu_a", "mcp__c__read_files", { command: "printf '\u2019s'", paths: ["/tmp/a.txt"] }),
  { type: "system", subtype: "permission_denied", tool_name: "mcp__c__read_files", tool_use_id: "toolu_a", session_id: "session-1" },
  blockStop(2),
  toolResult("toolu_a", true),
  toolStart(3, "toolu_b", "mcp__c__run_task"),
  ...B_FRAGMENTS.map((f) => jsonDelta(3, f)),
  assistantToolUse("toolu_b", "mcp__c__run_task", { subagentId: "code-runner", prompt: 'Run "ls"' }),
  blockStop(3),
  toolResult("toolu_b", true),
  messageDelta("tool_use"),
  messageStop(),
  { type: "rate_limit_event", rate_limit_info: { status: "allowed" } },
  maxTurnsResult(),
];

const textTurn = (): Line[] => [
  init(),
  messageStart(),
  blockStart(0, { type: "text", text: "" }),
  textDelta(0, "Hello"),
  textDelta(0, " there."),
  blockStop(0),
  { type: "assistant", message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "Hello there." }] }, session_id: "session-1" },
  messageDelta("end_turn"),
  messageStop(),
  { type: "result", subtype: "success", is_error: false, result: "Hello there.", total_cost_usd: 0.001, duration_ms: 900, session_id: "session-1", usage: { input_tokens: 5, output_tokens: 3 } },
];

interface FakeOpts {
  throwAfter?: Error;
  seen?: Array<Record<string, unknown>>;
  called?: { n: number };
}

function queryOf(lines: Line[], fake: FakeOpts = {}): QueryFn {
  return ({ options }) => {
    fake.seen?.push(options);
    if (fake.called) fake.called.n++;
    return (async function* () {
      for (const line of lines) yield line;
      if (fake.throwAfter) throw fake.throwAfter;
    })();
  };
}

async function drain(iter: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of iter) out.push(e);
  return out;
}

const failure = (p: Promise<unknown>): Promise<unknown> => p.then(() => null, (e) => e);
const callsOf = (events: AgentEvent[]) => events.filter((e): e is ClientToolCallEvent => e.type === "client_tool_call");
const deltasOf = (events: AgentEvent[], type: "text_delta" | "thinking_delta") =>
  events.filter((e) => e.type === type).map((e) => (e as { delta: string }).delta);

describe("R8 two parallel native tool calls", () => {
  it("yields each call with the concatenated input_json_delta fragments, then turn_stop, then the result", async () => {
    const events = await drain(new ClaudeEngine({}, queryOf(toolTurn())).stream("p", NATIVE));
    const calls = callsOf(events);
    expect(calls).toEqual([
      { type: "client_tool_call", index: 0, id: "toolu_a", name: "mcp__c__read_files", argumentsJson: A_FRAGMENTS.join("") },
      { type: "client_tool_call", index: 1, id: "toolu_b", name: "mcp__c__run_task", argumentsJson: B_FRAGMENTS.join("") },
    ]);
    // The arguments come from the fragments, not from the assistant line.
    expect(JSON.parse(calls[0].argumentsJson).command).toBe(`printf '${BS}u2019s'`);
    expect(JSON.parse(calls[0].argumentsJson).command).not.toBe(`printf '${String.fromCharCode(0x2019)}s'`);
    expect(JSON.parse(calls[1].argumentsJson)).toEqual({ subagentId: "code-runner", prompt: 'Run "ls"' });

    const stopAt = events.findIndex((e) => e.type === "turn_stop");
    expect(events[stopAt]).toEqual({ type: "turn_stop", stopReason: "tool_use", usage: { output_tokens: 99 }, unfinishedCalls: [] });
    expect(stopAt).toBeGreaterThan(events.indexOf(calls[1]));
    expect(events.at(-1)).toEqual({ type: "result", text: "", cost: 0.0123, duration: 2100, sessionId: "session-1", usage: USAGE });
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(deltasOf(events, "thinking_delta")).toEqual(["Reading the ", "files."]);
    expect(deltasOf(events, "text_delta")).toEqual(["Let me ", "look."]);
  });

  it("forwards clientToolsNative to the query options", async () => {
    const seen: Array<Record<string, unknown>> = [];
    await drain(new ClaudeEngine({}, queryOf(toolTurn(), { seen })).stream("p", NATIVE));
    expect(seen[0].clientToolsNative).toEqual(NATIVE.clientToolsNative);
    expect(seen[0].permissionMode).toBe("dontAsk");
    expect(seen[0].maxTurns).toBe(1);
  });
});

describe("R9 the CLI's exit after a tool turn", () => {
  it("ends the stream normally on claude exited 1: ... after a completed tool turn", async () => {
    const throwAfter = new Error("claude exited 1: Error: Reached maximum number of turns (1)");
    const events = await drain(new ClaudeEngine({}, queryOf(toolTurn(), { throwAfter })).stream("p", NATIVE));
    expect(callsOf(events)).toHaveLength(2);
    expect(events.at(-1)?.type).toBe("result");
  });

  it("ends the stream normally on a bare claude exited 1 after a completed tool turn", async () => {
    const events = await drain(new ClaudeEngine({}, queryOf(toolTurn(), { throwAfter: new Error("claude exited 1") })).stream("p", NATIVE));
    expect(events.at(-1)?.type).toBe("result");
  });

  it.each([
    ["claude exited 2: Error"],
    ["claude exited 10: Error"],
  ])("throws %s after a tool turn", async (message) => {
    const err = await failure(drain(new ClaudeEngine({}, queryOf(toolTurn(), { throwAfter: new Error(message) })).stream("p", NATIVE)));
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(message);
  });

  it("throws an AgentError whose message is claude exited 1 after a tool turn", async () => {
    const err = await failure(drain(new ClaudeEngine({}, queryOf(toolTurn(), { throwAfter: new AgentError("UNKNOWN", "claude exited 1") })).stream("p", NATIVE)));
    expect(err).toBeInstanceOf(AgentError);
  });

  it("throws claude exited 1: ... without a tool turn, as today", async () => {
    const lines = textTurn().slice(0, -1);
    const err = await failure(drain(new ClaudeEngine({}, queryOf(lines, { throwAfter: new Error("claude exited 1: boom") })).stream("p", NATIVE)));
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("claude exited 1: boom");
  });

  it("throws claude exited 1: ... when the tool turn had no result line", async () => {
    const lines = toolTurn().slice(0, -1);
    const err = await failure(drain(new ClaudeEngine({}, queryOf(lines, { throwAfter: new Error("claude exited 1: boom") })).stream("p", NATIVE)));
    expect(err).toBeInstanceOf(Error);
  });
});

describe("R10 TOOL_ISOLATION", () => {
  const cases: Array<[string, Line[]]> = [
    ["an inventory mismatch", [init({ tools: ["mcp__c__read_files", "mcp__c__run_task", "Bash"] }), messageStart()]],
    ["a tool_result with is_error false", [
      init(), messageStart(), toolStart(0, "toolu_a", "mcp__c__read_files"), jsonDelta(0, '{"paths": []}'), blockStop(0), toolResult("toolu_a", false),
    ]],
    ["a content_block_start of type server_tool_use", [
      init(), messageStart(), blockStart(0, { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} }),
    ]],
  ];

  it.each(cases)("throws TOOL_ISOLATION and aborts the run for %s", async (_label, lines) => {
    const seen: Array<Record<string, unknown>> = [];
    const err = await failure(drain(new ClaudeEngine({}, queryOf([...lines, messageDelta("end_turn"), messageStop()], { seen })).stream("p", NATIVE)));
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).code).toBe("TOOL_ISOLATION");
    expect((seen[0].abortController as AbortController).signal.aborted).toBe(true);
  });

  it("throws NATIVE_TURN_UNEXPECTED, not TOOL_ISOLATION, and aborts the run for a second message_start", async () => {
    const lines = [init(), messageStart(), blockStart(0, { type: "text", text: "" }), textDelta(0, "Hi"), blockStop(0), messageStart()];
    const seen: Array<Record<string, unknown>> = [];
    const err = await failure(drain(new ClaudeEngine({}, queryOf([...lines, messageDelta("end_turn"), messageStop()], { seen })).stream("p", NATIVE)));
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).code).toBe("NATIVE_TURN_UNEXPECTED");
    expect((seen[0].abortController as AbortController).signal.aborted).toBe(true);
  });
});

describe("R11 a text-only native turn", () => {
  it("yields its text deltas and a result, and no client_tool_call", async () => {
    const events = await drain(new ClaudeEngine({}, queryOf(textTurn())).stream("p", NATIVE));
    expect(deltasOf(events, "text_delta")).toEqual(["Hello", " there."]);
    expect(callsOf(events)).toHaveLength(0);
    expect(events.find((e) => e.type === "turn_stop")).toEqual({ type: "turn_stop", stopReason: "end_turn", usage: { output_tokens: 99 }, unfinishedCalls: [] });
    expect(events.at(-1)).toMatchObject({ type: "result", text: "Hello there." });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });
});

describe("R12 options that cannot be combined with clientToolsNative", () => {
  it.each<[string, EngineOptions]>([
    ["clientToolCalls", { ...NATIVE, clientToolCalls: true }],
    ["onPermission", { ...NATIVE, onPermission: () => ({ allow: false }) }],
  ])("throws for %s before the query function is called", async (_label, options) => {
    const called = { n: 0 };
    const err = await failure(drain(new ClaudeEngine({}, queryOf(toolTurn(), { called })).stream("p", options)));
    expect(err).toBeInstanceOf(Error);
    expect(called.n).toBe(0);
  });
});

// A CLI API retry: the CLI prints an api_retry line, then starts the request
// again with a new message_start.
const apiRetry = (attempt: unknown): Line => ({
  type: "system", subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 513, error_status: null, error: "unknown", session_id: "session-1",
});
/** A first attempt cut short, as before the api_retry: thinking, then message_stop with no message_delta. */
const cutAttempt = (): Line[] => [messageStart(), blockStart(0, { type: "thinking", thinking: "" }), blockStop(0), messageStop()];
/** An attempt that completes one call and stops for tool use. */
const oneCallAttempt = (id: string, name: string, json: string): Line[] => [
  messageStart(), toolStart(0, id, name), jsonDelta(0, json), blockStop(0), messageDelta("tool_use"), messageStop(),
];
const successResult = (text: string): Line => ({
  type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0.001, duration_ms: 900, session_id: "session-1", usage: { input_tokens: 5, output_tokens: 3 },
});
const retriesOf = (events: AgentEvent[]) => events.filter((e) => e.type === "turn_retry");

async function expectAborted(lines: Line[], code: string): Promise<void> {
  const seen: Array<Record<string, unknown>> = [];
  const err = await failure(drain(new ClaudeEngine({}, queryOf(lines, { seen })).stream("p", NATIVE)));
  expect(err).toBeInstanceOf(AgentError);
  expect((err as AgentError).code).toBe(code);
  expect((seen[0].abortController as AbortController).signal.aborted).toBe(true);
}

describe("N1 a CLI API retry after a first attempt cut short", () => {
  it("yields turn_retry, then the retried attempt's one call with index 0, turn_stop tool_use and the result, with no error", async () => {
    const lines = [init(), { type: "system", subtype: "status", status: "requesting", session_id: "session-1" }, ...cutAttempt(), apiRetry(1), ...oneCallAttempt("toolu_b", "mcp__c__run_task", '{"subagentId": "code-runner"}'), maxTurnsResult()];
    const throwAfter = new Error("claude exited 1: Error: Reached maximum number of turns (1)");
    const events = await drain(new ClaudeEngine({}, queryOf(lines, { throwAfter })).stream("p", NATIVE));
    const retryAt = events.findIndex((e) => e.type === "turn_retry");
    expect(events[retryAt]).toEqual({ type: "turn_retry", attempt: 1 });
    const calls = callsOf(events);
    expect(calls).toEqual([{ type: "client_tool_call", index: 0, id: "toolu_b", name: "mcp__c__run_task", argumentsJson: '{"subagentId": "code-runner"}' }]);
    expect(events.indexOf(calls[0])).toBeGreaterThan(retryAt);
    expect(events.at(-2)).toEqual({ type: "turn_stop", stopReason: "tool_use", usage: { output_tokens: 99 }, unfinishedCalls: [] });
    expect(events.at(-1)).toEqual({ type: "result", text: "", cost: 0.0123, duration: 2100, sessionId: "session-1", usage: USAGE });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });
});

describe("N2 a CLI API retry after a completed call", () => {
  it("yields the first attempt's call, turn_retry, then the retried attempt's call numbered from 0", async () => {
    const lines = [init(), messageStart(), toolStart(0, "toolu_a", "mcp__c__read_files"), jsonDelta(0, '{"paths": ["/a"]}'), blockStop(0), apiRetry(1), ...oneCallAttempt("toolu_b", "mcp__c__run_task", '{"prompt": "ls"}'), maxTurnsResult()];
    const events = await drain(new ClaudeEngine({}, queryOf(lines)).stream("p", NATIVE));
    expect(events.filter((e) => e.type === "client_tool_call" || e.type === "turn_retry")).toEqual([{ type: "client_tool_call", index: 0, id: "toolu_a", name: "mcp__c__read_files", argumentsJson: '{"paths": ["/a"]}' }, { type: "turn_retry", attempt: 1 }, { type: "client_tool_call", index: 0, id: "toolu_b", name: "mcp__c__run_task", argumentsJson: '{"prompt": "ls"}' }]);
    expect(events.at(-1)?.type).toBe("result");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });
});

describe("N3 a call left open by a CLI API retry", () => {
  it("is discarded: no client_tool_call for it, even when the retried attempt reuses its block index", async () => {
    const lines = [init(), messageStart(), toolStart(0, "toolu_a", "mcp__c__read_files"), jsonDelta(0, '{"paths": ['), apiRetry(1), messageStart(), blockStart(0, { type: "text", text: "" }), textDelta(0, "Done."), blockStop(0), messageDelta("end_turn"), messageStop(), successResult("Done.")];
    const events = await drain(new ClaudeEngine({}, queryOf(lines)).stream("p", NATIVE));
    expect(callsOf(events)).toEqual([]);
    expect(retriesOf(events)).toEqual([{ type: "turn_retry", attempt: 1 }]);
    expect(events.find((e) => e.type === "turn_stop")).toEqual({ type: "turn_stop", stopReason: "end_turn", usage: { output_tokens: 99 }, unfinishedCalls: [] });
    expect(events.at(-1)).toMatchObject({ type: "result", text: "Done." });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });
});

describe("N4 several api_retry lines in a row", () => {
  it("permit one more message_start, with no error, and report a non-numeric attempt as null", async () => {
    const lines = [init(), ...cutAttempt(), apiRetry(1), apiRetry("2"), ...oneCallAttempt("toolu_b", "mcp__c__run_task", '{"prompt": "ls"}'), maxTurnsResult()];
    const events = await drain(new ClaudeEngine({}, queryOf(lines)).stream("p", NATIVE));
    expect(retriesOf(events)).toEqual([{ type: "turn_retry", attempt: 1 }, { type: "turn_retry", attempt: null }]);
    expect(callsOf(events).map((c) => [c.index, c.id])).toEqual([[0, "toolu_b"]]);
    expect(events.at(-1)?.type).toBe("result");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });
});

describe("N5 a message_start with no api_retry before it", () => {
  it("throws NATIVE_TURN_UNEXPECTED and aborts the run for two message_starts in a row", async () => { await expectAborted([init(), messageStart(), blockStart(0, { type: "text", text: "" }), textDelta(0, "Hi"), blockStop(0), messageStart(), messageDelta("end_turn"), messageStop()], "NATIVE_TURN_UNEXPECTED"); });
  it("throws NATIVE_TURN_UNEXPECTED and aborts the run for a third message_start after one api_retry and two attempts", async () => { await expectAborted([init(), ...cutAttempt(), apiRetry(1), ...cutAttempt(), ...cutAttempt()], "NATIVE_TURN_UNEXPECTED"); });
});

describe("N6 a message_start before system/init", () => {
  it("throws NATIVE_TURN_UNEXPECTED and aborts the run", async () => { await expectAborted([messageStart(), init(), messageDelta("end_turn"), messageStop()], "NATIVE_TURN_UNEXPECTED"); });
});

describe("N7 the safety signals are still TOOL_ISOLATION", () => {
  const badInit = () => init({ tools: ["mcp__c__read_files", "mcp__c__run_task", "Bash"] });
  const notRefused = (): Line[] => [toolStart(0, "toolu_a", "mcp__c__read_files"), jsonDelta(0, '{"paths": []}'), blockStop(0), toolResult("toolu_a", false)];
  const serverTool = (): Line => blockStart(0, { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} });
  const cases: Array<[string, Line[]]> = [["a failed init check", [badInit(), messageStart()]], ["a failed init check after an api_retry", [apiRetry(1), badInit(), messageStart()]], ["a tool_result with is_error false", [init(), messageStart(), ...notRefused()]], ["a tool_result with is_error false after an api_retry", [init(), ...cutAttempt(), apiRetry(1), messageStart(), ...notRefused()]], ["a server_tool_use block", [init(), messageStart(), serverTool()]], ["a server_tool_use block after an api_retry", [init(), ...cutAttempt(), apiRetry(1), messageStart(), serverTool()]]];
  it.each(cases)("throws TOOL_ISOLATION and aborts the run for %s", async (_label, lines) => { await expectAborted([...lines, messageDelta("end_turn"), messageStop()], "TOOL_ISOLATION"); });
});

// A reply cut off at its output limit, in the shape of a real run: four
// finished calls, a fifth left open, then message_delta max_tokens with the
// run's usage, message_stop, and a result line with is_error set.
const LIMIT_USAGE = {
  input_tokens: 3,
  cache_creation_input_tokens: 2048,
  cache_read_input_tokens: 90000,
  output_tokens: 128000,
  output_tokens_details: { thinking_tokens: 116304 },
};

describe("O1 a reply cut off at its output limit", () => {
  it("yields turn_stop max_tokens with the message_delta usage and the unfinished call, after the four finished calls", async () => {
    const names = ["mcp__c__read_files", "mcp__c__run_task", "mcp__c__read_files", "mcp__c__run_task"];
    const lines: Line[] = [init(), messageStart(), blockStart(0, { type: "thinking", thinking: "" }), thinkingDelta(0, "Thinking at length."), blockStop(0)];
    names.forEach((name, k) => {
      const i = k + 1;
      const id = `toolu_${i}`;
      lines.push(
        toolStart(i, id, name),
        jsonDelta(i, '{"paths": ["/a"]}'),
        assistantToolUse(id, name, { paths: ["/a"] }),
        { type: "system", subtype: "permission_denied", tool_name: name, tool_use_id: id, session_id: "session-1" },
        blockStop(i),
        toolResult(id, true),
      );
    });
    lines.push(
      toolStart(5, "toolu_5", "mcp__c__read_files"),
      jsonDelta(5, '{"paths": ["/b'),
      se({ type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: LIMIT_USAGE }),
      messageStop(),
      { type: "rate_limit_event", rate_limit_info: { status: "allowed" } },
      { type: "result", subtype: "error_max_turns", is_error: true, stop_reason: "max_tokens", session_id: "session-1", total_cost_usd: 1, duration_ms: 1, usage: LIMIT_USAGE },
    );
    const events: AgentEvent[] = [];
    for await (const e of new ClaudeEngine({}, queryOf(lines)).stream("p", NATIVE)) {
      events.push(e);
      if (e.type === "turn_stop" && e.stopReason === "max_tokens") break;
    }
    expect(events.at(-1)).toEqual({ type: "turn_stop", stopReason: "max_tokens", usage: LIMIT_USAGE, unfinishedCalls: ["mcp__c__read_files"] });
    expect(callsOf(events).map((c) => c.id)).toEqual(["toolu_1", "toolu_2", "toolu_3", "toolu_4"]);
    expect(events.some((e) => e.type === "error")).toBe(false);
  });
});


// A reply stopped by the safety classifier, in the shape of a real run: two
// finished calls (each denied), message_delta refusal, message_stop, then the
// CLI's own follow-up lines and a second message_start.
const refusalLines = (): Line[] => {
  const lines: Line[] = [init(), messageStart()];
  [["toolu_1", "mcp__c__read_files"], ["toolu_2", "mcp__c__run_task"]].forEach(([id, name], k) => {
    lines.push(
      toolStart(k, id, name),
      jsonDelta(k, '{"paths": ["/a"]}'),
      assistantToolUse(id, name, { paths: ["/a"] }),
      { type: "system", subtype: "permission_denied", tool_name: name, tool_use_id: id, session_id: "session-1" },
      blockStop(k),
      toolResult(id, true),
    );
  });
  lines.push(
    messageDelta("refusal"),
    messageStop(),
    { type: "rate_limit_event", rate_limit_info: { status: "allowed" } },
    { type: "system", subtype: "informational", content: "Your response above was stopped by a safety classifier.", session_id: "session-1" },
    { type: "user", message: { role: "user", content: [{ type: "text", text: "Your response above was stopped by a safety classifier…" }] }, parent_tool_use_id: null, session_id: "session-1" },
    { type: "system", subtype: "status", status: "requesting", session_id: "session-1" },
    messageStart(),
  );
  return lines;
};

describe("O2 a reply stopped by the safety classifier", () => {
  it("yields the two calls, then turn_stop refusal before the CLI's second message, and nothing throws when the consumer stops there", async () => {
    const events: AgentEvent[] = [];
    for await (const e of new ClaudeEngine({}, queryOf(refusalLines())).stream("p", NATIVE)) {
      events.push(e);
      if (e.type === "turn_stop" && e.stopReason === "refusal") break;
    }
    expect(callsOf(events).map((c) => c.id)).toEqual(["toolu_1", "toolu_2"]);
    expect(events.at(-1)).toEqual({ type: "turn_stop", stopReason: "refusal", usage: { output_tokens: 99 }, unfinishedCalls: [] });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("rejects the CLI's second message with NATIVE_TURN_UNEXPECTED when the consumer reads on", async () => {
    await expectAborted(refusalLines(), "NATIVE_TURN_UNEXPECTED");
  });
});

// Reader hardening: duplicate ids and duplicate open block indexes, plus
// interleaved text and tool blocks that stay valid.

/** Runs the engine, keeping every event yielded before any failure. */
async function collect(lines: Line[]): Promise<{ events: AgentEvent[]; err: unknown; aborted: boolean }> {
  const seen: Array<Record<string, unknown>> = [];
  const events: AgentEvent[] = [];
  let err: unknown = null;
  try {
    for await (const e of new ClaudeEngine({}, queryOf(lines, { seen })).stream("p", NATIVE)) events.push(e);
  } catch (e) {
    err = e;
  }
  return { events, err, aborted: (seen[0].abortController as AbortController).signal.aborted };
}

describe("D1 a tool id repeated by two different blocks in one attempt", () => {
  it("throws NATIVE_TURN_UNEXPECTED and aborts when the first call completed and the second uses a distinct index", async () => {
    const lines = [
      init(), messageStart(),
      toolStart(0, "toolu_dup", "mcp__c__read_files"), jsonDelta(0, '{"paths": ["/a"]}'), blockStop(0),
      toolStart(1, "toolu_dup", "mcp__c__run_task"), jsonDelta(1, '{"prompt": "ls"}'), blockStop(1),
      messageDelta("tool_use"), messageStop(),
    ];
    const { events, err, aborted } = await collect(lines);
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).code).toBe("NATIVE_TURN_UNEXPECTED");
    expect(aborted).toBe(true);
    expect(callsOf(events).filter((c) => c.id === "toolu_dup")).toHaveLength(1);
    expect(events.some((e) => e.type === "turn_stop")).toBe(false);
  });
});

describe("D2 a block index opened twice at once", () => {
  it.each<[string, Line[]]>([
    ["two tool blocks", [toolStart(0, "toolu_a", "mcp__c__read_files"), toolStart(0, "toolu_b", "mcp__c__run_task")]],
    ["a text block then a tool block", [blockStart(0, { type: "text", text: "" }), toolStart(0, "toolu_a", "mcp__c__read_files")]],
    ["a tool block then a text block", [toolStart(0, "toolu_a", "mcp__c__read_files"), blockStart(0, { type: "text", text: "" })]],
    ["a thinking block then a tool block", [blockStart(0, { type: "thinking", thinking: "" }), toolStart(0, "toolu_a", "mcp__c__read_files")]],
  ])("throws NATIVE_TURN_UNEXPECTED and aborts for %s", async (_label, opening) => {
    const { events, err, aborted } = await collect([init(), messageStart(), ...opening, messageDelta("end_turn"), messageStop()]);
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).code).toBe("NATIVE_TURN_UNEXPECTED");
    expect(aborted).toBe(true);
    expect(callsOf(events)).toEqual([]);
  });
});

describe("D3 interleaved text and tool blocks in one native turn", () => {
  it("yields both calls and both text blocks from one interleaved native turn", async () => {
    const lines = [
      init(), messageStart(),
      blockStart(0, { type: "text", text: "" }), textDelta(0, "First text."), blockStop(0),
      toolStart(1, "toolu_a", "mcp__c__read_files"), jsonDelta(1, '{"paths": ["/a"]}'), blockStop(1),
      blockStart(2, { type: "text", text: "" }), textDelta(2, "Second text."), blockStop(2),
      toolStart(3, "toolu_b", "mcp__c__run_task"), jsonDelta(3, '{"prompt": "ls"}'), blockStop(3),
      messageDelta("tool_use"), messageStop(), maxTurnsResult(),
    ];
    const { events, err, aborted } = await collect(lines);
    expect(err).toBeNull();
    expect(callsOf(events).map((c) => [c.name, c.id])).toEqual([
      ["mcp__c__read_files", "toolu_a"],
      ["mcp__c__run_task", "toolu_b"],
    ]);
    expect(deltasOf(events, "text_delta")).toEqual(["First text.", "Second text."]);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(aborted).toBe(false);
  });
});

describe("D4 boundaries that stay valid", () => {
  it("accepts the same id and index again after an api_retry", async () => {
    const lines = [
      init(),
      ...oneCallAttempt("toolu_same", "mcp__c__read_files", '{"paths": ["/a"]}'),
      apiRetry(1),
      ...oneCallAttempt("toolu_same", "mcp__c__read_files", '{"paths": ["/a"]}'),
      maxTurnsResult(),
    ];
    const { events, err } = await collect(lines);
    expect(err).toBeNull();
    expect(callsOf(events).map((c) => [c.index, c.id])).toEqual([[0, "toolu_same"], [0, "toolu_same"]]);
    expect(retriesOf(events)).toEqual([{ type: "turn_retry", attempt: 1 }]);
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("accepts whitespace-only text after a tool block starts and before it completes", async () => {
    const lines = [
      init(), messageStart(),
      toolStart(0, "toolu_a", "mcp__c__read_files"), jsonDelta(0, '{"paths": ['),
      textDelta(0, " \n\t"),
      jsonDelta(0, '"/a"]}'), blockStop(0),
      messageDelta("tool_use"), messageStop(), maxTurnsResult(),
    ];
    const { events, err } = await collect(lines);
    expect(err).toBeNull();
    expect(callsOf(events)).toEqual([{ type: "client_tool_call", index: 0, id: "toolu_a", name: "mcp__c__read_files", argumentsJson: '{"paths": ["/a"]}' }]);
    expect(events.some((e) => e.type === "error")).toBe(false);
  });
});
