// The ledger file: where it is, what a row holds, appending and reading it.

import type { EngineInterface, TurnUsage } from 'claude-code'

import { estimate } from './estimate'
import type { TokenCounts } from './estimate'

export const LEDGER_DIR_UNDER_HOME = '.claude/carbon-ledger'
export const LEDGER_FILE_NAME = 'ledger.jsonl'

const APPEND_TIMEOUT_MS = 5000
const READ_CHUNK_BYTES = 2 * 1024 * 1024
const ROW_SIGNIFICANT_DIGITS = 6
// `cat >>` opens the file for append, so rows from sessions running at the
// same time do not overwrite each other.
const APPEND_SCRIPT = 'mkdir -p "$1" && cat >> "$1/$2"'

/** One line of the ledger: one completed turn. */
export type LedgerRow = TokenCounts & {
  readonly ts: string
  readonly session_id: string
  readonly turn_id?: string
  /** Present when the turn was a subagent's, absent for the main loop. */
  readonly agent_id?: string
  readonly project: string
  readonly model: string
  readonly kwh_low: number
  readonly kwh_central: number
  readonly kwh_high: number
  readonly gco2e_low: number
  readonly gco2e_central: number
  readonly gco2e_high: number
  readonly grid_gco2e_per_kwh: number
}

export type LedgerPaths = { readonly dir: string; readonly file: string }

export type ParsedLedger = {
  readonly rows: readonly LedgerRow[]
  readonly malformed: number
  readonly duplicates: number
}

type Engine = EngineInterface

const NUMBER_FIELDS = [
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

const rounded = (value: number): number =>
  Number(value.toPrecision(ROW_SIGNIFICANT_DIGITS))

export const basename = (path: string): string =>
  path.split(/[\\/]/).filter(part => part !== '').at(-1) ?? ''

export async function ledgerPaths($: Engine): Promise<LedgerPaths> {
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  if (home === undefined || home === '') {
    throw new Error('no home directory to keep the ledger under')
  }
  const dir = `${home.replace(/[\\/]+$/, '')}/${LEDGER_DIR_UNDER_HOME}`

  return { dir, file: `${dir}/${LEDGER_FILE_NAME}` }
}

export const tokensOf = (usage: TurnUsage): TokenCounts => ({
  output: usage.output_tokens,
  cache_write: usage.cache_creation_input_tokens,
  cache_read: usage.cache_read_input_tokens,
  fresh_input: usage.input_tokens,
})

export const hasTokens = (tokens: TokenCounts): boolean =>
  tokens.output + tokens.cache_write + tokens.cache_read + tokens.fresh_input > 0

export const buildRow = (turn: {
  readonly nowMs: number
  readonly sessionId: string
  readonly turnId: string
  readonly agentId?: string
  readonly cwd: string
  readonly usage: TurnUsage
  readonly gridGco2ePerKwh: number
}): LedgerRow => {
  const tokens = tokensOf(turn.usage)
  const { kwh, gco2e } = estimate(tokens, turn.gridGco2ePerKwh)

  return {
    ts: new Date(turn.nowMs).toISOString(),
    session_id: turn.sessionId,
    turn_id: turn.turnId,
    ...(turn.agentId === undefined ? {} : { agent_id: turn.agentId }),
    project: basename(turn.cwd),
    model: turn.usage.model,
    ...tokens,
    kwh_low: rounded(kwh.low),
    kwh_central: rounded(kwh.central),
    kwh_high: rounded(kwh.high),
    gco2e_low: rounded(gco2e.low),
    gco2e_central: rounded(gco2e.central),
    gco2e_high: rounded(gco2e.high),
    grid_gco2e_per_kwh: turn.gridGco2ePerKwh,
  }
}

async function appendByShell(
  $: Engine,
  paths: LedgerPaths,
  line: string,
): Promise<boolean> {
  try {
    const ran = await $.process.run(
      ['/bin/sh', '-c', APPEND_SCRIPT, 'sh', paths.dir, LEDGER_FILE_NAME],
      { stdin: line, timeoutMs: APPEND_TIMEOUT_MS },
    )

    return ran.exitCode === 0
  } catch {
    // No shell here (Windows, a sandbox): the caller rewrites the file instead.
    return false
  }
}

// The fallback where no shell can append. A read that fails (a ledger over the
// read limit, a permission error) rejects before anything is written, so the
// file is never replaced by a shorter one.
async function appendByRewrite(
  $: Engine,
  paths: LedgerPaths,
  line: string,
): Promise<void> {
  const existing = (await $.fs.exists(paths.file))
    ? await $.fs.read(paths.file)
    : ''
  const separator = existing === '' || existing.endsWith('\n') ? '' : '\n'

  await $.fs.write(paths.file, `${existing}${separator}${line}`)
}

export async function appendRow($: Engine, row: LedgerRow): Promise<void> {
  const paths = await ledgerPaths($)
  const line = `${JSON.stringify(row)}\n`
  if (await appendByShell($, paths, line)) return
  await appendByRewrite($, paths, line)
}

/** The ledger's whole text, read in ranges; `undefined` when there is no file. */
export async function readLedgerText(
  $: Engine,
  file: string,
): Promise<string | undefined> {
  if (!(await $.fs.exists(file))) return undefined
  const { size } = await $.fs.stat(file)
  const offsets = Array.from(
    { length: Math.ceil(size / READ_CHUNK_BYTES) },
    (_, index) => index * READ_CHUNK_BYTES,
  )
  const chunks = await Promise.all(
    offsets.map(offset =>
      $.fs.read(file, { offset, length: READ_CHUNK_BYTES }),
    ),
  )

  return chunks.join('')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** One line as a row, or `undefined` when it is not a usable row. */
export const parseRow = (line: string): LedgerRow | undefined => {
  try {
    const value: unknown = JSON.parse(line)
    if (!isRecord(value)) return undefined
    const hasNumbers = NUMBER_FIELDS.every(
      field => typeof value[field] === 'number' && Number.isFinite(value[field]),
    )
    const hasTime =
      typeof value.ts === 'string' && Number.isFinite(Date.parse(value.ts))

    return hasNumbers && hasTime ? (value as LedgerRow) : undefined
  } catch {
    return undefined
  }
}

const turnKey = (row: LedgerRow): string | undefined =>
  typeof row.turn_id === 'string' && row.turn_id !== ''
    ? `${String(row.session_id)}|${row.turn_id}`
    : undefined

/**
 * The rows of a ledger's text. A line that is not a usable row is counted and
 * skipped; a turn written twice (same session and turn id) is counted once.
 */
export const parseLedger = (text: string): ParsedLedger => {
  const parsed = text
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(parseRow)
  const valid = parsed.filter((row): row is LedgerRow => row !== undefined)
  const firstIndexOf = new Map<string, number>()
  valid.forEach((row, index) => {
    const key = turnKey(row)
    if (key !== undefined && !firstIndexOf.has(key)) firstIndexOf.set(key, index)
  })
  const rows = valid.filter((row, index) => {
    const key = turnKey(row)

    return key === undefined || firstIndexOf.get(key) === index
  })

  return {
    rows,
    malformed: parsed.length - valid.length,
    duplicates: valid.length - rows.length,
  }
}
