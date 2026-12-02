import type { Register } from 'claude-code'

// Tells Herdr what the status lines used to: plan limits, context fill, effort and
// each subagent's usage, as labels on this terminal (`hc label <terminal> k=v`; `k=` removes).
let effort: string | undefined
const labelled = new Map<string, string>()

// When the limits last changed: readers take the newest `at` across terminals. It moves only
// with the limits, so an unchanged value is the same label and `setLabels` skips it.
let limitsKey = ''
let limitsAt = 0

type Measure = {
  context: { percent?: number }
  rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[]
}

async function setLabels($: any, term: string, values: Record<string, string | null>) {
  const keys = Object.keys(values).filter((k) => labelled.get(k) !== (values[k] ?? ''))
  if (!keys.length) return
  for (const k of keys) labelled.set(k, values[k] ?? '')
  try {
    await $.process.run(['hc', 'label', term, ...keys.map((k) => `${k}=${values[k] ?? ''}`)])
  } catch {
    for (const k of keys) labelled.delete(k)
  }
}

// The terminal Herdr runs this session in; none outside Herdr.
async function terminal($: any) {
  return (await $.env.get('HC_TERMINAL_ID')) || null
}

async function writeMain($: any, e: Measure) {
  const term = await terminal($)
  if (!term) return
  const window = (kind: string) => {
    const w = e.rateLimits.find((r) => r.kind === kind)
    return w ? { used_percentage: w.percentUsed, resets_at: w.resetsAt ? Date.parse(w.resetsAt) / 1000 : null } : null
  }
  let pe_limits: string | undefined
  if (e.rateLimits.length) {
    const limits = { five_hour: window('five_hour'), seven_day: window('seven_day') }
    const key = JSON.stringify(limits)
    if (key !== limitsKey) {
      limitsKey = key
      limitsAt = await $.clock.now()
    }
    pe_limits = JSON.stringify({ ...limits, at: limitsAt })
  }
  await setLabels($, term, {
    pe_session: await $.session.id(),
    pe_ctx: e.context.percent === undefined ? null : String(e.context.percent),
    pe_effort: effort ?? null,
    // The account's limits on every terminal; a reader takes the newest `at`.
    ...(pe_limits ? { pe_limits } : {}),
  })
}


// What this Claude Code has going on beside its turn, as the sidebar reads it from the
// `pe_work` label: its subagents, background commands and monitors, crons and the pending
// wakeup. (It was hook.py's; only the Stop hook's `pe_running` reconciliation is left there.)
type Work = {
  session: string
  subagents: Record<string, any>
  tasks: Record<string, any>
  crons: Record<string, any>
  wake: any
}
let work: Work | null = null
let loaded = false
let writing: Promise<unknown> = Promise.resolve()

const firstLine = (t: unknown) => (String(t ?? '').split('\n')[0] ?? '').trim()
const seconds = async ($: any) => Math.floor((await $.clock.now()) / 1000)

// The session's work. After a reload the module starts empty: the label has it.
async function current($: any): Promise<Work> {
  const session = await $.session.id()
  if (!loaded) {
    loaded = true
    const term = await terminal($)
    if (term) {
      try {
        const r = await $.process.run(['hc', 'get', term])
        const w = JSON.parse(JSON.parse(r.stdout).labels?.pe_work || 'null')
        if (w && typeof w === 'object' && w.session === session) work = w
      } catch {}
    }
  }
  // A new session (a resume, a /clear) starts with nothing.
  if (!work || work.session !== session) work = { session, subagents: {}, tasks: {}, crons: {}, wake: null }
  return work
}

// Writes one at a time, each the work as it stands then.
function publishWork($: any, w: Work | null) {
  writing = writing
    .then(async () => {
      const term = await terminal($)
      if (term) await setLabels($, term, { pe_work: w ? JSON.stringify(w) : null })
    })
    .catch(() => {})
  return writing
}

// An id as Claude Code gives it, if it can go into a path.
const PLAIN_ID = /^[A-Za-z0-9_-]+$/

// The session's facts (paths), or none if they can't be had.
async function sessionInfo($: any): Promise<{ scratchpadDir?: unknown; transcriptPath?: unknown }> {
  try {
    return (await $.session.info()) ?? {}
  } catch {
    return {}
  }
}

const parentOf = (path: string) => path.replace(/\/[^/]*\/?$/, '')

// A background task's output file: the tasks folder beside the session's scratchpad. After a
// resume or a /clear the file sits in the original session's folder, so every session folder
// beside this one is looked in; none has it (yet), this session's is the answer.
async function outputOf($: any, id: string): Promise<string | null> {
  const pad = (await sessionInfo($)).scratchpadDir
  if (typeof pad !== 'string' || !pad) return null
  const session = parentOf(pad)
  const own = `${session}/tasks/${id}.output`
  try {
    if (await $.fs.exists(own)) return own
    const sessions = parentOf(session)
    for (const d of await $.fs.list(sessions)) {
      const file = `${sessions}/${d.name}/tasks/${id}.output`
      if (d.kind === 'dir' && (await $.fs.exists(file))) return file
    }
  } catch {}
  return own
}

// A subagent's transcript, beside the session's: <session>/subagents/agent-<id>.jsonl.
async function subagentFile($: any, id: string): Promise<string | null> {
  const tp = (await sessionInfo($)).transcriptPath
  return PLAIN_ID.test(id) && typeof tp === 'string' && tp.endsWith('.jsonl') ? `${tp.slice(0, -6)}/subagents/agent-${id}.jsonl` : null
}

// What a finished tool call started or ended (the PostToolUse hook's job before).
async function track($: any, e: any, r: any) {
  const resp = r?.result
  if (!resp || typeof resp !== 'object' || r.isError) return
  const owner = e.agentId ?? undefined
  let changed = false
  const w = await current($)
  const now = await seconds($)
  switch (e.tool) {
    case 'Bash':
      if (resp.backgroundTaskId) {
        const id = resp.backgroundTaskId
        w.tasks[id] = { kind: 'shell', desc: firstLine(e.description || e.command) || 'Background command', start: now, owner, output: resp.backgroundOutputPath || (await outputOf($, id)) }
        changed = true
      }
      break
    case 'Monitor':
      if (resp.taskId) {
        const id = resp.taskId
        // A persistent one runs until it is stopped; the others until their time.
        const until = resp.persistent ? null : now + Math.floor((resp.timeoutMs || 300000) / 1000)
        w.tasks[id] = { kind: 'monitor', desc: firstLine(e.description) || 'Monitor', start: now, until, owner, output: await outputOf($, id) }
        changed = true
      }
      break
    case 'CronCreate':
      if (resp.id) {
        w.crons[resp.id] = { desc: e.prompt || '', start: now, schedule: resp.humanSchedule || '', recurring: Boolean(resp.recurring), next: Math.floor((resp.nextFireAt || 0) / 1000) }
        changed = true
      }
      break
    case 'CronDelete':
      changed = delete w.crons[e.id]
      break
    case 'TaskStop':
      // A command or a subagent that was stopped says nothing else.
      for (const id of [resp.task_id, e.task_id, e.shell_id]) if (id && delete w.tasks[id]) changed = true
      break
    case 'ScheduleWakeup':
      if (resp.stopped) {
        changed = w.wake !== null
        w.wake = null
      } else if (resp.scheduledFor) {
        w.wake = { id: e.tool_use_id || 'wake', desc: e.reason || 'Wakeup', start: now, at: Math.floor(resp.scheduledFor / 1000) }
        changed = true
      }
      break
  }
  if (changed) await publishWork($, w)
}

const TRACKED = new Set(['Bash', 'Monitor', 'CronCreate', 'CronDelete', 'TaskStop', 'ScheduleWakeup'])

async function writeAgents($: any) {
  const term = await terminal($)
  if (!term) return
  const w = await current($)
  const out: Record<string, unknown> = {}
  const subagents: Record<string, any> = {}
  for (const a of await $.agent.list()) {
    const size = a.contextWindowSize
    const ok = typeof size === 'number' && size > 0
    out[a.id] = {
      effort: a.effort === undefined ? null : String(a.effort),
      used: ok ? (a.tokenCount / size) * 100 : null,
      tokens: ok ? a.tokenCount : null,
      size: ok ? size : null,
    }
    // Listed while it runs, or waits on work it owns (it may resume).
    if (a.kind === 'local_agent' && ['pending', 'running', 'waiting'].includes(a.status)) {
      subagents[a.id] = {
        type: a.type,
        desc: firstLine(a.description) || a.type,
        start: Math.floor((a.startTime || (await $.clock.now())) / 1000),
        file: await subagentFile($, a.id),
        waiting: a.status === 'waiting',
      }
    }
  }
  await setLabels($, term, { pe_agents: Object.keys(out).length ? JSON.stringify(out) : null })
  if (JSON.stringify(subagents) !== JSON.stringify(w.subagents)) {
    w.subagents = subagents
    await publishWork($, w)
  }
}

// Subagent usage changes as steps run, so refresh it from the step and measure events,
// at most every few seconds, instead of on a timer.
const AGENTS_REFRESH_MS = 5000
let agentsAt = 0
async function refreshAgents($: any, force = false) {
  const now = await $.clock.now()
  if (!force && now - agentsAt < AGENTS_REFRESH_MS) return
  agentsAt = now
  await writeAgents($).catch(() => {})
}

export const register: Register = (on) => {
  // A session starts with no work of its own (or, after a reload, the label's); it ends with its label gone.
  on('session.start', async ($, e, next) => {
    const w = await current($).catch(() => null)
    if (w) await publishWork($, w)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    const w = await current($).catch(() => null)
    if (w && w.session === e.sessionId) {
      work = null
      await publishWork($, null)
    }
    return next(e)
  })

  // A subagent starting or ending shows at once, not at the next refresh.
  on('turn.start', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) void refreshAgents($, true).catch(() => {})
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) void refreshAgents($, true).catch(() => {})
    return r
  })

  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if (TRACKED.has(e.tool)) await track($, e, r).catch(() => {})
    return r
  })

  on('session.measure', async ($, e, next) => {
    await writeMain($, e).catch(() => {})
    void refreshAgents($).catch(() => {})
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined && typeof e.effort === 'string') effort = e.effort
    void refreshAgents($).catch(() => {})
    return yield* next(e)
  })
}
