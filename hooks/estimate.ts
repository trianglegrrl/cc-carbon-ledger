// The estimation method. Every coefficient the mod uses is in this file.

/** The four token counts of one turn, in tokens (not millions). */
export type TokenCounts = {
  readonly output: number
  readonly cache_write: number
  readonly cache_read: number
  readonly fresh_input: number
}

/** A low, central and high estimate of one quantity. */
export type Range = {
  readonly low: number
  readonly central: number
  readonly high: number
}

export type Estimate = {
  readonly kwh: Range
  readonly gco2e: Range
}

/**
 * Electricity per million tokens, in kWh, by token type.
 *
 * No AI lab publishes per-token energy figures. These are built from published
 * figures for other models. The low row follows the CLEER report (Sustainable
 * AI Group, September 2026): its Claude Sonnet 4.5 figures with its facility
 * uplift, scaled to Opus. The cached-token figures (cache_write and
 * cache_read) are the largest uncertainty.
 */
export const KWH_PER_MILLION_TOKENS = {
  low: { output: 0.32, cache_write: 0.011, fresh_input: 0.011, cache_read: 0.0011 },
  central: { output: 1.5, cache_write: 0.3, fresh_input: 0.3, cache_read: 0.03 },
  high: { output: 5, cache_write: 0.75, fresh_input: 0.6, cache_read: 0.15 },
} as const

/**
 * Default grid intensity in gCO2e per kWh: the average for US hyperscale data
 * centres (Guidi et al., Nature Sustainability 2026), with methane and nitrous
 * oxide added. The `grid_gco2e_per_kwh` setting overrides it.
 */
export const DEFAULT_GRID_GCO2E_PER_KWH = 316

const TOKENS_PER_MILLION = 1_000_000

type Coefficients = (typeof KWH_PER_MILLION_TOKENS)[keyof typeof KWH_PER_MILLION_TOKENS]

const kwhWith = (tokens: TokenCounts, k: Coefficients): number =>
  (tokens.output * k.output +
    tokens.cache_write * k.cache_write +
    tokens.fresh_input * k.fresh_input +
    tokens.cache_read * k.cache_read) /
  TOKENS_PER_MILLION

export const estimateKwh = (tokens: TokenCounts): Range => ({
  low: kwhWith(tokens, KWH_PER_MILLION_TOKENS.low),
  central: kwhWith(tokens, KWH_PER_MILLION_TOKENS.central),
  high: kwhWith(tokens, KWH_PER_MILLION_TOKENS.high),
})

export const estimate = (
  tokens: TokenCounts,
  gridGco2ePerKwh: number = DEFAULT_GRID_GCO2E_PER_KWH,
): Estimate => {
  const kwh = estimateKwh(tokens)

  return {
    kwh,
    gco2e: {
      low: kwh.low * gridGco2ePerKwh,
      central: kwh.central * gridGco2ePerKwh,
      high: kwh.high * gridGco2ePerKwh,
    },
  }
}

/** The grid setting as a usable number: the default when unset or not positive. */
export const gridIntensityFrom = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_GRID_GCO2E_PER_KWH
