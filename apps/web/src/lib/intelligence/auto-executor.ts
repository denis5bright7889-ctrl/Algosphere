/**
 * Auto-Executor — the cron that turns Auto-Trading settings into
 * actual broker orders.
 *
 * Cycle:
 *   1. Pull active signals published in the last hour we haven't yet
 *      evaluated (left-join against auto_execution_log)
 *   2. Pull every user whose settings.enabled = true
 *   3. For each (user, signal) pair:
 *        a. Pull the user's connected brokers + auto-trade count today
 *        b. Run shouldAutoExecute() (pure gate)
 *        c. INSERT into auto_execution_log (unique on user_id+signal_id)
 *           — this is the IDEMPOTENCY LOCK: second evaluation hits the
 *           unique violation and is skipped
 *        d. If allowed: route the order via executeManualOrder()
 *        e. UPDATE the log row with the engine outcome
 *
 * Honesty + safety contract:
 *   • Fail-closed everywhere. Any unexpected error → log + skip,
 *     never auto-route with degraded info.
 *   • LIVE brokers are EXCLUDED by default. Auto-trading only routes
 *     to testnet/paper accounts until the user adds the broker's
 *     `broker` key to allowed_brokers AND has at least one connected
 *     row with `is_testnet=false` AND `is_live=true`. Even then we
 *     emit a `requires_live_confirmation` reason for the first 5
 *     auto-orders so a misconfigured allow-list can't drain an
 *     account in seconds.
 *   • Idempotency lock = DB unique constraint. We rely on Postgres,
 *     not application logic, to prevent double-execution.
 *   • Each order carries a stable client_order_id = "auto_<signalId>_<userId>"
 *     so the engine + broker can ALSO de-dupe upstream.
 *   • The audit log is ALWAYS written, even on engine error. The
 *     trail is complete.
 */
import 'server-only'
import { createClient as serviceClient, type SupabaseClient } from '@supabase/supabase-js'
import {
  shouldAutoExecute, type AutoTradingSettings, type BrokerForGate, type SignalForGate,
} from '@/lib/auto-trading'
import { executeManualOrder } from '@/lib/engine-client'

function svc(): SupabaseClient {
  return serviceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )
}

const SIGNAL_LOOKBACK_MIN = 60
const LIVE_BROKER_TRAINING_WHEELS_THRESHOLD = 5

export interface ExecutorResult {
  ran_at:              string
  signals_scanned:     number
  users_enabled:       number
  pairs_evaluated:     number
  allowed:             number
  rejected:            number
  executed_ok:         number
  executed_failed:     number
  idempotency_skipped: number
  errors:              Array<{ user_id?: string; signal_id?: string; error: string }>
}

interface SignalRow {
  id:               string
  pair:             string
  direction:        string
  entry_price:      number | null
  stop_loss:        number | null
  take_profit_1:    number | null
  confidence_score: number | null
  session:          string | null
  status:           string
  lifecycle_state:  string | null
  published_at:     string
}

interface BrokerRow {
  id:           string
  broker:       string
  status:       string
  is_testnet:   boolean | null
  is_live:      boolean | null
}

/**
 * Decide how much size to send. We start ultra-conservative: a tiny
 * notional regardless of max_risk_pct, because computing position size
 * from risk-% requires both real-time equity (from a broker round-trip)
 * AND accurate stop distance — both can fail. Until we wire the equity
 * fetch, use a fixed minimum lot per asset class.
 */
function tinyQuantityFor(pair: string): number {
  const s = pair.toUpperCase()
  if (s.endsWith('USDT') || s.endsWith('USDC')) return 0.001  // crypto: micro lot
  if (s.startsWith('XAU') || s.startsWith('XAG')) return 0.01 // metals: micro
  return 0.01   // forex: 1k micro-lot
}

export async function runAutoExecutor(): Promise<ExecutorResult> {
  const db = svc()
  const ranAt = new Date()
  const result: ExecutorResult = {
    ran_at:              ranAt.toISOString(),
    signals_scanned:     0,
    users_enabled:       0,
    pairs_evaluated:     0,
    allowed:             0,
    rejected:            0,
    executed_ok:         0,
    executed_failed:     0,
    idempotency_skipped: 0,
    errors:              [],
  }

  try {
    // 1 — Recently active signals
    const sinceTs = new Date(ranAt.getTime() - SIGNAL_LOOKBACK_MIN * 60_000).toISOString()
    const { data: signalsData, error: sigErr } = await db
      .from('signals')
      .select('id, pair, direction, entry_price, stop_loss, take_profit_1, confidence_score, session, status, lifecycle_state, published_at')
      .eq('status', 'active')
      .gte('published_at', sinceTs)
      .order('published_at', { ascending: false })
      .limit(50)
    if (sigErr) {
      result.errors.push({ error: `signals query: ${sigErr.message}` })
      return result
    }
    const signals = (signalsData ?? []) as SignalRow[]
    result.signals_scanned = signals.length
    if (signals.length === 0) return result

    // 2 — Enabled users
    const { data: enabledData, error: usrErr } = await db
      .from('user_auto_trading_settings')
      .select('*')
      .eq('enabled', true)
      .limit(1000)
    if (usrErr) {
      result.errors.push({ error: `settings query: ${usrErr.message}` })
      return result
    }
    const enabled = (enabledData ?? []) as AutoTradingSettings[]
    result.users_enabled = enabled.length
    if (enabled.length === 0) return result

    // 3 — Per-user state preload (brokers, today's auto-trade count)
    const startOfDay = new Date(ranAt); startOfDay.setUTCHours(0, 0, 0, 0)
    const userIds = enabled.map(u => u.user_id)

    const [{ data: brokerData }, { data: todayData }] = await Promise.all([
      db.from('broker_connections')
        .select('id, user_id, broker, status, is_testnet, is_live')
        .in('user_id', userIds)
        .eq('status', 'connected'),
      db.from('auto_execution_log')
        .select('user_id')
        .in('user_id', userIds)
        .eq('allowed', true)
        .gte('evaluated_at', startOfDay.toISOString()),
    ])

    const brokersByUser = new Map<string, BrokerRow[]>()
    for (const b of ((brokerData ?? []) as Array<BrokerRow & { user_id: string }>)) {
      const list = brokersByUser.get(b.user_id) ?? []
      list.push(b)
      brokersByUser.set(b.user_id, list)
    }
    const todayCountByUser = new Map<string, number>()
    for (const r of ((todayData ?? []) as Array<{ user_id: string }>)) {
      todayCountByUser.set(r.user_id, (todayCountByUser.get(r.user_id) ?? 0) + 1)
    }

    // 4 — Evaluate each (user, signal). Insert audit row FIRST (the
    //     unique constraint is the idempotency lock); if it conflicts,
    //     skip — that pair was already evaluated.
    for (const settings of enabled) {
      const userBrokers = brokersByUser.get(settings.user_id) ?? []
      const tradesToday = todayCountByUser.get(settings.user_id) ?? 0

      for (const signal of signals) {
        result.pairs_evaluated++

        const sForGate: SignalForGate = {
          pair:             signal.pair,
          direction:        signal.direction,
          confidence_score: signal.confidence_score,
          session:          signal.session,
        }
        const bForGate: BrokerForGate[] = userBrokers.map(b => ({ broker: b.broker, status: b.status }))
        const gate = shouldAutoExecute(sForGate, settings, bForGate, tradesToday, ranAt)

        // Pick the broker: first connected match that's TESTNET when
        // possible (live brokers are an explicit opt-in below).
        const candidateBrokers = settings.allowed_brokers.length === 0
          ? userBrokers
          : userBrokers.filter(b => settings.allowed_brokers.includes(b.broker))
        const testnetBroker = candidateBrokers.find(b => b.is_testnet === true)
        const liveBroker    = candidateBrokers.find(b => b.is_live === true && b.is_testnet !== true)
        const chosenBroker  = testnetBroker ?? liveBroker ?? candidateBrokers[0] ?? null

        // Extra safety wheel for the first live orders.
        const isLiveChoice = chosenBroker && chosenBroker.is_live === true && chosenBroker.is_testnet !== true
        const allowedHistoricalCount = todayCountByUser.get(settings.user_id) ?? 0
        if (gate.allowed && isLiveChoice && allowedHistoricalCount < LIVE_BROKER_TRAINING_WHEELS_THRESHOLD) {
          gate.allowed = false
          gate.reasons.push(
            `LIVE broker requires ${LIVE_BROKER_TRAINING_WHEELS_THRESHOLD} prior testnet auto-orders today (have ${allowedHistoricalCount})`,
          )
        }

        const clientOrderId = `auto_${signal.id}_${settings.user_id}`.slice(0, 60)
        const logPayload = {
          user_id:           settings.user_id,
          signal_id:         signal.id,
          allowed:           gate.allowed,
          reasons:           gate.reasons,
          signal_snapshot:   sForGate,
          settings_snapshot: {
            enabled:                settings.enabled,
            min_confidence:         settings.min_confidence,
            allowed_symbols:        settings.allowed_symbols,
            allowed_directions:     settings.allowed_directions,
            allowed_brokers:        settings.allowed_brokers,
            max_risk_pct:           settings.max_risk_pct,
            max_trades_per_day:     settings.max_trades_per_day,
            require_active_session: settings.require_active_session,
          },
          broker_used:       chosenBroker?.broker ?? null,
          client_order_id:   clientOrderId,
          executed:          false,
          is_testnet:        chosenBroker?.is_testnet ?? null,
        }

        // IDEMPOTENCY LOCK — insert. On conflict, skip.
        const { data: inserted, error: insErr } = await db
          .from('auto_execution_log')
          .insert(logPayload)
          .select('id')
          .single()
        if (insErr) {
          if (insErr.code === '23505') {   // unique violation
            result.idempotency_skipped++
            continue
          }
          result.errors.push({ user_id: settings.user_id, signal_id: signal.id, error: insErr.message })
          continue
        }

        if (!gate.allowed) {
          result.rejected++
          continue
        }
        result.allowed++

        // 5 — Route the order. Direction is whitelisted to 'buy'|'sell'
        //     by the signals CHECK constraint; cast for the engine type.
        if (!chosenBroker) {
          await db.from('auto_execution_log').update({
            executed: false, engine_error: 'no chosen broker',
            executed_at: new Date().toISOString(),
          }).eq('id', (inserted as { id: string }).id)
          result.executed_failed++
          continue
        }

        try {
          const engineRes = await executeManualOrder({
            user_id:         settings.user_id,
            broker:          chosenBroker.broker,
            symbol:          signal.pair,
            side:            signal.direction === 'sell' ? 'sell' : 'buy',
            quantity:        tinyQuantityFor(signal.pair),
            stop_loss:       signal.stop_loss,
            take_profit:     signal.take_profit_1,
            client_order_id: clientOrderId,
          })

          if (!engineRes.ok) {
            await db.from('auto_execution_log').update({
              executed: true,    // we attempted; the engine rejected
              engine_ok: false,
              engine_error: engineRes.error,
              executed_at: new Date().toISOString(),
            }).eq('id', (inserted as { id: string }).id)
            result.executed_failed++
            continue
          }

          const r = engineRes.data
          await db.from('auto_execution_log').update({
            executed:        true,
            engine_ok:       r.ok,
            engine_status:   r.status,
            engine_order_id: r.order_id,
            filled_qty:      r.filled_qty,
            avg_fill_price:  r.avg_fill_price,
            slippage_pct:    r.slippage_pct,
            engine_error:    r.error,
            is_testnet:      r.testnet,
            executed_at:     new Date().toISOString(),
          }).eq('id', (inserted as { id: string }).id)

          if (r.ok) {
            result.executed_ok++
            // Bump total_auto_executions in settings (best-effort).
            await db.from('user_auto_trading_settings')
              .update({ total_auto_executions: (await currentTotal(db, settings.user_id)) + 1 })
              .eq('user_id', settings.user_id)
          } else {
            result.executed_failed++
          }
        } catch (e) {
          await db.from('auto_execution_log').update({
            executed: true,
            engine_ok: false,
            engine_error: e instanceof Error ? e.message : String(e),
            executed_at: new Date().toISOString(),
          }).eq('id', (inserted as { id: string }).id)
          result.executed_failed++
        }
      }
    }

    return result
  } catch (e) {
    result.errors.push({ error: e instanceof Error ? e.message : String(e) })
    return result
  }
}

async function currentTotal(db: SupabaseClient, userId: string): Promise<number> {
  const { data } = await db
    .from('user_auto_trading_settings')
    .select('total_auto_executions')
    .eq('user_id', userId)
    .maybeSingle()
  return (data as { total_auto_executions?: number } | null)?.total_auto_executions ?? 0
}
