import { expect, test } from 'claude-code/testing'

declare const setTimeout: (fn: (v?: any) => void, ms: number) => unknown

const settle = () => new Promise((r) => setTimeout(r, 100))

const limit = (percentUsed: number) => ({ kind: 'five_hour', percentUsed, resetsAt: '2026-11-27T16:50:00.000Z' })
const limitsLabel = (used: number, at: number) =>
  `pe_limits=${JSON.stringify({ five_hour: { used_percentage: used, resets_at: 1795798200 }, seven_day: null, at })}`

// The fakes every test needs: records the `hc` calls and answers the session's facts.
function fake($: any, on: any, opts: { term?: string; now?: () => number; session?: () => string; files?: string[]; agents?: () => any[]; failHc?: () => boolean } = {}) {
  const term = opts.term ?? 't1'
  const runs: string[][] = []
  // What each tool call answers, by tool name; per test.
  const toolResults: Record<string, any> = {}
  on('process.run', (_: any, e: any) => {
    runs.push([...e.argv])
    if (opts.failHc?.()) throw new Error('hc down')
    return { value: { exitCode: 0, stdout: '', stderr: '' } as any }
  })
  on('env.get', (_: any, e: any) => ({ value: e.name === 'HC_TERMINAL_ID' ? term : '/h' }))
  on('clock.now', () => ({ value: opts.now?.() ?? 1000 }) as any)
  on('session.id', () => ({ value: opts.session?.() ?? 's1' }) as any)
  on('session.end', (_: any, e: any) => ({ sessionId: e.sessionId }) as any)
  // The files that exist: paths, and the folders they sit in for `fs.list`.
  const files = opts.files ?? []
  on('fs.exists', (_: any, e: any) => ({ value: files.includes(e.path) }) as any)
  on('fs.list', (_: any, e: any) => {
    const names = new Set(files.filter((f) => f.startsWith(e.path + '/')).map((f) => f.slice(e.path.length + 1).split('/')[0]!))
    return { value: [...names].map((name) => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })) } as any
  })
  on('session.info', () => ({ value: { transcriptPath: '/s/proj/abc.jsonl', scratchpadDir: '/s/proj/abc/scratchpad' } }) as any)
  on('tool.call', (_: any, e: any) => ({ result: toolResults[e.tool] ?? {} }) as any)
  on('turn.complete', () => ({ text: 'done' }) as any)
  on('agent.list', () => ({ value: opts.agents?.() ?? [] }) as any)
  on('session.measure', (_: any, e: any) => ({ changed: e.changed }))
  return { runs, toolResults, withLabel: (prefix: string) => runs.filter((r) => r.some((a) => a.startsWith(prefix))) }
}

const measure = ($: any, rateLimits: any[] = [], percent = 9) =>
  $.session.measure({ context: { window: 1000000, tokens: 90000, percent }, rateLimits, changed: ['context', 'rateLimits'] } as any)

test('session.measure sets the terminal labels', async ($, on) => {
  const { runs } = fake($, on)

  await measure($, [limit(24)])
  await settle()
  expect(runs).toEqual([['hc', 'label', 't1', 'pe_session=s1', 'pe_ctx=9', 'pe_effort=', limitsLabel(24, 1000)]])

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
    agents: () => [{ id: 'a1', tokenCount: tokens, contextWindowSize: 200 }],
  })

  await measure($)
  await settle()
  expect(withLabel('pe_agents=').length).toBe(1)
  expect(withLabel('pe_agents=')[0]!.join(' ')).toContain('"a1":{"effort":null,"used":25,"tokens":50,"size":200}')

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

const workOf = (runs: string[][]) => {
  const last = runs.filter((r) => r.some((a) => a.startsWith('pe_work='))).at(-1)
  const v = last?.find((a) => a.startsWith('pe_work='))!.slice(8)
  return v ? JSON.parse(v) : v
}

test('tool calls that start background work are listed, and TaskStop removes them', async ($, on) => {
  const { runs, toolResults } = fake($, on, { now: () => 5000000 })
  const call = (tool: string, input: any, result: any) => {
    toolResults[tool] = result
    return $.tool.call({ tool, ...input } as any)
  }
  await call('Bash', { command: 'sleep 99', description: 'Wait', run_in_background: true }, { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1', backgroundOutputPath: '/o/b1.output' })
  await call('CronCreate', { cron: '*/5 * * * *', prompt: 'ping', recurring: true }, { id: 'c1', humanSchedule: 'every 5 min', recurring: true, nextFireAt: 5300000 })
  await call('ScheduleWakeup', { delaySeconds: 60, reason: 'check', prompt: 'x' }, { scheduledFor: 5060000, clampedDelaySeconds: 60, wasClamped: false })
  await settle()
  let w = workOf(runs)
  expect(w.session).toBe('s1')
  expect(w.tasks.b1).toEqual({ kind: 'shell', desc: 'Wait', start: 5000, output: '/o/b1.output' })
  expect(w.crons.c1.schedule).toBe('every 5 min')
  expect(w.wake.at).toBe(5060)

  await call('TaskStop', { task_id: 'b1' }, { message: 'ok', task_id: 'b1', task_type: 'shell' })
  await call('CronDelete', { id: 'c1' }, { id: 'c1' })
  await settle()
  w = workOf(runs)
  expect(w.tasks).toEqual({})
  expect(w.crons).toEqual({})
})

test("a monitor's output is found in the original session's folder, else beside this session's", async ($, on) => {
  const { runs, toolResults } = fake($, on, { now: () => 5000000, files: ['/s/proj/old/tasks/m1.output'] })
  const monitor = async (id: string) => {
    toolResults.Monitor = { taskId: id, persistent: true }
    await $.tool.call({ tool: 'Monitor', command: 'tail -f x', description: 'Watch' } as any)
    await settle()
    return workOf(runs).tasks[id].output
  }
  // The file is in an earlier session's folder (a resume, a /clear): that is the path.
  expect(await monitor('m1')).toBe('/s/proj/old/tasks/m1.output')
  // Nowhere yet: this session's folder, where it will appear.
  expect(await monitor('m2')).toBe('/s/proj/abc/tasks/m2.output')
})

test('running subagents are listed, ended ones are not', async ($, on) => {
  let status = 'running'
  const { runs } = fake($, on, {
    now: () => 5000000,
    agents: () => [{ id: 'a1', kind: 'local_agent', type: 'Explore', description: 'Look around', status, startTime: 4000000, tokenCount: 1, contextWindowSize: 10 }],
  })
  await measure($)
  await settle()
  expect(workOf(runs).subagents.a1).toEqual({ type: 'Explore', desc: 'Look around', start: 4000, file: '/s/proj/abc/subagents/agent-a1.jsonl', waiting: false })

  status = 'completed'
  await $.turn.complete({ agentId: 'a1', reason: 'end_turn', answer: 'done' } as any)
  await settle()
  expect(workOf(runs).subagents).toEqual({})
})

test('session.end removes the work label', async ($, on) => {
  const { runs, toolResults } = fake($, on)
  toolResults.CronCreate = { id: 'c1', humanSchedule: 'every minute', recurring: true, nextFireAt: 60000 }
  await $.tool.call({ tool: 'CronCreate', cron: '* * * * *', prompt: 'p' } as any)
  await settle()
  expect(workOf(runs).crons.c1).toBeDefined()

  await $.session.end({ reason: 'other', sessionId: 's1' } as any)
  await settle()
  expect(workOf(runs)).toBe('')
})

test('a new session (a /clear) starts with no work of the old one', async ($, on) => {
  let session = 's1'
  const { runs, toolResults } = fake($, on, { session: () => session })
  toolResults.Bash = { backgroundTaskId: 'b1', backgroundOutputPath: '/o/b1.output' }
  await $.tool.call({ tool: 'Bash', command: 'sleep 99', run_in_background: true } as any)
  await settle()
  expect(workOf(runs).tasks.b1).toBeDefined()

  session = 's2'
  toolResults.CronCreate = { id: 'c2', humanSchedule: 'every minute', recurring: true, nextFireAt: 60000 }
  await $.tool.call({ tool: 'CronCreate', cron: '* * * * *', prompt: 'p' } as any)
  await settle()
  const w = workOf(runs)
  expect(w.session).toBe('s2')
  expect(w.tasks).toEqual({})
  expect(Object.keys(w.crons)).toEqual(['c2'])
})
