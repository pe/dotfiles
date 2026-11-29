import { expect, test } from 'claude-code/testing'

declare const setTimeout: (fn: (v?: any) => void, ms: number) => unknown

const settle = () => new Promise((r) => setTimeout(r, 100))

const limit = (percentUsed: number) => ({ kind: 'five_hour', percentUsed, resetsAt: '2026-11-27T16:50:00.000Z' })
const limitsLabel = (used: number, at: number) =>
  `pe_limits=${JSON.stringify({ five_hour: { used_percentage: used, resets_at: 1795798200 }, seven_day: null, at })}`

// The fakes every test needs: records the `hc` calls and answers the session's facts.
function fake($: any, on: any, opts: { term?: string; now?: () => number; agents?: () => any[]; failHc?: () => boolean } = {}) {
  const term = opts.term ?? 't1'
  const runs: string[][] = []
  on('process.run', (_: any, e: any) => {
    runs.push([...e.argv])
    if (opts.failHc?.()) throw new Error('hc down')
    return { value: { exitCode: 0, stdout: '', stderr: '' } as any }
  })
  on('env.get', (_: any, e: any) => ({ value: e.name === 'HC_TERMINAL_ID' ? term : '/h' }))
  on('clock.now', () => ({ value: opts.now?.() ?? 1000 }) as any)
  on('session.id', () => ({ value: 's1' }) as any)
  on('session.model', () => ({ value: 'claude-sonnet-5-5' }) as any)
  on('agent.list', () => ({ value: opts.agents?.() ?? [] }) as any)
  on('session.measure', (_: any, e: any) => ({ changed: e.changed }))
  return { runs, withLabel: (prefix: string) => runs.filter((r) => r.some((a) => a.startsWith(prefix))) }
}

const measure = ($: any, rateLimits: any[] = [], percent = 9) =>
  $.session.measure({ context: { window: 1000000, tokens: 90000, percent }, rateLimits, changed: ['context', 'rateLimits'] } as any)

test('session.measure sets the terminal labels', async ($, on) => {
  const { runs } = fake($, on)

  await measure($, [limit(24)])
  await settle()
  expect(runs).toEqual([['hc', 'label', 't1', 'pe_session=s1', 'pe_ctx=9', 'pe_model=claude-sonnet-5-5', 'pe_effort=', limitsLabel(24, 1000)]])

  // Nothing changed: no second call.
  await measure($)
  await settle()
  expect(runs.length).toBe(1)

  // Same limits again (only the clock differs): no new call.
  await measure($, [limit(24)])
  await settle()
  expect(runs.length).toBe(1)

  // Changed limits: written again.
  await measure($, [limit(25)])
  await settle()
  expect(runs.length).toBe(2)
  expect(runs[1]).toEqual(['hc', 'label', 't1', limitsLabel(25, 1000)])
})

test('session.measure refreshes subagent usage, at most every 5s', async ($, on) => {
  let now = 100000
  let tokens = 50
  const { withLabel } = fake($, on, {
    now: () => now,
    agents: () => [{ id: 'a1', model: 'claude-haiku-5-5', tokenCount: tokens, contextWindowSize: 200 }],
  })

  await measure($)
  await settle()
  expect(withLabel('pe_agents=').length).toBe(1)
  expect(withLabel('pe_agents=')[0]!.join(' ')).toContain('"a1":{"model":"claude-haiku-5-5","effort":null,"used":25,"tokens":50,"size":200}')

  // Within 5s: no refresh, even though usage changed.
  now += 1000
  tokens = 100
  await measure($)
  await settle()
  expect(withLabel('pe_agents=').length).toBe(1)

  // After 5s: refreshed.
  now += 5000
  await measure($)
  await settle()
  expect(withLabel('pe_agents=').length).toBe(2)
  expect(withLabel('pe_agents=')[1]!.join(' ')).toContain('"used":50')
})

test('outside Herdr nothing is run', async ($, on) => {
  const { runs } = fake($, on, { term: '' })

  await measure($, [limit(24)])
  await settle()
  expect(runs).toEqual([])
})

test('a failed hc call is retried with the same label', async ($, on) => {
  let fail = true
  const { withLabel } = fake($, on, { failHc: () => fail })

  await measure($, [limit(24)])
  await settle()
  expect(withLabel('pe_limits=').length).toBe(1)

  fail = false
  await measure($, [limit(24)])
  await settle()
  expect(withLabel('pe_limits=').length).toBe(2)
  expect(withLabel('pe_limits=')[1]).toEqual(withLabel('pe_limits=')[0])

  await measure($, [limit(24)])
  await settle()
  expect(withLabel('pe_limits=').length).toBe(2)
})
