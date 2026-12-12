/**
 * models.ts
 *
 * Single source of truth for the model catalog. Both compat modules
 * (openai-compat, ollama-compat) import from here.
 */

// ---------------------------------------------------------------------------
// Model descriptor
// ---------------------------------------------------------------------------

/** Describes one LLM model that Otterly exposes through its API surfaces. */
export interface ModelInfo {
  /** Canonical model identifier used in API requests. */
  id: string;
  /** Human-readable display name. */
  label: string;
  /** Maximum context window in tokens. */
  contextWindow: number;
}

// ---------------------------------------------------------------------------
// Claude model catalog
// ---------------------------------------------------------------------------

/** The Claude model catalog. `CLAUDE_MODELS` is an alias of `MODELS`. */
export const MODELS: ModelInfo[] = [
  { id: "claude-fable-5-2",            label: "Claude Fable 5.2",   contextWindow: 1000000 },
  { id: "claude-fable-5-1",            label: "Claude Fable 5.1",   contextWindow: 1000000 },
  { id: "claude-opus-5-5",             label: "Claude Opus 5.5",    contextWindow: 1000000 },
  { id: "claude-opus-5",               label: "Claude Opus 5",      contextWindow: 1000000 },
  { id: "claude-sonnet-5-5",           label: "Claude Sonnet 5.5",  contextWindow: 1000000 },
  { id: "claude-sonnet-5",             label: "Claude Sonnet 5",    contextWindow: 1000000 },
  { id: "claude-haiku-5-5",            label: "Claude Haiku 5.5",   contextWindow: 1000000 },
  { id: "claude-haiku-4-5-20251001",   label: "Claude Haiku 4.5",   contextWindow: 200000 },
];

/** Alias for MODELS that makes intent clear at call sites. */
export const CLAUDE_MODELS = MODELS;

/** Default model identifier. */
const CLAUDE_DEFAULT_MODEL = "claude-opus-5-5";
export let DEFAULT_MODEL = CLAUDE_DEFAULT_MODEL;
let agyModels: ModelInfo[] | null = null;

export function selectAgyModels(catalog: ModelInfo[] | null): void {
  agyModels = catalog;
  DEFAULT_MODEL = catalog === null ? CLAUDE_DEFAULT_MODEL : (catalog[0]?.id ?? "");
}

export function getModelOwner(): "anthropic" | "google" {
  return agyModels === null ? "anthropic" : "google";
}

// ---------------------------------------------------------------------------
// Accessors
// ---------------------------------------------------------------------------

/** Returns the model catalog. */
export function getModels(): ModelInfo[] {
  return agyModels ?? MODELS;
}

/** Returns the default model ID. */
export function getDefaultModel(): string {
  return DEFAULT_MODEL;
}

/**
 * Looks up a model by ID in the catalog.
 * Falls back to the default model entry if no match is found.
 */
export function findModel(id: string): ModelInfo {
  const catalog = getModels();
  const found = catalog.find((m) => m.id === id);
  if (found) return found;
  return catalog.find((m) => m.id === getDefaultModel()) ?? catalog[0] ?? { id, label: id, contextWindow: 1_048_576 };
}
