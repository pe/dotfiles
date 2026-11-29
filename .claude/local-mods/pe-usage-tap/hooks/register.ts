import type { Register } from 'claude-code'

// Tells Herdr what the status lines used to: plan limits, context fill, model, effort and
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
    pe_model: await $.session.model(), // the raw id: the sidebar names it
    pe_effort: effort ?? null,
    // The account's limits on every terminal; a reader takes the newest `at`.
    ...(pe_limits ? { pe_limits } : {}),
  })
}

async function writeAgents($: any) {
  const term = await terminal($)
  if (!term) return
  const out: Record<string, unknown> = {}
  for (const a of await $.agent.list()) {
    const size = a.contextWindowSize
    const ok = typeof size === 'number' && size > 0
    out[a.id] = {
      model: a.model ?? null,
      effort: a.effort === undefined ? null : String(a.effort),
      used: ok ? (a.tokenCount / size) * 100 : null,
      tokens: ok ? a.tokenCount : null,
      size: ok ? size : null,
    }
  }
  await setLabels($, term, { pe_agents: Object.keys(out).length ? JSON.stringify(out) : null })
}

// Subagent usage changes as steps run, so refresh it from the step and measure events,
// at most every few seconds, instead of on a timer.
const AGENTS_REFRESH_MS = 5000
let agentsAt = 0
async function refreshAgents($: any) {
  const now = await $.clock.now()
  if (now - agentsAt < AGENTS_REFRESH_MS) return
  agentsAt = now
  await writeAgents($).catch(() => {})
}

export const register: Register = (on) => {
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
