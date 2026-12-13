import { execFileSync } from "child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { isAbsolute, join, resolve } from "path";
import {
  CLI_BACKSTOP_MS,
  CliTerminatedError,
  CliUsageLimitError,
  DEFAULT_TIMEOUT_MS,
  EFFORT_LEVELS,
  LineFeed,
  PROGRESS_INTERVAL_MS,
  formatCommand,
  getIdleTimeoutMs,
  isAsyncIterable,
  spawnWithAbort,
  streamLines,
  type QueryFn,
} from "./engine.js";
import { AgentError, classifyError } from "./errors.js";
import { log, logDiag } from "./server/logger.js";
import { traceAppend, traceAppendRaw, traceEnabled, traceWrite } from "./server/trace.js";
import { NATIVE_SERVER_NAME, NATIVE_TOOL_PREFIX } from "./server/native-tools.js";
import {
  AGY_INTERNAL_TOOLS,
  AGY_NATIVE_TOOL_PREFIX,
  agyNativeServer,
  fitAgyTools,
  readAgyHookCalls,
  readAgyNativeTools,
  writeAgyNativeRun,
  type AgyNativeRun,
} from "./agy/native.js";

/** The agy CLI version this adapter was last checked against. */
export const TESTED_AGY_CLI_VERSION = "1.5.30";

/** The agy CLI found by findAgyCLI. */
export interface AgyCLIInfo {
  path: string;
  version: string;
}

/** Run `<path> --version` (no shell, 5 s limit). Null when it fails. */
function probeAgy(path: string): AgyCLIInfo | null {
  try {
    const version = execFileSync(path, ["--version"], { stdio: "pipe", timeout: 5000 }).toString().trim();
    return version ? { path, version } : null;
  } catch {
    return null;
  }
}

/** Absolute path of `name` on PATH, or null. `--` makes the name an operand, never an option. */
function whichPath(name: string): string | null {
  try {
    const p = execFileSync("which", ["--", name], { stdio: "pipe" }).toString().trim();
    return p || null;
  } catch {
    return null;
  }
}

/**
 * Find the agy CLI. Order: OTTERLY_DISABLE_AGY_CLI=1 (none); an explicit
 * OTTERLY_AGY_BIN (a path, relative ones resolved, or a name searched on
 * PATH), which is never replaced by another binary when invalid; agy on PATH;
 * ~/.local/bin/agy. Only a binary whose --version succeeds is returned. The
 * answer is not cached.
 */
export function findAgyCLI(): AgyCLIInfo | null {
  if (process.env.OTTERLY_DISABLE_AGY_CLI === "1") return null;

  const explicit = (process.env.OTTERLY_AGY_BIN || "").trim();
  if (explicit) {
    if (explicit.includes("/") || explicit.includes("\\")) {
      return probeAgy(isAbsolute(explicit) ? explicit : resolve(explicit));
    }
    const found = whichPath(explicit);
    return found ? probeAgy(found) : null;
  }

  const onPath = whichPath("agy");
  if (onPath) {
    const info = probeAgy(onPath);
    if (info) return info;
  }
  return probeAgy(join(homedir(), ".local", "bin", "agy"));
}

const AGENT_HEADER =
  "---\nname: otterly\ndescription: Plain chat model with no tools.\ntools: []\nmainAgent: true\nsubagent: false\n---\n";

const SETTINGS = {
  toolPermission: "strict",
  disableSlashCommands: true,
  permissions: {
    allow: [] as string[],
    ask: [] as string[],
    deny: ["read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "command(*)", "mcp(*)"],
  },
};

const EXHAUSTION_RE = /usage limit|quota|resource.?exhausted|rate.?limit|429/i;

/** Starts the error message of an agy step whose call the pre-tool hook denied. */
const HOOK_DENIAL_PREFIX = "tool call denied by pre-tool hook: ";

/** Starts the error message of an agy step whose arguments agy's own validator rejected. */
const INVALID_ARGUMENTS_PREFIX = "invalid arguments:";

/** Added to the agent file of a native run, after the system prompt. */
const NATIVE_SUMMARY_INSTRUCTION = "Every tool call must include the toolSummary argument, a one-line summary of what the call is for.";

/** One agy step for a client tool, as reconciled against the hook log. */
interface ClientStep {
  name: string;
  state: string;
  /** The model invocation the step belongs to, counted by agent_response step index. */
  batch: number;
  /** tool_info.error.message of the latest update; "" when none. */
  message: string;
}

/** How long an idle session gets to exit after EOF before it is killed. */
const GRACEFUL_EXIT_MS = 3000;

/** True when v is a non-null, non-array object. */
function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Ask agy to delete a conversation it created. Best effort; never throws.
 * Ids starting with "-" are never passed on, so they cannot act as flags.
 */
function cleanConversation(agyBin: string, id: string, traceId: string): void {
  if (!id || id.startsWith("-")) {
    log("warn", { requestId: traceId, message: "agy_clean_skipped", reason: "unsafe conversation id" });
    return;
  }
  const failed = (err: unknown) => {
    log("warn", {
      requestId: traceId,
      message: "agy_clean_failed",
      conversationId: id,
      error: err instanceof Error ? err.message : String(err),
    });
  };
  try {
    Promise.resolve(
      spawnWithAbort([agyBin, "conversations", "clean", "--yes", id], { timeoutMs: 30_000, programName: "agy" }),
    ).catch(failed);
  } catch (err) {
    failed(err);
  }
}

/** A non-empty array or object, i.e. something that widens what a run may do. */
function nonEmpty(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === "object") return Object.keys(v).length > 0;
  return false;
}

/** The largest user message, in UTF-8 bytes, sent on one agy stdin line. */
export const AGY_MAX_STDIN_MESSAGE_BYTES = 150_000;

/** A user message is larger than agy's stdin line cap. */
export class AgyStdinLimitError extends Error {
  constructor(public readonly bytes: number) {
    super(`The message is ${bytes} bytes, over the agy stdin limit of ${AGY_MAX_STDIN_MESSAGE_BYTES} bytes.`);
    this.name = "AgyStdinLimitError";
  }
}

export class AgyToolSchemaRejectedError extends AgentError {
  constructor(public readonly tool: string, original: Error) {
    super("UNKNOWN", `The Antigravity CLI rejected the schema for tool ${JSON.stringify(tool)}.`, original);
    this.name = "AgyToolSchemaRejectedError";
  }
}

/** Throw AgyStdinLimitError when text is over the stdin message cap. */
function assertAgyStdinMessageSize(text: string): void {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > AGY_MAX_STDIN_MESSAGE_BYTES) throw new AgyStdinLimitError(bytes);
}

const AGY_PROMPT = Symbol();

/** The text and history of a branded prompt, or null for anything else. */
function unpackAgyPrompt(v: unknown): { text: string; history: string } | null {
  if (!isObj(v) || (v as Record<symbol, unknown>)[AGY_PROMPT] !== true) return null;
  return { text: String(v.text ?? ""), history: String(v.history ?? "") };
}

/**
 * A prompt carrying a current message and earlier conversation history. The
 * engine types prompts as strings and forwards them unchanged, so the branded
 * object is cast to string at that seam; only agyQuery unpacks it.
 */
export function agyPrompt(text: string, history: string): string {
  return { [AGY_PROMPT]: true, text, history } as unknown as string;
}

/** The text of a user message in the shape Session sends. */
function userText(msg: unknown): string {
  const m = isObj(msg) ? msg : {};
  const inner = isObj(m.message) ? m.message : {};
  const c = inner.content;
  const branded = unpackAgyPrompt(c);
  if (branded) return branded.text;
  return typeof c === "string" ? c : JSON.stringify(c ?? "");
}

/** One stdin line for agy carrying a user message; throws when it is over the cap. */
export function userLine(text: string): string {
  assertAgyStdinMessageSize(text);
  return JSON.stringify({ event: "user", message: { content: text } }) + "\n";
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Build a QueryFn that runs the agy CLI in a throwaway, tool-less agent
 * directory and yields Claude-style stream-json messages. A string prompt is
 * one turn; an async iterable prompt is a multi-turn Session.
 */
export function createAgyQueryFn(
  agyBin: string,
  defaults: { getDefaultModel?: () => string; onExhaustion?: () => void } = {},
): QueryFn {
  return function agyQuery(args: { prompt: unknown; options: Record<string, unknown> }): AsyncIterable<Record<string, unknown>> {
    const opts = args.options || {};

    // Refuse anything that would give the model tools or a permission path.
    for (const key of ["tools", "allowedTools", "disallowedTools"]) {
      if (nonEmpty(opts[key])) {
        throw new AgentError("TOOL_ISOLATION", `agy runs cannot be given ${key}.`);
      }
    }
    if (opts.canUseTool !== undefined) {
      throw new AgentError("TOOL_ISOLATION", "agy runs cannot be combined with canUseTool.");
    }
    // MCP servers and client tools only as native client-tool mode sets them:
    // the route's one placeholder server. Anything else throws.
    const native = agyNativeServer(opts);

    const model = typeof opts.model === "string" && opts.model ? opts.model : defaults.getDefaultModel?.() || "";
    if (!model) throw new AgentError("UNKNOWN", "No model was requested and no default agy model is configured.");

    const effortArgs: string[] = [];
    if (opts.effort !== undefined && !/-(low|medium|high|xhigh|max)$/.test(model)) {
      let effort = String(opts.effort);
      if (effort === "none" || effort === "minimal") effort = "low";
      if (!EFFORT_LEVELS.includes(effort)) {
        throw new Error(`effort must be one of ${EFFORT_LEVELS.join(", ")}`);
      }
      effortArgs.push("--effort", effort);
    }
    const resume = opts.resume ? String(opts.resume) : "";
    const resumeArgs = resume ? ["--conversation", resume] : [];

    const turns = isAsyncIterable(args.prompt) ? args.prompt[Symbol.asyncIterator]() : null;
    if (native && turns) {
      throw new AgentError("TOOL_ISOLATION", "agy native client-tool mode serves one-shot runs only.");
    }
    const oneShot = turns ? null : unpackAgyPrompt(args.prompt);
    const traceId = typeof opts.traceId === "string" ? opts.traceId : "";
    const systemPrompt = opts.systemPrompt ? String(opts.systemPrompt) : "You are a helpful assistant.";

    // Let the Session reject an oversized later message without touching the child.
    if (typeof opts.registerLaterTurnValidator === "function") {
      (opts.registerLaterTurnValidator as (fn: (text: string) => void) => void)((prompt) => assertAgyStdinMessageSize(unpackAgyPrompt(prompt)?.text ?? prompt));
    }

    return {
      async *[Symbol.asyncIterator]() {
        const outer = opts.abortController as AbortController | undefined;
        const childAc = new AbortController();
        const feed = new LineFeed();
        let awaitingInput = false;
        // A one-shot run has its turn in flight from the start; a Session
        // has none until its first message is sent.
        let turnActive = !turns;
        let convId = "";
        let vetted = false;
        let outerAborted = false;
        let killTimer: NodeJS.Timeout | null = null;
        let dir = "";
        // Native client-tool mode: the run's hook files, and each step agy
        // reported for one of the client's tools, in order.
        let nativeRun: AgyNativeRun | null = null;
        const clientSteps = new Map<number, ClientStep>();
        // Structural problems with client steps, reported at the result.
        const stepProblems: string[] = [];
        // The current invocation batch, the response step indexes that advanced
        // it, and whether the last step was an indexless response update.
        let batch = 0;
        const responseIndexes = new Set<number>();
        let lastWasIndexlessResponse = false;
        // Set once any client step ended in a hook denial; later reply text is dropped.
        let hookDenied = false;
        // Set when non-blank reply text arrived after a hook denial.
        let textAfterDenial = false;
        // Client-tool steps with no usable step index that are still ACTIVE, by tool name.
        const pendingIndexless = new Map<string, number>();

        const serverTimeoutMs = typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
        const timeoutMs = turns ? undefined : serverTimeoutMs + CLI_BACKSTOP_MS;
        const idleMs = typeof opts.idleTimeoutMs === "number" && opts.idleTimeoutMs > 0 ? opts.idleTimeoutMs : getIdleTimeoutMs();

        const timing = { spawnedAt: Date.now(), lastAt: Date.now(), lines: 0, firstLineMs: -1, maxGapMs: 0 };
        let outcome = "stopped";
        let parsed = 0;
        let skipped = 0;
        let thinkingTokens = 0;
        let progress: NodeJS.Timeout | null = null;

        // After a successful turn: wait for the Session's next message, or
        // end stdin when its caller is finished. Nothing is sent once the
        // outer signal has aborted, even if a pending message arrives.
        const nextTurn = async (): Promise<void> => {
          if (outerAborted) {
            feed.end();
            return;
          }
          awaitingInput = true;
          try {
            const next = await turns!.next();
            if (next.done || outerAborted) {
              feed.end();
            } else {
              const line = userLine(userText(next.value));
              traceAppendRaw(traceId, "prompt.txt", line);
              turnActive = true;
              feed.push(line);
            }
          } catch {
            feed.end();
          } finally {
            awaitingInput = false;
          }
        };

        // Idle with nothing in flight: let agy exit by itself, with a kill
        // fallback. Mid-turn: stop it at once.
        const onOuterAbort = () => {
          outerAborted = true;
          if (awaitingInput && !turnActive) {
            feed.end();
            if (!killTimer) {
              killTimer = setTimeout(() => childAc.abort(), GRACEFUL_EXIT_MS);
              killTimer.unref?.();
            }
          } else {
            childAc.abort();
          }
        };

        try {
          // The first message and any earlier history. A Session's first
          // message is awaited before anything is spawned.
          let promptText = "";
          let history = "";
          if (turns) {
            if (outer?.signal.aborted) {
              outerAborted = true;
              return;
            }
            let onFirstAbort: (() => void) | undefined;
            const aborted = new Promise<null>((res) => {
              if (!outer) return;
              onFirstAbort = () => res(null);
              outer.signal.addEventListener("abort", onFirstAbort, { once: true });
            });
            let got: IteratorResult<unknown> | null;
            awaitingInput = true;
            try {
              got = await Promise.race([turns.next(), aborted]);
            } finally {
              awaitingInput = false;
              if (outer && onFirstAbort) outer.signal.removeEventListener("abort", onFirstAbort);
            }
            if (!got || outer?.signal.aborted) {
              outerAborted = true;
              return;
            }
            if (got.done) return;
            const m = isObj(got.value) ? got.value : {};
            const inner = isObj(m.message) ? m.message : {};
            const branded = unpackAgyPrompt(inner.content);
            promptText = branded ? branded.text : userText(got.value);
            history = branded ? branded.history : "";
          } else if (oneShot) {
            promptText = oneShot.text;
            history = oneShot.history;
          } else {
            promptText = typeof args.prompt === "string" ? args.prompt : JSON.stringify(args.prompt);
          }
          // A message over the stdin cap moves into the history, and a fixed
          // line asks agy to answer it.
          if (Buffer.byteLength(promptText, "utf8") > AGY_MAX_STDIN_MESSAGE_BYTES) {
            history = (history ? history + "\n\n" : "") + `Current message:\n${promptText}`;
            promptText = "Respond to the last message of the conversation above.";
          }
          const firstLine = userLine(promptText);

          dir = await mkdtemp(join(tmpdir(), "otterly-agy-"));
          const agentDir = join(dir, ".agents", "agents", "otterly");
          await mkdir(agentDir, { recursive: true });
          // A native run: the placeholder server with every offered tool eager,
          // the capture hooks, and any omitted description continuations or
          // stripped parameter notes, which go at the end of the agent file.
          let reference = "";
          if (native) {
            const fitted = fitAgyTools(readAgyNativeTools(native));
            if (!fitted) throw new AgentError("UNKNOWN", "The offered tools do not fit agy's tool-definition budget, even shortened.");
            nativeRun = await writeAgyNativeRun(dir, native, fitted);
            reference = fitted.reference;
            logDiag("info", {
              requestId: traceId,
              message: "agy_native_tools",
              tools: fitted.tools.length,
              altered: fitted.altered,
              bytesBefore: fitted.bytesBefore,
              bytesAfter: fitted.bytesAfter,
            });
            traceWrite(traceId, "agy-mcp-config.json", nativeRun.mcpConfig);
          }
          const agentMd =
            AGENT_HEADER +
            systemPrompt +
            (native ? "\n\n" + NATIVE_SUMMARY_INSTRUCTION : "") +
            (reference ? "\n\n" + reference : "") +
            (history ? "\n\n# Previous conversation context\n" + history : "");
          await writeFile(join(agentDir, "agent.md"), agentMd);
          const settingsPath = join(dir, "settings.json");
          await writeFile(settingsPath, JSON.stringify(SETTINGS));

          const cmd = [
            agyBin, "--agent", "otterly", "--settings", settingsPath, "--model", model,
            ...effortArgs, ...resumeArgs,
            "--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json",
          ];
          const cmdText = formatCommand(cmd);
          logDiag("info", {
            requestId: traceId,
            message: "agy_spawn",
            model,
            promptChars: promptText.length,
            systemPromptChars: systemPrompt.length,
            commandHead: cmdText.slice(0, 2000),
          });
          traceWrite(traceId, "agent.md", agentMd);
          traceWrite(traceId, "command.txt", cmdText);

          let input: string | LineFeed;
          traceAppendRaw(traceId, "prompt.txt", firstLine);
          if (turns) {
            // The first message is queued now; later ones follow each result.
            turnActive = true;
            feed.push(firstLine);
            input = feed;
          } else {
            input = firstLine;
          }

          if (outer) {
            if (outer.signal.aborted) onOuterAbort();
            else outer.signal.addEventListener("abort", onOuterAbort, { once: true });
          }

          progress = setInterval(() => {
            const now = Date.now();
            log("info", {
              requestId: traceId,
              message: "cli_progress",
              model,
              elapsedS: Math.round((now - timing.spawnedAt) / 1000),
              lines: timing.lines,
              silentS: Math.round((now - timing.lastAt) / 1000),
              thinkingTokens,
            });
          }, PROGRESS_INTERVAL_MS);
          progress.unref?.();

          const onLine = (line: string) => {
            const now = Date.now();
            const gap = now - timing.lastAt;
            if (gap > timing.maxGapMs) timing.maxGapMs = gap;
            if (timing.firstLineMs < 0) timing.firstLineMs = now - timing.spawnedAt;
            timing.lastAt = now;
            timing.lines++;
            const m = /"event"\s*:\s*"([^"]*)"/.exec(line.slice(0, 200));
            traceAppend(traceId, "cli-stdout.live.ndjson", line);
            traceAppend(traceId, "cli-timing.tsv", `${now - timing.spawnedAt}\t${gap}\t${line.length}\t${m ? m[1] : ""}`);
          };
          const onStderr = (chunk: Buffer) => traceAppendRaw(traceId, "cli-stderr.txt", chunk.toString("utf-8"));

          let prevIn = 0;
          let prevOut = 0;
          let prevCache = 0;

          for await (const line of streamLines(cmd, {
            cwd: dir,
            programName: "agy",
            abortController: childAc,
            timeoutMs,
            idleTimeoutMs: idleMs,
            idleExempt: () => awaitingInput,
            input,
            onLine,
            onStderr,
          })) {
            let parsedLine: unknown;
            try {
              parsedLine = JSON.parse(line);
            } catch {
              skipped++;
              logDiag("warn", { requestId: traceId, message: "cli_line_unparsed", lineChars: line.length, head: line.slice(0, 300) });
              continue;
            }
            if (!isObj(parsedLine)) {
              skipped++;
              logDiag("warn", { requestId: traceId, message: "cli_line_unparsed", lineChars: line.length, head: line.slice(0, 300) });
              continue;
            }
            parsed++;
            const obj = parsedLine;
            const kind = typeof obj.event === "string" ? obj.event : "";

            if (kind === "init") {
              // Record the id first so the conversation is cleaned up even
              // when the isolation checks below reject the run.
              if (typeof obj.conversation_id === "string" && obj.conversation_id) convId = obj.conversation_id;
              if (!convId) throw new AgentError("TOOL_ISOLATION", "agy init message has no conversation_id.");
              const init = obj.init;
              if (!isObj(init)) throw new AgentError("TOOL_ISOLATION", "agy init message is malformed.");
              if (init.agent !== "otterly" || init.permission_mode !== "strict") {
                throw new AgentError("TOOL_ISOLATION", "agy did not start in the isolated otterly agent with strict permissions.");
              }
              vetted = true;
              if (native) {
                // agy's init never lists MCP tools, so the inventory the
                // engine's native reader checks is the one this run was given.
                yield {
                  type: "system",
                  subtype: "init",
                  session_id: convId,
                  model: typeof init.model === "string" && init.model ? init.model : model,
                  cwd: typeof init.cwd === "string" && init.cwd ? init.cwd : dir,
                  tools: native.toolNames.map((name) => NATIVE_TOOL_PREFIX + name),
                  mcp_servers: [{ name: NATIVE_SERVER_NAME, status: "connected" }],
                  permissionMode: "dontAsk",
                  agy_tools: init.tools,
                };
                yield { type: "stream_event", event: { type: "message_start", message: {} } };
                continue;
              }
              yield {
                type: "system",
                subtype: "init",
                session_id: convId,
                model: typeof init.model === "string" && init.model ? init.model : model,
                cwd: typeof init.cwd === "string" && init.cwd ? init.cwd : dir,
                tools: [],
                mcp_servers: [],
                agy_tools: init.tools,
              };
              continue;
            }

            if (kind === "step_update") {
              if (!vetted) throw new AgentError("TOOL_ISOLATION", "agy sent output before a vetted init message.");
              const step = obj.step_update;
              if (!isObj(step)) throw new AgentError("UNKNOWN", "agy step_update message is malformed.");
              if (isObj(step.usage)) thinkingTokens += num(step.usage.thinking_tokens);
              const stepType = typeof step.step_type === "string" ? step.step_type : "";
              if (stepType !== "agent_response") lastWasIndexlessResponse = false;
              if (stepType === "agent_response") {
                const delta = step.text_delta;
                if (native) {
                  // Updates sharing a step index are one model invocation; a new
                  // index (or the first of an indexless run) starts a new batch.
                  const respIdx = step.step_index;
                  if (typeof respIdx === "number" && Number.isSafeInteger(respIdx) && respIdx >= 0) {
                    if (!responseIndexes.has(respIdx)) {
                      responseIndexes.add(respIdx);
                      batch++;
                    }
                    lastWasIndexlessResponse = false;
                  } else {
                    if (!lastWasIndexlessResponse) batch++;
                    lastWasIndexlessResponse = true;
                  }
                }
                // In a native turn the calls come last: after a hook denial all
                // reply text is dropped, and non-blank text is reported at the result.
                if (hookDenied && typeof delta === "string" && delta) {
                  if (delta.trim()) textAfterDenial = true;
                  continue;
                }
                if (typeof delta === "string" && delta) {
                  yield {
                    type: "stream_event",
                    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: delta } },
                  };
                }
                continue;
              }
              if (stepType === "tool") {
                const tool = typeof step.tool_name === "string" ? step.tool_name : "";
                if (!tool) throw new AgentError("NATIVE_TOOL_CALL", "agy sent a tool step with no tool name.");
                if (tool === "manage_task" || (native && AGY_INTERNAL_TOOLS.has(tool))) {
                  logDiag("info", { requestId: traceId, message: "agy_internal_tool", tool });
                  continue;
                }
                if (native && tool.startsWith(AGY_NATIVE_TOOL_PREFIX)) {
                  // A call to one of the client's tools. The hook denies it,
                  // so its step must end in ERROR; anything else may have run.
                  const state = typeof step.state === "string" ? step.state : "";
                  // Isolation comes first: a step that may have run is fatal.
                  if (state !== "ACTIVE" && state !== "ERROR") {
                    throw new AgentError("TOOL_ISOLATION", `agy's step for the client tool ${tool} ended ${state || "without a state"}, not refused.`);
                  }
                  const idx = step.step_index;
                  const info = isObj(step.tool_info) ? step.tool_info : {};
                  const err = isObj(info.error) ? info.error : {};
                  const message = typeof err.message === "string" ? err.message : "";
                  // Any client ERROR with the denial prefix, indexed or not, starts the text ban.
                  if (state === "ERROR" && message.startsWith(HOOK_DENIAL_PREFIX)) hookDenied = true;
                  if (typeof idx !== "number" || !Number.isSafeInteger(idx) || idx < 0) {
                    // Rule 1 only: an unindexed ACTIVE stays pending until an unindexed ERROR of the same name.
                    const pending = pendingIndexless.get(tool) ?? 0;
                    if (state === "ACTIVE") {
                      pendingIndexless.set(tool, pending + 1);
                    } else if (pending > 1) {
                      pendingIndexless.set(tool, pending - 1);
                    } else if (pending === 1) {
                      pendingIndexless.delete(tool);
                    }
                    stepProblems.push(`a step for the client tool ${tool} has a missing or invalid step index`);
                    continue;
                  }
                  const existing = clientSteps.get(idx);
                  if (!existing) {
                    clientSteps.set(idx, { name: tool, state, batch, message });
                  } else {
                    if (existing.name !== tool) {
                      stepProblems.push(`step index ${idx} was used for both ${existing.name} and ${tool}`);
                    }
                    if (existing.batch !== batch) {
                      stepProblems.push(`step index ${idx} was used in more than one invocation batch`);
                    }
                    if (existing.state === "ERROR" && state === "ACTIVE") {
                      stepProblems.push(`step index ${idx} for ${existing.name} went from ERROR back to ACTIVE`);
                    } else if (existing.state === "ERROR" && state === "ERROR") {
                      stepProblems.push(`step index ${idx} for ${existing.name} ended in ERROR more than once`);
                    }
                    // The latest update always wins, so an ACTIVE at the result still trips isolation.
                    existing.state = state;
                    existing.message = message;
                  }
                  continue;
                }
                throw new AgentError("NATIVE_TOOL_CALL", `agy tried to call the tool ${tool}.`);
              }
              continue;
            }

            if (kind === "result") {
              if (!vetted) throw new AgentError("TOOL_ISOLATION", "agy sent a result before a vetted init message.");
              const res = obj.result;
              if (!isObj(res)) throw new AgentError("UNKNOWN", "agy result message is malformed.");
              const status = typeof res.status === "string" ? res.status : "";
              if (!status) throw new AgentError("UNKNOWN", "agy result message has no status.");
              if (status !== "SUCCESS") {
                const text = typeof res.error === "string" && res.error ? res.error : `agy stopped: ${status}`;
                feed.end();
                if (native) {
                  const rejected = /^agent executor error: building toolbox: tool "(mcp_c_[A-Za-z0-9_-]+)" advertises an invalid parameter schema:/.exec(text);
                  if (rejected) {
                    const tool = rejected[1].slice(AGY_NATIVE_TOOL_PREFIX.length);
                    if (native.toolNames.includes(tool)) throw new AgyToolSchemaRejectedError(tool, new Error(text));
                  }
                }
                if (EXHAUSTION_RE.test(text)) {
                  try { defaults.onExhaustion?.(); } catch { /* observers must not break the run */ }
                  throw new CliUsageLimitError(text, "Antigravity");
                }
                throw classifyError(new Error(text), "agy");
              }
              if (typeof res.response !== "string" || !isObj(res.usage)) {
                throw new AgentError("UNKNOWN", "agy success result is malformed.");
              }
              turnActive = false;
              const u = res.usage;
              const cumIn = num(u.input_tokens);
              const cumOut = num(u.output_tokens);
              const cumCache = num(u.cache_read_tokens);
              const usage = {
                input_tokens: cumIn - prevIn,
                output_tokens: cumOut - prevOut,
                cache_read_input_tokens: cumCache - prevCache,
              };
              prevIn = cumIn;
              prevOut = cumOut;
              prevCache = cumCache;
              if (nativeRun) {
                // The calls come from the hook log, which has their full
                // arguments; the stream's copies are trimmed.
                // Isolation first: any unfinished step may have run.
                for (const [name, count] of pendingIndexless) {
                  if (count > 0) {
                    throw new AgentError("TOOL_ISOLATION", `agy's step for the client tool ${name} ended ACTIVE, not refused.`);
                  }
                }
                const open = [...clientSteps.values()].find((s) => s.state !== "ERROR");
                if (open) {
                  throw new AgentError("TOOL_ISOLATION", `agy's step for the client tool ${open.name} ended ${open.state || "without a state"}, not refused.`);
                }
                if (textAfterDenial) {
                  throw new AgentError("NATIVE_TURN_UNEXPECTED", "agy wrote reply text after a client tool call");
                }
                // Each reconciliation check fails fast with its own message.
                const mismatch = (why: string): never => {
                  throw new AgentError("NATIVE_TURN_UNEXPECTED", `agy's tool steps do not reconcile with its hook log: ${why}`);
                };
                if (stepProblems.length > 0) mismatch(stepProblems[0]);
                const read = readAgyHookCalls(nativeRun.hookLog);
                if ("problem" in read) mismatch(`the agy hook log is unusable (${read.problem})`);
                const calls = "problem" in read ? [] : read.calls;
                // Each hook record must be unique and match one denied client step.
                const seenIdx = new Set<number>();
                const seenIds = new Set<string>();
                const matched = new Set<number>();
                const matchedBatches = new Set<number>();
                for (const c of calls) {
                  if (seenIdx.has(c.stepIdx)) mismatch(`duplicate stepIdx ${c.stepIdx} in the hook log`);
                  seenIdx.add(c.stepIdx);
                  if (seenIds.has(c.id)) mismatch("duplicate toolCall.id in the hook log");
                  seenIds.add(c.id);
                  const step = clientSteps.get(c.stepIdx);
                  if (!step) mismatch(`the hook call ${c.name} at step index ${c.stepIdx} has no matching client step`);
                  matched.add(c.stepIdx);
                  matchedBatches.add(step!.batch);
                  if (step!.name !== c.name) {
                    mismatch(`step index ${c.stepIdx} is ${step!.name} in the stream but ${c.name} in the hook log`);
                  }
                  if (!step!.message.startsWith(HOOK_DENIAL_PREFIX)) {
                    mismatch(`step index ${c.stepIdx} for ${c.name} ended in an error that is not a hook denial`);
                  }
                }
                // A step the hook never saw is fine only when agy's validator rejected it.
                let rejectedByAgy = 0;
                const rejectedBatches = new Set<number>();
                for (const [idx, step] of clientSteps) {
                  if (matched.has(idx)) continue;
                  if (!step.message.startsWith(INVALID_ARGUMENTS_PREFIX)) {
                    mismatch(`step index ${idx} for ${step.name} has no hook record and no invalid-arguments rejection`);
                  }
                  rejectedByAgy++;
                  rejectedBatches.add(step.batch);
                }
                for (const b of rejectedBatches) {
                  if (matchedBatches.has(b)) mismatch(`invocation batch ${b} mixes hook-denied calls with calls rejected for invalid arguments`);
                }
                if (rejectedByAgy > 0) {
                  logDiag("info", { requestId: traceId, message: "agy_client_steps_rejected_by_agy", count: rejectedByAgy });
                }
                for (let i = 0; i < calls.length; i++) {
                  const index = i + 1;
                  const name = NATIVE_TOOL_PREFIX + calls[i].name.slice(AGY_NATIVE_TOOL_PREFIX.length);
                  yield {
                    type: "stream_event",
                    event: { type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_agy_${index}`, name, input: {} } },
                  };
                  yield {
                    type: "stream_event",
                    event: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(calls[i].args) } },
                  };
                  yield { type: "stream_event", event: { type: "content_block_stop", index } };
                }
                yield {
                  type: "stream_event",
                  event: { type: "message_delta", delta: { stop_reason: calls.length > 0 ? "tool_use" : "end_turn" }, usage },
                };
                yield { type: "stream_event", event: { type: "message_stop" } };
                yield {
                  type: "result",
                  subtype: calls.length > 0 ? "error_max_turns" : "success",
                  is_error: false,
                  result: res.response,
                  session_id: convId,
                  duration_ms: num(res.duration_seconds) * 1000,
                  total_cost_usd: 0,
                  usage,
                };
                continue;
              }
              // Register the wait for the next message before the result is
              // yielded, so the Session can answer it at once.
              if (turns) void nextTurn();
              yield {
                type: "result",
                subtype: "success",
                is_error: false,
                result: res.response,
                session_id: convId,
                duration_ms: num(res.duration_seconds) * 1000,
                total_cost_usd: 0,
                usage,
              };
              continue;
            }
            // Unknown, user_input and checkpoint events are ignored.
          }

          // The stream ended while a turn was still waiting for its result.
          if (turnActive && !outerAborted) {
            throw new AgentError("UNKNOWN", "agy exited without a result.");
          }
          outcome = "exited";
        } catch (err) {
          outcome = err instanceof CliTerminatedError ? err.reason : "error";
          if (err instanceof CliTerminatedError) {
            logDiag("warn", {
              requestId: traceId,
              message: "cli_terminated",
              reason: err.reason,
              elapsedMs: err.elapsedMs,
              stderrTail: err.stderr.slice(-500),
            });
          }
          throw err;
        } finally {
          feed.end();
          if (progress) clearInterval(progress);
          if (killTimer) clearTimeout(killTimer);
          outer?.signal.removeEventListener("abort", onOuterAbort);
          const now = Date.now();
          logDiag("info", {
            requestId: traceId,
            message: "cli_timing",
            outcome,
            totalMs: now - timing.spawnedAt,
            lines: timing.lines,
            firstLineMs: timing.firstLineMs,
            maxGapMs: Math.max(timing.maxGapMs, now - timing.lastAt),
            trailingSilenceMs: now - timing.lastAt,
          });
          logDiag("info", {
            requestId: traceId,
            message: "cli_stdout",
            lines: timing.lines,
            parsedLines: parsed,
            skippedLines: skipped,
            thinkingTokens,
          });
          // The child has exited by now. Delete the conversation it created.
          if (convId && !resume) cleanConversation(agyBin, convId, traceId);
          if (nativeRun && traceEnabled()) {
            try {
              traceWrite(traceId, "agy-hooks.ndjson", await readFile(nativeRun.hookLog, "utf8"));
            } catch {
              // no calls were recorded
            }
          }
          if (dir) {
            try {
              await rm(dir, { recursive: true, force: true });
            } catch (err) {
              logDiag("warn", {
                requestId: traceId,
                message: "agy_dir_cleanup_failed",
                dir,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
      },
    };
  };
}
