import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isAdmin } from '@/lib/admin'
import {
  auditDeployment, aggregateDeploymentIntegrity,
  type DeploymentAuditResult,
} from '@/lib/intelligence/deployment-audit'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

/**
 * GET /api/admin/deployment-audit — admin-only (Phase 11H, priority #1).
 *
 * Performs the live "repo SHA == deployed SHA" check with EVIDENCE only:
 *   - deployed_sha  = VERCEL_GIT_COMMIT_SHA injected into THIS running build.
 *                     Absent ⇒ git_connected=false ⇒ UNVERIFIED (manual deploy).
 *   - expected_sha  = the tip of the default branch from the GitHub API.
 *                     Unreachable / no GITHUB_REPO ⇒ null ⇒ UNVERIFIED.
 *
 * Never infers. If either SHA is unknown the verdict is UNVERIFIED and the
 * integrity score is 0, per the Phase-11 directive.
 *
 * The engine + asset-worker do not yet expose a build SHA, so they are reported
 * UNVERIFIED until a /version endpoint is added — honestly, not faked.
 */
async function githubMainSha(): Promise<string | null> {
  const repo = process.env.GITHUB_REPO // "owner/name"
  if (!repo) return null
  const branch = process.env.GITHUB_DEFAULT_BRANCH ?? 'main'
  const headers: Record<string, string> = { accept: 'application/vnd.github+json' }
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 5000)
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/commits/${branch}`, {
      headers, signal: ctrl.signal, cache: 'no-store',
    })
    if (!res.ok) return null
    const json = (await res.json()) as { sha?: string }
    return typeof json.sha === 'string' ? json.sha : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user || !isAdmin(user.email)) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  }

  const deployedSha = process.env.VERCEL_GIT_COMMIT_SHA ?? null
  const expectedSha = await githubMainSha()

  const web = auditDeployment({
    service: 'web',
    expected_sha: expectedSha,
    deployed_sha: deployedSha,
    git_connected: Boolean(deployedSha),
  })

  // Engine + asset-worker self-report no build SHA yet → honestly UNVERIFIED.
  const engine = auditDeployment({
    service: 'signal-engine', expected_sha: expectedSha, deployed_sha: null, git_connected: true,
  })
  const assetWorker = auditDeployment({
    service: 'asset-worker', expected_sha: expectedSha, deployed_sha: null, git_connected: true,
  })

  const results: DeploymentAuditResult[] = [web, engine, assetWorker]
  const aggregate = aggregateDeploymentIntegrity(results)

  return NextResponse.json({
    generated_at: new Date().toISOString(),
    deployment_integrity_score: aggregate.integrity_score, // 0 or 100, evidence-only
    verified_services: aggregate.verified,
    total_services: results.length,
    risks: aggregate.risks,
    services: results,
  })
}
