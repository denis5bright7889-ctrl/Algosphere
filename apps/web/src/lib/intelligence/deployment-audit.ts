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

  const drift = verdict === 'DRIFT'
  const explanation =
    verdict === 'VERIFIED'
      ? `${input.service}: deployed SHA ${short(input.deployed_sha)} matches expected — VERIFIED.`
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
    explanation,
    risks,
  }
}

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
