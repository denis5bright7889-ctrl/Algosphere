/**
 * Founder Trust Score v2 — Phase 12I.
 *
 * Computes a single 0-100 platform trust score from REAL evidence only.
 * Unknown dimensions are reported as null (NOT defaulted to a value),
 * and the final score's confidence DEGRADES with each unknown.
 *
 * Founder doctrine baked in:
 *   • No fabricated confidence.
 *   • No missing-data-positive scoring.
 *   • Unknown stays unknown.
 *
 * Eight evidence dimensions, each scored 0-100 from its underlying
 * inputs OR null when the input is genuinely unknown:
 *
 *   1. TrustResult Coverage     — % of public score modules routed
 *                                 through buildTrust()
 *   2. Behavioral Integrity     — % of detectors that null-on-no-evidence
 *   3. Contradiction Coverage   — # of contradiction rules + test count
 *   4. Explainability           — # of scores carrying an explanation field
 *   5. Broker Truth             — broker_sync_enabled + recent fills + age
 *   6. Deployment Integrity     — Phase 12G result (verified|partial|unverifiable)
 *   7. Cross-Service Consistency — Python/TS parity test count
 *   8. Data Sufficiency         — % of users above behavioral MIN_SAMPLE
 *
 * Pure deterministic function. Same inputs → same outputs.
 */

export type DimensionValue = number | null

export interface FounderTrustInput {
  // 1. TrustResult coverage
  trust_result_modules_total?:   number    // total public-score modules in scope
  trust_result_modules_migrated?: number   // count routed through buildTrust()

  // 2. Behavioral integrity
  behavioral_detectors_total?:        number
  behavioral_detectors_null_safe?:    number   // detectors that return null on empty input

  // 3. Contradiction coverage
  contradiction_rules?: number
  contradiction_tests?: number

  // 4. Explainability
  explainable_scores_total?:    number
  explainable_scores_with_doc?: number

  // 5. Broker truth
  broker_sync_enabled?:           boolean
  broker_executions_last_24h?:    number
  broker_equity_age_seconds?:     number    // null = unknown

  // 6. Deployment integrity
  deployment_confidence?: 'verified' | 'partial' | 'unverifiable' | null

  // 7. Cross-service consistency
  parity_tests_total?: number    // (TS, Python) cross-checks

  // 8. Data sufficiency
  users_with_sample_above_min?: number
  users_total?:                 number
}

export interface FounderTrustReport {
  dimensions: {
    trust_result_coverage:        DimensionValue
    behavioral_integrity:         DimensionValue
    contradiction_coverage:       DimensionValue
    explainability:               DimensionValue
    broker_truth:                 DimensionValue
    deployment_integrity:         DimensionValue
    cross_service_consistency:    DimensionValue
    data_sufficiency:             DimensionValue
  }
  founder_trust_score: number | null
  confidence:          'verified' | 'partial' | 'unverifiable'
  unknown_dimensions:  string[]
  blocking_risks:      string[]
  generated_at:        string
}

// Each dimension carries an equal weight. Unknowns reduce the
// effective denominator → confidence decays gracefully.
const DIM_WEIGHT = 100 / 8

function pct(num: number | undefined, denom: number | undefined): DimensionValue {
  if (typeof num !== 'number' || typeof denom !== 'number') return null
  if (denom <= 0) return null
  return Math.max(0, Math.min(100, Math.round((num / denom) * 100)))
}

function brokerTruthScore(input: FounderTrustInput): DimensionValue {
  // 4 sub-signals; each contributes 25 points when satisfied.
  let evidenceCount = 0
  let positive = 0
  if (typeof input.broker_sync_enabled === 'boolean') {
    evidenceCount++
    if (input.broker_sync_enabled) positive += 25
  }
  if (typeof input.broker_executions_last_24h === 'number') {
    evidenceCount++
    if (input.broker_executions_last_24h > 0) positive += 25
  }
  if (typeof input.broker_equity_age_seconds === 'number') {
    evidenceCount++
    if (input.broker_equity_age_seconds < 1800) positive += 25
  }
  // Combined "sync + recent activity" bonus (the system is alive)
  if (input.broker_sync_enabled === true
      && typeof input.broker_executions_last_24h === 'number'
      && input.broker_executions_last_24h > 0) {
    evidenceCount++
    positive += 25
  }
  if (evidenceCount === 0) return null
  return Math.round(positive)
}

function deploymentScore(c: FounderTrustInput['deployment_confidence']): DimensionValue {
  if (c == null) return null
  if (c === 'verified')     return 100
  if (c === 'partial')      return 50
  if (c === 'unverifiable') return 0
  return null
}

function contradictionScore(rules?: number, tests?: number): DimensionValue {
  // Floor 5 rules + 5 tests = 100; below that scale linearly.
  if (typeof rules !== 'number') return null
  const ruleScore = Math.min(50, (rules / 15) * 50)
  if (typeof tests !== 'number') return Math.round(ruleScore)
  const testScore = Math.min(50, (tests / 15) * 50)
  return Math.round(ruleScore + testScore)
}

export function computeFounderTrust(input: FounderTrustInput): FounderTrustReport {
  const dims = {
    trust_result_coverage:     pct(input.trust_result_modules_migrated, input.trust_result_modules_total),
    behavioral_integrity:      pct(input.behavioral_detectors_null_safe, input.behavioral_detectors_total),
    contradiction_coverage:    contradictionScore(input.contradiction_rules, input.contradiction_tests),
    explainability:            pct(input.explainable_scores_with_doc, input.explainable_scores_total),
    broker_truth:              brokerTruthScore(input),
    deployment_integrity:      deploymentScore(input.deployment_confidence ?? null),
    cross_service_consistency: typeof input.parity_tests_total === 'number'
                                  ? Math.min(100, input.parity_tests_total * 10)
                                  : null,
    data_sufficiency:          pct(input.users_with_sample_above_min, input.users_total),
  }

  const known = Object.entries(dims).filter(([, v]) => typeof v === 'number') as Array<[string, number]>
  const unknown_dimensions = Object.entries(dims)
    .filter(([, v]) => v == null)
    .map(([k]) => k)

  let trustScore: number | null = null
  let confidence: FounderTrustReport['confidence']

  if (known.length === 0) {
    confidence = 'unverifiable'
  } else {
    // Score = average of KNOWN dimensions. Founder doctrine: refuse
    // to score the unknown.
    const sum = known.reduce((a, [, v]) => a + v, 0)
    trustScore = Math.round(sum / known.length)
    confidence = unknown_dimensions.length === 0
      ? 'verified'
      : unknown_dimensions.length <= 2
        ? 'partial'
        : 'unverifiable'
  }

  const blocking_risks: string[] = []
  if (dims.deployment_integrity === 0)
    blocking_risks.push('Deployment integrity UNVERIFIABLE — cannot prove what code is running.')
  if (typeof dims.broker_truth === 'number' && dims.broker_truth < 50)
    blocking_risks.push('Broker truth weak — analytics may be detached from real broker state.')
  if (typeof dims.trust_result_coverage === 'number' && dims.trust_result_coverage < 50)
    blocking_risks.push(`TrustResult coverage ${dims.trust_result_coverage}% — many scores still emit raw without confidence/evidence.`)
  if (typeof dims.behavioral_integrity === 'number' && dims.behavioral_integrity < 80)
    blocking_risks.push(`Behavioral integrity ${dims.behavioral_integrity}% — some detectors may score positively on missing data.`)
  if (typeof dims.contradiction_coverage === 'number' && dims.contradiction_coverage < 50)
    blocking_risks.push('Contradiction coverage thin — impossible states can render undetected.')

  // Even with high known-score, mark unverifiable when too many unknowns
  if (unknown_dimensions.length >= 5) confidence = 'unverifiable'

  void DIM_WEIGHT

  return {
    dimensions: dims,
    founder_trust_score: trustScore,
    confidence,
    unknown_dimensions,
    blocking_risks,
    generated_at: new Date().toISOString(),
  }
}
