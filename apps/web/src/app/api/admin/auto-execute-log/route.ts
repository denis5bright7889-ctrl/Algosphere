/**
 * GET /api/admin/auto-execute-log
 *
 * Admin-only audit viewer for auto_execution_log. Returns the 100
 * most recent rows with the decision + reasons + execution outcome.
 *
 * Used by future ops UI; also debuggable via curl.
 */
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createClient as serviceClient } from '@supabase/supabase-js'
import { isAdmin } from '@/lib/admin'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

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

  const [recent, counts] = await Promise.all([
    db.from('auto_execution_log')
      .select('id, user_id, signal_id, allowed, reasons, broker_used, executed, engine_ok, engine_status, engine_order_id, filled_qty, avg_fill_price, slippage_pct, engine_error, is_testnet, evaluated_at, executed_at')
      .order('evaluated_at', { ascending: false })
      .limit(100),
    db.from('auto_execution_log').select('allowed, executed, engine_ok'),
  ])

  const all = (counts.data ?? []) as Array<{ allowed: boolean; executed: boolean; engine_ok: boolean | null }>
  const summary = {
    total:         all.length,
    allowed:       all.filter(r => r.allowed).length,
    rejected:      all.filter(r => !r.allowed).length,
    executed:      all.filter(r => r.executed).length,
    engine_filled: all.filter(r => r.engine_ok === true).length,
    engine_failed: all.filter(r => r.executed && r.engine_ok === false).length,
  }

  return NextResponse.json({
    ok:           true,
    generated_at: new Date().toISOString(),
    summary,
    recent:       recent.data ?? [],
    hint:         'POST /api/cron/auto-execute (Bearer CRON_SECRET) triggers a run.',
  })
}
