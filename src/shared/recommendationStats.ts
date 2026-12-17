import type { Rate } from './types'

export const MIN_RECOMMEND_SAMPLES = 10
export const CONFIDENCE_LEVEL = .90

export interface Moments { mean: number; variance: number }

/** Mean and variance of the Beta posterior for the pass probability. */
export function passPosterior({ n, pass }: Rate, priorPass = 1, priorFail = 1): Moments {
  const total = n + priorPass + priorFail
  const mean = (pass + priorPass) / total
  return { mean, variance: mean * ((n - pass + priorFail) / total) / (total + 1) }
}

/** Chebyshev gives at least 90% posterior mass inside this interval, also for a skewed product.
 * Clipping to the support is exact. These conservative endpoints are not equal-tail quantiles. */
export function probabilityRange({ mean, variance }: Moments): [number, number] {
  const width = Math.sqrt(variance / (1 - CONFIDENCE_LEVEL))
  return [Math.max(0, mean - width), Math.min(1, mean + width)]
}

export function formatRiskRange([low, high]: [number, number]) {
  return (low * 100).toFixed(1) + '%–' + (high * 100).toFixed(1) + '%'
}
