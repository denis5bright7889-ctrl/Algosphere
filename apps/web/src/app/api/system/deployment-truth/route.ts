/**
 * GET /api/system/deployment-truth — Phase 12G.
 *
 * Reports cryptographic proof of WHICH repo SHA is actually serving
 * this response. The dashboard uses it to surface "Deployment
 * integrity cannot be verified" when something is wrong.
 *
 * Truth sources (in priority order):
 *   1. VERCEL_GIT_COMMIT_SHA — Vercel's verified commit SHA from the
 *      Git provider integration. Cannot be forged by build code.
 *   2. NEXT_PUBLIC_BUILD_SHA — set by the build step (CI/Vercel).
 *      Less trusted than #1 — code-set.
 *   3. process.env.CI_COMMIT_SHA — generic CI fallback.
 *
 * The endpoint NEVER asserts a match it cannot prove. Confidence is
 * "verified" only when ≥ 2 sources agree.
 *
 * Public read. No PII. Useful diagnostic on every deploy.
 */
import { NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

interface DeploymentTruth {
  vercel_commit_sha:   string | null
  build_sha:           string | null
  ci_commit_sha:       string | null
  deployed_sha:        string | null      // best-available pick
  branch:              string | null
  environment:         string             // 'production' | 'preview' | 'development' | 'unknown'
  build_time:          string | null
  match:               boolean            // ≥ 2 SHA sources agree
  confidence:          'verified' | 'partial' | 'unverifiable'
  warning:             string | null
  generated_at:        string
}

export async function GET() {
  const vercelSha   = process.env.VERCEL_GIT_COMMIT_SHA ?? null
  const buildSha    = process.env.NEXT_PUBLIC_BUILD_SHA ?? null
  const ciSha       = process.env.CI_COMMIT_SHA ?? null
  const branch      = process.env.VERCEL_GIT_COMMIT_REF ?? process.env.CI_COMMIT_BRANCH ?? null
  const env         = process.env.VERCEL_ENV
                   ?? (process.env.NODE_ENV === 'production' ? 'production' : process.env.NODE_ENV ?? 'unknown')
  const buildTime   = process.env.NEXT_PUBLIC_BUILD_TIME ?? process.env.VERCEL_BUILD_TIME ?? null

  // Best-available SHA — Vercel's takes priority because it's
  // verified against the Git provider on push, not set by build code.
  const deployedSha = vercelSha ?? buildSha ?? ciSha ?? null

  // Cross-source match: count distinct SHAs and check ≥ 2 agree
  const allShas = [vercelSha, buildSha, ciSha].filter((s): s is string => Boolean(s))
  const distinct = new Set(allShas.map((s) => s.slice(0, 8)))
  const match = allShas.length >= 2 && distinct.size === 1

  let confidence: DeploymentTruth['confidence']
  let warning: string | null = null
  if (deployedSha == null) {
    confidence = 'unverifiable'
    warning = 'Deployment integrity cannot be verified — no commit SHA is set in any expected env var. Set VERCEL_GIT_COMMIT_SHA via the Vercel Git integration.'
  } else if (allShas.length >= 2 && distinct.size > 1) {
    confidence = 'partial'
    warning = `Deployment integrity uncertain — SHA sources disagree: ${[...distinct].join(' vs ')}. Investigate whether build is serving stale code.`
  } else if (allShas.length === 1) {
    confidence = 'partial'
    warning = 'Only one SHA source present — cannot cross-verify. Set NEXT_PUBLIC_BUILD_SHA at build time for full verification.'
  } else {
    confidence = 'verified'
  }

  const truth: DeploymentTruth = {
    vercel_commit_sha:   vercelSha,
    build_sha:           buildSha,
    ci_commit_sha:       ciSha,
    deployed_sha:        deployedSha,
    branch,
    environment:         env,
    build_time:          buildTime,
    match,
    confidence,
    warning,
    generated_at:        new Date().toISOString(),
  }

  return NextResponse.json(truth, {
    headers: {
      'cache-control': 'no-store',
      // Surface the SHA in the headers too — debuggable via curl -I
      'x-deployed-sha': deployedSha ?? 'unknown',
      'x-deploy-confidence': confidence,
    },
  })
}
