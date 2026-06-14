/**
 * node --experimental-strip-types --import ./scripts/register-ts.mjs --test \
 *   src/lib/intelligence/journal-analytics.test.ts
 *
 * Phase 10 — TrustResult migration of edge cohorts (now node-testable via the
 * resolve hook; previously blocked by the edge-confidence value import).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { conditionEdges } from './journal-analytics.ts'

function trades(pair: string, wins: number, losses: number) {
  const out: { pair: string; pnl: number }[] = []
  for (let i = 0; i < wins; i++) out.push({ pair, pnl: 10 })
  for (let i = 0; i < losses; i++) out.push({ pair, pnl: -5 })
  return out
}

test('every surfaced cohort carries a TrustResult', () => {
  // 12 EURUSD closed → above EDGE_MIN_TRADES (10); positive expectancy.
  const report = conditionEdges(trades('EURUSD', 8, 4) as never)
  const all = [...report.best, ...report.worst, ...report.insufficient]
  assert.ok(all.length > 0, 'should surface at least one cohort')
  for (const c of all) {
    assert.ok(c.trust, `${c.label} has a trust contract`)
    assert.ok(typeof c.trust.explanation === 'string' && c.trust.explanation.length > 0)
    assert.ok(['Insufficient', 'Low', 'Medium', 'High'].includes(c.trust.confidence))
  }
})

test('evidenced cohort → trust value = win rate %, confidence not Insufficient', () => {
  const report = conditionEdges(trades('EURUSD', 8, 4) as never)
  const eur = [...report.best, ...report.worst].find((c) => c.key === 'EURUSD')
  assert.ok(eur, 'EURUSD should be evidenced (12 trades)')
  assert.equal(eur!.trust.value, Math.round(eur!.win_rate * 100))
  assert.notEqual(eur!.trust.confidence, 'Insufficient')
})

test('below-floor cohort → trust value null (Insufficient), never a trusted edge', () => {
  // 6 GBPUSD (≥ surface min 3, < edge min 10) alongside enough total trades.
  const report = conditionEdges([...trades('EURUSD', 6, 4), ...trades('GBPUSD', 4, 2)] as never)
  const gbp = report.insufficient.find((c) => c.key === 'GBPUSD')
  assert.ok(gbp, 'GBPUSD should be surfaced as insufficient')
  assert.equal(gbp!.trust.confidence, 'Insufficient')
  assert.equal(gbp!.trust.value, null)
})
