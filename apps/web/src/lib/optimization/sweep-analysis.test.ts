/**
 * node --experimental-strip-types --test src/lib/optimization/sweep-analysis.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeSweep, configHash, MIN_TRADES_FOR_RANKING,
  type SweepPoint,
} from './sweep-analysis.ts'

function pt(paramValue: number, metric: number, trades = 50): SweepPoint {
  return { paramValue, metric, trades, netPnl: metric * 100, winRate: 50 }
}

test('plateau: 12 step sweep, all PFs near 1.5 → high stability + plateau found', () => {
  const points: SweepPoint[] = []
  for (let i = 0; i < 12; i++) points.push(pt(2 + i * 18, 1.45 + (i % 3) * 0.04))
  const a = analyzeSweep(points, true)
  assert.equal(a.rankable_count, 12)
  assert.ok(a.stability >= 90, `expected stability ≥ 90, got ${a.stability}`)
  assert.ok(a.best_range != null, 'expected plateau')
  assert.ok((a.best_range as { width: number }).width >= 3)
  assert.ok(a.overfit_risk < 50)
  assert.equal(a.confidence, 'medium')   // 50 trades < 100 → medium
})

test('sharp peak: one PF=5, others ~PF=0.8 → low stability + high overfit + no plateau', () => {
  const points: SweepPoint[] = []
  for (let i = 0; i < 12; i++) {
    const m = i === 5 ? 5.0 : 0.8 + (i % 3) * 0.05
    points.push(pt(2 + i * 18, m))
  }
  const a = analyzeSweep(points, true)
  assert.ok(a.overfit_risk >= 50, `expected high overfit, got ${a.overfit_risk}`)
  assert.ok((a.peak_z_score ?? 0) > 2, `peak z should be > 2, got ${a.peak_z_score}`)
  assert.ok(a.warnings.some((w) => w.includes('overfit') || w.includes('OVERFIT')))
  assert.ok(a.best_range == null, 'no plateau expected')
})

test('zero trades: 0-trade runs ignored from stability', () => {
  const points: SweepPoint[] = [
    pt(2, NaN, 0),
    pt(20, 1.5, 50),
    pt(38, 1.4, 50),
    pt(56, 1.6, 50),
    pt(74, NaN, 0),
  ]
  const a = analyzeSweep(points, true)
  assert.equal(a.rankable_count, 3)
  assert.ok(a.warnings.some((w) => w.includes('ignored')))
})

test('insufficient sample: best with only 8 trades flagged "insufficient"', () => {
  const points: SweepPoint[] = [
    pt(2, 1.6, 8),
    pt(20, 0.9, 50),
    pt(38, 0.8, 50),
  ]
  const a = analyzeSweep(points, true)
  // pt(2) has 8 trades → BELOW MIN_TRADES_FOR_RANKING (10) → not even ranked.
  // The actual best should be pt(20) with 50 trades.
  assert.equal(a.best?.paramValue, 20)
  assert.equal(a.rankable_count, 2)
})

test('all runs zero trades → insufficient, no best', () => {
  const points: SweepPoint[] = Array.from({ length: 12 }, (_, i) => pt(i, NaN, 0))
  const a = analyzeSweep(points, true)
  assert.equal(a.best, null)
  assert.equal(a.confidence, 'insufficient')
  assert.ok(a.warnings.some((w) => w.includes('NOT reliable')))
})

test('best with > 100 trades → confidence high', () => {
  const points: SweepPoint[] = []
  for (let i = 0; i < 12; i++) points.push(pt(i, 1.5 + (i % 3) * 0.02, 150))
  const a = analyzeSweep(points, true)
  assert.equal(a.confidence, 'high')
})

test('higherIsBetter=false (lower DD wins)', () => {
  const points: SweepPoint[] = [
    pt(2, 0.30, 50),
    pt(20, 0.08, 50),
    pt(38, 0.12, 50),
    pt(56, 0.40, 50),
  ]
  const a = analyzeSweep(points, false)
  assert.equal(a.best?.paramValue, 20)
  assert.equal(a.worst?.paramValue, 56)
})

test('empty input', () => {
  const a = analyzeSweep([], true)
  assert.equal(a.best, null)
  assert.equal(a.confidence, 'insufficient')
})

test('configHash: same input → same hash; different input → different hash', () => {
  const a = configHash('ema_fast', 14)
  const b = configHash('ema_fast', 14)
  const c = configHash('ema_fast', 15)
  const d = configHash('ema_slow', 14)
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.notEqual(a, d)
  assert.match(a, /^[0-9a-f]{8}$/)
})

test('MIN_TRADES_FOR_RANKING is honoured: 9-trade run excluded from ranking', () => {
  const points: SweepPoint[] = [
    pt(2, 99, 9),    // would-be winner if ranked
    pt(20, 1.5, 50),
  ]
  const a = analyzeSweep(points, true)
  assert.equal(a.best?.paramValue, 20)
  assert.equal(a.rankable_count, 1)
  void MIN_TRADES_FOR_RANKING
})
