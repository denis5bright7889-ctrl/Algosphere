'use client'

/**
 * TrustBadge (Phase 11B) — renders the platform TrustResult contract next to a
 * score so users can audit it: value, confidence, sample size, evidence
 * strength, trust level, and the plain-English explanation. Click to expand.
 *
 * Distinct from ScoreExplainer (which renders the behavioral ScoreExplanation,
 * a different trust_level vocabulary). This one renders a trust-engine
 * TrustResult directly.
 */
import { useState } from 'react'
import { Info, X } from 'lucide-react'
import type { TrustResult } from '@/lib/intelligence/trust-engine'
import { cn } from '@/lib/utils'

const TRUST_STYLE: Record<string, string> = {
  'Verified': 'text-emerald-600',
  'High':     'text-emerald-600',
  'Medium':   'text-amber-600',
  'Low':      'text-orange-600',
  'Very Low': 'text-muted-foreground',
}
const CONF_STYLE: Record<string, string> = {
  High: 'text-emerald-600', Medium: 'text-amber-600', Low: 'text-orange-600', Insufficient: 'text-muted-foreground',
}

export default function TrustBadge({
  trust, unit = '', children,
}: {
  trust: TrustResult
  unit?: string
  children?: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  const t = trust

  return (
    <span className="relative inline-flex items-center gap-1">
      {children ?? (
        <span className="tabular-nums font-semibold">
          {t.value == null ? 'Insufficient' : <>{t.value}{unit}</>}
        </span>
      )}
      <button
        type="button"
        aria-label={`Trust detail for ${t.metric_id}`}
        onClick={() => setOpen((v) => !v)}
        className="text-muted-foreground/70 hover:text-foreground"
      >
        <Info className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden />
      </button>
      <span className={cn('text-[10px] font-semibold uppercase tracking-wider', TRUST_STYLE[t.trust_level] ?? '')}>
        {t.trust_level}
      </span>

      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} aria-hidden />
          <div role="dialog" className="absolute left-0 top-6 z-50 w-[300px] rounded-lg border border-border bg-card p-3 text-left text-[11px] shadow-xl">
            <div className="mb-2 flex items-start justify-between gap-2">
              <div>
                <p className="text-[12px] font-semibold">{t.metric_id}</p>
                <p className="text-muted-foreground">
                  {t.value == null ? 'Insufficient Data' : <>{t.value}{unit}</>}
                  {' · '}
                  <span className={cn('font-medium', CONF_STYLE[t.confidence] ?? '')}>{t.confidence} confidence</span>
                  {' · n='}{t.sample_size}
                </p>
                <p className="text-muted-foreground">
                  <span className={cn('font-semibold', TRUST_STYLE[t.trust_level] ?? '')}>Trust: {t.trust_level}</span>
                  {' · '}{t.evidence_strength} evidence{t.assurance ? ` · ${t.assurance}` : ''}
                </p>
              </div>
              <button type="button" aria-label="Close" onClick={() => setOpen(false)} className="text-muted-foreground hover:text-foreground">
                <X className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
              </button>
            </div>
            <p className="rounded bg-muted/50 px-2 py-1.5 leading-relaxed text-foreground/90">{t.explanation}</p>
            {t.inputs_missing && t.inputs_missing.length > 0 && (
              <p className="mt-1.5 text-orange-600/90">Missing: {t.inputs_missing.join(', ')}</p>
            )}
          </div>
        </>
      )}
    </span>
  )
}
