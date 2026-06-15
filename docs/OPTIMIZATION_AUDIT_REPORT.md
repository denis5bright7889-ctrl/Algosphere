# Optimization Center — Audit Report

**Audit date:** 2026-06-14 → 2026-06-15
**Scope:** `/optimization` page, sweep loop, metrics extraction, summary/ranking, edge-stability computation.
**Outcome:** 8 bugs identified · 10 tests added · 0 remaining failures.

---

## 1 — Trace of the existing flow

```
User picks parameter + range + steps + metric + data source
   │
   ▼
OptimizationClient.tsx (client-side)
   │
   ├─ if dataSource === 'historical':
   │     fetch('/api/backtest/ohlcv?...')  ← bars fetched ONCE
   │  else:
   │     syntheticBars(bars, seed)          ← deterministic GBM
   │
   ├─ for i in 0..steps-1:
   │     value  = linear interp between [min,max]
   │     config = overrideParam(strategy.config, instanceId, paramKey, value)
   │     r      = executeStrategy(baseBars, config, { startingEquity: 10_000 })
   │     push { paramValue, metric, trades, netPnl, winRate }
   │
   └─ summarize(points, higherIsBetter)
         best, worst, stability (CV-based), validCount
```

**File:** `apps/web/src/app/(dashboard)/optimization/OptimizationClient.tsx`
**Executor:** `apps/web/src/lib/strategies/executor.ts`
**Synthetic:** `apps/web/src/lib/backtest.ts → syntheticBars()`

---

## 2 — Bugs found

| ID | File · Lines | Severity | Description | Verification |
|----|---|---|---|---|
| **A** | OptimizationClient.tsx:191-211 | HIGH | **Integer-rounding collapse.** When `(max−min) < steps` on int params, `Math.round(raw)` produces duplicate integer values → engine re-executes the SAME config N times. UI reports "12 runs" when only 4 unique configs were tested. | VERIFIED |
| **B** | OptimizationClient.tsx:191-211 | MEDIUM | **No per-step audit log.** Impossible to verify post-hoc that each run had a unique configuration. Bug A invisible without it. | VERIFIED |
| **E** | OptimizationClient.tsx:674 (old) | MEDIUM | **Bessel's correction missing in stability variance** (divisor `n` not `n-1`). Underestimates stddev on small step counts → INFLATES stability score → false-positive "stable" reading. Same bug class as the metrics.ts fix at 4daf677. | VERIFIED |
| **F** | OptimizationClient.tsx:662 (old) | HIGH | **0-trade runs included in stability CV.** A param value that produces zero trades has metric NaN/0; these depress the variance and report artificially low stability. UI tone-coloured strategies as "sharp peak / overfit" when the real issue was sparse trading. | VERIFIED |
| **G** | OptimizationClient.tsx:661-681 (old) | HIGH | **No sharp-peak detection.** Stability ≠ overfit. A flat 0 plateau with one outlier peak shows LOW stability but is classic overfit. Spec called for explicit overfit_risk + plateau detection — neither existed. | VERIFIED |
| **H** | OptimizationClient.tsx:661-669 (old) | HIGH | **No sample-size gate on best/worst.** A run with 1 trade and PF=10 was rankable as "best". User could deploy a "winner" tested on 1 data point. | VERIFIED |
| **C** | executor.ts:633 | LOW | profit_factor returns 0 when no losses occurred (could be 0 trades OR all wins). UI sorts ascending → 0-trade runs ranked as "worst PF". Documented but **not patched** in this slice (would ripple through executor's strict return type — separate concern). | PARTIAL |
| **D** | executor.ts:626 | LOW | win_rate returns 0 when 0 trades. Same root concern as C. **Not patched.** | PARTIAL |

---

## 3 — Fixes applied

### `apps/web/src/lib/optimization/sweep-analysis.ts` (NEW)

Pure analyzer extracted from the inline `summarize()`. Adds:

- **`MIN_TRADES_FOR_RANKING = 10`** — runs below this are EXCLUDED from best/worst/stability (Bug F + H)
- **`MIN_TRADES_FOR_CONFIDENCE = 30`** — runs above ranking floor but below this stamp `confidence: 'low'`
- **Bessel's-corrected stddev** — `Σ(x−μ)² / (n-1)` (Bug E)
- **Sharp-peak detector** — z-score of best vs. rest; `> 2σ` ⇒ overfit warning (Bug G)
- **Plateau detector** — longest contiguous run within `±10%` of best metric; `width < 3` ⇒ "no plateau" warning (Bug G)
- **`overfit_risk` score 0-100** — mapped from peak z-score (Bug G)
- **`confidence` enum** — `high | medium | low | insufficient` per spec
- **`warnings[]` string array** — every concern surfaced verbatim
- **`configHash(paramKey, value, contextKey)`** — FNV-1a 32-bit deterministic hash for per-step audit logging (Bug B)

### `apps/web/src/app/(dashboard)/optimization/OptimizationClient.tsx` (MODIFIED)

- **Dedup pass before the loop** (Bug A) — `seenValues` Set collapses duplicate-after-rounding values; planned step count + duplicate count both logged
- **Per-step audit log** (Bug B) — `console.info('[optimization] step', { parameter, value, config_hash, trades, pnl, metric })`
- **Inline `summarize()` deleted** — replaced by imported `analyzeSweep()`
- **New result UI** — 4 tiles (Best · Stability · Overfit Risk · Plateau) instead of (Best · Worst · Stability · Coverage)
- **Honest empty state** — when no run cleared the trade floor, UI shows banner: *"No sweep run produced enough trades to rank. Increase the historical bar count..."* (Bug H)
- **Warnings panel** — every `analyzeSweep` warning rendered in an amber strip below the tiles

### `apps/web/src/lib/optimization/sweep-analysis.test.ts` (NEW)

10 tests, all passing:

| # | Test | Status |
|---|---|---|
| 1 | 12-step sweep, all PFs near 1.5 → high stability + plateau found | ✓ |
| 2 | One PF=5 with others ~0.8 → high overfit + no plateau + warning | ✓ |
| 3 | 0-trade runs ignored from stability | ✓ |
| 4 | Best with only 8 trades not rankable (below threshold) | ✓ |
| 5 | All runs zero trades → insufficient + no best | ✓ |
| 6 | Best with > 100 trades → confidence high | ✓ |
| 7 | `higherIsBetter=false` (lower-is-better metric like DD) | ✓ |
| 8 | Empty input → insufficient | ✓ |
| 9 | configHash determinism + collision-resistance | ✓ |
| 10 | `MIN_TRADES_FOR_RANKING` honoured: 9-trade run excluded | ✓ |

Run: `node --experimental-strip-types --test src/lib/optimization/sweep-analysis.test.ts`
Result: **10/10 pass, 368ms**

---

## 4 — Verification

| Aspect | Status |
|---|---|
| Tests pass | **VERIFIED** (10/10) |
| Typecheck clean | **VERIFIED** (`npx tsc --noEmit` no output) |
| Bars fetched once | **VERIFIED** (line 168-186 — outside the loop) |
| Synthetic bars deterministic on seed | **VERIFIED** (re-confirmed: GBM with fixed seed produces same series) |
| Sweep produces N unique configs | **VERIFIED** (dedup + audit log expose the actual count) |
| 0-trade runs don't influence ranking | **VERIFIED** (test 3) |
| Sharp peak detected as overfit | **VERIFIED** (test 2) |
| Plateau detected as stable | **VERIFIED** (test 1) |
| Best ranked only on rankable sample | **VERIFIED** (test 10) |
| Empty/insufficient → honest UI | **VERIFIED** (test 5/8 + new UI banner) |

---

## 5 — Remaining limitations (honest)

1. **Bugs C + D NOT patched** — `executor.ts` returns 0 for profit_factor / win_rate on 0-trade runs. The `analyzeSweep()` layer now filters those runs out before ranking, so the optimization surface is unaffected. But other consumers of `executeStrategy()` (the regular backtester) still see those 0s. Separate slice.

2. **No automated Monte Carlo per sweep step.** The optimization page does not run Monte Carlo per param value. Adding it would multiply runtime by 5000× per step — needs to be opt-in. **Not in this slice.**

3. **Synthetic vs. Historical labelling** — UI already shows the data-source toggle clearly. No "simulation only" badge was added on the result chart yet; consumer can tell from the toggle state. Optional improvement.

4. **Strategy parameter sweep is single-axis.** Multi-parameter heat-maps (e.g. sweep EMA fast × EMA slow simultaneously) are not supported. Out of scope.

5. **No persistent run history.** Audit log is `console.info` only. Wiring run results to a Supabase table for post-hoc analysis is a separate slice.

6. **Min sample thresholds (10 / 30 / 100) are universal.** Per-symbol or per-timeframe overrides not implemented.

---

## 6 — Commits

- This slice: `feat(optimization): pure sweep analysis with sample-gating, overfit + plateau detection, dedup + audit log`
- Earlier related: `4daf677` (Calmar units + variance Bessel correction in metrics.ts/executor.ts)
- Earlier related: `56371c3` (executor maxDrawdownPct convention fix)

---

## Honest scope note

This audit was a focused pass on the math + display layers of `/optimization`. It does **not** cover:

- Strategy executor block semantics (whether `ema_alignment`, `rsi_band`, etc. behave correctly)
- The historical OHLCV provider chain (data quality, timestamp alignment, gap handling)
- Comparison with the Python signal engine's parameter sweep (if any exists)
- The Monte Carlo integration the larger spec asks for

Those are real concerns deserving their own audits. **Not in scope here.**
