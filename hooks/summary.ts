// The /carbon summary: totals over time windows, as plain text.

import type { Range, TokenCounts } from './estimate'
import type { LedgerRow, ParsedLedger } from './ledger'
import type { DailyRow } from './rollup'

const DAY_MS = 24 * 60 * 60 * 1000
const DAYS_PER_YEAR = 365
const RATE_WINDOW_DAYS = 30
const GRAMS_PER_KILOGRAM = 1000
const GRAMS_PER_TONNE = 1_000_000

export type Totals = TokenCounts & {
  readonly turns: number
  readonly kwh: Range
  readonly gco2e: Range
}

export type Summary = {
  readonly today: Totals
  readonly last7Days: Totals
  readonly last30Days: Totals
  readonly allTime: Totals
  /** The 30-day CO2e scaled to a year, in tonnes. */
  readonly tonnesPerYear: Range
  /** Days between the oldest row and now; `undefined` for an empty ledger. */
  readonly daysCovered: number | undefined
}

const EMPTY_RANGE: Range = { low: 0, central: 0, high: 0 }

const EMPTY_TOTALS: Totals = {
  turns: 0,
  output: 0,
  cache_write: 0,
  cache_read: 0,
  fresh_input: 0,
  kwh: EMPTY_RANGE,
  gco2e: EMPTY_RANGE,
}

const addRow = (totals: Totals, row: LedgerRow): Totals => ({
  turns: totals.turns + 1,
  output: totals.output + row.output,
  cache_write: totals.cache_write + row.cache_write,
  cache_read: totals.cache_read + row.cache_read,
  fresh_input: totals.fresh_input + row.fresh_input,
  kwh: {
    low: totals.kwh.low + row.kwh_low,
    central: totals.kwh.central + row.kwh_central,
    high: totals.kwh.high + row.kwh_high,
  },
  gco2e: {
    low: totals.gco2e.low + row.gco2e_low,
    central: totals.gco2e.central + row.gco2e_central,
    high: totals.gco2e.high + row.gco2e_high,
  },
})

const addDaily = (totals: Totals, day: DailyRow): Totals => ({
  turns: totals.turns + day.turns,
  output: totals.output + day.output,
  cache_write: totals.cache_write + day.cache_write,
  cache_read: totals.cache_read + day.cache_read,
  fresh_input: totals.fresh_input + day.fresh_input,
  kwh: {
    low: totals.kwh.low + day.kwh_low,
    central: totals.kwh.central + day.kwh_central,
    high: totals.kwh.high + day.kwh_high,
  },
  gco2e: {
    low: totals.gco2e.low + day.gco2e_low,
    central: totals.gco2e.central + day.gco2e_central,
    high: totals.gco2e.high + day.gco2e_high,
  },
})

const totalSince = (rows: readonly LedgerRow[], sinceMs: number): Totals =>
  rows
    .filter(row => Date.parse(row.ts) >= sinceMs)
    .reduce(addRow, EMPTY_TOTALS)

const startOfLocalDay = (nowMs: number): number => {
  const now = new Date(nowMs)

  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
}

const scale = (range: Range, factor: number): Range => ({
  low: range.low * factor,
  central: range.central * factor,
  high: range.high * factor,
})

export const summarise = (
  rows: readonly LedgerRow[],
  nowMs: number,
  daily: readonly DailyRow[] = [],
): Summary => {
  const last30Days = totalSince(rows, nowMs - RATE_WINDOW_DAYS * DAY_MS)
  const oldestMs = [
    ...rows.map(row => Date.parse(row.ts)),
    ...daily.map(day => Date.parse(day.day)),
  ].reduce((oldest, ms) => Math.min(oldest, ms), Number.POSITIVE_INFINITY)

  return {
    today: totalSince(rows, startOfLocalDay(nowMs)),
    last7Days: totalSince(rows, nowMs - 7 * DAY_MS),
    last30Days,
    allTime: daily.reduce(addDaily, rows.reduce(addRow, EMPTY_TOTALS)),
    tonnesPerYear: scale(
      last30Days.gco2e,
      DAYS_PER_YEAR / RATE_WINDOW_DAYS / GRAMS_PER_TONNE,
    ),
    daysCovered: Number.isFinite(oldestMs) ? (nowMs - oldestMs) / DAY_MS : undefined,
  }
}

const significant = (value: number): string => {
  if (value === 0) return '0'
  if (Math.abs(value) >= 100) return Math.round(value).toLocaleString('en-CA')

  return String(Number(value.toPrecision(3)))
}

export const formatTokens = (count: number): string => {
  if (count >= 1_000_000) return `${significant(count / 1_000_000)}M`
  if (count >= 1000) return `${significant(count / 1000)}k`

  return String(count)
}

const formatRange = (range: Range, unit: string, divisor = 1): string =>
  `${significant(range.central / divisor)} ${unit} ` +
  `(${significant(range.low / divisor)} to ${significant(range.high / divisor)})`

export const formatCo2e = (gco2e: Range): string => {
  if (gco2e.central >= GRAMS_PER_TONNE) {
    return formatRange(gco2e, 't CO2e', GRAMS_PER_TONNE)
  }
  if (gco2e.central >= GRAMS_PER_KILOGRAM) {
    return formatRange(gco2e, 'kg CO2e', GRAMS_PER_KILOGRAM)
  }

  return formatRange(gco2e, 'g CO2e')
}

const formatWindow = (label: string, totals: Totals): string =>
  totals.turns === 0
    ? `${label}: nothing recorded`
    : [
        `${label}: ${totals.turns.toLocaleString('en-CA')} turns`,
        `  tokens: output ${formatTokens(totals.output)}, ` +
          `cache writes ${formatTokens(totals.cache_write)}, ` +
          `cache reads ${formatTokens(totals.cache_read)}, ` +
          `fresh input ${formatTokens(totals.fresh_input)}`,
        `  electricity: ${formatRange(totals.kwh, 'kWh')}`,
        `  emissions: ${formatCo2e(totals.gco2e)}`,
      ].join('\n')

const formatRate = (summary: Summary): string => {
  const rate = `30-day rate, annualised: ${formatRange(summary.tonnesPerYear, 't CO2e a year')}`
  const days = summary.daysCovered
  const isShort = days !== undefined && days < RATE_WINDOW_DAYS

  return isShort
    ? `${rate}\n  The ledger covers only ${significant(Math.max(days, 0))} days, so this rate is too low.`
    : rate
}

export const formatSummary = (args: {
  readonly ledger: ParsedLedger
  readonly daily: readonly DailyRow[]
  readonly dir: string
  readonly nowMs: number
  readonly gridGco2ePerKwh: number
}): string => {
  const footer = [
    `Grid intensity for new rows: ${significant(args.gridGco2ePerKwh)} gCO2e/kWh.`,
    `Ledger folder: ${args.dir}`,
  ]
  if (args.ledger.rows.length === 0 && args.daily.length === 0) {
    return ['Carbon ledger: no turns recorded yet.', ...footer].join('\n')
  }
  const summary = summarise(args.ledger.rows, args.nowMs, args.daily)
  const skipped =
    args.ledger.malformed === 0
      ? []
      : [`Skipped ${args.ledger.malformed} malformed line(s) in the ledger.`]

  return [
    'Carbon ledger. Estimates, not measurements: central (low to high).',
    '',
    formatWindow('Today', summary.today),
    formatWindow('Last 7 days', summary.last7Days),
    formatWindow('Last 30 days', summary.last30Days),
    formatWindow('All time', summary.allTime),
    '',
    formatRate(summary),
    ...skipped,
    ...footer,
  ].join('\n')
}
