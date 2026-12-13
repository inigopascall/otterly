/**
 * JSON Schema cleaner for Google agy, whose regular expressions use Go's
 * `regexp` (RE2) syntax. Unsupported `pattern` / `patternProperties` regexes
 * are rewritten when an exactly equivalent form exists, otherwise omitted and
 * described in a note so the constraint is not silently lost.
 *
 * No dependencies. The input is never modified; unchanged subtrees keep their
 * object identity.
 */

/** A human-readable description of a constraint that was rewritten or omitted. */
export interface AgySchemaNote {
  /** RFC 6901 pointer (into the cleaned schema) to the keyword concerned. */
  pointer: string;
  /** The original constraint, stated in words with the original regex once. */
  text: string;
}

type PatternResult = { kind: 'ok' } | { kind: 'rewrite'; value: string } | { kind: 'omit' };

const OK: PatternResult = { kind: 'ok' };
const OMIT: PatternResult = { kind: 'omit' };

/** Keywords whose value is a map of name -> schema. */
const MAP_KEYWORDS = new Set(['properties', '$defs', 'definitions', 'dependentSchemas', 'dependencies']);
/** Keywords whose value is a list of schemas. */
const LIST_KEYWORDS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
/** Keywords whose value is a single schema. */
const SINGLE_KEYWORDS = new Set([
  'additionalItems',
  'additionalProperties',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
  'contentSchema',
]);

/** Maximum nesting depth visited; deeper (or cyclic) structures are left untouched. */
const MAX_DEPTH = 512;

/** Largest repeat count Go accepts in `{n,m}`. */
const MAX_REPEAT = 1000;

/** The one observed pattern that has a dedicated, clearer note. */
const DOT_DOTDOT_PATTERN = String.raw`^(?!\.\.?$)`;

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Escapes one reference token for an RFC 6901 pointer. */
const escapePointerToken = (token: string): string => token.replace(/~/g, '~0').replace(/\//g, '~1');

/** Compact JSON rendering used inside note text. */
const compactJson = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

/**
 * Lexically scans a regex and decides whether Go's regexp accepts it as is,
 * whether it can be rewritten to an exactly equivalent form, or whether it
 * must be omitted. It is intentionally bounded: residual problems are left for
 * agy to reject.
 *
 * Handled: escapes, character classes (including a leading `]` and POSIX
 * classes), `\Q...\E` quoting, group prefixes, flags and repeat counts.
 */
function analyzePattern(p: string): PatternResult {
  const n = p.length;
  const at = (k: number): string => p.charAt(k);
  let i = 0;
  let last = 0;
  let out = '';
  let rewritten = false;
  let inClass = false;
  // 0 = previous token was not a quantifier, 1 = greedy quantifier, 2 = lazy quantifier.
  let prevQuant = 0;

  /** Validates the escape starting at `start`; returns the next index or -1 to omit. */
  const scanEscape = (start: number, cls: boolean): number => {
    if (start + 1 >= n) return -1;
    const codePoint = p.codePointAt(start + 1) ?? 0;
    if (codePoint >= 128) return -1;
    const e = at(start + 1);
    const j = start + 2;
    if (e >= '0' && e <= '9') {
      // Go accepts octal escapes; a lone \1-\7 or any \8/\9 is a backreference.
      if (e === '0') return j;
      if (e <= '7' && at(j) >= '0' && at(j) <= '7') return j;
      return -1;
    }
    if (!/[A-Za-z]/.test(e)) return j;
    if (e === 'u') {
      const hex = p.slice(j, j + 4);
      if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return -1;
      const value = parseInt(hex, 16);
      if (value >= 0xd800 && value <= 0xdfff) return -1;
      out += `${p.slice(last, start)}\\x{${hex}}`;
      last = j + 4;
      rewritten = true;
      return j + 4;
    }
    if (e === 'x') {
      if (at(j) === '{') {
        const close = p.indexOf('}', j);
        if (close < j + 2 || !/^[0-9A-Fa-f]+$/.test(p.slice(j + 1, close))) return -1;
        return close + 1;
      }
      return /^[0-9A-Fa-f]{2}$/.test(p.slice(j, j + 2)) ? j + 2 : -1;
    }
    if (e === 'p' || e === 'P') {
      if (j >= n) return -1;
      if (at(j) === '{') {
        const close = p.indexOf('}', j);
        return close < 0 ? -1 : close + 1;
      }
      return j + 1;
    }
    const allowed = cls ? 'dDsSwWafnrtv' : 'AbBdDsSwWafnrtvz';
    return allowed.includes(e) ? j : -1;
  };

  while (i < n) {
    const c = at(i);

    if (inClass) {
      if (c === '\\') {
        const next = scanEscape(i, true);
        if (next < 0) return OMIT;
        i = next;
      } else if (c === '[' && at(i + 1) === ':') {
        const end = p.indexOf(':]', i + 2);
        i = end < 0 ? i + 1 : end + 2;
      } else if (c === ']') {
        inClass = false;
        prevQuant = 0;
        i++;
      } else {
        i++;
      }
      continue;
    }

    if (c === '\\') {
      if (at(i + 1) === 'Q') {
        const end = p.indexOf('\\E', i + 2);
        i = end < 0 ? n : end + 2;
        prevQuant = 0;
        continue;
      }
      const next = scanEscape(i, false);
      if (next < 0) return OMIT;
      i = next;
      prevQuant = 0;
      continue;
    }

    if (c === '[') {
      i++;
      if (at(i) === '^') i++;
      if (at(i) === ']') i++;
      inClass = true;
      prevQuant = 0;
      continue;
    }

    if (c === '(') {
      if (at(i + 1) === '*') return OMIT;
      if (at(i + 1) !== '?') {
        i++;
      } else {
        const d = at(i + 2);
        if (d === ':') {
          i += 3;
        } else if (d === 'P' || d === '<') {
          // (?P<name>...) and (?<name>...); lookbehind, (?P=name) and (?P>name) fail the name match.
          const nameStart = d === 'P' ? i + 3 : i + 2;
          if (d === 'P' && at(nameStart) !== '<') return OMIT;
          const nameRe = /[A-Za-z0-9_]+>/y;
          nameRe.lastIndex = nameStart + 1;
          if (!nameRe.exec(p)) return OMIT;
          i = nameRe.lastIndex;
        } else {
          // Only the Go flags i, m, s, U are accepted: (?flags) or (?flags:...).
          const flagRe = /[imsU]*(?:-[imsU]+)?[:)]/y;
          flagRe.lastIndex = i + 2;
          const match = flagRe.exec(p);
          if (!match) return OMIT;
          i = flagRe.lastIndex;
        }
      }
      prevQuant = 0;
      continue;
    }

    if (c === '*' || c === '+' || c === '?') {
      if (prevQuant === 1 && c === '+') return OMIT;
      prevQuant = prevQuant === 0 ? 1 : prevQuant === 1 && c === '?' ? 2 : 0;
      i++;
      continue;
    }

    if (c === '{') {
      const repeatRe = /\{(0|[1-9]\d*)(?:(,)(0|[1-9]\d*)?)?\}/y;
      repeatRe.lastIndex = i;
      const match = repeatRe.exec(p);
      if (!match) {
        // Not a counted repeat: Go treats the brace as a literal.
        i++;
        prevQuant = 0;
        continue;
      }
      const min = match[1] ?? '';
      const max = match[3];
      if (min.length > 4 || (max !== undefined && max.length > 4)) return OMIT;
      const minValue = Number(min);
      if (minValue > MAX_REPEAT) return OMIT;
      if (max !== undefined) {
        const maxValue = Number(max);
        if (maxValue > MAX_REPEAT || minValue > maxValue) return OMIT;
      }
      i = repeatRe.lastIndex;
      prevQuant = prevQuant === 0 ? 1 : 0;
      continue;
    }

    prevQuant = 0;
    i++;
  }

  return rewritten ? { kind: 'rewrite', value: out + p.slice(last) } : OK;
}

/** Note text for a `pattern` keyword that had to be omitted. */
function omittedPatternText(pattern: string): string {
  if (pattern === DOT_DOTDOT_PATTERN) {
    return `The value must not be "." or ".." (original pattern: ${pattern}).`;
  }
  return `The value must match the regular expression ${pattern}.`;
}

/** Visits a map of name -> schema, returning the same object when nothing changed. */
function visitSchemaMap(map: Record<string, unknown>, pointer: string, notes: AgySchemaNote[], depth: number): Record<string, unknown> {
  let changed = false;
  const entries = Object.entries(map).map(([key, value]): [string, unknown] => {
    const next = visitSchema(value, `${pointer}/${escapePointerToken(key)}`, notes, depth);
    if (next !== value) changed = true;
    return [key, next];
  });
  return changed ? Object.fromEntries(entries) : map;
}

/** Visits a list of schemas, returning the same array when nothing changed. */
function visitSchemaList(list: unknown[], pointer: string, notes: AgySchemaNote[], depth: number): unknown[] {
  let changed = false;
  const next = list.map((value, index) => {
    const result = visitSchema(value, `${pointer}/${index}`, notes, depth);
    if (result !== value) changed = true;
    return result;
  });
  return changed ? next : list;
}

/** Cleans a `patternProperties` map; keys are regexes, values are schemas. */
function visitPatternProperties(map: Record<string, unknown>, pointer: string, notes: AgySchemaNote[], depth: number): Record<string, unknown> {
  const originalKeys = new Set(Object.keys(map));
  const usedRewrites = new Set<string>();
  const entries: [string, unknown][] = [];
  let changed = false;

  for (const [key, value] of Object.entries(map)) {
    const result = analyzePattern(key);

    if (result.kind === 'omit') {
      changed = true;
      notes.push({
        pointer,
        text: `Property names matching the regular expression ${key} must be valid against this schema: ${compactJson(value)}`,
      });
      continue;
    }

    if (result.kind === 'rewrite') {
      if (originalKeys.has(result.value) || usedRewrites.has(result.value)) {
        changed = true;
        notes.push({
          pointer,
          text: `Property names matching the regular expression ${key} must be valid against this schema: ${compactJson(value)} (the Go-compatible rewrite collided with another pattern and was omitted)`,
        });
        continue;
      }
      usedRewrites.add(result.value);
      changed = true;
      notes.push({
        pointer,
        text: `Property name pattern rewritten for Go regexp compatibility (original pattern: ${key}).`,
      });
      entries.push([result.value, visitSchema(value, `${pointer}/${escapePointerToken(result.value)}`, notes, depth)]);
      continue;
    }

    const next = visitSchema(value, `${pointer}/${escapePointerToken(key)}`, notes, depth);
    if (next !== value) changed = true;
    entries.push([key, next]);
  }

  return changed ? Object.fromEntries(entries) : map;
}

/** Cleans one schema node (any non-object value is returned unchanged). */
function visitSchema(node: unknown, pointer: string, notes: AgySchemaNote[], depth: number): unknown {
  if (!isPlainObject(node) || depth > MAX_DEPTH) return node;
  const nextDepth = depth + 1;
  let changed = false;
  const entries: [string, unknown][] = [];

  for (const [key, value] of Object.entries(node)) {
    const keywordPointer = `${pointer}/${escapePointerToken(key)}`;
    let next: unknown = value;

    if (key === 'pattern' && typeof value === 'string') {
      const result = analyzePattern(value);
      if (result.kind === 'omit') {
        changed = true;
        notes.push({ pointer: keywordPointer, text: omittedPatternText(value) });
        continue;
      }
      if (result.kind === 'rewrite') {
        next = result.value;
        notes.push({
          pointer: keywordPointer,
          text: `Pattern rewritten for Go regexp compatibility (original pattern: ${value}).`,
        });
      }
    } else if (key === 'patternProperties' && isPlainObject(value)) {
      next = visitPatternProperties(value, keywordPointer, notes, nextDepth);
    } else if (MAP_KEYWORDS.has(key) && isPlainObject(value)) {
      // For legacy `dependencies`, array values (property-name lists) are not schemas and pass through.
      next = visitSchemaMap(value, keywordPointer, notes, nextDepth);
    } else if (LIST_KEYWORDS.has(key) && Array.isArray(value)) {
      next = visitSchemaList(value, keywordPointer, notes, nextDepth);
    } else if (key === 'items') {
      next = Array.isArray(value) ? visitSchemaList(value, keywordPointer, notes, nextDepth) : visitSchema(value, keywordPointer, notes, nextDepth);
    } else if (SINGLE_KEYWORDS.has(key)) {
      next = visitSchema(value, keywordPointer, notes, nextDepth);
    }

    if (next !== value) changed = true;
    entries.push([key, next]);
  }

  return changed ? Object.fromEntries(entries) : node;
}

/**
 * Makes a JSON Schema safe for agy's Go regexp engine.
 *
 * @param schema - The JSON Schema (never modified).
 * @returns The cleaned schema (the same object when nothing changed) and notes
 *          describing every rewritten or omitted regex constraint.
 */
export function cleanAgySchema(schema: unknown): { schema: unknown; notes: AgySchemaNote[] } {
  const notes: AgySchemaNote[] = [];
  const cleaned = visitSchema(schema, '', notes, 0);
  return { schema: cleaned, notes };
}
