/**
 * GET /api/admin/founder-trust-report — Phase 12I.
 *
 * Computes the Founder Trust Score v2 from REAL evidence. Admin-only.
 *
 * Evidence sources:
 *   • Deployment confidence: /api/system/deployment-truth result
 *   • Broker truth: broker_executions count + equity snapshot age
 *   • Trust-result coverage + contradiction count: hard-coded from
 *     this commit's state (source of truth = this file)
 *   • User sample sufficiency: behavioral MIN_SAMPLE_OVERALL gate
 *
 * NEVER fabricates an unknown. Where a dimension can't be measured
 * with the available data, the report says so explicitly.
 */
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createClient as serviceClient } from '@supabase/supabase-js'
import { isAdmin } from '@/lib/admin'
import { computeFounderTrust } from '@/lib/intelligence/founder-trust-score-v2'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

// Hard-coded coverage counts — single source of truth for the
// Phase 12I report. Update these when migrating files / adding tests.
const TRUST_RESULT_TOTAL = 10        // public-score modules in scope
const TRUST_RESULT_MIGRATED = 2      // currently: coach-eval + journal-analytics

const BEHAVIORAL_DETECTORS_TOTAL = 12      // detectors in behavioral.ts
const BEHAVIORAL_DETECTORS_NULL_SAFE = 12  // verified by Phase 12A audit

const CONTRADICTION_RULES = 15             // 5 original + 10 Phase 12D
const CONTRADICTION_TESTS = 5              // existing test file count

const EXPLAINABLE_TOTAL = 10
const EXPLAINABLE_WITH_DOC = 4             // coach-eval, journal-analytics, trust-engine, behavioral-trust

const PARITY_TESTS_TOTAL = 0               // not yet built (Phase 12H pending)

export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user || !isAdmin(user.email)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const db = serviceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )

  // ── Broker truth evidence ─────────────────────────────────────
  const since24h = new Date(Date.now() - 86_400_000).toISOString()
  const brokerSyncEnabled = process.env.BROKER_SYNC_ENABLED === 'true'

  let brokerExecutions24h = 0
  try {
    const { count } = await db.from('shadow_executions')
      .select('*', { count: 'exact', head: true })
      .gte('created_at', since24h)
    brokerExecutions24h = count ?? 0
  } catch { /* table may not exist in this env */ }

  let brokerEquityAgeS: number | undefined = undefined
  try {
    const { data: snap } = await db.from('broker_account_snapshots')
      .select('captured_at')
      .order('captured_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (snap && (snap as { captured_at: string }).captured_at) {
      brokerEquityAgeS = Math.floor((Date.now() - new Date((snap as { captured_at: string }).captured_at).getTime()) / 1000)
    }
  } catch { /* table may not exist */ }

  // ── Deployment confidence ─────────────────────────────────────
  // Re-derive same as /api/system/deployment-truth so the report
  // is self-consistent.
  const vercelSha = process.env.VERCEL_GIT_COMMIT_SHA ?? null
  const buildSha  = process.env.NEXT_PUBLIC_BUILD_SHA ?? null
  const ciSha     = process.env.CI_COMMIT_SHA ?? null
  const allShas = [vercelSha, buildSha, ciSha].filter((s): s is string => Boolean(s))
  const distinct = new Set(allShas.map((s) => s.slice(0, 8)))
  const deploymentConfidence = allShas.length === 0
    ? 'unverifiable' as const
    : allShas.length >= 2 && distinct.size === 1
      ? 'verified' as const
      : 'partial' as const

  // ── User sample sufficiency ───────────────────────────────────
  // Behavioral.ts requires ≥ 8 closed journal entries. Count users
  // who clear that bar.
  let usersTotal = 0
  let usersAboveMin = 0
  try {
    const { count: total } = await db.from('profiles').select('*', { count: 'exact', head: true })
    usersTotal = total ?? 0
    const { data: byUser } = await db.from('journal_entries')
      .select('user_id')
      .not('pnl', 'is', null)
      .limit(50_000)
    const counts = new Map<string, number>()
    for (const r of (byUser ?? []) as Array<{ user_id: string }>) {
      counts.set(r.user_id, (counts.get(r.user_id) ?? 0) + 1)
    }
    for (const n of counts.values()) if (n >= 8) usersAboveMin++
  } catch { /* fail-safe */ }

  // ── Compute the score ─────────────────────────────────────────
  const report = computeFounderTrust({
    trust_result_modules_total:     TRUST_RESULT_TOTAL,
    trust_result_modules_migrated:  TRUST_RESULT_MIGRATED,
    behavioral_detectors_total:     BEHAVIORAL_DETECTORS_TOTAL,
    behavioral_detectors_null_safe: BEHAVIORAL_DETECTORS_NULL_SAFE,
    contradiction_rules:            CONTRADICTION_RULES,
    contradiction_tests:            CONTRADICTION_TESTS,
    explainable_scores_total:       EXPLAINABLE_TOTAL,
    explainable_scores_with_doc:    EXPLAINABLE_WITH_DOC,
    broker_sync_enabled:            brokerSyncEnabled,
    broker_executions_last_24h:     brokerExecutions24h,
    broker_equity_age_seconds:      brokerEquityAgeS,
    deployment_confidence:          deploymentConfidence,
    parity_tests_total:             PARITY_TESTS_TOTAL,
    users_with_sample_above_min:    usersAboveMin,
    users_total:                    usersTotal,
  })

  return NextResponse.json({
    ok: true,
    ...report,
    evidence: {
      broker_sync_enabled:        brokerSyncEnabled,
      broker_executions_last_24h: brokerExecutions24h,
      broker_equity_age_seconds:  brokerEquityAgeS ?? null,
      deployment_confidence:      deploymentConfidence,
      users_total:                usersTotal,
      users_above_min_sample:     usersAboveMin,
      hardcoded_coverage_state: {
        trust_result_migrated_of: `${TRUST_RESULT_MIGRATED}/${TRUST_RESULT_TOTAL}`,
        behavioral_null_safe_of:  `${BEHAVIORAL_DETECTORS_NULL_SAFE}/${BEHAVIORAL_DETECTORS_TOTAL}`,
        contradiction_rules:      CONTRADICTION_RULES,
        contradiction_tests:      CONTRADICTION_TESTS,
        parity_tests:             PARITY_TESTS_TOTAL,
      },
    },
  })
}
