import type { EngineInterface, Register, TurnCompleteInput } from 'claude-code'

import { gridIntensityFrom, type Range } from './estimate'
import {
  appendRow,
  buildRow,
  hasTokens,
  ledgerPaths,
  type LedgerRow,
  parseLedger,
  readLedgerText,
  tokensOf,
} from './ledger'
import { formatCo2e, formatSummary } from './summary'

const COMMAND = 'carbon'
const SEEN_TURNS_MAX = 5000

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** What one loaded copy of the module remembers between hooks. */
type Memory = {
  // Turns already written: `turn.complete` heard twice for one turn writes
  // one row.
  readonly seenTurns: Set<string>
  hasReported: boolean
  readonly gridGco2ePerKwh: number
  // Estimated gCO2e of the open chat so far, shown in the status line.
  chatGco2e: Range
}

const NO_EMISSIONS: Range = { low: 0, central: 0, high: 0 }

const withRow = (total: Range, row: LedgerRow): Range => ({
  low: total.low + row.gco2e_low,
  central: total.central + row.gco2e_central,
  high: total.high + row.gco2e_high,
})

// The status line entry: the open chat's estimate, or nothing before any turn
// has been recorded.
const showChat = ($: EngineInterface, memory: Memory): void => {
  $.ui.status(
    memory.chatGco2e.central > 0
      ? `this chat: ${formatCo2e(memory.chatGco2e)}`
      : undefined,
  )
}

// A resumed or reloaded session picks its total back up from the ledger.
const restoreChat = async ($: EngineInterface, memory: Memory): Promise<void> => {
  const { file } = await ledgerPaths($)
  const text = await readLedgerText($, file)
  const sessionId = await $.session.id()
  const rows = text === undefined ? [] : parseLedger(text).rows
  memory.chatGco2e = rows
    .filter(row => row.session_id === sessionId)
    .reduce(withRow, NO_EMISSIONS)
  showChat($, memory)
}

// Recording must never break a session: every failure ends here, shown to the
// person once and kept in the debug log each time.
const report = ($: EngineInterface, error: unknown, memory: Memory): void => {
  try {
    const text = `carbon-ledger: turn not recorded (${messageOf(error)})`
    $.ui.log(text, { to: 'debug' })
    if (memory.hasReported) return
    memory.hasReported = true
    $.ui.toast(text)
  } catch {
    // Nothing left to tell anyone with.
  }
}

const record = async (
  $: EngineInterface,
  e: TurnCompleteInput,
  memory: Memory,
): Promise<void> => {
  if (e.usage === undefined || !hasTokens(tokensOf(e.usage))) return
  const sessionId = await $.session.id()
  const key = `${sessionId}|${e.turnId}`
  if (memory.seenTurns.has(key)) return
  if (memory.seenTurns.size >= SEEN_TURNS_MAX) memory.seenTurns.clear()
  memory.seenTurns.add(key)
  const row = buildRow({
    nowMs: await $.clock.now(),
    sessionId,
    turnId: e.turnId,
    agentId: e.agentId,
    cwd: await $.session.cwd(),
    usage: e.usage,
    gridGco2ePerKwh: memory.gridGco2ePerKwh,
  })
  try {
    await appendRow($, row)
  } catch (error) {
    memory.seenTurns.delete(key)
    throw error
  }
  memory.chatGco2e = withRow(memory.chatGco2e, row)
  showChat($, memory)
}

export const register: Register = (on, options) => {
  const memory: Memory = {
    seenTurns: new Set<string>(),
    hasReported: false,
    gridGco2ePerKwh: gridIntensityFrom(options.grid_gco2e_per_kwh),
    chatGco2e: NO_EMISSIONS,
  }

  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: COMMAND,
        description:
          'Estimated electricity and CO2e of your Claude Code use, from the local ledger',
      })
    } catch (error) {
      report($, error, memory)
    }
    try {
      await restoreChat($, memory)
    } catch (error) {
      report($, error, memory)
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    try {
      await record($, e, memory)
    } catch (error) {
      report($, error, memory)
    }

    return result
  })

  on('command.run', { command: COMMAND }, async $ => {
    try {
      const { file } = await ledgerPaths($)
      const text = await readLedgerText($, file)

      return {
        text: formatSummary({
          ledger: text === undefined ? undefined : parseLedger(text),
          file,
          nowMs: await $.clock.now(),
          gridGco2ePerKwh: memory.gridGco2ePerKwh,
        }),
      }
    } catch (error) {
      return {
        text: `carbon-ledger: could not read the ledger (${messageOf(error)})`,
      }
    }
  })
}
