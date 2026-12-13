// Native client-tool mode for the agy engine (OTTERLY_NATIVE_TOOLS=1).
//
// agy offers outside tools to the model through a workspace MCP config. The
// adapter (agy.ts) points that config at Otterly's placeholder server
// (server/native-tools.ts), marks every tool eager so that the model sees its
// schema, and installs two hooks: PreToolUse records each call with its full
// arguments and denies it, and PreInvocation ends the turn before the model
// call that follows a call to one of the client's tools. The calls are read
// from the hook log, never from agy's stream, which trims long argument values.
//
// agy drops tool definitions without any signal once their total size passes a
// budget, so the offered tools are made compatible and fitted under a cap first
// (fitAgyTools). Each parameter schema is cleaned for agy's Go regexp engine
// (cleanAgySchema), then shortened further if needed. Every tool changed by
// either step gets an entry in the agent file holding only what was left out or
// changed: the rest of its description, the schema compatibility notes and the
// removed parameter notes.

import { readFileSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import { join } from "path";
import { AgentError } from "../errors.js";
import { cleanAgySchema } from "./schema.js";
import { NATIVE_SERVER_NAME, nativeToolsIneligible } from "../server/native-tools.js";
import type { OpenAIChatRequest } from "../server/openai-compat.js";

/** The prefix agy gives each of the placeholder server's tools: tool x is mcp_c_x. */
export const AGY_NATIVE_TOOL_PREFIX = `mcp_${NATIVE_SERVER_NAME}_`;

/** The offered tool definitions are fitted under this many UTF-8 bytes. agy was
 *  seen to drop tools a little under 60,000 characters; this leaves a margin. */
export const AGY_TOOL_BUDGET_BYTES = 50_000;

/** A shortened description keeps at least this many characters of its text. */
export const AGY_MIN_DESCRIPTION_CHARS = 80;

/** Ends every shortened description. It is 30 characters and 32 UTF-8 bytes
 *  long and says that the description continues in the Tool reference. */
export const AGY_CUT_POINTER = " … [continues: Tool reference]";

/** At the final rendering, a cut may move back at most this many characters to
 *  end before a whitespace character, and never below AGY_MIN_DESCRIPTION_CHARS. */
const CUT_RETREAT_CHARS = 8;

/** agy's own tools that stay visible beside the placeholder server's. They are
 *  denied by the hook, logged and never returned to the client. */
export const AGY_INTERNAL_TOOLS: ReadonlySet<string> = new Set(["manage_task", "list_resources", "read_resource"]);

/** One offered tool as agy is given it, in the OpenAI shape the placeholder serves. */
export interface AgyToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
}

/** The offered tools after fitting (fitAgyTools). */
export interface FittedAgyTools {
  /** The definitions agy is given. */
  tools: AgyToolDefinition[];
  /** Names of the tools whose definition was shortened. */
  altered: string[];
  /** The agent-file section holding what was left out of the altered tools; "" when none. */
  reference: string;
  bytesBefore: number;
  bytesAfter: number;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** The tools as the placeholder serves them, or null when one is not a named function. */
function definitions(tools: unknown[]): AgyToolDefinition[] | null {
  const out: AgyToolDefinition[] = [];
  for (const tool of tools) {
    if (!isObj(tool) || !isObj(tool.function) || typeof tool.function.name !== "string") return null;
    const fn = tool.function;
    out.push({
      ...tool,
      type: "function",
      function: {
        ...fn,
        name: fn.name as string,
        description: typeof fn.description === "string" ? fn.description : "",
        parameters: fn.parameters || { type: "object", properties: {} },
      },
    });
  }
  return out;
}

/** The size agy counts for a set of tools: model-visible name, description and
 *  JSON parameter schema of each, in UTF-8 bytes. NaN when a tool is malformed. */
export function agyToolBytes(tools: unknown[]): number {
  const defs = definitions(tools);
  if (!defs) return NaN;
  return defs.reduce((sum, d) =>
    sum + bytes(AGY_NATIVE_TOOL_PREFIX + d.function.name) + bytes(d.function.description) + bytes(JSON.stringify(d.function.parameters)), 0);
}

/** Schema keywords whose value is a map of names to schemas. */
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
/** Schema keywords whose value is a list of schemas. */
const SCHEMA_LISTS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
/** Schema keywords whose value is one schema (or, for items, a list of them). */
const SCHEMA_ONE = new Set([
  "items", "additionalItems", "additionalProperties", "contains", "not", "if", "then", "else",
  "propertyNames", "unevaluatedProperties", "unevaluatedItems",
]);

/** A description annotation removed from a parameter schema. */
interface RemovedAnnotation {
  /** RFC 6901 JSON Pointer to the removed description, ending in /description. */
  pointer: string;
  text: string;
}

/** The JSON Pointer (RFC 6901) of a path: each segment escapes ~ as ~0 and / as ~1. */
function jsonPointer(path: string[]): string {
  return path.map((seg) => "/" + seg.replace(/~/g, "~0").replace(/\//g, "~1")).join("");
}

/**
 * Copy a JSON Schema without its `description` annotations. Only the keyword
 * is removed: a property *named* description is a parameter and stays, as do
 * types, enums, required lists, defaults and every level of nesting. When
 * `found` is given, each removed annotation is added to it, in traversal order,
 * with its pointer; without it no path or text is built.
 */
function walkSchema(schema: unknown, path: string[], found: RemovedAnnotation[] | null): unknown {
  if (!isObj(schema)) return schema;
  const at = (...segments: string[]): string[] => (found ? [...path, ...segments] : path);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "description" && typeof value === "string") {
      if (found) found.push({ pointer: jsonPointer(at(key)), text: value });
      continue;
    }
    if (SCHEMA_MAPS.has(key) && isObj(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, walkSchema(sub, at(key, name), found)]));
    } else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) {
      out[key] = value.map((sub, n) => walkSchema(sub, at(key, String(n)), found));
    } else if (SCHEMA_ONE.has(key)) {
      out[key] = Array.isArray(value)
        ? value.map((sub, n) => walkSchema(sub, at(key, String(n)), found))
        : walkSchema(value, at(key), found);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** A JSON Schema without its `description` annotations (see walkSchema). */
export function stripSchemaDescriptions(schema: unknown): unknown {
  return walkSchema(schema, [], null);
}

const REFERENCE_HEADER = [
  "# Tool reference",
  "",
  "Some of your tool definitions were adapted for schema compatibility and shortened to fit. Each entry below holds only what was changed or left out of one tool. " +
    "\"Description continues\" is the rest of the description, which resumes exactly where the shortened one stops. " +
    "Each line starting with \"-\" is a parameter note: a JSON Pointer (RFC 6901) into the tool's parameter schema, " +
    "then the note's text as a JSON string. Read each remaining description and parameter note as part of the corresponding tool.",
].join("\n");

/** The reference entry of one altered tool: the description suffix cut off, if any, and its parameter notes (schema compatibility notes, then removed annotations). */
function referenceEntry(name: string, suffix: string, removed: RemovedAnnotation[]): string {
  const parts = [`## ${AGY_NATIVE_TOOL_PREFIX}${name}`];
  if (suffix) parts.push(`Description continues: ${suffix}`);
  if (removed.length > 0) {
    parts.push(removed.map((r) => `- ${JSON.stringify(r.pointer)}: ${JSON.stringify(r.text)}`).join("\n"));
  }
  return parts.join("\n\n");
}

/**
 * Fit the offered tools under `cap` bytes, as agyToolBytes counts them. When
 * they exceed it, what agy is given is shortened in this order until it fits:
 * descriptions cut evenly, longest first, each keeping at least
 * AGY_MIN_DESCRIPTION_CHARS characters and ending in AGY_CUT_POINTER; then the
 * description annotations of parameter schemas removed, the tools that save
 * most first, with descriptions again cut no further than needed. The cut
 * length is chosen first; the final rendering may then move each cut back a few
 * characters to a whitespace boundary (never below the minimum), which only
 * shortens it. What each altered tool lost, the rest of its description
 * and its removed parameter notes, goes into `reference`. `bytesAfter` is the
 * size of the tools as finally rendered. Null when even that does not fit, or
 * when a tool is malformed.
 */
export function fitAgyTools(tools: unknown[], cap = AGY_TOOL_BUDGET_BYTES): FittedAgyTools | null {
  const defs = definitions(tools);
  if (!defs) return null;
  const pointerChars = Array.from(AGY_CUT_POINTER).length;
  const nameBytes = defs.map((d) => bytes(AGY_NATIVE_TOOL_PREFIX + d.function.name));
  const chars = defs.map((d) => Array.from(d.function.description));
  const originalBytes = agyToolBytes(defs);
  // Each parameter schema is made compatible with agy's regexp engine first.
  const cleaned = defs.map((d) => cleanAgySchema(d.function.parameters));
  const fullSchemaBytes = cleaned.map((c) => bytes(JSON.stringify(c.schema)));
  const strippedSchemas = cleaned.map((c) => stripSchemaDescriptions(c.schema));
  const strippedSchemaBytes = strippedSchemas.map((s) => bytes(JSON.stringify(s)));
  const stripped = new Set<number>();

  // A description at a cut level: unchanged when cutting would not shorten it.
  const descriptionAt = (i: number, level: number | null): string =>
    level === null || chars[i].length <= level + pointerChars
      ? defs[i].function.description
      : chars[i].slice(0, level).join("") + AGY_CUT_POINTER;
  const total = (level: number | null): number => defs.reduce((sum, _d, i) =>
    sum + nameBytes[i] + bytes(descriptionAt(i, level)) + (stripped.has(i) ? strippedSchemaBytes[i] : fullSchemaBytes[i]), 0);
  const longest = chars.reduce((max, c) => Math.max(max, c.length), 0);
  // The highest cut level that fits, or undefined when even the lowest does not.
  const search = (): number | undefined => {
    if (total(AGY_MIN_DESCRIPTION_CHARS) > cap) return undefined;
    let lo = AGY_MIN_DESCRIPTION_CHARS;
    let hi = Math.max(AGY_MIN_DESCRIPTION_CHARS, longest);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (total(mid) <= cap) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  const bytesBefore = originalBytes;
  let level: number | null = null;
  if (total(null) > cap) {
    let found = search();
    if (found === undefined) {
      const order = defs
        .map((_d, i) => i)
        .filter((i) => strippedSchemaBytes[i] < fullSchemaBytes[i])
        .sort((a, b) => (fullSchemaBytes[b] - strippedSchemaBytes[b]) - (fullSchemaBytes[a] - strippedSchemaBytes[a]));
      for (const i of order) {
        stripped.add(i);
        if (total(AGY_MIN_DESCRIPTION_CHARS) <= cap) break;
      }
      found = search();
      if (found === undefined) return null;
    }
    level = found;
  }

  const out: AgyToolDefinition[] = [];
  const altered: string[] = [];
  const entries: string[] = [];
  defs.forEach((def, i) => {
    let description = def.function.description;
    let suffix = "";
    if (level !== null && chars[i].length > level + pointerChars) {
      // Move the cut back to just before whitespace when one is close enough.
      let cut = level;
      for (let k = level; k >= Math.max(AGY_MIN_DESCRIPTION_CHARS, level - CUT_RETREAT_CHARS); k--) {
        if (/\s/.test(chars[i][k])) {
          cut = k;
          break;
        }
      }
      description = chars[i].slice(0, cut).join("") + AGY_CUT_POINTER;
      suffix = chars[i].slice(cut).join("");
    }
    // Only a tool whose schema notes are stripped has its annotations collected.
    const removed: RemovedAnnotation[] = [];
    const parameters = stripped.has(i) ? walkSchema(cleaned[i].schema, [], removed) : cleaned[i].schema;
    out.push({ ...def, function: { ...def.function, description, parameters } });
    const notes: RemovedAnnotation[] = [...cleaned[i].notes, ...removed];
    if (suffix || stripped.has(i) || notes.length > 0) {
      altered.push(def.function.name);
      entries.push(referenceEntry(def.function.name, suffix, notes));
    }
  });
  return {
    tools: out,
    altered,
    reference: entries.length > 0 ? [REFERENCE_HEADER, ...entries].join("\n\n") : "",
    bytesBefore,
    bytesAfter: agyToolBytes(out),
  };
}

/**
 * Why a chat-completion request cannot take the native client-tool path on the
 * agy engine, or null when it can: Claude's rule (nativeToolsIneligible), and
 * no tool declares a top-level parameter named toolSummary, which agy adds to
 * every call itself, and the tools fit the budget after fitAgyTools.
 */
export function agyNativeToolsIneligible(body: OpenAIChatRequest): string | null {
  const reason = nativeToolsIneligible(body);
  if (reason) return reason;
  const tools = body.tools as unknown[];
  for (const tool of tools) {
    const fn = isObj(tool) && isObj(tool.function) ? tool.function : {};
    const params = isObj(fn.parameters) ? fn.parameters : {};
    if (isObj(params.properties) && Object.prototype.hasOwnProperty.call(params.properties, "toolSummary")) {
      return `tool ${String(fn.name)} has a parameter named toolSummary, which agy adds to every call itself`;
    }
  }
  if (!fitAgyTools(tools)) {
    return `the tools do not fit agy's tool-definition budget (${AGY_TOOL_BUDGET_BYTES} bytes), even shortened`;
  }
  return null;
}

/** The placeholder server a native run was given (agyNativeServer). */
export interface AgyNativeServer {
  command: string;
  serverPath: string;
  /** The route's tools.json: the request's tools as received. */
  toolsPath: string;
  /** The placeholder's log, which the route counts calls in. */
  logPath: string;
  /** The offered names, without any prefix. */
  toolNames: string[];
}

function nonEmpty(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === "object") return Object.keys(v).length > 0;
  return false;
}

/**
 * The placeholder server of a native client-tool run, from the engine options
 * the route sets: clientToolsNative naming server c, and mcpServers holding
 * that one stdio server with args [server.mjs, tools.json, log]. Null when the
 * options ask for neither. Any other use of either option is refused.
 */
export function agyNativeServer(opts: Record<string, unknown>): AgyNativeServer | null {
  const native = opts.clientToolsNative;
  const mcp = opts.mcpServers;
  if (native === undefined && !nonEmpty(mcp)) return null;
  const refuse = (why: string) => new AgentError("TOOL_ISOLATION", `agy runs cannot be given MCP servers or client tools except in native client-tool mode: ${why}.`);
  if (!isObj(native) || native.serverName !== NATIVE_SERVER_NAME || !Array.isArray(native.toolNames)
    || native.toolNames.length === 0 || !native.toolNames.every((n) => typeof n === "string")) {
    throw refuse(`clientToolsNative must name server ${NATIVE_SERVER_NAME} and at least one tool`);
  }
  if (!isObj(mcp) || Object.keys(mcp).length !== 1 || !isObj(mcp[NATIVE_SERVER_NAME])) {
    throw refuse(`mcpServers must hold exactly the placeholder server ${NATIVE_SERVER_NAME}`);
  }
  const server = mcp[NATIVE_SERVER_NAME] as Record<string, unknown>;
  const args = server.args;
  if (typeof server.command !== "string" || !Array.isArray(args) || args.length !== 3 || !args.every((a) => typeof a === "string")) {
    throw refuse("the placeholder server must be a command with arguments [server, tools, log]");
  }
  return {
    command: server.command,
    serverPath: args[0] as string,
    toolsPath: args[1] as string,
    logPath: args[2] as string,
    toolNames: native.toolNames as string[],
  };
}

/** The offered tools from the route's tools.json; they must be exactly the named ones. */
export function readAgyNativeTools(server: AgyNativeServer): unknown[] {
  let tools: unknown;
  try {
    tools = JSON.parse(readFileSync(server.toolsPath, "utf8"));
  } catch (err) {
    throw new AgentError("UNKNOWN", `Could not read the offered tools: ${err instanceof Error ? err.message : String(err)}`);
  }
  const names = Array.isArray(tools)
    ? tools.map((t) => (isObj(t) && isObj(t.function) ? t.function.name : undefined))
    : null;
  const want = new Set(server.toolNames);
  if (!names || names.length !== want.size || !names.every((n) => typeof n === "string" && want.has(n))) {
    throw new AgentError("TOOL_ISOLATION", "The offered tools differ from the tool names of the native client-tool run.");
  }
  return tools as unknown[];
}

const PRE_TOOL_SOURCE = `// Otterly's PreToolUse hook for agy native client-tool mode.
// Appends the hook input, exactly as received, to the log named by argv[2],
// then denies the call: the client runs it, not agy.
import { readFileSync, appendFileSync } from "node:fs";

const logPath = process.argv[2];
let input = "";
try {
  input = readFileSync(0, "utf8");
} catch {
  // no input
}
try {
  appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), hook: "PreToolUse", raw: input }) + "\\n");
} catch {
  // A missing record is caught by the adapter, which matches records to tool steps.
}
process.stdout.write(JSON.stringify({ decision: "deny", reason: "This tool is run by the client. Otterly returns the call to it; nothing runs here." }));
`;

const PRE_INVOCATION_SOURCE = `// Otterly's PreInvocation hook for agy native client-tool mode.
// Ends the turn before a model call that follows a call to one of the client's
// tools, so that the turn stops at its calls. Any other model call proceeds,
// so a turn that touched only agy's own tools goes on.
import { readFileSync, appendFileSync } from "node:fs";

const PREFIX = ${JSON.stringify(AGY_NATIVE_TOOL_PREFIX)};
const logPath = process.argv[2];
let input = "";
try {
  input = readFileSync(0, "utf8");
} catch {
  // no input
}
let invocationNum = 0;
try {
  const data = JSON.parse(input);
  if (typeof data.invocationNum === "number") invocationNum = data.invocationNum;
} catch {
  // not JSON: treated as the first model call
}
let clientCalled = false;
if (invocationNum > 0) {
  let text = "";
  try {
    text = readFileSync(logPath, "utf8");
  } catch {
    // no calls recorded
  }
  for (const line of text.split("\\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.hook !== "PreToolUse") continue;
      const call = JSON.parse(entry.raw).toolCall;
      if (call && typeof call.name === "string" && call.name.startsWith(PREFIX)) {
        clientCalled = true;
        break;
      }
    } catch {
      // a damaged line is the adapter's to report
    }
  }
}
const output = clientCalled ? { terminationBehavior: "terminate" } : {};
try {
  appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), hook: "PreInvocation", invocationNum, output }) + "\\n");
} catch {
  // the record is for tracing only
}
process.stdout.write(JSON.stringify(output));
`;

/** What writeAgyNativeRun put in the run directory. */
export interface AgyNativeRun {
  /** The hooks' log: one PreToolUse record per call, with its full arguments. */
  hookLog: string;
  /** The text of .agents/mcp_config.json, for the trace. */
  mcpConfig: string;
}

/** Paths in hook commands are not quoted, so they must need no quoting. */
const SAFE_PATH = /^[\w@%+=:,./-]+$/;

/**
 * Write the files of a native run into the run directory: tools.json (the
 * fitted tools, which the placeholder serves), .agents/mcp_config.json (the
 * placeholder server with every tool eager, and the route's log, so that the
 * route can count calls that reached it), the two hooks and .agents/hooks.json.
 */
export async function writeAgyNativeRun(dir: string, server: AgyNativeServer, fitted: FittedAgyTools): Promise<AgyNativeRun> {
  const agentsDir = join(dir, ".agents");
  const hookDir = join(dir, "hooks");
  await mkdir(agentsDir, { recursive: true });
  await mkdir(hookDir, { recursive: true });
  const toolsPath = join(dir, "tools.json");
  const preTool = join(hookDir, "pre-tool.mjs");
  const preInvocation = join(hookDir, "pre-invocation.mjs");
  const hookLog = join(hookDir, "hooks.ndjson");
  const node = process.execPath;
  for (const path of [node, preTool, preInvocation, hookLog]) {
    if (!SAFE_PATH.test(path)) throw new AgentError("UNKNOWN", `The path ${JSON.stringify(path)} cannot be used in an agy hook command.`);
  }
  await writeFile(toolsPath, JSON.stringify(fitted.tools));
  await writeFile(preTool, PRE_TOOL_SOURCE);
  await writeFile(preInvocation, PRE_INVOCATION_SOURCE);
  const hooks = {
    "otterly-capture": {
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `${node} ${preTool} ${hookLog}`, timeout: 10 }] }],
      PreInvocation: [{ type: "command", command: `${node} ${preInvocation} ${hookLog}`, timeout: 10 }],
    },
  };
  const mcpConfig = JSON.stringify({
    mcpServers: {
      [NATIVE_SERVER_NAME]: {
        command: server.command,
        args: [server.serverPath, toolsPath, server.logPath],
        tools: Object.fromEntries(fitted.tools.map((t) => [t.function.name, { eager: true }])),
      },
    },
  });
  await writeFile(join(agentsDir, "hooks.json"), JSON.stringify(hooks));
  await writeFile(join(agentsDir, "mcp_config.json"), mcpConfig);
  return { hookLog, mcpConfig };
}

/** One call to a client tool, from the hook log. */
export interface AgyHookCall {
  /** As agy named it: mcp_c_x. */
  name: string;
  /** The full arguments, without agy's toolSummary; {} when there were none. */
  args: unknown;
  /** The step index agy gave the call (a safe integer >= 0). */
  stepIdx: number;
  /** The call's id, as agy gave it (a non-empty string). */
  id: string;
}

/**
 * The calls to the client's tools that the PreToolUse hook recorded, in order.
 * Calls to agy's own tools are left out. A missing log holds no calls; one that
 * cannot be read, holds a line that is not a hook record, or holds a client
 * call without a valid stepIdx or toolCall.id, is a problem.
 */
export function readAgyHookCalls(hookLog: string): { calls: AgyHookCall[] } | { problem: string } {
  let text: string;
  try {
    text = readFileSync(hookLog, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { calls: [] };
    return { problem: `cannot read ${hookLog}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const calls: AgyHookCall[] = [];
  const lines = text.split("\n");
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return { problem: `line ${n + 1} is not JSON` };
    }
    if (!isObj(entry)) return { problem: `line ${n + 1} is not a hook record` };
    if (entry.hook !== "PreToolUse") continue;
    let input: unknown;
    try {
      input = JSON.parse(String(entry.raw));
    } catch {
      return { problem: `line ${n + 1} holds hook input that is not JSON` };
    }
    const call = isObj(input) && isObj(input.toolCall) ? input.toolCall : null;
    if (!call || typeof call.name !== "string") return { problem: `line ${n + 1} holds no tool call` };
    if (!call.name.startsWith(AGY_NATIVE_TOOL_PREFIX)) continue;
    const stepIdx = isObj(input) ? input.stepIdx : undefined;
    if (typeof stepIdx !== "number" || !Number.isSafeInteger(stepIdx) || stepIdx < 0) {
      return { problem: `line ${n + 1} holds a missing or invalid stepIdx` };
    }
    const id = call.id;
    if (typeof id !== "string" || id === "") {
      return { problem: `line ${n + 1} holds a missing or invalid toolCall.id` };
    }
    let args: unknown = call.args;
    if (args === undefined || args === null) {
      args = {};
    } else if (isObj(args)) {
      const rest: Record<string, unknown> = { ...args };
      delete rest.toolSummary;
      args = rest;
    }
    calls.push({ name: call.name, args, stepIdx, id });
  }
  return { calls };
}
