/**
 * Optimization sweep analysis — pure deterministic functions.
 *
 * Audit findings (from OPTIMIZATION_AUDIT_REPORT.md, this commit):
 *
 *   BUG E  — Bessel's correction missing in stability variance.
 *            Fixed: variance divides by (n-1).
 *   BUG F  — 0-trade runs depressed stability artificially.
 *            Fixed: filter requires trades ≥ MIN_TRADES_FOR_RANKING.
 *   BUG G  — No overfit_risk or plateau detection.
 *            Fixed: peak z-score (sharp-peak detector) +
 *            best-range plateau detection (consecutive points
 *            within tolerance of best).
 *   BUG H  — No sample-size filter on best/worst.
 *            Fixed: rankableCount + warning when best has < MIN trades.
 *
 * Everything in this file is PURE — same inputs → same outputs.
 * Easy to unit-test, easy to reuse in API routes.
 */

export const MIN_TRADES_FOR_RANKING  = 10
export const MIN_TRADES_FOR_CONFIDENCE = 30
export const SHARP_PEAK_Z_THRESHOLD  = 2.0  // best is > 2σ above mean → sharp peak
export const PLATEAU_TOLERANCE       = 0.10 // within 10% of best metric = same plateau
export const MIN_PLATEAU_WIDTH       = 3    // need 3 consecutive points to call it a plateau

export interface SweepPoint {
  paramValue: number
  metric:     number    // NaN when run failed
  trades:     number
  netPnl:     number
  winRate:    number
}

export interface SweepAnalysis {
  best:           SweepPoint | null
  worst:          SweepPoint | null
  /** Stability score 0–100; higher = flatter plateau (more robust edge). */
  stability:      number
  /** 0–100; higher = more likely overfit (sharp peak vs. neighbours). */
  overfit_risk:   number
  /** Best contiguous range of param values where metric stays within
   *  PLATEAU_TOLERANCE of best. null when no plateau ≥ MIN_PLATEAU_WIDTH. */
  best_range:     { from: number; to: number; width: number } | null
  /** Honest "this many runs cleared the sample threshold" counter. */
  rankable_count: number
  /** Z-score of the best metric vs. the rest of the sweep. */
  peak_z_score:   number | null
  /** Sample-size confidence on the WINNING param. */
  confidence:     'high' | 'medium' | 'low' | 'insufficient'
  /** Human-readable warnings stacked from rule violations. */
  warnings:       string[]
}

/** Sample stddev (n-1 divisor, Bessel-corrected). Returns 0 when n < 2. */
function stddev(xs: number[]): number {
  if (xs.length < 2) return 0
  const m = xs.reduce((a, b) => a + b, 0) / xs.length
  const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)
  return Math.sqrt(v)
}

/**
 * Detect a plateau: the longest contiguous run where every point's
 * metric is within `tolerance × |best|` of the best point's metric.
 *
 * `points` is iterated in PARAM ORDER (caller responsibility — sort
 * by paramValue ascending before calling).
 */
function findPlateau(
  points: SweepPoint[],
  bestVal: number,
  higherIsBetter: boolean,
  tolerance = PLATEAU_TOLERANCE,
): { from: number; to: number; width: number } | null {
  const absBest = Math.max(1e-9, Math.abs(bestVal))
  const isInside = (m: number) => {
    if (higherIsBetter) return m >= bestVal - tolerance * absBest
    return m <= bestVal + tolerance * absBest
  }
  let bestStart = -1
  let bestWidth = 0
  let curStart = -1
  let curWidth = 0
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!
    if (Number.isFinite(p.metric) && isInside(p.metric)) {
      if (curStart === -1) curStart = i
      curWidth++
      if (curWidth > bestWidth) { bestWidth = curWidth; bestStart = curStart }
    } else {
      curStart = -1
      curWidth = 0
    }
  }
  if (bestWidth < MIN_PLATEAU_WIDTH) return null
  return {
    from:  points[bestStart]!.paramValue,
    to:    points[bestStart + bestWidth - 1]!.paramValue,
    width: bestWidth,
  }
}

/** Analyze a sweep. Pure — no side effects. */
export function analyzeSweep(
  rawPoints: SweepPoint[],
  higherIsBetter: boolean,
): SweepAnalysis {
  const warnings: string[] = []

  // Defensive: handle empty input.
  if (rawPoints.length === 0) {
    return {
      best: null, worst: null,
      stability: 0, overfit_risk: 0,
      best_range: null, rankable_count: 0,
      peak_z_score: null,
      confidence: 'insufficient',
      warnings: ['Empty sweep — no points to analyze.'],
    }
  }

  // 1. Filter to RANKABLE points. A run must have a finite metric AND
  //    ≥ MIN_TRADES_FOR_RANKING trades to influence best/worst/stability.
  const valid = rawPoints.filter(
    p => Number.isFinite(p.metric) && p.trades >= MIN_TRADES_FOR_RANKING,
  )
  const rankableCount = valid.length

  if (rankableCount === 0) {
    warnings.push(`No runs cleared the ${MIN_TRADES_FOR_RANKING}-trade ranking floor. Optimization results are NOT reliable.`)
    return {
      best: null, worst: null,
      stability: 0, overfit_risk: 0,
      best_range: null, rankable_count: 0,
      peak_z_score: null,
      confidence: 'insufficient',
      warnings,
    }
  }

  // 2. Best + worst by metric (higher or lower wins).
  const sorted = [...valid].sort(
    (a, b) => higherIsBetter ? b.metric - a.metric : a.metric - b.metric,
  )
  const best  = sorted[0]!
  const worst = sorted[sorted.length - 1]!

  // 3. Stability — inverted CV of valid runs. Bessel-corrected.
  const metrics = valid.map(p => p.metric)
  const mean    = metrics.reduce((s, x) => s + x, 0) / metrics.length
  const sd      = stddev(metrics)
  const cv      = Math.abs(mean) < 1e-9 ? Infinity : sd / Math.abs(mean)
  // Map CV ∈ [0, 1.5] → stability ∈ [100, 0]; CV > 1.5 → 0
  const stability = Math.max(0, Math.min(100, Math.round(100 - (cv / 1.5) * 100)))

  // 4. Sharp-peak / overfit detection.
  //    Compute z-score of best vs. the OTHER valid points (excluding
  //    best). Z > SHARP_PEAK_Z_THRESHOLD ⇒ best is an outlier ⇒ likely
  //    overfit on this data.
  let peakZ: number | null = null
  let overfit_risk = 0
  if (valid.length >= 4) {
    const others   = valid.filter(p => p !== best).map(p => p.metric)
    const otherMu  = others.reduce((s, x) => s + x, 0) / others.length
    const otherSd  = stddev(others)
    if (otherSd > 0) {
      peakZ = Math.abs((best.metric - otherMu) / otherSd)
      // Map z ∈ [0, 4] → overfit ∈ [0, 100]
      overfit_risk = Math.max(0, Math.min(100, Math.round((peakZ / 4) * 100)))
      if (peakZ > SHARP_PEAK_Z_THRESHOLD) {
        warnings.push(`Best param value is ${peakZ.toFixed(1)}σ above the rest of the sweep — likely overfit to this data. Run on a different period or symbol to verify.`)
      }
    }
  }

  // 5. Plateau detection.
  const inParamOrder = [...valid].sort((a, b) => a.paramValue - b.paramValue)
  const best_range   = findPlateau(inParamOrder, best.metric, higherIsBetter)
  if (best_range == null) {
    warnings.push(`No contiguous plateau ≥ ${MIN_PLATEAU_WIDTH} points within ${PLATEAU_TOLERANCE * 100}% of best — edge depends on a single param value.`)
  }

  // 6. Sample-size confidence on the WINNING param.
  let confidence: SweepAnalysis['confidence']
  if (best.trades < MIN_TRADES_FOR_RANKING)        confidence = 'insufficient'
  else if (best.trades < MIN_TRADES_FOR_CONFIDENCE) confidence = 'low'
  else if (best.trades < 100)                       confidence = 'medium'
  else                                              confidence = 'high'

  if (confidence === 'low') {
    warnings.push(`Best param only saw ${best.trades} trades — below the ${MIN_TRADES_FOR_CONFIDENCE}-trade institutional floor.`)
  }

  // 7. Composite warning if all roads point to overfit.
  if (overfit_risk >= 50 && best_range == null) {
    warnings.unshift('OVERFIT RISK HIGH: sharp peak with no surrounding plateau. Do NOT deploy this param value.')
  }

  // 8. Drop count of how many sweep points were rejected for trade-count.
  const rejectedForTrades = rawPoints.length - valid.length
  if (rejectedForTrades > 0) {
    warnings.push(`${rejectedForTrades} of ${rawPoints.length} sweep runs ignored — fewer than ${MIN_TRADES_FOR_RANKING} trades each.`)
  }

  return {
    best, worst,
    stability, overfit_risk,
    best_range, rankable_count: rankableCount,
    peak_z_score: peakZ,
    confidence, warnings,
  }
}

/**
 * Compute a stable config hash from the parameter override applied
 * to a sweep step. Used for audit logging — proves each run had a
 * unique configuration.
 *
 * FNV-1a 32-bit; dependency-free, deterministic, fast.
 */
export function configHash(
  paramKey: string, value: number, contextKey: string = '',
): string {
  const input = `${paramKey}=${value}|${contextKey}`
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ('0000000' + (h >>> 0).toString(16)).slice(-8)
}
