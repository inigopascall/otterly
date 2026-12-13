// OpenAI format <-> otterly format translation.
// Pure functions, no I/O.

import crypto from "crypto";
import type { AgentResult } from "../types.js";
import { AgentError } from "../errors.js";
import { getModels, getDefaultModel, getModelOwner } from "./models.js";

// ── Types ──

export interface OpenAIContentPart {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string; detail?: string };
}

export interface OpenAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface OpenAIChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | OpenAIContentPart[] | null;
  /** Present on assistant turns that requested function calls. */
  tool_calls?: OpenAIToolCall[];
  /** Present on `tool` turns: the call this message answers. */
  tool_call_id?: string;
  /** Function name, set by some clients on `tool` turns. */
  name?: string;
}

export interface OpenAIToolFunction {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface OpenAITool {
  type: "function";
  function: OpenAIToolFunction;
}

export interface OpenAIChatRequest {
  model?: string;
  messages: OpenAIChatMessage[];
  stream?: boolean;
  reasoning_effort?: string;
  temperature?: number;
  max_tokens?: number;
  response_format?: { type: "text" | "json_object" };
  tools?: OpenAITool[];
  tool_choice?: string | Record<string, unknown>;
}

export interface OpenAIResponseMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: OpenAIToolCall[];
}

export interface OpenAIChatResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: OpenAIResponseMessage;
    finish_reason: "stop" | "tool_calls" | "length";
  }>;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

export interface OpenAIStreamDelta {
  role?: string;
  content?: string | null;
  /** Thinking text. OpenAI-compatible clients show it as the model's reasoning. */
  reasoning_content?: string;
  tool_calls?: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: { name?: string; arguments?: string };
  }>;
}

export interface OpenAIStreamChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: OpenAIStreamDelta;
    finish_reason: string | null;
  }>;
  /** Token usage. Sent on the final chunk only. */
  usage?: OpenAIUsage;
}

/** OpenAI `usage`. */
export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
}

/**
 * Convert an engine's usage object to OpenAI `usage`. The Claude CLI reports
 * cache reads and cache writes apart from `input_tokens`; OpenAI counts all
 * three as prompt tokens and reports the cache reads again as `cached_tokens`.
 */
export function toOpenAIUsage(usage: unknown): OpenAIUsage {
  const u: Record<string, unknown> = usage && typeof usage === "object" ? usage as Record<string, unknown> : {};
  const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const cached = n(u.cache_read_input_tokens);
  const prompt = n(u.input_tokens) + cached + n(u.cache_creation_input_tokens);
  const completion = n(u.output_tokens);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  };
}

// ── Conversion Functions ──

/** One rendered conversation message, tagged with the role it came from. */
interface RenderedPart {
  role: "user" | "assistant" | "tool";
  text: string;
}

/**
 * Render OpenAI chat messages into role-tagged text parts. The last system
 * message becomes the system prompt; every other message becomes one part.
 * `toolName` renames each tool the history names.
 */
function renderOpenAIMessages(
  body: OpenAIChatRequest,
  toolName: (name: string) => string,
): { parts: RenderedPart[]; systemPrompt: string | null; isMultimodal: boolean } {
  const messages = body.messages || [];
  let systemPrompt: string | null = null;
  const conversationParts: RenderedPart[] = [];
  let isMultimodal = false;

  for (const msg of messages) {
    if (msg.role === "system") {
      systemPrompt = typeof msg.content === "string" ? msg.content : "";
    } else if (msg.role === "user") {
      if (typeof msg.content === "string") {
        conversationParts.push({ role: "user", text: msg.content });
      } else if (Array.isArray(msg.content)) {
        // Multimodal content: extract text parts, note image presence
        const textParts: string[] = [];
        for (const part of msg.content) {
          if (part.type === "text" && part.text) {
            textParts.push(part.text);
          } else if (part.type === "image_url") {
            isMultimodal = true;
            textParts.push("[Image provided]");
          }
        }
        conversationParts.push({ role: "user", text: textParts.join("\n") });
      }
    } else if (msg.role === "assistant") {
      // An assistant turn may be plain text or a function-call request.
      // Text is a string verbatim, or the non-empty text parts of an array joined by newlines.
      let text = "";
      if (typeof msg.content === "string") {
        text = msg.content;
      } else if (Array.isArray(msg.content)) {
        text = msg.content
          .filter((part) => part && part.type === "text" && typeof part.text === "string" && part.text !== "")
          .map((part) => part.text as string)
          .join("\n");
      }
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const lines = msg.tool_calls.map((tc) => {
          const suffix = typeof tc.id === "string" && tc.id !== "" ? ` (call id ${tc.id})` : "";
          return `- ${toolName(tc.function.name)}(${tc.function.arguments})${suffix}`;
        });
        const prefix = text !== "" ? `[Previous assistant response]: ${text}\n` : "";
        conversationParts.push({ role: "assistant", text: `${prefix}called function(s):\n${lines.join("\n")}` });
      } else {
        conversationParts.push({ role: "assistant", text: `[Previous assistant response]: ${text}` });
      }
    } else if (msg.role === "tool") {
      // The caller executed a function we requested and is returning its output.
      const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
      const mappedName = msg.name ? toolName(msg.name) : "";
      const callId = msg.tool_call_id || "";
      const label = msg.name && callId
        ? `function ${mappedName} (call id ${callId})`
        : callId
          ? `call id ${callId}`
          : msg.name
            ? `function ${mappedName}`
            : "function call";
      conversationParts.push({ role: "tool", text: `[Result of ${label}]: ${text}` });
    }
  }

  return { parts: conversationParts, systemPrompt, isMultimodal };
}

/**
 * Convert OpenAI chat messages into a prompt string + systemPrompt
 * for the otterly engine. Detects multimodal content.
 *
 * `opts.toolName` renames each tool the history names: each call of an
 * assistant turn, and the name of a tool turn.
 */
export function openaiToClaudeInput(body: OpenAIChatRequest, opts: { toolName?: (name: string) => string } = {}): {
  prompt: string;
  systemPrompt: string | null;
  isMultimodal: boolean;
} {
  const { parts, systemPrompt, isMultimodal } = renderOpenAIMessages(body, opts.toolName ?? ((name: string) => name));
  const conversationParts = parts.map((p) => p.text);

  let prompt: string;
  if (conversationParts.length <= 1) {
    prompt = conversationParts[0] || "";
  } else {
    const context = conversationParts.slice(0, -1).join("\n\n");
    const lastMessage = conversationParts[conversationParts.length - 1];
    prompt = `Previous conversation context:\n${context}\n\n---\n\nCurrent message:\n${lastMessage}`;
  }

  return { prompt, systemPrompt, isMultimodal };
}

/**
 * Convert OpenAI chat messages into agy input. `prompt` is the last rendered
 * message, or every consecutive trailing tool message, joined with blank
 * lines and carrying no label. `history` is all earlier rendered messages
 * joined the same way ("" when there are none).
 *
 * `opts.toolName` renames each tool the history names.
 */
export function openaiToAgyInput(body: OpenAIChatRequest, opts: { toolName?: (name: string) => string } = {}): {
  prompt: string;
  history: string;
  systemPrompt: string | null;
  isMultimodal: boolean;
} {
  const { parts, systemPrompt, isMultimodal } = renderOpenAIMessages(body, opts.toolName ?? ((name: string) => name));

  // The stdin tail starts at the last part, extended back over trailing tool parts.
  let start = parts.length > 0 ? parts.length - 1 : 0;
  if (parts.length > 0 && parts[start].role === "tool") {
    while (start > 0 && parts[start - 1].role === "tool") start--;
  }

  const prompt = parts.slice(start).map((p) => p.text).join("\n\n");
  const history = parts.slice(0, start).map((p) => p.text).join("\n\n");

  return { prompt, history, systemPrompt, isMultimodal };
}

// ── Function calling ──
//
// otterly drives a headless `claude` that *executes* its own tools and returns
// final text — it has no native "stop and emit a tool call" mode. So when an
// OpenAI client supplies its own `tools` (which IT will execute), we get real
// function calling by instructing Claude to emit a tool-call JSON object, then
// parsing that back into OpenAI `tool_calls`. Claude's own built-in tools are
// disabled (see buildCLICommand in engine.ts), so it cannot run anything on
// the server.

export interface ParsedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** Filled in by parseToolCalls to record HOW the calls were recovered. */
export interface ToolCallParseDiag {
  /** "whole-json" | "function_calls-block" | "embedded-object" */
  format?: string;
  /** How many balanced {...} regions the scanner found. */
  objectsScanned?: number;
}

/**
 * Build the system-prompt addendum that teaches Claude how to request a
 * caller-executed function. `toolChoice` may force a specific function.
 */
export function buildToolInstruction(
  tools: OpenAITool[],
  toolChoice?: OpenAIChatRequest["tool_choice"],
): string {
  const defs = tools.map((t) => ({
    name: t.function.name,
    description: t.function.description || "",
    parameters: t.function.parameters || { type: "object", properties: {} },
  }));

  let forcedName: string | null = null;
  let required = false;
  if (toolChoice && typeof toolChoice === "object") {
    forcedName = (toolChoice as { function?: { name?: string } }).function?.name || null;
  } else if (toolChoice === "required") {
    // OpenAI: the model must call at least one of the provided functions.
    required = true;
  }

  return [
    "You can call the following functions when they would help fulfil the user's request. A separate system executes them and returns the result to you:",
    JSON.stringify(defs, null, 2),
    "",
    "To call one or more functions, output ONLY a single JSON object and nothing else — no prose, no markdown fences. It must have exactly this shape:",
    '{"tool_calls": [{"name": "example_function", "arguments": {"some_text": "a value", "some_number": 42}}]}',
    "",
    "Rules:",
    "- When you emit a function call, do not also answer the request yourself; the function result will be returned to you.",
    "- Never claim you lack access to data, the internet, or tools when a listed function provides it — emit the call instead.",
    "- Fill arguments from the user request, matching each function's JSON Schema.",
    "- Do not invent functions that are not listed above.",
    "- Emit the object on one line. Inside string values, encode newlines as \\n and quotes as \\\" — a raw line break inside a string is invalid JSON.",
    "- Emit the JSON object itself. An XML-style <invoke> / <parameter> block is not a function call here: it is returned to the user as plain text and nothing runs.",
    "- Close every bracket. The object ends with a closing brace for the arguments object, a closing brace for the call object, a closing square bracket for the array, then a final closing brace for the outer object.",
    forcedName
      ? `- You MUST call the function "${forcedName}".`
      : required
        ? "- You MUST call at least one of the listed functions. Do not reply with plain text."
        : "- If no listed function is needed, ignore everything above and answer the user's request fully, completely, and normally.",
  ].join("\n");
}

/**
 * Repeated after the user request. buildToolInstruction sits at the very top of
 * a prompt that routinely runs to hundreds of thousands of characters, so by the
 * point generation begins the format rule is a long way behind; this puts it
 * back within reach.
 */
export const TOOL_CALL_REMINDER = [
  "=== REMINDER ===",
  "If you are calling a function, your entire reply must be one JSON object of the form",
  '{"tool_calls": [{"name": "...", "arguments": {...}}]}.',
  "Any other form of call, including <invoke> / <parameter> tags, is not executed.",
  "If you are not calling a function, answer normally and ignore this.",
].join("\n");

/**
 * Scan a string for every top-level balanced `{...}` region, ignoring braces
 * that appear inside JSON string literals. Lets us recover the tool-call object
 * even when it is surrounded by prose, a thinking block, or a trailing note that
 * also contains braces (a naive first-`{`-to-last-`}` slice would span them and
 * produce invalid JSON).
 */
function extractJsonObjects(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          out.push(s.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return out;
}

/**
 * Parse Claude's text output for a tool-call JSON object. Returns the parsed
 * calls, or null when the output is an ordinary text answer. Tolerates stray
 * code fences and surrounding prose / thinking blocks around the JSON.
 */
export function parseToolCalls(text: string, diag?: ToolCallParseDiag): ParsedToolCall[] | null {
  if (!text) return null;
  let s = text.trim();

  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) s = fence[1].trim();

  const calls: ParsedToolCall[] = [];
  const pushCall = (raw: unknown) => {
    const e = raw as { name?: string; arguments?: unknown; function?: { name?: string; arguments?: unknown } };
    const name = e?.name ?? e?.function?.name;
    if (typeof name !== "string" || !name) return;
    let args: unknown = e.arguments ?? e.function?.arguments ?? {};
    if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = { value: args }; } }
    if (typeof args !== "object" || args === null) args = {};
    calls.push({ name, arguments: args as Record<string, unknown> });
  };
  const ingest = (parsed: unknown) => {
    if (Array.isArray(parsed)) { for (const r of parsed) pushCall(r); }
    else if (parsed && typeof parsed === "object") {
      const tc = (parsed as { tool_calls?: unknown }).tool_calls;
      if (Array.isArray(tc)) { for (const r of tc) pushCall(r); }
      else pushCall(parsed); // bare {name,arguments}
    }
  };

  // Format A: whole reply is JSON ({"tool_calls":[...]} | [..] | {name,arguments})
  try {
    ingest(JSON.parse(s));
    if (calls.length) { if (diag) diag.format = "whole-json"; return calls; }
  } catch { /* fall through */ }

  // Format B: <function_calls> ... </function_calls> blocks (Claude's leak),
  // each containing a JSON array or object. Multiple blocks allowed.
  const blockRe = /<function_calls>\s*([\s\S]*?)\s*<\/function_calls>/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(s)) !== null) {
    try { ingest(JSON.parse(m[1].trim())); } catch { /* skip */ }
  }
  if (calls.length) { if (diag) diag.format = "function_calls-block"; return calls; }

  // Format C: any embedded balanced {...} or [...] regions containing calls.
  const frags = extractJsonObjects(s);
  if (diag) diag.objectsScanned = frags.length;
  for (const frag of frags) {
    try { ingest(JSON.parse(frag)); } catch { /* skip */ }
  }
  if (calls.length && diag) diag.format = "embedded-object";
  return calls.length ? calls : null;
}

/** Convert parsed calls into OpenAI `tool_calls` with generated ids. */
export function toOpenAIToolCalls(parsed: ParsedToolCall[]): OpenAIToolCall[] {
  return parsed.map((c) => ({
    id: `call_${crypto.randomUUID().slice(0, 24).replace(/-/g, "")}`,
    type: "function" as const,
    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
  }));
}

/**
 * Fingerprint a reply that could NOT be parsed into tool calls. Returns a small,
 * loggable object naming every tool-call marker present in the text, so a leak
 * can be diagnosed from the log alone instead of by guessing at its shape.
 */
export function describeToolCallIntent(
  text: string,
  knownTools: string[] = [],
): Record<string, unknown> {
  const s = (text || "").trim();
  const objects = extractJsonObjects(s);

  let firstObjectKeys: string[] = [];
  if (objects.length > 0) {
    try {
      const o = JSON.parse(objects[0]);
      if (o && typeof o === "object" && !Array.isArray(o)) {
        firstObjectKeys = Object.keys(o as Record<string, unknown>).slice(0, 12);
      }
    } catch { /* leave empty */ }
  }

  let toolNameOnOwnLine: string | null = null;
  for (const name of knownTools) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`^\\s*${esc}\\s*$`, "m").test(s)) {
      toolNameOnOwnLine = name;
      break;
    }
  }

  return {
    startsWithEnvelope: /^\{\s*"tool_calls"\s*:/.test(s),
    containsToolCallsKey: s.includes('"tool_calls"'),
    containsInvokeOpen: /<\s*(antml:)?invoke\b/i.test(s),
    containsInvokeClose: /<\/\s*(antml:)?invoke\s*>/i.test(s),
    containsFunctionCallsTag: /<\s*\/?\s*(antml:)?function_calls\b/i.test(s),
    containsParameterTag: /<\s*(antml:)?parameter\b/i.test(s),
    startsWithBrace: s.startsWith("{"),
    balancedObjectCount: objects.length,
    firstObjectKeys,
    toolNameOnOwnLine,
  };
}

// ── Response Builders ──

/**
 * Build a non-streaming OpenAI chat completion response. Pass `toolCalls` to
 * emit a function-call turn (content is then null and finish_reason is
 * "tool_calls", per the OpenAI spec).
 */
export function claudeResultToOpenai(
  text: string,
  model: string,
  usage?: AgentResult["usage"],
  toolCalls?: OpenAIToolCall[],
  notice?: string,
): OpenAIChatResponse {
  const id = `chatcmpl-otterly-${crypto.randomUUID().slice(0, 12)}`;
  const inputTokens = usage?.input_tokens || 0;
  const outputTokens = usage?.output_tokens || 0;
  const hasTools = Array.isArray(toolCalls) && toolCalls.length > 0;

  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model || getDefaultModel(),
    choices: [
      {
        index: 0,
        message: hasTools
          ? { role: "assistant", content: notice ?? null, tool_calls: toolCalls }
          : { role: "assistant", content: text || "" },
        finish_reason: hasTools ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  };
}

/** Build the OpenAI `GET /v1/models` list payload from the model catalog. */
export function buildModelsList(): {
  object: "list";
  data: Array<{ id: string; object: "model"; created: number; owned_by: string }>;
} {
  const created = Math.floor(Date.now() / 1000);
  const owned_by = getModelOwner();
  return {
    object: "list",
    data: getModels().map((m) => ({ id: m.id, object: "model" as const, created, owned_by })),
  };
}

/**
 * Build a streaming SSE chunk. Pass `usage` on the final chunk.
 */
export function makeStreamChunk(
  id: string,
  delta: OpenAIStreamDelta,
  finishReason: string | null,
  model: string,
  usage?: OpenAIUsage,
): OpenAIStreamChunk {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: model || getDefaultModel(),
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

/**
 * Format a chunk as an SSE data line.
 */
export function sseData(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

/**
 * Map error to HTTP status code.
 */
export function errorToHttpStatus(err: unknown): number {
  if (err instanceof AgentError && err.code === "NATIVE_TOOL_CALL") return 502;
  if (err instanceof AgentError && err.code === "TOOL_ISOLATION") return 502;
  if (err instanceof AgentError && err.code === "NATIVE_TURN_UNEXPECTED") return 502;
  if (err instanceof AgentError && err.code === "TIMEOUT") return 504;
  // agy stdin overflow, matched by name so this module does not import the transport.
  if (err instanceof Error && err.name === "AgyStdinLimitError") return 413;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes("anthropic_api_key") || msg.includes("authentication") || msg.includes("not_authenticated") || msg.includes("not logged in")) {
    return 401;
  }
  if (msg.includes("rate_limit") || msg.includes("429")) return 429;
  if (msg.includes("billing") || msg.includes("402")) return 402;
  if (msg.includes("econnrefused") || msg.includes("fetch failed") || msg.includes("network")) return 502;
  if (msg.includes("abort")) return 499;
  return 500;
}

/**
 * Build an OpenAI-style error response body.
 */
export function openaiErrorBody(status: number, message: string): { error: { message: string; type: string; code: number } } {
  const typeMap: Record<number, string> = {
    401: "authentication_error",
    429: "rate_limit_error",
    402: "billing_error",
    413: "invalid_request_error",
    502: "network_error",
    504: "timeout_error",
  };
  return {
    error: {
      message,
      type: typeMap[status] || "server_error",
      code: status,
    },
  };
}
