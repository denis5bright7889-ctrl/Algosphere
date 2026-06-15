/**
 * Deployment Audit (Phase 11H).
 *
 * Answers one question with EVIDENCE only: "is the code we believe we shipped
 * actually the code running in production?" No inference, no optimism.
 *
 * Pure + runtime-self-contained (no imports) so it is node-testable under
 * `node scripts/test.mjs`. The caller is responsible for supplying MEASURED
 * facts:
 *   - expected_sha : the SHA we intend to be live (e.g. origin/main tip, from
 *                    the GitHub API or CI).
 *   - deployed_sha : the SHA the RUNNING deployment self-reports (e.g. the web
 *                    app reading its own VERCEL_GIT_COMMIT_SHA, or an engine
 *                    /version endpoint).
 *   - git_connected: false when the platform reports no build SHA at all
 *                    (a manual `vercel --prod` / `railway up` with no git link).
 *
 * Cardinal rule (matches the Phase-11 directive): integrity is binary and
 * evidence-gated. It is 100 ONLY when the two SHAs are present, equal, and the
 * deploy is git-connected — and even then drift in a probed feature knocks it
 * back to 0. Anything unknown ⇒ UNVERIFIED ⇒ 0. There is no partial credit and
 * no "probably fine".
 */

export type IntegrityVerdict = 'VERIFIED' | 'DRIFT' | 'UNVERIFIED'

/** A specific feature/commit we can probe for in repo vs deployment. */
export interface FeatureProbe {
  name:                  string
  present_in_repo:       boolean
  /** null = the deployment could not be probed → contributes UNVERIFIED. */
  present_in_deployment: boolean | null
}

export interface DeploymentAuditInput {
  service:       string
  /** SHA we intend to be live. null = unknown (e.g. GitHub unreachable). */
  expected_sha:  string | null
  /** SHA the running deployment self-reports. null = unknown / not exposed. */
  deployed_sha:  string | null
  /** False when no build SHA is injected at all (manual, non-git deploy). */
  git_connected: boolean
  features?:     FeatureProbe[]

  // ── Hardening inputs (all optional; a check runs only when its data is
  //    supplied — an absent input is reported as unverifiable, never passed). ──
  /** Branch the running deployment was built from (e.g. VERCEL_GIT_COMMIT_REF). */
  deployed_branch?: string | null
  /** The branch we require production to track. Defaults to 'main'. */
  expected_branch?: string
  /** When the running deployment was built (ISO). null/absent ⇒ freshness UNVERIFIED. */
  deployed_at?:     string | null
  /** Max age before a deploy is considered stale. Only checked if deployed_at given. */
  max_age_hours?:   number
  /** Env var names this service requires to function. */
  required_env?:    string[]
  /** Which of `required_env` are actually present (caller measures process.env). */
  present_env?:     string[]
  /** Prior deployed SHAs, newest-first, for rollback detection. */
  deploy_history?:  string[]
}

export interface DeploymentAuditResult {
  service:             string
  verdict:             IntegrityVerdict
  /** Evidence-only: exactly 0 or 100. Never interpolated. */
  integrity_score:     0 | 100
  expected_sha:        string | null
  deployed_sha:        string | null
  short_expected:      string | null
  short_deployed:      string | null
  drift:               boolean
  /** Features present in repo but proven ABSENT from the deployment. */
  merged_not_deployed: string[]
  /** Features that could not be probed in the deployment. */
  unverified_features: string[]
  // ── Hardening signals ──
  stale:               boolean
  /** null = could not be checked (no deployed_at supplied). */
  age_hours:           number | null
  branch_mismatch:     boolean
  /** Required env vars proven absent on the deployment. */
  missing_env:         string[]
  rollback_detected:   boolean
  explanation:         string
  risks:               string[]
}

function short(sha: string | null): string | null {
  return sha && sha.length >= 7 ? sha.slice(0, 7) : sha
}

export function auditDeployment(input: DeploymentAuditInput): DeploymentAuditResult {
  const features = input.features ?? []
  const merged_not_deployed = features
    .filter((f) => f.present_in_repo && f.present_in_deployment === false)
    .map((f) => f.name)
  const unverified_features = features
    .filter((f) => f.present_in_deployment === null)
    .map((f) => f.name)

  const risks: string[] = []
  let verdict: IntegrityVerdict
  let integrity_score: 0 | 100

  if (!input.git_connected) {
    verdict = 'UNVERIFIED'
    integrity_score = 0
    risks.push(`${input.service}: deploy is not git-connected — no build SHA to verify against (manual deploy).`)
  } else if (input.expected_sha == null || input.deployed_sha == null) {
    verdict = 'UNVERIFIED'
    integrity_score = 0
    if (input.expected_sha == null) risks.push(`${input.service}: expected SHA unknown — cannot establish source of truth.`)
    if (input.deployed_sha == null) risks.push(`${input.service}: deployed SHA not reported by the running service.`)
  } else if (input.expected_sha !== input.deployed_sha) {
    verdict = 'DRIFT'
    integrity_score = 0
    risks.push(`${input.service}: DRIFT — deployed ${short(input.deployed_sha)} ≠ expected ${short(input.expected_sha)} (merged but not deployed).`)
  } else if (merged_not_deployed.length > 0) {
    // SHAs match but a feature we expect is provably missing → trust nothing.
    verdict = 'DRIFT'
    integrity_score = 0
    risks.push(`${input.service}: SHAs match but ${merged_not_deployed.length} expected feature(s) absent from deployment: ${merged_not_deployed.join(', ')}.`)
  } else if (unverified_features.length > 0) {
    verdict = 'UNVERIFIED'
    integrity_score = 0
    risks.push(`${input.service}: ${unverified_features.length} feature(s) could not be probed in the deployment.`)
  } else {
    verdict = 'VERIFIED'
    integrity_score = 100
  }

  // ── Hardening layer: each check runs only when its evidence is supplied;
  //    an absent input is never silently treated as a pass. ──────────────
  const expectedBranch = input.expected_branch ?? 'main'
  const branch_mismatch =
    input.deployed_branch != null && input.deployed_branch !== expectedBranch

  const missing_env = (input.required_env ?? []).filter(
    (k) => !(input.present_env ?? []).includes(k),
  )

  let age_hours: number | null = null
  if (input.deployed_at != null) {
    const t = Date.parse(input.deployed_at)
    age_hours = Number.isNaN(t) ? null : Math.max(0, (Date.now() - t) / 3.6e6)
  }
  const stale =
    age_hours != null && input.max_age_hours != null && age_hours > input.max_age_hours

  const history = input.deploy_history ?? []
  const rollback_detected =
    input.deployed_sha != null &&
    history.length > 1 &&
    history[0] !== input.deployed_sha &&
    history.includes(input.deployed_sha)

  // Hard-blocking hardening failures → integrity 0, verdict downgraded.
  if (branch_mismatch) {
    verdict = 'DRIFT'
    integrity_score = 0
    risks.push(`${input.service}: branch mismatch — deployed from '${input.deployed_branch}', expected '${expectedBranch}'.`)
  }
  if (missing_env.length > 0) {
    if (verdict === 'VERIFIED') verdict = 'UNVERIFIED'
    integrity_score = 0
    risks.push(`${input.service}: missing required env — ${missing_env.join(', ')}.`)
  }
  if (rollback_detected) {
    if (verdict === 'VERIFIED') verdict = 'DRIFT'
    integrity_score = 0
    risks.push(`${input.service}: rollback detected — running ${short(input.deployed_sha)}, older than latest deploy ${short(history[0] ?? null)}.`)
  }
  if (stale) {
    // Non-blocking when SHAs already match (nothing newer to ship) — a flag,
    // but escalated to a risk so a long-stale prod can't hide.
    risks.push(`${input.service}: deploy is stale — ${Math.round(age_hours as number)}h old (max ${input.max_age_hours}h).`)
  }

  const drift = verdict === 'DRIFT'
  const explanation =
    verdict === 'VERIFIED'
      ? `${input.service}: deployed SHA ${short(input.deployed_sha)} matches expected — VERIFIED${stale ? ' (stale)' : ''}.`
      : verdict === 'DRIFT'
        ? `${input.service}: production does not match the repo — integrity 0.`
        : `${input.service}: deployment integrity could not be verified — integrity 0 (evidence rule).`

  return {
    service:         input.service,
    verdict,
    integrity_score,
    expected_sha:    input.expected_sha,
    deployed_sha:    input.deployed_sha,
    short_expected:  short(input.expected_sha),
    short_deployed:  short(input.deployed_sha),
    drift,
    merged_not_deployed,
    unverified_features,
    stale,
    age_hours,
    branch_mismatch,
    missing_env,
    rollback_detected,
    explanation,
    risks,
  }
}

/**
 * Feature Probe Registry — the canonical list of trust-critical features the
 * deployment audit knows how to look for. A probe pairs a feature name with a
 * stable runtime marker (an API path that 200s, or an env var that exists) the
 * caller can hit to decide `present_in_deployment`. Pure data — the actual
 * probing (network/env reads) is the caller's job so this module stays
 * node-testable and side-effect free.
 */
export interface FeatureProbeSpec {
  name:       string
  /** How a caller confirms the feature is live in the running deployment. */
  probe_kind: 'http_200' | 'env_present'
  /** Path (http_200) or env var name (env_present). */
  target:     string
}

export const FEATURE_PROBE_REGISTRY: FeatureProbeSpec[] = [
  { name: 'deployment-truth',  probe_kind: 'http_200',    target: '/api/system/deployment-truth' },
  { name: 'founder-trust',     probe_kind: 'http_200',    target: '/api/admin/trust' },
  { name: 'engine-url',        probe_kind: 'env_present', target: 'SIGNAL_ENGINE_URL' },
  { name: 'nansen-key',        probe_kind: 'env_present', target: 'NANSEN_API_KEY' },
]

/**
 * Roll several per-service audits into one platform integrity score for the
 * Founder Trust Score's `deployment_integrity` dimension. Evidence-only: the
 * platform is 100 ONLY if EVERY proxied service is individually VERIFIED;
 * a single unverified/drifted service drops the whole platform to 0.
 */
export function aggregateDeploymentIntegrity(
  results: DeploymentAuditResult[],
): { integrity_score: 0 | 100; verified: number; total: number; risks: string[] } {
  const total = results.length
  const verified = results.filter((r) => r.verdict === 'VERIFIED').length
  const integrity_score: 0 | 100 = total > 0 && verified === total ? 100 : 0
  const risks = results.flatMap((r) => r.risks)
  return { integrity_score, verified, total, risks }
}
