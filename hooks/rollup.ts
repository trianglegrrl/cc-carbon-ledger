// Pruning: a ledger file past the retention period is folded into daily
// totals, which are kept for good, and then removed.

import type { EngineInterface } from 'claude-code'

import type { TokenCounts } from './estimate'
import {
  appendLine,
  DAILY_FILE_NAME,
  ledgerFileNames,
  monthFileName,
  parseLedger,
  readLedgerText,
  type LedgerRow,
} from './ledger'

export const DEFAULT_RETENTION_DAYS = 90
// /carbon needs 30 days of turns to work out its rate, so nothing younger is
// ever pruned.
export const MIN_RETENTION_DAYS = 31

const DAY_MS = 24 * 60 * 60 * 1000
const REMOVE_TIMEOUT_MS = 5000
const REMOVE_SCRIPT = 'rm -f "$1/$2"'
const MONTH_FILE = /^ledger-(\d{4})-(\d{2})\.jsonl$/

/** One line of the daily totals: one day, project and model. */
export type DailyRow = TokenCounts & {
  readonly day: string
  readonly project: string
  readonly model: string
  readonly turns: number
  readonly kwh_low: number
  readonly kwh_central: number
  readonly kwh_high: number
  readonly gco2e_low: number
  readonly gco2e_central: number
  readonly gco2e_high: number
  /** The ledger file the totals came from, so no file is folded in twice. */
  readonly source: string
}

type Engine = EngineInterface

const SUMMED_FIELDS = [
  'output',
  'cache_write',
  'cache_read',
  'fresh_input',
  'kwh_low',
  'kwh_central',
  'kwh_high',
  'gco2e_low',
  'gco2e_central',
  'gco2e_high',
] as const

/** The retention setting as days: 0 keeps every row, anything else is at least the minimum. */
export const retentionDaysFrom = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_RETENTION_DAYS
  }
  if (value <= 0) return 0

  return Math.max(MIN_RETENTION_DAYS, Math.floor(value))
}

const emptyDaily = (row: LedgerRow, source: string): DailyRow => ({
  day: row.ts.slice(0, 10),
  project: row.project,
  model: row.model,
  turns: 0,
  output: 0,
  cache_write: 0,
  cache_read: 0,
  fresh_input: 0,
  kwh_low: 0,
  kwh_central: 0,
  kwh_high: 0,
  gco2e_low: 0,
  gco2e_central: 0,
  gco2e_high: 0,
  source,
})

const withTurn = (total: DailyRow, row: LedgerRow): DailyRow => ({
  ...total,
  turns: total.turns + 1,
  ...Object.fromEntries(
    SUMMED_FIELDS.map(field => [field, total[field] + row[field]]),
  ),
})

/** Turn rows as daily totals, one per UTC day, project and model. */
export const rollUp = (
  rows: readonly LedgerRow[],
  source: string,
): DailyRow[] => {
  const totals = rows.reduce((byKey, row) => {
    const key = `${row.ts.slice(0, 10)}|${row.project}|${row.model}`

    return new Map(byKey).set(
      key,
      withTurn(byKey.get(key) ?? emptyDaily(row, source), row),
    )
  }, new Map<string, DailyRow>())

  return [...totals.values()]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const parseDailyRow = (line: string): DailyRow | undefined => {
  try {
    const value: unknown = JSON.parse(line)
    if (!isRecord(value)) return undefined
    const hasNumbers = [...SUMMED_FIELDS, 'turns'].every(
      field => typeof value[field] === 'number' && Number.isFinite(value[field]),
    )
    const hasDay =
      typeof value.day === 'string' && Number.isFinite(Date.parse(value.day))

    return hasNumbers && hasDay ? (value as DailyRow) : undefined
  } catch {
    return undefined
  }
}

/** The daily totals in a file's text. A file folded in twice is counted once. */
export const parseDaily = (text: string): DailyRow[] => {
  const rows = text
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(parseDailyRow)
    .filter((row): row is DailyRow => row !== undefined)
  const keyOf = (row: DailyRow): string =>
    `${row.source}|${row.day}|${row.project}|${row.model}`
  const firstIndexOf = new Map<string, number>()
  rows.forEach((row, index) => {
    if (!firstIndexOf.has(keyOf(row))) firstIndexOf.set(keyOf(row), index)
  })

  return rows.filter((row, index) => firstIndexOf.get(keyOf(row)) === index)
}

export async function readDaily($: Engine, dir: string): Promise<DailyRow[]> {
  const text = await readLedgerText($, `${dir}/${DAILY_FILE_NAME}`)

  return text === undefined ? [] : parseDaily(text)
}

async function removeFile($: Engine, dir: string, name: string): Promise<void> {
  try {
    const ran = await $.process.run(
      ['/bin/sh', '-c', REMOVE_SCRIPT, 'sh', dir, name],
      { timeoutMs: REMOVE_TIMEOUT_MS },
    )
    if (ran.exitCode === 0) return
  } catch {
    // No shell here: empty the file instead, which reads as no rows.
  }
  await $.fs.write(`${dir}/${name}`, '')
}

const newestMs = (rows: readonly LedgerRow[]): number =>
  rows.reduce(
    (newest, row) => Math.max(newest, Date.parse(row.ts)),
    Number.NEGATIVE_INFINITY,
  )

// A month's file can be judged by its name. The single file older versions
// wrote has no month in its name, so its newest row decides.
const isPastRetention = (
  name: string,
  rows: readonly LedgerRow[],
  cutoffMs: number,
): boolean => {
  const month = MONTH_FILE.exec(name)
  if (month === null) return newestMs(rows) < cutoffMs

  return Date.UTC(Number(month[1]), Number(month[2]), 1) <= cutoffMs
}

async function pruneFile(
  $: Engine,
  dir: string,
  name: string,
  cutoffMs: number,
): Promise<boolean> {
  const month = MONTH_FILE.exec(name)
  if (month !== null && !isPastRetention(name, [], cutoffMs)) return false
  const text = await readLedgerText($, `${dir}/${name}`)
  const rows = text === undefined ? [] : parseLedger(text).rows
  if (!isPastRetention(name, rows, cutoffMs)) return false
  if (rows.length > 0) {
    const source = month === null ? `${name}@${newestMs(rows)}` : name
    const alreadyFolded = (await readDaily($, dir)).some(
      row => row.source === source,
    )
    if (!alreadyFolded) {
      const lines = rollUp(rows, source)
        .map(row => `${JSON.stringify(row)}\n`)
        .join('')
      await appendLine($, dir, DAILY_FILE_NAME, lines)
    }
  }
  await removeFile($, dir, name)

  return true
}

/**
 * Folds every ledger file older than the retention period into the daily
 * totals and removes it. Resolves to the number of files pruned. The current
 * month's file is never touched, so no session is writing to a pruned file.
 */
export async function pruneLedger(
  $: Engine,
  dir: string,
  nowMs: number,
  retentionDays: number,
): Promise<number> {
  if (retentionDays <= 0) return 0
  const cutoffMs = nowMs - retentionDays * DAY_MS
  const current = monthFileName(new Date(nowMs).toISOString())
  const names = (await ledgerFileNames($, dir)).filter(name => name !== current)
  const pruned = await names.reduce<Promise<number>>(
    async (count, name) =>
      (await count) + ((await pruneFile($, dir, name, cutoffMs)) ? 1 : 0),
    Promise.resolve(0),
  )

  return pruned
}
