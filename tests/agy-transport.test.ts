import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_MAX_STDIN_MESSAGE_BYTES, AgyStdinLimitError, createAgyQueryFn, userLine } from "../src/agy.js";
import { ClaudeEngine } from "../src/engine.js";

const fixture = fileURLToPath(new URL("fixtures/fake-agy.mjs", import.meta.url));
const low = "gemini-4-hydrogen-low";
const base = "gemini-4-hydrogen";
const neutral = "You are a helpful assistant.";
const header = "---\nname: otterly\ndescription: Plain chat model with no tools.\ntools: []\nmainAgent: true\nsubagent: false\n---\n";
const settings = '{"toolPermission":"strict","disableSlashCommands":true,"permissions":{"allow":[],"ask":[],"deny":["read_file(*)","write_file(*)","read_url(*)","execute_url(*)","command(*)","mcp(*)"]}}';
const wire = (content: string) => ({ event: "user", message: { content } });
const usage = { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3 };
let dir: string;
let bin: string;
let path: string;
let serial = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "otterly-agy-test-"));
  bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
  chmodSync(bin, 0o755);
});
beforeEach(() => {
  path = join(dir, `${++serial}.ndjson`);
  vi.stubEnv("FAKE_AGY_LOG", path);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

type RecordEntry = { argv?: string[]; pid: number; cwd: string; conversationId?: string; agent?: string; settings?: string; stdin?: unknown; eof?: boolean };
const logged = (): RecordEntry[] => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const chats = () => logged().filter((e) => e.conversationId);
const cleans = () => logged().filter((e) => e.argv?.[0] === "conversations");
const input = () => logged().filter((e) => e.stdin).map((e) => e.stdin);
const engine = () => new ClaudeEngine(undefined, createAgyQueryFn(bin, { getDefaultModel: () => low }));
const expectedArgv = (cwd: string, model: string, ...extras: string[]) => ["--agent", "otterly", "--settings", join(cwd, "settings.json"), "--model", model, ...extras, "--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json"];

async function expectClean(id: string) {
  await vi.waitFor(() => expect(cleans().some((c) => c.argv?.join(" ") === `conversations clean --yes ${id}`)).toBe(true));
}

describe("agy stream-json transport", () => {
  it("writes the exact isolated config and argv, with the default model suppressing effort", async () => {
    const systemPrompt = "---\nRespond tersely.";
    const result = await engine().run("hello", { cwd: dir, systemPrompt, effort: "max" });
    const [chat] = chats();
    expect(chat.argv).toEqual(expectedArgv(chat.cwd, low));
    expect(chat.cwd).toMatch(/\/otterly-agy-[^/]+$/);
    expect(chat.cwd).not.toBe(dir);
    expect(chat.agent).toBe(header + systemPrompt);
    expect(chat.settings).toBe(settings);
    expect(input()).toEqual([wire("hello")]);
    expect(logged()).toContainEqual({ pid: chat.pid, eof: true });
    expect(result).toMatchObject({ text: "echo: hello\n", sessionId: chat.conversationId, duration: 50, usage });
    expect(existsSync(chat.cwd)).toBe(false);
    await expectClean(chat.conversationId!);
  });

  it("sets effort on an unsuffixed model, uses --conversation, and does not clean a resumed conversation", async () => {
    const result = await engine().run("hello", { model: base, effort: "high", resume: "existing-id" });
    const [chat] = chats();
    expect(chat.argv).toEqual(expectedArgv(chat.cwd, base, "--effort", "high", "--conversation", "existing-id"));
    expect(chat.agent).toBe(header + neutral);
    expect(result.sessionId).toBe("existing-id");
    expect(cleans()).toEqual([]);
    expect(existsSync(chat.cwd)).toBe(false);
  });

  it.each(["none", "minimal"])("maps effort %s to low", async (effort) => {
    const query = createAgyQueryFn(bin);
    for await (const _ of query({ prompt: "hello", options: { model: base, effort } })) { /* drain */ }
    const [chat] = chats();
    expect(chat.argv).toEqual(expectedArgv(chat.cwd, base, "--effort", "low"));
    await expectClean(chat.conversationId!);
  });

  it("yields the text deltas and final result separately", async () => {
    const seen = [];
    for await (const event of engine().stream("straight through")) seen.push(event);
    expect(seen.filter((e) => e.type === "text_delta").map((e) => e.delta)).toEqual(["echo: straight through", "\n"]);
    expect(seen.find((e) => e.type === "result")).toMatchObject({ text: "echo: straight through\n", usage });
    await expectClean(chats()[0].conversationId!);
  });

  it("keeps two turns in one process, subtracts cumulative usage, and closes stdin on session close", async () => {
    const session = engine().session({ idleTimeoutMs: 700 });
    try {
      expect(await session.send("first")).toMatchObject({ text: "echo: first\n", usage });
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(await session.send("second")).toMatchObject({ text: "echo: second\n", usage });
      expect(chats()).toHaveLength(1);
      expect(input()).toEqual([wire("first"), wire("second")]);
      expect(cleans()).toEqual([]);
    } finally {
      session.close();
    }
    const [chat] = chats();
    await expectClean(chat.conversationId!);
    expect(logged()).toContainEqual({ pid: chat.pid, eof: true });
    expect(existsSync(chat.cwd)).toBe(false);
  });

  it.each([['NATIVE_TOOL', 'NATIVE_TOOL_CALL'], ['BAD_AGENT', 'TOOL_ISOLATION'], ['BAD_PERMISSION', 'TOOL_ISOLATION']])("rejects %s even without client tools", async (prompt, code) => {
    await expect(engine().run(prompt)).rejects.toMatchObject({ code });
    const [chat] = chats();
    expect(existsSync(chat.cwd)).toBe(false);
    await expectClean(chat.conversationId!);
  }, 4_500);

  it("moves an oversized one-shot turn into the agent file", async () => {
    const prompt = "é".repeat(75001);
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(AGY_MAX_STDIN_MESSAGE_BYTES);
    await engine().run(prompt);
    const [chat] = chats();
    expect(chat.agent).toBe(`${header}${neutral}\n\n# Previous conversation context\nCurrent message:\n${prompt}`);
    expect(input()).toEqual([wire("Respond to the last message of the conversation above.")]);
    await expectClean(chat.conversationId!);
  });

  it("guards decoded stdin text at the UTF-8 byte boundary before spawn", () => {
    expect(AGY_MAX_STDIN_MESSAGE_BYTES).toBe(150_000);
    const atCap = "é".repeat(75000);
    expect(Buffer.byteLength(atCap, "utf8")).toBe(AGY_MAX_STDIN_MESSAGE_BYTES);
    expect(userLine(atCap)).toBe(JSON.stringify({ event: "user", message: { content: atCap } }) + "\n");
    const overCap = atCap + "a";
    expect(Buffer.byteLength(overCap, "utf8")).toBe(AGY_MAX_STDIN_MESSAGE_BYTES + 1);
    expect(() => userLine(overCap)).toThrow(AgyStdinLimitError);
    expect(logged()).toEqual([]);
  });

  it("moves the first Session turn into the agent file and rejects an oversized later turn without a child write", async () => {
    const fallback = "Respond to the last message of the conversation above.";
    const first = "é".repeat(75001);
    const expectedAgent = `${header}${neutral}\n\n# Previous conversation context\nCurrent message:\n${first}`;
    const session = engine().session();
    try {
      await session.send(first);
      const [chat] = chats();
      const agentFile = join(chat.cwd, ".agents", "agents", "otterly", "agent.md");
      expect(readFileSync(agentFile, "utf8")).toBe(expectedAgent);
      expect(input()).toEqual([wire(fallback)]);

      let error: unknown;
      try {
        await session.send("é".repeat(75001));
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(AgyStdinLimitError);
      expect((error as AgyStdinLimitError).message).toContain("150000");
      expect(input()).toEqual([wire(fallback)]);
      expect(readFileSync(agentFile, "utf8")).toBe(expectedAgent);

      expect(await session.send("small")).toMatchObject({ text: "echo: small\n" });
      expect(chats()).toHaveLength(1);
      expect(input()).toEqual([wire(fallback), wire("small")]);
    } finally {
      session.close();
    }
    const [chat] = chats();
    await expectClean(chat.conversationId!);
    expect(logged()).toContainEqual({ pid: chat.pid, eof: true });
    expect(existsSync(chat.cwd)).toBe(false);
  });

  it("does not expose agy's manage_task as a native tool call", async () => {
    expect(await engine().run("MANAGE_TASK")).toMatchObject({ text: "echo: MANAGE_TASK\n", tools: [] });
    await expectClean(chats()[0].conversationId!);
  });

  it.each([['ERROR', 'Agy test failure'], ['SIGN_IN', 'Not authenticated. Run `agy` to sign in.'], ['EXIT', 'agy exited 1']])("surfaces %s and cleans the run directory", async (prompt, text) => {
    await expect(engine().run(prompt)).rejects.toThrow(text);
    const [chat] = chats();
    expect(existsSync(chat.cwd)).toBe(false);
    await expectClean(chat.conversationId!);
  });

  it("delivers a non-exhaustion error from Session.send()", async () => {
    const session = engine().session();
    try {
      await expect(session.send("ERROR")).rejects.toMatchObject({ code: "UNKNOWN", message: "Agy test failure" });
      await expectClean(chats()[0].conversationId!);
    } finally {
      session.close();
    }
  });

  it("stops an active turn on abort and removes its run directory", async () => {
    const controller = new AbortController();
    const seen = engine().stream("SILENT", { signal: controller.signal });
    const init = await seen.next();
    expect(init.value).toMatchObject({ type: "system" });
    controller.abort();
    expect((await seen.next()).done).toBe(true);
    const [chat] = chats();
    expect(existsSync(chat.cwd)).toBe(false);
    await expectClean(chat.conversationId!);
  });

  it.each([{ tools: ["Read"] }, { mcpServers: { remote: {} } }, { allowedTools: ["Read"] }, { disallowedTools: ["Read"] }, { canUseTool: () => ({}) }, { clientToolsNative: { serverName: "other", toolNames: [] } }])("rejects unsupported tool configuration %j before spawning", async (options) => {
    await expect(async () => {
      for await (const _ of createAgyQueryFn(bin)({ prompt: "hello", options: { model: low, ...options } })) { /* drain */ }
    }).rejects.toMatchObject({ code: "TOOL_ISOLATION" });
    expect(chats()).toHaveLength(0);
  });
});
