import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { estimate } from './estimate'
import { parseLedger } from './ledger'
import { parseDaily, retentionDaysFrom } from './rollup'

const HOME = '/home/tester'
const DIR = `${HOME}/.claude/carbon-ledger`
// NOW is in June 2026, so new rows go to that month's file.
const LEDGER = `${DIR}/ledger-2026-06.jsonl`
const OLD_LEDGER = `${DIR}/ledger.jsonl`
const DAILY = `${DIR}/daily.jsonl`
const NOW = Date.parse('2026-06-15T18:00:00.000Z')
const DAY_MS = 24 * 60 * 60 * 1000
const MILLION = 1_000_000

const USAGE = {
  input_tokens: 1000,
  output_tokens: 2000,
  cache_read_input_tokens: 400_000,
  cache_creation_input_tokens: 30_000,
  model: 'claude-test-1',
}

const TURN = {
  answer: 'done',
  durationMs: 1200,
  isAborted: false,
  reason: 'answer',
  turnId: 'turn-1',
  usage: USAGE,
} as const

const RUN_CARBON = {
  command: 'carbon',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 100 },
} as const

type World = {
  readonly files: Map<string, string>
  readonly toasts: string[]
  readonly statuses: (string | undefined)[]
  readonly processRuns: { count: number }
}

// Nothing sits beneath the plugin in a test: these hooks stand for the engine,
// over files kept in memory.
const world = (
  on: On,
  seed: Readonly<Record<string, string>> = {},
  hasShell = true,
  hasDisk = true,
): World => {
  const files = new Map(Object.entries(seed))
  const toasts: string[] = []
  const statuses: (string | undefined)[] = []
  const processRuns = { count: 0 }

  mock.env(on, { HOME })
  mock.clock(on, { now: NOW })
  on('session.id', () => ({ value: 'session-1' }))
  on('session.cwd', () => ({ value: '/Users/someone/work/my-project' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('ui.status', (_, e) => {
    statuses.push(e.text)

    return { value: undefined }
  })
  on('process.run', (_, e) => {
    processRuns.count += 1
    if (!hasShell) {
      return { value: { exitCode: 127, stdout: '', stderr: 'no shell', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    const path = `${e.argv[4]}/${e.argv[5]}`
    if (String(e.argv[2]).startsWith('rm ')) {
      files.delete(path)

      return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    files.set(path, `${files.get(path) ?? ''}${e.init?.stdin ?? ''}`)

    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.exists', (_, e) => ({
    value:
      files.has(e.path) ||
      [...files.keys()].some(path => path.startsWith(`${e.path}/`)),
  }))
  on('fs.list', (_, e) => ({
    value: [...files.keys()]
      .filter(path => path.startsWith(`${e.path}/`))
      .map(path => ({
        name: path.slice(String(e.path).length + 1),
        kind: 'file' as const,
        size: new TextEncoder().encode(files.get(path) ?? '').length,
        mtimeMs: NOW,
        isLink: false,
      })),
  }))
  on('fs.stat', (_, e) => ({
    value: {
      kind: 'file' as const,
      size: new TextEncoder().encode(files.get(e.path) ?? '').length,
      mtimeMs: NOW,
      isLink: false,
    },
  }))
  on('fs.read', (_, e) => {
    const text = files.get(e.path)
    if (text === undefined) throw new Error('ENOENT')
    const bytes = new TextEncoder().encode(text)
    const start = e.offset ?? 0
    const end = e.length === undefined ? bytes.length : start + e.length

    return { value: new TextDecoder().decode(bytes.slice(start, end)) }
  })
  on('fs.write', (_, e) => {
    if (!hasDisk) throw new Error('disk full')
    files.set(e.path, e.text)

    return { value: undefined }
  })

  return { files, toasts, statuses, processRuns }
}

const rowsOf = (w: World): Record<string, unknown>[] =>
  (w.files.get(LEDGER) ?? '')
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>)

const seedRow = (ts: number, turn: string, millions: number): string => {
  const tokens = {
    output: millions * MILLION,
    cache_write: 0,
    cache_read: 0,
    fresh_input: 0,
  }
  const { kwh, gco2e } = estimate(tokens)

  return JSON.stringify({
    ts: new Date(ts).toISOString(),
    session_id: 'seed',
    turn_id: turn,
    project: 'seeded',
    model: 'claude-test-1',
    ...tokens,
    kwh_low: kwh.low,
    kwh_central: kwh.central,
    kwh_high: kwh.high,
    gco2e_low: gco2e.low,
    gco2e_central: gco2e.central,
    gco2e_high: gco2e.high,
    grid_gco2e_per_kwh: 316,
  })
}

test('the arithmetic matches the check value', () => {
  const { kwh, gco2e } = estimate({
    output: 107.33 * MILLION,
    cache_write: 1099.31 * MILLION,
    fresh_input: 0.39 * MILLION,
    cache_read: 37357.07 * MILLION,
  })

  expect(Math.round(kwh.low)).toBe(88)
  expect(Math.round(kwh.central)).toBe(1612)
  expect(Math.round(kwh.high)).toBe(6965)
  expect(Math.round(gco2e.central / 1000)).toBe(509)
  expect(Math.abs(kwh.central - 1611.6171)).toBeLessThan(0.001)
  // The low to high range is about a factor of 80.
  expect(Math.round(kwh.high / kwh.low)).toBe(80)
})

test('a grid setting scales CO2e and leaves kWh alone', () => {
  const tokens = { output: MILLION, cache_write: 0, cache_read: 0, fresh_input: 0 }

  expect(estimate(tokens, 100).kwh.central).toBe(1.5)
  expect(estimate(tokens, 100).gco2e.central).toBe(150)
  expect(estimate(tokens).gco2e.central).toBe(474)
})

test('a completed turn appends one row to the ledger', async ($, on) => {
  const w = world(on)

  const result = await $.turn.complete(TURN)
  await $.turn.complete({ ...TURN, turnId: 'turn-2' })

  expect(result.text).toBe('done')
  const rows = rowsOf(w)
  expect(rows).toHaveLength(2)
  expect(rows[0]).toMatchObject({
    ts: '2026-06-15T18:00:00.000Z',
    session_id: 'session-1',
    turn_id: 'turn-1',
    project: 'my-project',
    model: 'claude-test-1',
    output: 2000,
    cache_write: 30_000,
    cache_read: 400_000,
    fresh_input: 1000,
    grid_gco2e_per_kwh: 316,
  })
  // 1.5*0.002 + 0.3*0.03 + 0.3*0.001 + 0.03*0.4 = 0.0243 kWh
  expect(rows[0]?.kwh_central).toBe(0.0243)
  expect(rows[0]?.kwh_low).toBe(0.001421)
  expect(rows[0]?.kwh_high).toBe(0.0931)
  expect(rows[0]?.gco2e_central).toBe(7.6788)
  expect(rows[0]).not.toHaveProperty('agent_id')
  expect(w.toasts).toHaveLength(0)
})

test('the grid setting reaches the row', { options: { grid_gco2e_per_kwh: 100 } }, async ($, on) => {
  const w = world(on)

  await $.turn.complete(TURN)

  expect(rowsOf(w)[0]).toMatchObject({ grid_gco2e_per_kwh: 100, gco2e_central: 2.43 })
})

test('the same turn seen twice is counted once', async ($, on) => {
  const w = world(on)

  await $.turn.complete(TURN)
  await $.turn.complete(TURN)

  expect(rowsOf(w)).toHaveLength(1)
})

test('a row written twice is counted once when the ledger is read', () => {
  const line = seedRow(NOW, 'turn-9', 1)
  const ledger = parseLedger(`${line}\n${line}\n`)

  expect(ledger.rows).toHaveLength(1)
  expect(ledger.duplicates).toBe(1)
})

test('a turn with no usage writes nothing', async ($, on) => {
  const w = world(on)

  await $.turn.complete({ answer: '', durationMs: 5, isAborted: true, reason: 'aborted', turnId: 'turn-3' })

  expect(w.files.has(LEDGER)).toBe(false)
  expect(w.processRuns.count).toBe(0)
})

test('with no shell the row is appended by rewriting the file', async ($, on) => {
  const existing = seedRow(NOW - DAY_MS, 'old', 1)
  const w = world(on, { [LEDGER]: `${existing}\n` }, false)

  await $.turn.complete(TURN)

  const rows = rowsOf(w)
  expect(rows).toHaveLength(2)
  expect(rows[0]?.turn_id).toBe('old')
  expect(rows[1]?.turn_id).toBe('turn-1')
})

test('a failure to write is swallowed and reported once', async ($, on) => {
  const w = world(on, {}, false, false)

  const first = await $.turn.complete(TURN)
  const second = await $.turn.complete({ ...TURN, turnId: 'turn-2' })

  expect(first.text).toBe('done')
  expect(second.text).toBe('done')
  expect(w.files.has(LEDGER)).toBe(false)
  expect(w.toasts).toHaveLength(1)
  expect(w.toasts[0]).toMatch(/carbon-ledger: turn not recorded/)
})

test('/carbon summarises a seeded ledger', async ($, on) => {
  const seeded = [
    seedRow(NOW - 60 * 1000, 'a', 1),
    seedRow(NOW - 3 * DAY_MS, 'b', 2),
    seedRow(NOW - 20 * DAY_MS, 'c', 4),
    seedRow(NOW - 90 * DAY_MS, 'd', 8),
  ].join('\n')
  world(on, { [LEDGER]: `${seeded}\n` })

  const { text = '' } = await $.command.run(RUN_CARBON)
  const section = (label: string): string =>
    text.slice(text.indexOf(`${label}:`)).split('\n').slice(0, 4).join('\n')

  // Output tokens alone: 1.5 kWh and 474 g a million (0.32 to 5 kWh).
  expect(section('Today')).toMatch(/1 turns/)
  expect(section('Today')).toMatch(/output 1M, cache writes 0, cache reads 0, fresh input 0/)
  expect(section('Today')).toMatch(/1\.5 kWh \(0\.32 to 5\)/)
  expect(section('Today')).toMatch(/474 g CO2e \(101 to 1,580\)/)
  expect(section('Last 7 days')).toMatch(/2 turns/)
  expect(section('Last 7 days')).toMatch(/4\.5 kWh \(0\.96 to 15\)/)
  expect(section('Last 7 days')).toMatch(/1\.42 kg CO2e/)
  expect(section('Last 30 days')).toMatch(/output 7M/)
  expect(section('Last 30 days')).toMatch(/10\.5 kWh \(2\.24 to 35\)/)
  expect(section('All time')).toMatch(/4 turns/)
  expect(section('All time')).toMatch(/22\.5 kWh \(4\.8 to 75\)/)
  expect(section('All time')).toMatch(/7\.11 kg CO2e/)
  // 10.5 kWh * 316 g * 365 / 30 = 40,369 g = 0.0404 t a year
  expect(text).toMatch(/30-day rate, annualised: 0\.0404 t CO2e a year \(0\.00861 to 0\.135\)/)
  expect(text).toContain(`Ledger folder: ${DIR}`)
  expect(text).not.toMatch(/malformed/)
})

test('a malformed ledger line is skipped, not fatal', async ($, on) => {
  const seeded = [
    seedRow(NOW - 60 * 1000, 'a', 1),
    '{"ts": "2026-06-15T17:00:00.000Z", "output": ',
    'not json at all',
    '{"ts":"2026-06-15T17:00:00.000Z","output":"many"}',
    seedRow(NOW - 120 * 1000, 'b', 1),
  ].join('\n')
  world(on, { [LEDGER]: seeded })

  const { text = '' } = await $.command.run(RUN_CARBON)

  expect(text).toMatch(/All time: 2 turns/)
  expect(text).toMatch(/Skipped 3 malformed line\(s\)/)
})

test('/carbon with no ledger says so and names the folder', async ($, on) => {
  world(on)

  const { text = '' } = await $.command.run(RUN_CARBON)

  expect(text).toMatch(/no turns recorded yet/)
  expect(text).toContain(`Ledger folder: ${DIR}`)
})

test('the status line shows the open chat total after each turn', async ($, on) => {
  const w = world(on)

  await $.turn.complete(TURN)
  await $.turn.complete({ ...TURN, turnId: 'turn-2' })

  // Two turns of 7.6788 g central, 0.92588 g low and 29.4196 g high.
  expect(w.statuses.at(-1)).toBe('this chat: 15.4 g CO2e (0.898 to 58.8)')
})

const START = {
  cwd: '/Users/someone/work/my-project',
  surface: 'terminal',
  isInteractive: true,
} as const

test('a ledger file past retention is folded into daily totals and removed', async ($, on) => {
  const january = `${DIR}/ledger-2026-01.jsonl`
  const rows = [
    seedRow(Date.parse('2026-01-10T10:00:00Z'), 'a', 1),
    seedRow(Date.parse('2026-01-10T15:00:00Z'), 'b', 2),
    seedRow(Date.parse('2026-01-11T09:00:00Z'), 'c', 4),
  ].join('\n')
  const recent = seedRow(NOW - DAY_MS, 'd', 8)
  const w = world(on, { [january]: `${rows}\n`, [LEDGER]: `${recent}\n` })

  await $.session.start(START)

  expect(w.files.has(january)).toBe(false)
  expect(w.files.has(LEDGER)).toBe(true)
  const daily = parseDaily(w.files.get(DAILY) ?? '')
  expect(daily).toHaveLength(2)
  expect(daily[0]).toMatchObject({
    day: '2026-01-10',
    project: 'seeded',
    turns: 2,
    output: 3 * MILLION,
    kwh_central: 4.5,
    source: 'ledger-2026-01.jsonl',
  })

  const { text = '' } = await $.command.run(RUN_CARBON)
  expect(text).toMatch(/All time: 4 turns/)
  // 15M output tokens in all: 22.5 kWh.
  expect(text).toMatch(/22\.5 kWh \(4\.8 to 75\)/)
})

test('a file inside the retention period is left alone', async ($, on) => {
  const may = `${DIR}/ledger-2026-05.jsonl`
  const w = world(on, { [may]: `${seedRow(NOW - 30 * DAY_MS, 'a', 1)}\n` })

  await $.session.start(START)

  expect(w.files.has(may)).toBe(true)
  expect(w.files.has(DAILY)).toBe(false)
})

test('the file older versions wrote is pruned once all its rows are old', async ($, on) => {
  const old = seedRow(NOW - 200 * DAY_MS, 'a', 1)
  const w = world(on, { [OLD_LEDGER]: `${old}\n` })

  await $.session.start(START)

  expect(w.files.has(OLD_LEDGER)).toBe(false)
  expect(parseDaily(w.files.get(DAILY) ?? '')).toHaveLength(1)
})

test('the file older versions wrote is kept while it holds a recent row', async ($, on) => {
  const rows = [seedRow(NOW - 200 * DAY_MS, 'a', 1), seedRow(NOW - DAY_MS, 'b', 1)].join('\n')
  const w = world(on, { [OLD_LEDGER]: `${rows}\n` })

  await $.session.start(START)

  expect(w.files.has(OLD_LEDGER)).toBe(true)
  const { text = '' } = await $.command.run(RUN_CARBON)
  expect(text).toMatch(/All time: 2 turns/)
})

test('a file already folded in is removed without being counted again', async ($, on) => {
  const january = `${DIR}/ledger-2026-01.jsonl`
  const row = seedRow(Date.parse('2026-01-10T10:00:00Z'), 'a', 1)
  const w = world(on, { [january]: `${row}\n` })
  await $.session.start(START)
  // The file comes back, as if the first removal had failed.
  w.files.set(january, `${row}\n`)

  await $.session.start(START)

  expect(w.files.has(january)).toBe(false)
  expect(parseDaily(w.files.get(DAILY) ?? '')).toHaveLength(1)
})

test('a retention of 0 keeps every row', { options: { retention_days: 0 } }, async ($, on) => {
  const january = `${DIR}/ledger-2026-01.jsonl`
  const w = world(on, { [january]: `${seedRow(Date.parse('2026-01-10T10:00:00Z'), 'a', 1)}\n` })

  await $.session.start(START)

  expect(w.files.has(january)).toBe(true)
})

test('the retention setting has a floor and a default', () => {
  expect(retentionDaysFrom(undefined)).toBe(90)
  expect(retentionDaysFrom(0)).toBe(0)
  expect(retentionDaysFrom(7)).toBe(31)
  expect(retentionDaysFrom(365)).toBe(365)
})
