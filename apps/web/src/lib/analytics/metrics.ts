// =============================================================================
// AlgoSphere Quant — Institutional Performance Metrics
// Sharpe, Sortino, Max Drawdown, Calmar, Expectancy, Profit Factor
// =============================================================================

import type { PerformanceMetrics, DrawdownPoint } from '@/lib/types'
import { computeAccountDrawdown, drawdownCurve } from './drawdown'

const ANNUALISATION = Math.sqrt(252) // daily → annual
const RISK_FREE_RATE = 0             // assume 0 for trading context

export function computeMetrics(
  pnlSeries: number[],
  startingBalance = 0,
  opts: { equityAgeSeconds?: number | null; maxEquityAgeSeconds?: number } = {},
): PerformanceMetrics {
  if (pnlSeries.length === 0) return emptyMetrics()

  const wins = pnlSeries.filter(p => p > 0)
  const losses = pnlSeries.filter(p => p < 0)
  const totalPnl = pnlSeries.reduce((a, b) => a + b, 0)
  const winRate = pnlSeries.length ? wins.length / pnlSeries.length : 0
  const avgWin = wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : 0
  const avgLoss = losses.length ? losses.reduce((a, b) => a + b, 0) / losses.length : 0

  const sharpe = computeSharpe(pnlSeries)
  const sortino = computeSortino(pnlSeries)
  // Canonical drawdown engine — carries B2 (outlier guard) + B5 (staleness).
  const accountEquity = startingBalance > 0 ? startingBalance + totalPnl : null
  const dd = computeAccountDrawdown(pnlSeries, {
    accountEquity, equityAgeSeconds: opts.equityAgeSeconds, maxEquityAgeSeconds: opts.maxEquityAgeSeconds,
  })
  const maxDrawdownPct = dd.max_drawdown_pct
  const maxDrawdownUsd = dd.max_drawdown_usd
  const profitFactor = losses.length
    ? Math.abs(wins.reduce((a, b) => a + b, 0)) / Math.abs(losses.reduce((a, b) => a + b, 0))
    : wins.length > 0 ? Infinity : 0

  // Calmar = annualised return ÷ |max drawdown|. Use DOLLARS on both
  // sides so the ratio is dimensionless. The previous formula divided
  // an annualised $ return by a PERCENT value of DD, producing units of
  // $/% — a number with no statistical meaning. When max_drawdown_usd
  // is 0 (no losing run) the ratio is undefined; return 0 honestly.
  const annualisedDollarReturn = totalPnl / pnlSeries.length * 252
  const calmar = maxDrawdownUsd > 0
    ? annualisedDollarReturn / maxDrawdownUsd
    : 0

  const expectancy = winRate * avgWin + (1 - winRate) * avgLoss

  const consecutive = computeConsecutive(pnlSeries)

  return {
    sharpe_ratio: round(sharpe, 2),
    sortino_ratio: round(sortino, 2),
    max_drawdown_pct: round(maxDrawdownPct * 100, 2),
    max_drawdown_usd: round(maxDrawdownUsd, 2),
    calmar_ratio: round(calmar, 2),
    expectancy: round(expectancy, 2),
    profit_factor: round(profitFactor, 2),
    avg_win: round(avgWin, 2),
    avg_loss: round(avgLoss, 2),
    win_rate: round(winRate * 100, 1),
    total_trades: pnlSeries.length,
    total_pnl: round(totalPnl, 2),
    best_trade: round(Math.max(...pnlSeries), 2),
    worst_trade: round(Math.min(...pnlSeries), 2),
    consecutive_wins: consecutive.maxWins,
    consecutive_losses: consecutive.maxLosses,
    drawdown_status: dd.status,
  }
}

function computeSharpe(series: number[]): number {
  if (series.length < 2) return 0
  const mean = series.reduce((a, b) => a + b, 0) / series.length - RISK_FREE_RATE
  // BESSEL'S CORRECTION: sample variance divides by (n-1), not n. Previous
  // version divided by n which underestimated stddev → inflated Sharpe on
  // small samples (< 30 trades). Matches backtest.ts:197 + the other
  // analytics aggregators.
  const variance = series.reduce((a, b) => a + Math.pow(b - mean + RISK_FREE_RATE, 2), 0) / (series.length - 1)
  const std = Math.sqrt(variance)
  return std === 0 ? 0 : (mean / std) * ANNUALISATION
}

function computeSortino(series: number[]): number {
  if (series.length < 2) return 0
  const mean = series.reduce((a, b) => a + b, 0) / series.length - RISK_FREE_RATE
  const downside = series.filter(r => r < 0)
  if (downside.length === 0) return mean > 0 ? 99.99 : 0
  // BESSEL'S CORRECTION on the downside variance too. Refusing to compute
  // when only 1 negative return exists — denominator is undefined.
  if (downside.length < 2) return 0
  const downsideVariance = downside.reduce((a, b) => a + Math.pow(b, 2), 0) / (downside.length - 1)
  const downsideStd = Math.sqrt(downsideVariance)
  return downsideStd === 0 ? 0 : (mean / downsideStd) * ANNUALISATION
}

/**
 * Max drawdown against ACCOUNT EQUITY (not peak cumulative PnL).
 *
 * Fix (trust audit): the prior version used `ddUsd / peakCumulativePnL`, which
 *   (a) produced drawdowns > 100% (e.g. +$100 then −$150 → "150%"), and
 *   (b) reported 0% for any account that was net-negative from trade 1
 *       (peak seeded at 0, never exceeded → denominator skipped).
 * Equity is now `startingBalance + cumulative`, peak is seeded at the starting
 * balance, and the percentage is clamped to [0,1]. When the real starting
 * balance is unknown (0), the result is the high-water-mark drawdown of the
 * PnL curve, still bounded and never fabricated above 100%.
 */
// Drawdown delegates to the canonical engine (analytics/drawdown.ts) so every
// surface returns the SAME value. `startingBalance` maps to the engine's equity
// anchor: a positive seed means equity is known → accountEquity = seed + netPnl.
export function computeDrawdownCurve(
  series: { date: string; pnl: number }[], startingBalance = 0,
  opts: { equityAgeSeconds?: number | null; maxEquityAgeSeconds?: number } = {},
): DrawdownPoint[] {
  const pnls = series.map((s) => s.pnl)
  const accountEquity = startingBalance > 0
    ? startingBalance + pnls.reduce((s, p) => s + p, 0)
    : null
  const steps = drawdownCurve(pnls, {
    accountEquity, equityAgeSeconds: opts.equityAgeSeconds, maxEquityAgeSeconds: opts.maxEquityAgeSeconds,
  })
  return series.map(({ date }, i) => ({
    date,
    equity: steps[i]?.equity ?? 0,
    drawdown_pct: steps[i]?.drawdown_pct ?? 0,
  }))
}

function computeConsecutive(series: number[]): { maxWins: number; maxLosses: number } {
  let maxWins = 0
  let maxLosses = 0
  let curWins = 0
  let curLosses = 0

  for (const p of series) {
    if (p > 0) {
      curWins++
      curLosses = 0
    } else if (p < 0) {
      curLosses++
      curWins = 0
    } else {
      curWins = 0
      curLosses = 0
    }
    if (curWins > maxWins) maxWins = curWins
    if (curLosses > maxLosses) maxLosses = curLosses
  }
  return { maxWins, maxLosses }
}

function emptyMetrics(): PerformanceMetrics {
  return {
    sharpe_ratio: 0, sortino_ratio: 0,
    max_drawdown_pct: 0, max_drawdown_usd: 0,
    calmar_ratio: 0, expectancy: 0, profit_factor: 0,
    avg_win: 0, avg_loss: 0, win_rate: 0, total_trades: 0,
    total_pnl: 0, best_trade: 0, worst_trade: 0,
    consecutive_wins: 0, consecutive_losses: 0,
  }
}

function round(n: number, dp: number): number {
  const factor = Math.pow(10, dp)
  return Math.round(n * factor) / factor
}

// Interpret Sharpe for UI display
export function interpretSharpe(ratio: number): { label: string; color: string } {
  if (ratio >= 2.0) return { label: 'Excellent', color: 'text-emerald-600' }
  if (ratio >= 1.5) return { label: 'Very Good', color: 'text-green-600' }
  if (ratio >= 1.0) return { label: 'Good', color: 'text-blue-600' }
  if (ratio >= 0.5) return { label: 'Acceptable', color: 'text-yellow-600' }
  if (ratio >= 0)   return { label: 'Weak', color: 'text-orange-600' }
  return { label: 'Negative', color: 'text-red-600' }
}
