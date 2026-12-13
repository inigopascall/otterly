import { describe, it, expect } from "vitest";
import { AgentError } from "../../src/errors.js";
import {
  openaiToClaudeInput,
  openaiToAgyInput,
  claudeResultToOpenai,
  makeStreamChunk,
  sseData,
  errorToHttpStatus,
  openaiErrorBody,
} from "../../src/server/openai-compat.js";

describe("openai-compat", () => {
  describe("openaiToClaudeInput", () => {
    it("extracts single user message as prompt", () => {
      const result = openaiToClaudeInput({
        messages: [{ role: "user", content: "Hello" }],
      });
      expect(result.prompt).toBe("Hello");
      expect(result.systemPrompt).toBeNull();
    });

    it("extracts system message as systemPrompt", () => {
      const result = openaiToClaudeInput({
        messages: [
          { role: "system", content: "Be concise" },
          { role: "user", content: "Hello" },
        ],
      });
      expect(result.prompt).toBe("Hello");
      expect(result.systemPrompt).toBe("Be concise");
    });

    it("uses last system message", () => {
      const result = openaiToClaudeInput({
        messages: [
          { role: "system", content: "First" },
          { role: "system", content: "Second" },
          { role: "user", content: "Hello" },
        ],
      });
      expect(result.systemPrompt).toBe("Second");
    });

    it("combines multi-turn into context + current message", () => {
      const result = openaiToClaudeInput({
        messages: [
          { role: "user", content: "Fix the bug" },
          { role: "assistant", content: "I fixed it" },
          { role: "user", content: "Now add tests" },
        ],
      });
      expect(result.prompt).toContain("Previous conversation context:");
      expect(result.prompt).toContain("Fix the bug");
      expect(result.prompt).toContain("[Previous assistant response]: I fixed it");
      expect(result.prompt).toContain("Current message:\nNow add tests");
    });

    it("handles empty messages array", () => {
      const result = openaiToClaudeInput({ messages: [] });
      expect(result.prompt).toBe("");
      expect(result.systemPrompt).toBeNull();
    });

    it("handles missing messages", () => {
      const result = openaiToClaudeInput({} as any);
      expect(result.prompt).toBe("");
    });

    it("renders function calls and results with call ids in the Claude prompt", () => {
      const result = openaiToClaudeInput({
        messages: [
          { role: "system", content: "Caller system" },
          { role: "user", content: "Earlier" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "lookup", arguments: '{"id":1}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_1", name: "lookup", content: "Found" },
          { role: "user", content: "Now answer" },
        ],
      } as any);
      expect(result).toEqual({
        prompt:
          'Previous conversation context:\nEarlier\n\ncalled function(s):\n- lookup({"id":1}) (call id call_1)\n\n[Result of function lookup (call id call_1)]: Found\n\n---\n\nCurrent message:\nNow answer',
        systemPrompt: "Caller system",
        isMultimodal: false,
      });
    });
  });

  describe("shared transcript rendering", () => {
    // One transcript fed to both engines. The last user message is the current turn.
    const mapName = (name: string): string => `mapped_${name}`;
    const fixture = {
      messages: [
        { role: "user", content: "Start" },
        {
          role: "assistant",
          content: "Checking",
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "lookup", arguments: '{"id":1}' } },
            // Deliberately missing id: the public type requires one.
            { type: "function", function: { name: "search", arguments: '{"q":"x"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", name: "lookup", content: "Found" },
        { role: "tool", tool_call_id: "call_2", content: "Only id" },
        { role: "tool", name: "search", content: "Only name" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_3", type: "function", function: { name: "fetch", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "call_3", name: "fetch", content: "Done" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Alpha" },
            { type: "text", text: "Beta" },
          ],
        },
        { role: "user", content: "Final" },
      ],
    } as any;

    // Rendered earlier messages, in order.
    const expectedParts = [
      "Start",
      '[Previous assistant response]: Checking\ncalled function(s):\n- mapped_lookup({"id":1}) (call id call_1)\n- mapped_search({"q":"x"})',
      "[Result of function mapped_lookup (call id call_1)]: Found",
      "[Result of call id call_2]: Only id",
      "[Result of function mapped_search]: Only name",
      "called function(s):\n- mapped_fetch({}) (call id call_3)",
      "[Result of function mapped_fetch (call id call_3)]: Done",
      "[Previous assistant response]: Alpha\nBeta",
    ];

    it("renders the shared transcript for Claude with the context separator", () => {
      const result = openaiToClaudeInput(fixture, { toolName: mapName });
      expect(result.prompt).toBe(
        `Previous conversation context:\n${expectedParts.join("\n\n")}\n\n---\n\nCurrent message:\nFinal`,
      );
    });

    it("renders the shared transcript for agy as unlabelled history and prompt", () => {
      const result = openaiToAgyInput(fixture, { toolName: mapName });
      expect(result.history).toBe(expectedParts.join("\n\n"));
      expect(result.prompt).toBe("Final");
      expect(result.history).not.toContain("Previous conversation context:");
      expect(result.prompt).not.toContain("Current message:");
    });

    it("renders identical message text for Claude and agy", () => {
      const claude = openaiToClaudeInput(fixture, { toolName: mapName });
      const agy = openaiToAgyInput(fixture, { toolName: mapName });
      expect(claude.prompt).toContain(agy.history);
      expect(claude.systemPrompt).toBe(agy.systemPrompt);
    });
  });

  describe("claudeResultToOpenai", () => {
    it("builds a valid OpenAI response", () => {
      const response = claudeResultToOpenai("Hello world", "claude-sonnet-4-20250514");
      expect(response.object).toBe("chat.completion");
      expect(response.id).toMatch(/^chatcmpl-otterly-/);
      expect(response.choices).toHaveLength(1);
      expect(response.choices[0].message.role).toBe("assistant");
      expect(response.choices[0].message.content).toBe("Hello world");
      expect(response.choices[0].finish_reason).toBe("stop");
      expect(response.model).toBe("claude-sonnet-4-20250514");
    });

    it("includes usage when provided", () => {
      const response = claudeResultToOpenai("Hi", "m", { input_tokens: 100, output_tokens: 50 });
      expect(response.usage.prompt_tokens).toBe(100);
      expect(response.usage.completion_tokens).toBe(50);
      expect(response.usage.total_tokens).toBe(150);
    });

    it("defaults usage to zero", () => {
      const response = claudeResultToOpenai("Hi", "m");
      expect(response.usage.total_tokens).toBe(0);
    });

    it("handles empty text", () => {
      const response = claudeResultToOpenai("", "m");
      expect(response.choices[0].message.content).toBe("");
    });
  });

  describe("makeStreamChunk", () => {
    it("builds a valid stream chunk", () => {
      const chunk = makeStreamChunk("id-1", { content: "hello" }, null, "m");
      expect(chunk.object).toBe("chat.completion.chunk");
      expect(chunk.id).toBe("id-1");
      expect(chunk.choices[0].delta.content).toBe("hello");
      expect(chunk.choices[0].finish_reason).toBeNull();
    });

    it("sets finish_reason on final chunk", () => {
      const chunk = makeStreamChunk("id-1", {}, "stop", "m");
      expect(chunk.choices[0].finish_reason).toBe("stop");
    });

    it("includes role delta", () => {
      const chunk = makeStreamChunk("id-1", { role: "assistant" }, null, "m");
      expect(chunk.choices[0].delta.role).toBe("assistant");
    });
  });

  describe("sseData", () => {
    it("formats as SSE data line", () => {
      const result = sseData({ foo: "bar" });
      expect(result).toBe('data: {"foo":"bar"}\n\n');
    });
  });

  describe("errorToHttpStatus", () => {
    it("maps native Claude tool calls to 502", () => {
      expect(errorToHttpStatus(new AgentError("NATIVE_TOOL_CALL", "native tool call"))).toBe(502);
    });

    it("maps auth errors to 401", () => {
      expect(errorToHttpStatus(new Error("ANTHROPIC_API_KEY not set"))).toBe(401);
      expect(errorToHttpStatus(new Error("authentication failed"))).toBe(401);
      expect(errorToHttpStatus(new Error("not logged in"))).toBe(401);
    });

    it("maps rate limit to 429", () => {
      expect(errorToHttpStatus(new Error("rate_limit exceeded"))).toBe(429);
      expect(errorToHttpStatus(new Error("429 too many requests"))).toBe(429);
    });

    it("maps billing to 402", () => {
      expect(errorToHttpStatus(new Error("billing issue"))).toBe(402);
      expect(errorToHttpStatus(new Error("402 payment required"))).toBe(402);
    });

    it("maps network errors to 502", () => {
      expect(errorToHttpStatus(new Error("ECONNREFUSED"))).toBe(502);
      expect(errorToHttpStatus(new Error("fetch failed"))).toBe(502);
    });

    it("maps abort to 499", () => {
      expect(errorToHttpStatus(new Error("aborted"))).toBe(499);
    });

    it("defaults to 500", () => {
      expect(errorToHttpStatus(new Error("something unexpected"))).toBe(500);
    });

    it("handles non-Error input", () => {
      expect(errorToHttpStatus("rate_limit")).toBe(429);
      expect(errorToHttpStatus(42)).toBe(500);
    });
  });

  describe("openaiErrorBody", () => {
    it("builds error body with correct type", () => {
      expect(openaiErrorBody(401, "bad key").error.type).toBe("authentication_error");
      expect(openaiErrorBody(429, "slow down").error.type).toBe("rate_limit_error");
      expect(openaiErrorBody(500, "oops").error.type).toBe("server_error");
    });

    it("includes message and code", () => {
      const body = openaiErrorBody(401, "Invalid API key");
      expect(body.error.message).toBe("Invalid API key");
      expect(body.error.code).toBe(401);
    });
  });
});
