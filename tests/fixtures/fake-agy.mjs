#!/usr/bin/env node
/**
 * Fake `agy` executable for tests.
 *
 * Env contracts:
 *  - FAKE_AGY_LOG    append NDJSON records (one per event) to this path
 *  - FAKE_AGY_USAGE  raw stdout for `usage --json` when defined
 *  - FAKE_AGY_MODELS raw stdout for `models` when defined
 *
 * Native client-tool mode: when the run directory holds .agents/mcp_config.json
 * and .agents/hooks.json, a turn whose last prompt line is a NATIVE_* sentinel
 * (or the startup probe) behaves as agy 1.5.28 was seen to: it runs the
 * PreInvocation hook before each model call and the PreToolUse hook before each
 * tool call, passing the full arguments plus agy's own toolSummary, while the
 * stream's tool steps show string arguments trimmed at 500 characters.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import readline from 'node:readline'

const argv = process.argv.slice(2)
const pid = process.pid
const cwd = process.cwd()

/** The long argument of NATIVE_MANY. Tests rebuild it from the same literal. */
const LONG = 'Line "quoted" \\ back\\slash ```fence``` ${x} naïve café — ü\n'.repeat(15)

/** Appends one NDJSON record to the log file, if one is configured. */
function log(record) {
  const path = process.env.FAKE_AGY_LOG
  if (!path) return
  appendFileSync(path, JSON.stringify(record) + '\n')
}

/** Writes one NDJSON line to stdout. */
function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

/** Resolves once the given timeout has elapsed. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Reads a file as text, returning undefined when it is missing or unreadable. */
function readText(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  } catch {
    return undefined
  }
}

/** Returns the value of a `--name value` or `--name=value` flag, if present. */
function flagValue(name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) return argv[i + 1]
    if (argv[i].startsWith(name + '=')) return argv[i].slice(name.length + 1)
  }
  return undefined
}

/** String values over 500 characters cut as agy's tool steps show them. */
function trimArgs(v) {
  if (typeof v === 'string') return v.length > 500 ? v.slice(0, 500) + '…' : v
  if (Array.isArray(v)) return v.map(trimArgs)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimArgs(x)]))
  return v
}

const WEATHER = { name: 'get_weather', args: { city: 'Lisbon' } }

/** agy's argument validator message for a call that lacks toolSummary. */
const REJECTED = "invalid arguments:\n- missing property 'toolSummary'"

/** N file_write calls carrying the full long arguments; `extra` adds per-call options. */
const writes = (n, extra = {}) =>
  Array.from({ length: n }, (_, k) => ({ name: 'file_write', args: { filePath: `notes/${k + 1}.md`, content: LONG }, ...extra }))

/**
 * What a native turn does, by the prompt's last line; null for none.
 *
 * A script is a list of model invocations. Each invocation has:
 *  - text       the response text delta (the response step is emitted either way)
 *  - internal   the name of an agy-internal tool run first (hooked, not mcp_c_ prefixed)
 *  - calls      the client tool calls, each with optional per-call options:
 *      hook (false = no PreToolUse hook), endState, reject (validator-rejected, no hook),
 *      error (custom error message, use with hook:false), hookStepIdx (number, or 'prev'
 *      for the previous hook's index), callId, hookName, noHookIndex, noStreamIndex
 *  - extraStep  an unmatched tool step without a hook
 *  - reach, badLog, after   side effects and a malformed late response after the tools
 */
function nativeScript(text) {
  const probe = /^Call the tool otterly_probe once, with its value argument set to exactly (\S+?)\./.exec(text)
  if (probe) return { invocations: [{ calls: [{ name: 'otterly_probe', args: { value: probe[1] } }] }] }
  switch (text.split('\n').at(-1)) {
    case 'NATIVE_ONE': return { invocations: [{ text: 'Checking the weather.', calls: [WEATHER] }] }
    case 'NATIVE_MANY': return { invocations: [{ calls: [WEATHER, { name: 'file_write', args: { filePath: 'notes/a.md', content: LONG } }] }] }
    case 'NATIVE_NONE': return { invocations: [{ text: 'No tool needed.', calls: [] }] }
    case 'NATIVE_MISMATCH': return { invocations: [{ calls: [WEATHER], extraStep: 'file_write' }] }
    case 'NATIVE_TEXT_AFTER': return { invocations: [{ calls: [WEATHER], after: 'Late text.' }] }
    case 'NATIVE_BAD_LOG': return { invocations: [{ calls: [WEATHER], badLog: true }] }
    case 'NATIVE_REACH': return { invocations: [{ calls: [WEATHER], reach: true }] }
    case 'NATIVE_NOT_DENIED': return { invocations: [{ calls: [{ ...WEATHER, endState: 'DONE' }] }] }
    case 'NATIVE_INTERNAL': return { invocations: [{ internal: 'manage_task', calls: [] }, { text: 'Done without tools.', calls: [] }] }
    case 'NATIVE_REJECT_FOUR': return { invocations: [{ calls: writes(4, { reject: true }) }, { calls: writes(4) }] }
    case 'NATIVE_REJECT_FIVE': return { invocations: [{ calls: writes(5, { reject: true }) }, { calls: writes(5) }] }
    case 'NATIVE_REJECT_WITH_TEXT':
      return { invocations: [{ calls: writes(4, { reject: true }) }, { text: 'Retrying with summaries.', calls: writes(4) }] }
    case 'NATIVE_MIXED_BATCH': return { invocations: [{ calls: [WEATHER, { ...WEATHER, reject: true }] }] }
    case 'NATIVE_UNMATCHED_ERROR': return { invocations: [{ calls: [{ ...WEATHER, hook: false, error: 'unexpected tool error' }] }] }
    case 'NATIVE_BAD_STEP_IDX': return { invocations: [{ calls: [{ ...WEATHER, hookStepIdx: 999 }] }] }
    case 'NATIVE_DUP_STEP_IDX': return { invocations: [{ calls: [WEATHER, { ...WEATHER, hookStepIdx: 'prev' }] }] }
    case 'NATIVE_DUP_CALL_ID':
      return { invocations: [{ calls: [{ ...WEATHER, callId: `call_${pid}_dup` }, { ...WEATHER, callId: `call_${pid}_dup` }] }] }
    case 'NATIVE_MISSING_STEP_INDEX': return { invocations: [{ calls: [{ ...WEATHER, noStreamIndex: true }] }] }
    case 'NATIVE_MISSING_HOOK_INDEX': return { invocations: [{ calls: [{ ...WEATHER, noHookIndex: true }] }] }
    case 'NATIVE_HOOK_NAME_MISMATCH': return { invocations: [{ calls: [{ ...WEATHER, hookName: 'mcp_c_file_write' }] }] }
    default: return null
  }
}

const DEFAULT_MODELS =
  'Fetching available models...\n' +
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen Low\n' +
  'gemini-4-hydrogen\tGemini 4 Hydrogen\n'

/** Default usage payload: a valid weekly Gemini group, reset one day ahead. */
function defaultUsage() {
  return JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', description: 'Gemini test models', buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.914, reset_time: new Date(Date.now() + 86_400_000).toISOString() }] }] } } }) + '\n'
}

const first = argv[0]

if (argv.includes('--version')) {
  log({ argv, pid, cwd })
  process.stdout.write('agy 1.5.28\n')
} else if (first === 'models') {
  log({ argv, pid, cwd })
  process.stdout.write(process.env.FAKE_AGY_MODELS !== undefined ? process.env.FAKE_AGY_MODELS : DEFAULT_MODELS)
} else if (first === 'usage' && argv.includes('--json')) {
  log({ argv, pid, cwd })
  process.stdout.write(process.env.FAKE_AGY_USAGE !== undefined ? process.env.FAKE_AGY_USAGE : defaultUsage())
} else if (first === 'conversations' && argv[1] === 'clean') {
  log({ argv, pid, cwd })
  process.exit(0)
} else {
  runStream()
}

/** Runs the streaming NDJSON conversation mode. */
function runStream() {
  const conversationId = flagValue('--conversation') || `fake-${pid}`
  const agent = readText(join(cwd, '.agents', 'agents', 'otterly', 'agent.md'))
  const settings = readText(flagValue('--settings') || join(cwd, 'settings.json'))
  const mcpConfigText = readText(join(cwd, '.agents', 'mcp_config.json'))
  const hooksText = readText(join(cwd, '.agents', 'hooks.json'))
  const native = mcpConfigText !== undefined && hooksText !== undefined
  const server = native ? JSON.parse(mcpConfigText).mcpServers?.c : undefined
  const hooks = native ? JSON.parse(hooksText) : undefined

  /** The hook commands of one event, as hooks.json lists them. */
  const commands = (kind) => {
    const entries = hooks?.['otterly-capture']?.[kind] ?? []
    return kind === 'PreToolUse' ? entries.flatMap((e) => e.hooks ?? []).map((h) => h.command) : entries.map((h) => h.command)
  }
  const hookLog = native ? commands('PreToolUse')[0]?.split(' ').at(-1) : undefined
  const servedText = server ? readText(server.args?.[1]) : undefined
  log({
    argv, pid, cwd, conversationId, agent, settings,
    mcpConfig: mcpConfigText,
    hooks: hooksText,
    hookScriptsExist: native ? [...commands('PreToolUse'), ...commands('PreInvocation')].every((c) => existsSync(c.split(' ')[1])) : undefined,
    servedTools: servedText === undefined ? undefined : JSON.parse(servedText),
  })

  /** Runs one event's hooks with agy's input shape; returns the last output. */
  function runHook(kind, input) {
    let output = {}
    for (const command of commands(kind)) {
      const [bin, ...rest] = command.split(' ')
      const r = spawnSync(bin, rest, {
        input: JSON.stringify({ hookEventName: kind, conversationId, cwd, ...input }),
        encoding: 'utf8',
        timeout: 10000,
      })
      try {
        output = JSON.parse(r.stdout || '{}')
      } catch {
        output = {}
      }
    }
    return output
  }

  const cumulative = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, thinking_tokens: 0 }
  const turnUsage = { input_tokens: 11, output_tokens: 7, cache_read_tokens: 3, thinking_tokens: 2 }
  let initialised = false
  let chain = Promise.resolve()

  function result(response) {
    cumulative.input_tokens += turnUsage.input_tokens
    cumulative.output_tokens += turnUsage.output_tokens
    cumulative.cache_read_tokens += turnUsage.cache_read_tokens
    cumulative.thinking_tokens += turnUsage.thinking_tokens
    emit({
      event: 'result',
      result: { status: 'SUCCESS', response, conversation_id: conversationId, duration_seconds: 0.05, usage: { ...cumulative } },
    })
  }

  /** A native turn as agy runs one; false when the prompt names none. */
  function nativeTurn(text) {
    const script = nativeScript(text)
    if (!script) return false
    let step = 1
    let lastHookIdx

    /** One indexed agent_response step: an ACTIVE text delta when there is text, then DONE. */
    const say = (t) => {
      const index = step++
      if (t) emit({ event: 'step_update', step_update: { step_index: index, step_type: 'agent_response', state: 'ACTIVE', text_delta: t } })
      emit({ event: 'step_update', step_update: { step_index: index, step_type: 'agent_response', state: 'DONE', usage: turnUsage } })
    }

    /** One tool step: ACTIVE, the PreToolUse hook (unless skipped or rejected), then its end state. */
    const toolStep = (name, args, o = {}) => {
      const { hook = true, endState = 'ERROR' } = o
      const index = step++
      const shown = trimArgs(args)
      const at = o.noStreamIndex ? {} : { step_index: index }
      emit({ event: 'step_update', step_update: { ...at, step_type: 'tool', state: 'ACTIVE', tool_name: name, tool_info: { name, parameters: shown } } })
      let message
      if (o.reject) {
        message = REJECTED
      } else if (o.error) {
        message = o.error
      } else {
        let reason = 'no hook ran'
        if (hook) {
          const hookIdx = o.hookStepIdx === 'prev' ? lastHookIdx : (o.hookStepIdx ?? index)
          lastHookIdx = hookIdx
          const out = runHook('PreToolUse', {
            ...(o.noHookIndex ? {} : { stepIdx: hookIdx }),
            toolCall: { args: { ...args, toolSummary: `Summary of ${name}` }, id: o.callId ?? `call_${pid}_${index}`, name: o.hookName ?? name },
          })
          if (out.decision === 'deny') reason = out.reason
        }
        message = `tool call denied by pre-tool hook: ${reason}`
      }
      emit({
        event: 'step_update',
        step_update: {
          ...at, step_type: 'tool', state: endState, tool_name: name,
          tool_info: { name, parameters: shown, ...(endState === 'ERROR' ? { error: { type: 'TOOL_ERROR', message } } : {}) },
        },
      })
    }

    /** Runs the PreInvocation hook before invocation n; false once a later one terminated the turn. */
    const preInvocation = (n) => {
      const out = runHook('PreInvocation', { invocationNum: n })
      if (n === 0) return true
      log({ pid, invocation: n, output: out })
      if (out.terminationBehavior === 'terminate') {
        result('')
        return false
      }
      return true
    }

    const invocations = script.invocations
    for (let n = 0; n < invocations.length; n++) {
      const inv = invocations[n]
      if (!preInvocation(n)) return true
      say(inv.text)
      if (inv.internal) toolStep(inv.internal, {})
      for (const call of inv.calls) toolStep(`mcp_c_${call.name}`, call.args, call)
      if (inv.extraStep) toolStep(`mcp_c_${inv.extraStep}`, {}, { hook: false })
      if (inv.reach) appendFileSync(server.args[2], JSON.stringify({ event: 'recv', method: 'tools/call', id: 1 }) + '\n')
      if (inv.badLog) appendFileSync(hookLog, 'not json\n')
      if (inv.after) say(inv.after)
      if (!inv.internal && inv.calls.length === 0) {
        result(inv.text ? inv.text + '\n' : '')
        return true
      }
    }
    // After the last tool-bearing invocation: a terminating hook ends the turn with no response.
    if (!preInvocation(invocations.length)) return true
    say()
    result('')
    return true
  }

  /** Handles one user message as a serial turn. */
  async function handleTurn(content) {
    const text = String(content)
    if (!initialised) {
      initialised = true
      emit({
        event: 'init',
        conversation_id: conversationId,
        init: {
          model: flagValue('--model') || 'gemini-4-hydrogen-low',
          cwd,
          agent: text === 'BAD_AGENT' ? 'wrong' : 'otterly',
          tools: ['write_file'],
          permission_mode: text === 'BAD_PERMISSION' ? 'ask' : 'strict',
        },
      })
    }

    if (native && text === 'NATIVE_SCHEMA_REJECTED') {
      const toolName = JSON.parse(servedText)[0].function.name
      emit({
        event: 'result',
        result: {
          status: 'ERROR',
          error: `agent executor error: building toolbox: tool "mcp_c_${toolName}" advertises an invalid parameter schema: "schema://schema.json#" is not valid against metaschema: jsonschema validation failed with 'https://json-schema.org/draft/2020-12/schema#'\n- at '/properties/script_name/pattern': '...' is not valid regex: error parsing regexp: invalid or unsupported Perl syntax: \`(?!\``,
          response: '',
          conversation_id: conversationId,
          duration_seconds: 0,
          num_turns: 1,
          finished_reason: 'error',
          usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
        },
      })
      process.stdin.once('end', () => { process.exitCode = 3 })
      return
    }

    if (native && nativeTurn(text)) return

    if (text === 'EXIT') {
      process.stdout.write('', () => process.exit(1))
      await sleep(60000)
      return
    }
    if (text === 'SILENT') {
      await sleep(60000)
      return
    }
    if (text === 'NATIVE_TOOL') {
      emit({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'write_file' } })
      await sleep(5000)
    } else if (text === 'MANAGE_TASK') {
      emit({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'manage_task' } })
    }

    if (text === 'ERROR' || text === 'EXHAUSTED' || text === 'SIGN_IN') {
      emit({
        event: 'result',
        result: {
          status: 'ERROR',
          error: text === 'ERROR' ? 'Agy test failure' : text === 'EXHAUSTED' ? '5-hour usage limit reached' : 'Please sign in to Antigravity',
          ...(text === 'SIGN_IN' ? { sentinel: 'SIGN_IN' } : {}),
          conversation_id: conversationId,
          duration_seconds: 0.05,
        },
      })
      return
    }

    const reply = text === 'Reply with only the word OK.'
      ? 'OK'
      : text.includes('=== USER REQUEST ===') ? 'text-path reply' : `echo: ${text}`

    emit({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: reply } })
    emit({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: '\n', usage: turnUsage } })
    result(reply + '\n')
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

  rl.on('line', (line) => {
    if (!line.trim()) return
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      return
    }
    log({ pid, stdin: obj })
    if (obj && obj.event === 'user') {
      chain = chain.then(() => handleTurn(obj.message?.content ?? ''))
    }
  })

  // On EOF, wait for queued turns to finish; stdout drains naturally on exit.
  rl.on('close', () => {
    chain.then(() => {
      log({ pid, eof: true })
    })
  })
}
