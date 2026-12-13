import { describe, it, expect } from "vitest";
import { cleanAgySchema } from "../../src/agy/schema.js";
import { fitAgyTools, agyToolBytes, AGY_NATIVE_TOOL_PREFIX } from "../../src/agy/native.js";

/** A deep copy through JSON, used to prove the input was not modified. */
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** How many times `part` occurs in `text`. */
const count = (text: string, part: string): number => text.split(part).length - 1;

/** A string schema carrying one pattern. */
const withPattern = (pattern: string) => ({ type: "string", pattern });

describe("cleanAgySchema: unsupported patterns are omitted with a note", () => {
  it.each([
    ["positive lookahead", "^(?=a)a"],
    ["negative lookahead", "^(?!a)a"],
    ["positive lookbehind", "(?<=a)b"],
    ["negative lookbehind", "(?<!a)b"],
    ["numeric backreference", "(a)\\1"],
    ["named backreference (?P=name)", "(?P<n>a)(?P=n)"],
    ["named backreference \\k<name>", "(?<n>a)\\k<n>"],
    ["atomic group", "(?>a+)b"],
    ["possessive star", "^a*+$"],
    ["possessive plus", "^a++$"],
    ["possessive question mark", "^a?+$"],
    ["possessive counted repeat", "^a{1,2}+$"],
    ["\\u{...} escape", "a\\u{1F600}"],
    ["\\cX control escape", "\\cA"],
  ])("%s", (_name, pattern) => {
    const input = withPattern(pattern);
    const before = JSON.stringify(input);
    const { schema, notes } = cleanAgySchema(input);
    expect(schema).toEqual({ type: "string" });
    expect(notes).toEqual([{ pointer: "/pattern", text: `The value must match the regular expression ${pattern}.` }]);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("cleanAgySchema: exact rewrites", () => {
  it("rewrites \\uXXXX to \\x{XXXX} and keeps everything else", () => {
    const input = { type: "string", pattern: "^\\u0041\\S$", minLength: 1 };
    const before = JSON.stringify(input);
    const { schema, notes } = cleanAgySchema(input);
    expect(schema).toEqual({ type: "string", pattern: "^\\x{0041}\\S$", minLength: 1 });
    expect(notes).toEqual([{ pointer: "/pattern", text: "Pattern rewritten for Go regexp compatibility (original pattern: ^\\u0041\\S$)." }]);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("cleanAgySchema: observed Cloudflare schema", () => {
  const DOT = String.raw`^(?!\.\.?$)`;

  it("omits the dot/dot-dot branch pattern with the dedicated note and keeps the rest", () => {
    const input = {
      type: "object",
      properties: {
        script_name: {
          type: "string",
          minLength: 1,
          allOf: [{ type: "string", pattern: "\\S" }, { type: "string", pattern: DOT }],
        },
      },
      required: ["script_name"],
    };
    const before = JSON.stringify(input);
    const { schema, notes } = cleanAgySchema(input);
    expect(schema).toEqual({
      type: "object",
      properties: {
        script_name: {
          type: "string",
          minLength: 1,
          allOf: [{ type: "string", pattern: "\\S" }, { type: "string" }],
        },
      },
      required: ["script_name"],
    });
    expect(notes).toEqual([
      { pointer: "/properties/script_name/allOf/1/pattern", text: `The value must not be "." or ".." (original pattern: ${DOT}).` },
    ]);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("cleanAgySchema: patternProperties", () => {
  it("removes an unsupported key and keeps its schema once in the note", () => {
    const input = {
      type: "object",
      patternProperties: {
        "^(?!x)": { type: "string", description: "d" },
        "^a$": { type: "number" },
      },
    };
    const before = JSON.stringify(input);
    const { schema, notes } = cleanAgySchema(input);
    expect(schema).toEqual({ type: "object", patternProperties: { "^a$": { type: "number" } } });
    expect(notes).toEqual([
      {
        pointer: "/patternProperties",
        text: 'Property names matching the regular expression ^(?!x) must be valid against this schema: {"type":"string","description":"d"}',
      },
    ]);
    expect(count(JSON.stringify({ schema, notes }), '{\\"type\\":\\"string\\",\\"description\\":\\"d\\"}')).toBe(1);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("renames an exactly equivalent key and cleans its schema under the new key", () => {
    const input = {
      patternProperties: {
        "^\\u0041$": { type: "string", pattern: "(?=a)" },
      },
    };
    const { schema, notes } = cleanAgySchema(input);
    expect(schema).toEqual({ patternProperties: { "^\\x{0041}$": { type: "string" } } });
    expect(notes).toEqual([
      { pointer: "/patternProperties", text: "Property name pattern rewritten for Go regexp compatibility (original pattern: ^\\u0041$)." },
      { pointer: "/patternProperties/^\\x{0041}$/pattern", text: "The value must match the regular expression (?=a)." },
    ]);
  });

  it("omits a rewrite that collides with another key", () => {
    const input = {
      patternProperties: {
        "^\\u0041$": { type: "string" },
        "^\\x{0041}$": { type: "number" },
      },
    };
    const { schema, notes } = cleanAgySchema(input);
    expect(schema).toEqual({ patternProperties: { "^\\x{0041}$": { type: "number" } } });
    expect(notes).toEqual([
      {
        pointer: "/patternProperties",
        text: 'Property names matching the regular expression ^\\u0041$ must be valid against this schema: {"type":"string"} (the Go-compatible rewrite collided with another pattern and was omitted)',
      },
    ]);
  });
});

describe("cleanAgySchema: traversal", () => {
  it("cleans nested recognised schemas and leaves annotation, const and enum data alone", () => {
    const input = {
      type: "object",
      properties: {
        pattern: { type: "string" },
        list: {
          type: "array",
          items: { anyOf: [{ type: "string", pattern: "(?=a)" }, { type: "string" }] },
        },
        data: {
          type: "string",
          enum: ["(?=a)"],
          const: "(?=a)",
          default: { pattern: "(?=a)" },
          examples: [{ pattern: "(?=a)" }],
        },
      },
      $defs: { d: { not: { pattern: "(?<=a)" } } },
    };
    const before = JSON.stringify(input);
    const { schema, notes } = cleanAgySchema(input);
    const out = schema as typeof input;
    expect(out.properties.list).toEqual({ type: "array", items: { anyOf: [{ type: "string" }, { type: "string" }] } });
    expect(out.$defs).toEqual({ d: { not: {} } });
    expect(out.properties.pattern).toBe(input.properties.pattern);
    expect(out.properties.data).toBe(input.properties.data);
    expect(notes.map((n) => n.pointer)).toEqual(["/properties/list/items/anyOf/0/pattern", "/$defs/d/not/pattern"]);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("accepted Go-only regexes leave the schema untouched", () => {
  const accepted = [
    ["unicode class \\pL", "\\pL+"],
    ["unicode class \\p{Greek}", "\\p{Greek}"],
    ["named group (?P<name>)", "(?P<name>a)b"],
    ["flags (?i)", "(?i)abc"],
    ["flag group (?s:.)", "(?s:.)"],
    ["POSIX class", "[[:alpha:]]+"],
    ["\\Q...\\E quoting", "\\Q(?=\\E"],
    ["\\x{...} escape", "\\x{1F600}"],
    ["\\A and \\z anchors", "\\Aabc\\z"],
    ["counted repeat", "a{2,3}"],
    ["lazy quantifier", "a*?b"],
    ["literal brace", "a{,5}"],
    ["\\S", "\\S"],
  ] as const;

  it.each(accepted)("%s keeps identity", (_name, pattern) => {
    const input = { type: "object", properties: { p: withPattern(pattern) } };
    const { schema, notes } = cleanAgySchema(input);
    expect(schema).toBe(input);
    expect(notes).toEqual([]);
  });

  it("keeps the tool definition and its bytes unchanged", () => {
    const parameters = { type: "object", properties: { p: withPattern("(?i)\\pL+\\Q(?=\\E") } };
    const tools = [{ type: "function", function: { name: "t", description: "A tool.", parameters } }];
    const fitted = fitAgyTools(tools);
    expect(fitted).not.toBeNull();
    expect(fitted?.altered).toEqual([]);
    expect(fitted?.reference).toBe("");
    expect(fitted?.tools[0].function.parameters).toBe(parameters);
    expect(fitted?.bytesBefore).toBe(agyToolBytes(tools));
    expect(fitted?.bytesAfter).toBe(fitted?.bytesBefore);
  });
});

describe("fitAgyTools with schema notes", () => {
  it("keeps tool and function metadata and lists the schema note in the reference", () => {
    const tools = [
      {
        type: "function",
        extra: "x",
        function: {
          name: "t",
          description: "A tool.",
          strict: true,
          parameters: { type: "object", properties: { p: withPattern("(?=a)") } },
        },
      },
    ];
    const before = JSON.stringify(tools);
    const fitted = fitAgyTools(tools);
    expect(fitted).not.toBeNull();
    const tool = fitted!.tools[0] as unknown as Record<string, unknown> & { function: Record<string, unknown> };
    expect(tool.type).toBe("function");
    expect(tool.extra).toBe("x");
    expect(tool.function.name).toBe("t");
    expect(tool.function.description).toBe("A tool.");
    expect(tool.function.strict).toBe(true);
    expect(tool.function.parameters).toEqual({ type: "object", properties: { p: { type: "string" } } });
    expect(fitted!.altered).toEqual(["t"]);
    expect(fitted!.reference).toContain(`## ${AGY_NATIVE_TOOL_PREFIX}t`);
    expect(fitted!.reference).toContain(
      `- ${JSON.stringify("/properties/p/pattern")}: ${JSON.stringify("The value must match the regular expression (?=a).")}`,
    );
    expect(fitted!.bytesBefore).toBe(agyToolBytes(tools));
    expect(fitted!.bytesAfter).toBe(agyToolBytes(fitted!.tools));
    expect(JSON.stringify(tools)).toBe(before);
  });

  it("combines schema and budget notes once in a single reference", () => {
    const longNote = "y".repeat(1000);
    const cap = 600;
    const tools = [
      {
        type: "function",
        function: {
          name: "t",
          description: "word ".repeat(400),
          parameters: {
            type: "object",
            properties: { p: { type: "string", pattern: "(?=a)", description: longNote } },
          },
        },
      },
    ];
    const raw = agyToolBytes(tools);
    expect(raw).toBeGreaterThan(cap);
    const fitted = fitAgyTools(tools, cap);
    expect(fitted).not.toBeNull();
    const { reference } = fitted!;
    expect(fitted!.altered).toEqual(["t"]);
    expect(fitted!.bytesBefore).toBe(raw);
    expect(fitted!.bytesAfter).toBe(agyToolBytes(fitted!.tools));
    expect(fitted!.bytesAfter).toBeLessThanOrEqual(cap);
    expect(fitted!.tools[0].function.parameters).toEqual({ type: "object", properties: { p: { type: "string" } } });
    expect(count(reference, "# Tool reference")).toBe(1);
    expect(count(reference, `## ${AGY_NATIVE_TOOL_PREFIX}t`)).toBe(1);
    expect(count(reference, "Description continues:")).toBe(1);
    expect(count(reference, "The value must match the regular expression (?=a).")).toBe(1);
    expect(count(reference, longNote)).toBe(1);
    expect(reference.indexOf('"/properties/p/pattern"')).toBeGreaterThan(-1);
    expect(reference.indexOf('"/properties/p/pattern"')).toBeLessThan(reference.indexOf('"/properties/p/description"'));
  });
});
