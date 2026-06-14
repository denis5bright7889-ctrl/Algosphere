/**
 * GET /api/cron/auto-execute
 *
 * Auto-Executor cron. Runs every 30-60s in production. The executor
 * itself enforces idempotency via the auto_execution_log unique
 * constraint, so re-running rapidly is safe.
 *
 * Auth: Bearer CRON_SECRET OR admin session.
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isAdmin } from '@/lib/admin'
import { runAutoExecutor } from '@/lib/intelligence/auto-executor'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

async function authorize(request: NextRequest): Promise<boolean> {
  const header = request.headers.get('authorization') ?? ''
  const secret = process.env.CRON_SECRET ?? ''
  if (secret && header === `Bearer ${secret}`) return true
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    return Boolean(user && isAdmin(user.email))
  } catch {
    return false
  }
}

export async function GET(request: NextRequest) {
  if (!await authorize(request)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  try {
    const result = await runAutoExecutor()
    return NextResponse.json({ ok: true, ...result })
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    )
  }
}

export const POST = GET
