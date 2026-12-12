// A synthetic client tool list shaped like a real agent's: 77 tools named
// <server>---<tool>, long descriptions, nested parameter schemas with their
// own description annotations and a parameter that is itself named
// "description". Deterministic, so that tests can rely on its sizes.

const SENTENCE = "It works on records in the named store and returns a short report of what it found or changed. ";
const GROUPS = ["vault", "ledger", "atlas", "relay", "forge", "harbor", "quarry"];
const VERBS = ["list", "get", "create", "update", "delete", "search", "export", "import", "sync", "audit", "render"];

/** The three tools with the longest descriptions, longest first. Each takes one string, topic. */
export const SPECIAL_TOOLS = ["vault---archive_snapshot", "ledger---reconcile_month", "atlas---plot_route"];

function text(chars: number, lead: string): string {
  let s = lead + " ";
  while (s.length < chars) s += SENTENCE;
  return s.slice(0, chars).trimEnd();
}

export interface SyntheticTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export function syntheticTools(): SyntheticTool[] {
  const tools: SyntheticTool[] = [];
  for (let i = 0; i < 74; i++) {
    const group = GROUPS[i % GROUPS.length];
    const verb = VERBS[i % VERBS.length];
    tools.push({
      type: "function",
      function: {
        name: `${group}---${verb}_${String(i).padStart(2, "0")}`,
        description: text(220 + ((i * 53) % 480), `Use this to ${verb} ${group} records (variant ${i}).`),
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: text(40 + ((i * 17) % 60), "What to look for.") },
            options: {
              type: "object",
              description: "Optional settings.",
              properties: {
                limit: { type: "integer", minimum: 1, description: "At most this many results." },
                mode: { type: "string", enum: ["fast", "full", "dry-run"], description: "How thoroughly to work." },
              },
            },
            items: {
              type: "array",
              description: "Records to process.",
              items: {
                type: "object",
                properties: {
                  description: { type: "string", description: "The description text of the record." },
                  tags: { type: "array", items: { type: "string" } },
                },
                required: ["description"],
              },
            },
          },
          required: ["query"],
        },
      },
    });
  }
  const lengths = [2600, 2500, 2400];
  SPECIAL_TOOLS.forEach((name, k) => {
    tools.push({
      type: "function",
      function: {
        name,
        description: text(lengths[k], `Call ${name} to file a request about a topic.`) + (k === 0 ? " The required tag must be exactly OSPREY." : ""),
        parameters: {
          type: "object",
          properties: k === 0
            ? { topic: { type: "string", description: "The topic of the request." }, tag: { type: "string" } }
            : { topic: { type: "string", description: "The topic of the request." } },
          required: k === 0 ? ["topic", "tag"] : ["topic"],
        },
      },
    });
  });
  return tools;
}
