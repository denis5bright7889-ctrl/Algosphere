/**
 * node --experimental-strip-types --test src/lib/intelligence/deployment-audit.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { auditDeployment, aggregateDeploymentIntegrity, FEATURE_PROBE_REGISTRY } from './deployment-audit.ts'

const SHA_A = 'a511a06a25ef1288e5a4baf2de2793556979ef9b'
const SHA_B = '277d340bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

test('equal SHAs + git-connected + no failing probes → VERIFIED, 100', () => {
  const r = auditDeployment({ service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true })
  assert.equal(r.verdict, 'VERIFIED')
  assert.equal(r.integrity_score, 100)
})

test('different SHAs → DRIFT, integrity 0 (merged but not deployed)', () => {
  const r = auditDeployment({ service: 'web', expected_sha: SHA_A, deployed_sha: SHA_B, git_connected: true })
  assert.equal(r.verdict, 'DRIFT')
  assert.equal(r.integrity_score, 0)
  assert.ok(r.risks.some((x) => x.includes('DRIFT')))
})

test('EVIDENCE RULE: not git-connected → UNVERIFIED, integrity 0', () => {
  const r = auditDeployment({ service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: false })
  assert.equal(r.verdict, 'UNVERIFIED')
  assert.equal(r.integrity_score, 0)
})

test('EVIDENCE RULE: missing deployed SHA → UNVERIFIED, integrity 0', () => {
  const r = auditDeployment({ service: 'engine', expected_sha: SHA_A, deployed_sha: null, git_connected: true })
  assert.equal(r.verdict, 'UNVERIFIED')
  assert.equal(r.integrity_score, 0)
})

test('SHAs match but a known feature is ABSENT from deployment → DRIFT, 0', () => {
  const r = auditDeployment({
    service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true,
    features: [{ name: 'deployment-truth', present_in_repo: true, present_in_deployment: false }],
  })
  assert.equal(r.verdict, 'DRIFT')
  assert.equal(r.integrity_score, 0)
  assert.deepEqual(r.merged_not_deployed, ['deployment-truth'])
})

test('un-probable feature → UNVERIFIED, 0', () => {
  const r = auditDeployment({
    service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true,
    features: [{ name: 'x', present_in_repo: true, present_in_deployment: null }],
  })
  assert.equal(r.verdict, 'UNVERIFIED')
  assert.equal(r.integrity_score, 0)
})

test('aggregate: one unverified service drops the whole platform to 0', () => {
  const verified = auditDeployment({ service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true })
  const unknown = auditDeployment({ service: 'engine', expected_sha: SHA_A, deployed_sha: null, git_connected: true })
  const agg = aggregateDeploymentIntegrity([verified, unknown])
  assert.equal(agg.integrity_score, 0)
  assert.equal(agg.verified, 1)
  assert.equal(agg.total, 2)
})

test('aggregate: all verified → 100', () => {
  const a = auditDeployment({ service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true })
  const b = auditDeployment({ service: 'engine', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true })
  assert.equal(aggregateDeploymentIntegrity([a, b]).integrity_score, 100)
})

test('empty set is NOT trusted (0, not vacuous 100)', () => {
  assert.equal(aggregateDeploymentIntegrity([]).integrity_score, 0)
})

// ── Hardening (task #2) ──────────────────────────────────────────────────

test('branch mismatch → DRIFT, 0 even when SHAs match', () => {
  const r = auditDeployment({
    service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true,
    deployed_branch: 'hotfix', expected_branch: 'main',
  })
  assert.equal(r.branch_mismatch, true)
  assert.equal(r.verdict, 'DRIFT')
  assert.equal(r.integrity_score, 0)
})

test('missing required env → UNVERIFIED, 0', () => {
  const r = auditDeployment({
    service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true,
    required_env: ['SIGNAL_ENGINE_URL', 'NANSEN_API_KEY'], present_env: ['SIGNAL_ENGINE_URL'],
  })
  assert.deepEqual(r.missing_env, ['NANSEN_API_KEY'])
  assert.equal(r.verdict, 'UNVERIFIED')
  assert.equal(r.integrity_score, 0)
})

test('rollback detected → DRIFT, 0 (running an older deployed SHA)', () => {
  const r = auditDeployment({
    service: 'web', expected_sha: SHA_B, deployed_sha: SHA_B, git_connected: true,
    deploy_history: [SHA_A, SHA_B], // newest is A, but we are running B
  })
  assert.equal(r.rollback_detected, true)
  assert.equal(r.integrity_score, 0)
})

test('stale deploy is flagged but does NOT fail a matched SHA', () => {
  const old = new Date(Date.now() - 100 * 3.6e6).toISOString() // 100h ago
  const r = auditDeployment({
    service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true,
    deployed_at: old, max_age_hours: 48,
  })
  assert.equal(r.stale, true)
  assert.equal(r.verdict, 'VERIFIED')      // nothing newer to ship → still verified
  assert.equal(r.integrity_score, 100)
  assert.ok(r.risks.some((x) => x.includes('stale')))
})

test('fresh deploy within max age is not stale', () => {
  const r = auditDeployment({
    service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true,
    deployed_at: new Date().toISOString(), max_age_hours: 48,
  })
  assert.equal(r.stale, false)
  assert.ok((r.age_hours as number) < 1)
})

test('age_hours is null (UNVERIFIED freshness) when deployed_at absent', () => {
  const r = auditDeployment({ service: 'web', expected_sha: SHA_A, deployed_sha: SHA_A, git_connected: true })
  assert.equal(r.age_hours, null)
  assert.equal(r.stale, false)
})

test('feature probe registry is non-empty and well-formed', () => {
  assert.ok(FEATURE_PROBE_REGISTRY.length > 0)
  for (const p of FEATURE_PROBE_REGISTRY) {
    assert.ok(p.name && p.target)
    assert.ok(['http_200', 'env_present'].includes(p.probe_kind))
  }
})
