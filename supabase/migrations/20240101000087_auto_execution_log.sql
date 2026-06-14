-- 20240101000087_auto_execution_log.sql
--
-- Audit table for the auto-executor cron. Every (user, signal) pair the
-- executor evaluates lands here — whether ALLOWED or REJECTED — so the
-- audit trail is complete: "for this signal, why did we / didn't we
-- auto-trade?"
--
-- Idempotency: UNIQUE(user_id, signal_id) guarantees that the same
-- (user, signal) pair is evaluated at most once. The cron re-runs every
-- 30s; the second evaluation hits the unique violation and is skipped.

BEGIN;

CREATE TABLE IF NOT EXISTS public.auto_execution_log (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  signal_id           UUID NOT NULL REFERENCES public.signals(id) ON DELETE CASCADE,

  -- Decision
  allowed             BOOLEAN NOT NULL,
  reasons             TEXT[] NOT NULL DEFAULT '{}',     -- empty when allowed; reason strings when rejected

  -- Snapshot of inputs at decision time (debuggable forever)
  signal_snapshot     JSONB NOT NULL DEFAULT '{}'::jsonb,
  settings_snapshot   JSONB NOT NULL DEFAULT '{}'::jsonb,
  broker_used         TEXT,
  client_order_id     TEXT,    -- engine dedup key on order submission

  -- Execution outcome (only filled when allowed=true)
  executed            BOOLEAN NOT NULL DEFAULT FALSE,
  engine_ok           BOOLEAN,
  engine_status       TEXT,
  engine_order_id     TEXT,
  filled_qty          NUMERIC(20, 8),
  avg_fill_price      NUMERIC(20, 8),
  slippage_pct        NUMERIC(10, 6),
  engine_error        TEXT,
  is_testnet          BOOLEAN,

  evaluated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  executed_at         TIMESTAMPTZ,

  UNIQUE (user_id, signal_id)
);

CREATE INDEX IF NOT EXISTS idx_auto_exec_user_time
  ON public.auto_execution_log (user_id, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS idx_auto_exec_allowed_user
  ON public.auto_execution_log (user_id, allowed, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS idx_auto_exec_signal
  ON public.auto_execution_log (signal_id);

ALTER TABLE public.auto_execution_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "auto_exec_self_select" ON public.auto_execution_log;
CREATE POLICY "auto_exec_self_select"
  ON public.auto_execution_log FOR SELECT USING (user_id = auth.uid());

COMMIT;
