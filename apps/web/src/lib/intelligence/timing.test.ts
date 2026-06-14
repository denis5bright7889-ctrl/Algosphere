/**
 * node --experimental-strip-types --import ./scripts/register-ts.mjs --test \
 *   src/lib/intelligence/timing.test.ts
 *
 * Phase 11A — TrustResult migration of timing recommendations.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateTiming } from './timing.ts'

const snap = (symbol: string, regime: string) => ({ symbol, regime, scanned_at: '2026-06-13T12:00:00Z' })
const seg = (key: string, over: Record<string, unknown>) => ({
  key, trades: 0, closed: 0, wins: 0, losses: 0, win_rate: null, expectancy: null, reliable: false, ...over,
}) as never

test('favorable call with edge data → trust scored, confidence not Insufficient', () => {
  const r = generateTiming(
    [snap('EURUSD', 'trending')],
    [seg('EURUSD', { trades: 15, reliable: true, win_rate: 0.6, expectancy: 5 })],
  )
  const eur = r.recommendations.find((x) => x.symbol === 'EURUSD')!
  assert.equal(eur.verdict, 'favorable')
  assert.ok(eur.trust, 'recommendation carries trust')
  assert.equal(eur.trust.value, 60)              // win rate %
  assert.notEqual(eur.trust.confidence, 'Insufficient')
  assert.ok(eur.trust.explanation.includes('favorable'))   // verdict folded into explanation
})

test('no user edge data → trust value null, Very Low (never trusted blindly)', () => {
  const r = generateTiming([snap('NZDUSD', 'ranging')], [])
  const nz = r.recommendations.find((x) => x.symbol === 'NZDUSD')!
  assert.equal(nz.trust.value, null)
  assert.equal(nz.trust.confidence, 'Insufficient')
  assert.equal(nz.trust.trust_level, 'Very Low')
  assert.ok(nz.trust.explanation.length > 0)
})
