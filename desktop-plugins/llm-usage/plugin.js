/**
 * LLM Usage — Hermes Desktop plugin
 *
 * Floating HUD (close via in-panel ✕; reopen from status-bar chip):
 *   Claude Code — Session / Weekly (all models) / Fable
 *   Grok        — Weekly
 *   Codex       — 5-hour / weekly (+ banked usage-reset pill)
 *   Nous        — Monthly plan / top-up
 *   Venice      — DIEM epoch / USD balance
 *
 * Account plan windows / balances only — never API-key caps as balances.
 *
 * Expiry & rollover alerts (settings via the gear popover): warns before a
 * window resets while it is still mostly unused ("use it or lose it"), and
 * announces rollovers. Leads, usage cap and per-provider mute are adjustable;
 * every notification fires at most once per window instance.
 */

import {
  Button,
  Codicon,
  EmptyState,
  ErrorState,
  GlyphSpinner,
  PALETTE_AREA,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  ScrollArea,
  Switch,
  Tip,
  atom,
  cn,
  haptic,
  host,
  queryClient,
  useQuery,
  useValue,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useRef, useState } from 'react'

const VERSION = '0.6.0'
const ID = 'llm-usage'
const ROUTE = '/llm-usage'
const REST_TIMEOUT_MS = 90_000
// v2 intentionally opens once; later close/reopen choices persist under this key.
const OPEN_STORAGE_KEY = 'floatingOpen.v2'
const MODE_STORAGE_KEY = 'panelMode.v1'
const DEFAULT_PANEL_MODE = 'float'
const PROVIDERS_STORAGE_KEY = 'visibleProviders.v1'
const SIZE_STORAGE_KEY = 'floatingSize.v1'
const ALERTS_STORAGE_KEY = 'alerts.v1'
const ALERT_SEEN_STORAGE_KEY = 'alertSeen.v1'
const ALERT_FIRED_STORAGE_KEY = 'alertFired.v1'
const QUERY_KEY = [ID, 'usage']
const DEFAULT_VISIBLE_PROVIDERS = ['anthropic', 'grok', 'codex', 'zai', 'antigravity', 'nous', 'venice']
const DEFAULT_FLOATING_SIZE = { width: 330, height: 384 }
const SIZE_LIMITS = { width: [280, 560], height: [260, 720] }

/**
 * Expiry / rollover alert defaults.
 *
 * Leads are per window class and staged: each entry fires once while the
 * time-to-reset sits in its band (larger lead → 0), so "10, 5" hours warns
 * ten hours out and again five hours out — never both at once. The usage cap
 * keeps expiry warnings to the use-it-or-lose-it case: a window already more
 * than half spent has nothing meaningful left to save. Rollover notices have
 * no cap — a reset is worth knowing regardless of how the outgoing window
 * ended. Muted providers opt out of both.
 */
const DEFAULT_ALERTS = {
  enabled: true,
  rollover: true,
  leadsFiveHourMin: [60],
  leadsWeeklyHours: [10, 5],
  usageCapPct: 50,
  mutedProviders: [],
}

/** Shared open-state for the active panel (chip ↔ close button). */
const $floatingOpen = atom(true)
const $panelMode = atom(DEFAULT_PANEL_MODE)
const $visibleProviders = atom(DEFAULT_VISIBLE_PROVIDERS)
const $floatingSize = atom(DEFAULT_FLOATING_SIZE)
const $alerts = atom(DEFAULT_ALERTS)

/** @typedef {{ label: string, used_pct: number, reset_label?: string | null, id?: string }} QuotaWindow */
/** @typedef {{
 *   id: string,
 *   name: string,
 *   status?: string,
 *   windows?: QuotaWindow[],
 *   error?: string | null,
 *   note?: string | null,
 *   capacity?: Record<string, unknown> | null
 * }} Provider */

function shortLabel(window) {
  const id = window.id || ''
  if (id === 'session' || /session/i.test(window.label)) return 'Session'
  if (id === 'fable' || /fable/i.test(window.label)) return 'Fable'
  if (id === 'all_models' || /all models/i.test(window.label)) return 'Weekly (all models)'
  if (id === 'gemini_five_hour') return '5-hour Gemini'
  if (id === 'gemini_weekly') return 'Weekly Gemini'
  if (id === 'claude_gpt_five_hour') return '5-hour Claude/GPT'
  if (id === 'claude_gpt_weekly') return 'Weekly Claude/GPT'
  if (id === 'mcp_monthly') return 'MCP monthly'
  if (id === 'weekly' || /weekly/i.test(window.label)) return 'Weekly'
  if (id === 'five_hour' || /5-hour/i.test(window.label)) return '5-hour'
  if (id === 'diem_epoch') return 'DIEM epoch'
  if (id === 'usd_balance') return 'USD balance'
  return (
    window.label
      .replace(/^Current\s+(week|session)\s*/i, '')
      .replace(/^\(|\)$/g, '')
      .replace(/^Weekly\s+/i, '')
      .replace(/\s*Codex$/i, '') || window.label
  )
}

function orderWindows(providerId, windows) {
  const rank = (w) => {
    const id = w.id || ''
    if (providerId === 'anthropic') {
      if (id === 'session') return 0
      if (id === 'all_models') return 1
      if (id === 'fable') return 2
    }
    if (providerId === 'codex') {
      if (id === 'five_hour') return 0
      if (id === 'weekly') return 1
    }
    if (providerId === 'antigravity') {
      if (id === 'gemini_five_hour') return 0
      if (id === 'gemini_weekly') return 1
      if (id === 'claude_gpt_five_hour') return 2
      if (id === 'claude_gpt_weekly') return 3
    }
    if (providerId === 'zai') {
      if (id === 'five_hour') return 0
      if (id === 'mcp_monthly') return 1
    }
    return 3
  }
  return [...(windows || [])].sort((a, b) => rank(a) - rank(b))
}

/**
 * Palette — quiet until it matters.
 *
 * A quota with headroom needs no attention, so it stays near-monochrome. The
 * attention states ramp from the live accent toward the active theme's
 * destructive token, so a light, dark, or custom skin repaints the whole gauge
 * without a plugin reload.
 *
 * Length is the primary encoding and colour is secondary, so the gauge still
 * reads without hue. Maxed additionally swaps to a hatch.
 */
const WATCH_AT = 60
const RISK_AT = 85
const TONES = {
  calm: { fill: 'color-mix(in srgb, var(--ui-text-primary) 62%, transparent)', text: null },
  watch: { fill: 'var(--ui-accent)', text: 'var(--ui-accent)' },
  risk: {
    fill: 'color-mix(in srgb, var(--ui-accent) 40%, var(--dt-destructive))',
    text: 'color-mix(in srgb, var(--ui-accent) 40%, var(--dt-destructive))',
  },
  maxed: { fill: 'var(--dt-destructive)', text: 'var(--dt-destructive)' },
}
// Kept well below the calm fill so a low reading still reads as filled.
const BAR_TRACK = 'color-mix(in srgb, var(--ui-text-primary) 12%, transparent)'

function toneFor(used) {
  if (used >= 100) return TONES.maxed
  if (used >= RISK_AT) return TONES.risk
  if (used >= WATCH_AT) return TONES.watch
  return TONES.calm
}

function prefersReducedMotion() {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function formatRefresh(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  } catch {
    return ''
  }
}

function formatReset(reset) {
  if (!reset) return ''
  return reset.replace(/\s*\([^)]*\)\s*$/, '').trim()
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 }
const WEEKDAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }

/** Venice puts a balance in the reset slot — don't caption money as a time. */
function looksLikeMoney(text) {
  return /^\$|\b(USD|DIEM)\b/i.test(text)
}

/**
 * Fallback parse of a provider's raw reset wording, mirroring
 * `parse_reset_to_epoch()` in plugin_api.py.
 *
 * The backend normally supplies `resets_at`, but a dashboard that hasn't been
 * restarted serves payloads without it — and formatting must not depend on
 * backend deploy state, or the rows silently revert to three different formats.
 */
function parseResetLabel(text, now = new Date()) {
  if (!text) return null
  let low = String(text)
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/\s+[A-Z]{2,5}$/, '')
    .trim()
    .toLowerCase()
    .replace(/,/g, ' ')

  let month = null
  let day = null
  let m = low.match(/\b([a-z]{3})[a-z]*\.?\s+(\d{1,2})\b/)
  if (m && m[1] in MONTHS) {
    month = MONTHS[m[1]]
    day = parseInt(m[2], 10)
  } else {
    m = low.match(/\b(\d{1,2})\s+([a-z]{3})[a-z]*\b/)
    if (m && m[2] in MONTHS) {
      month = MONTHS[m[2]]
      day = parseInt(m[1], 10)
    }
  }
  if (m && month !== null) {
    low = `${low.slice(0, m.index)} ${low.slice(m.index + m[0].length)}`.trim()
  }

  let weekday = null
  if (month === null) {
    const wd = low.match(/\b([a-z]{3})[a-z]*\b/)
    if (wd && wd[1] in WEEKDAYS) weekday = WEEKDAYS[wd[1]]
  }

  let hour = 0
  let minute = 0
  let haveTime = false
  let t = low.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/)
  if (t) {
    hour = parseInt(t[1], 10) % 12
    minute = t[2] ? parseInt(t[2], 10) : 0
    if (t[3] === 'pm') hour += 12
    haveTime = true
  } else {
    t = low.match(/\b(\d{1,2}):(\d{2})\b/)
    if (t) {
      hour = parseInt(t[1], 10)
      minute = parseInt(t[2], 10)
      haveTime = true
    }
  }
  if (hour > 23 || minute > 59) return null
  if (month === null && weekday === null && !haveTime) return null

  const target = new Date(now.getTime())
  target.setSeconds(0, 0)
  target.setHours(hour, minute)
  if (month !== null && day !== null) {
    target.setMonth(month, day)
    // No year in the text — roll forward when it already passed.
    if (target.getTime() < now.getTime() - 86_400_000) {
      target.setFullYear(target.getFullYear() + 1)
    }
  } else if (weekday !== null) {
    let ahead = (weekday - target.getDay() + 7) % 7
    if (ahead === 0 && target.getTime() < now.getTime()) ahead = 7
    target.setDate(target.getDate() + ahead)
  } else if (target.getTime() < now.getTime()) {
    target.setDate(target.getDate() + 1)
  }
  return target.getTime() / 1000
}

function resolveResetEpoch(window_) {
  const at = window_.resets_at
  if (typeof at === 'number' && isFinite(at)) return at
  const raw = formatReset(window_.reset_label)
  if (!raw || looksLikeMoney(raw)) return null
  return parseResetLabel(raw)
}

/**
 * One format for every provider: weekday, date, then time — "Fri 31 Jul, 9:59 am".
 *
 * The providers each state it their own way ("1:30pm", "Jul 31 at 10am",
 * "August 3, 07:22", "Aug 5 at 2:09 PM AEST") and all of them print identically
 * here. Minutes are always two digits so the column aligns.
 *
 * The weekday and month come from fixed tables rather than `month: 'short'`,
 * which is not actually uniform: this locale renders July as "July" but August
 * as "Aug", so the rows would disagree with each other again. The time still
 * goes through toLocaleTimeString so it follows the 12/24-hour preference.
 * Showing the date unconditionally also leaves no near/far threshold to drift.
 */
const DAY_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function formatWhen(window_) {
  const at = resolveResetEpoch(window_)
  if (at == null) return formatReset(window_.reset_label)
  try {
    const when = new Date(at * 1000)
    const date = `${DAY_ABBR[when.getDay()]} ${when.getDate()} ${MONTH_ABBR[when.getMonth()]}`
    const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    return `${date}, ${time}`
  } catch {
    return formatReset(window_.reset_label)
  }
}

function formatEpochWhen(epoch) {
  if (typeof epoch !== 'number' || !isFinite(epoch)) return ''
  try {
    const when = new Date(epoch * 1000)
    const date = `${DAY_ABBR[when.getDay()]} ${when.getDate()} ${MONTH_ABBR[when.getMonth()]}`
    const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    return `${date}, ${time}`
  } catch {
    return ''
  }
}

// ── Expiry / rollover alerts ─────────────────────────────────────────────────
//
// Pure logic, kept free of SDK imports so it can be exercised directly by
// tests/test_desktop_plugin_alerts.py (which loads the source with the import
// block stripped). The ticker in register() owns the clock, the network and
// the persistence; everything below only decides *what* to notify.

const ALERT_PRUNE_SEC = 48 * 3600
const ALERT_MAX_LEAD_SEC = 14 * 24 * 3600

/** "60, 30" minutes (or "10, 5" hours) → descending seconds, invalid → null. */
function parseLeadsList(raw, unitSec) {
  const text = String(raw ?? '').trim()
  if (!text) return []
  const parts = text.split(/[,\s]+/).filter(Boolean)
  const values = parts.map((tok) => Number(tok))
  if (values.some((v) => !Number.isFinite(v) || v <= 0)) return null
  return values
    .map((v) => Math.min(Math.round(v * unitSec), ALERT_MAX_LEAD_SEC))
    .sort((a, b) => b - a)
}

function normalizeLeadList(raw, unitSec, fallback) {
  if (!Array.isArray(raw)) return fallback
  const values = raw.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0)
  if (!values.length) return []
  return values
    .map((v) => Math.min(Math.round(v * unitSec), ALERT_MAX_LEAD_SEC))
    .sort((a, b) => b - a)
}

function normalizeAlerts(raw) {
  const base = {
    enabled: DEFAULT_ALERTS.enabled,
    rollover: DEFAULT_ALERTS.rollover,
    leadsFiveHourMin: DEFAULT_ALERTS.leadsFiveHourMin,
    leadsWeeklyHours: DEFAULT_ALERTS.leadsWeeklyHours,
    usageCapPct: DEFAULT_ALERTS.usageCapPct,
    mutedProviders: DEFAULT_ALERTS.mutedProviders,
  }
  if (!raw || typeof raw !== 'object') return base
  if (typeof raw.enabled === 'boolean') base.enabled = raw.enabled
  if (typeof raw.rollover === 'boolean') base.rollover = raw.rollover
  base.leadsFiveHourMin = normalizeLeadList(raw.leadsFiveHourMin, 60, base.leadsFiveHourMin)
  base.leadsWeeklyHours = normalizeLeadList(raw.leadsWeeklyHours, 3600, base.leadsWeeklyHours)
  const cap = Number(raw.usageCapPct)
  if (Number.isFinite(cap)) base.usageCapPct = Math.min(100, Math.max(0, cap))
  if (Array.isArray(raw.mutedProviders)) {
    base.mutedProviders = raw.mutedProviders.filter((id) => typeof id === 'string')
  }
  return base
}

/** Weekly-class windows follow the weekly lead list; everything else (5-hour,
 * session, monthly, and any future window type) follows the 5-hour list — a
 * window type nobody taught us still warns, just on the shorter schedule. */
function alertWindowClass(w) {
  return /week/i.test(`${w.id || ''} ${w.label || ''}`) ? 'weekly' : 'fiveHour'
}

function fmtAlertRel(sec) {
  const mins = Math.max(1, Math.round(sec / 60))
  if (mins < 60) return `${mins}m`
  if (mins < 48 * 60) return `${Math.round(mins / 60)}h`
  return `${Math.round(mins / (60 * 24))}d`
}

function alertWindowKey(providerId, w) {
  return `${providerId}:${w.id || w.label || 'window'}`
}

function alertRolloverMessage(providerName, windowLabel, used) {
  const ended = typeof used === 'number' ? `ended ${Math.round(used)}% used` : 'quota reset'
  return `${providerName} ${windowLabel} rolled over — ${ended}`
}

/**
 * Evaluate one usage payload for notifications.
 *
 * `seen` maps window key → { resets_at, used_pct, label } from the previous
 * tick; `fired` maps notification key → the resets_at it belongs to. Both are
 * plain objects so they round-trip through plugin storage. Notification keys
 * embed the window instance's resets_at, so every window instance is judged
 * and deduped independently — a stage never re-fires, and a window that
 * rolled while the app was closed still reports once.
 *
 * Returns { fires, seenNext, firedNext }: the notifications to send now, the
 * seen map for the next tick, and the fired map to persist (pruned to 48h).
 */
function evaluateAlerts({ providers, settings, seen, fired, now }) {
  const fires = []
  const seenNext = {}
  const firedNext = {}
  const capRaw = Number(settings.usageCapPct)
  const cap = Number.isFinite(capRaw) ? Math.min(100, Math.max(0, capRaw)) : DEFAULT_ALERTS.usageCapPct
  const muted = new Set(Array.isArray(settings.mutedProviders) ? settings.mutedProviders : [])
  const leadsFiveHour = normalizeLeadList(settings.leadsFiveHourMin, 60, DEFAULT_ALERTS.leadsFiveHourMin)
  const leadsWeekly = normalizeLeadList(settings.leadsWeeklyHours, 3600, DEFAULT_ALERTS.leadsWeeklyHours)
  const pruneBefore = now - ALERT_PRUNE_SEC

  const remember = (key, at) => {
    if (fired[key] != null) firedNext[key] = fired[key]
  }

  for (const p of providers) {
    if (muted.has(p.id)) continue
    for (const w of p.windows || []) {
      const key = alertWindowKey(p.id, w)
      const at = resolveResetEpoch(w)
      if (at == null) continue
      const used = typeof w.used_pct === 'number' ? w.used_pct : null

      if (at <= now) {
        // The snapshot still shows the outgoing instance: its reset time has
        // passed, so the rollover already happened. This is also the path
        // that catches up on resets that occurred while the app was closed.
        const rkey = `${key}:${at}:rollover`
        if (settings.enabled && settings.rollover && fired[rkey] == null) {
          firedNext[rkey] = at
          fires.push({
            key: rkey,
            kind: 'rollover',
            message: alertRolloverMessage(p.name, shortLabel(w), used),
          })
        } else {
          remember(rkey, at)
        }
        continue
      }

      if (settings.enabled && used != null && used <= cap) {
        const list = alertWindowClass(w) === 'weekly' ? leadsWeekly : leadsFiveHour
        const remain = at - now
        for (let i = 0; i < list.length; i++) {
          // Band (next smaller lead, this lead]: exactly one stage is active
          // at any moment, so reopening the app late fires the deepest stage
          // that still applies instead of the whole list at once.
          const lower = i + 1 < list.length ? list[i + 1] : 0
          if (remain <= list[i] && remain > lower) {
            const ekey = `${key}:${at}:${list[i]}`
            if (fired[ekey] == null) {
              firedNext[ekey] = at
              fires.push({
                key: ekey,
                kind: 'expiry',
                message: `${p.name} ${shortLabel(w)} resets in ${fmtAlertRel(remain)} — ${Math.round(100 - used)}% unused`,
              })
            } else {
              remember(ekey, at)
            }
            break
          }
        }
      }

      seenNext[key] = { resets_at: at, used_pct: used ?? 0, label: shortLabel(w) }
    }
  }

  // Instances replaced between ticks: the provider now reports a newer window
  // (or stopped reporting one), and the previously seen instance's reset has
  // passed. The window identity embeds resets_at, so the message reports the
  // outgoing instance even though it is no longer in the payload.
  for (const [key, prev] of Object.entries(seen)) {
    const at = prev?.resets_at
    if (typeof at !== 'number' || !isFinite(at) || at >= now || at < pruneBefore) continue
    const current = seenNext[key]
    if (current && current.resets_at === at) continue
    const rkey = `${key}:${at}:rollover`
    if (fired[rkey] != null || firedNext[rkey] != null) {
      remember(rkey, at)
      continue
    }
    if (!settings.enabled || !settings.rollover) continue
    const providerId = key.slice(0, key.indexOf(':'))
    if (muted.has(providerId)) continue
    const option = PROVIDER_OPTIONS.find((o) => o.id === providerId)
    firedNext[rkey] = at
    fires.push({
      key: rkey,
      kind: 'rollover',
      message: alertRolloverMessage(option?.name || providerId, prev.label || 'window', prev.used_pct),
    })
  }

  // Carry over still-relevant fired entries and drop the rest.
  for (const [key, at] of Object.entries(fired)) {
    if (typeof at === 'number' && isFinite(at) && at >= pruneBefore && firedNext[key] == null) {
      firedNext[key] = at
    }
  }

  return { fires, seenNext, firedNext }
}

function codexResetTooltip(resets) {
  if (!resets) return ''
  const items = Array.isArray(resets.items) ? resets.items : []
  if (items.length) {
    return items
      .map((item) => {
        const title = item.title || 'Full reset'
        const when = formatEpochWhen(item.expires_at)
        return when ? `${title} · expires ${when}` : title
      })
      .join('\n')
  }
  const when = formatEpochWhen(resets.nearest_expires_at)
  const n = resets.available_count || 0
  if (when) return `${n} usage limit reset${n === 1 ? '' : 's'} · nearest expires ${when}`
  return `${n} usage limit reset${n === 1 ? '' : 's'} available`
}

function CodexResetPill({ resets }) {
  const count = resets?.available_count
  if (!count || count < 1) return null
  const label = count === 1 ? '1 reset' : `${count} resets`
  return jsx(Tip, {
    label: codexResetTooltip(resets),
    children: jsx('span', {
      className:
        'shrink-0 rounded-full px-1.5 py-px text-[0.5625rem] font-medium tabular-nums tracking-wide',
      style: {
        color: 'var(--ui-accent)',
        background: 'color-mix(in srgb, var(--ui-accent) 14%, transparent)',
        border: '1px solid color-mix(in srgb, var(--ui-accent) 28%, transparent)',
      },
      children: label,
    }),
  })
}

function resetTooltip(window_) {
  const raw = formatReset(window_.reset_label)
  const at = resolveResetEpoch(window_)
  // `detail` carries the underlying figures behind a percentage, e.g. Venice's
  // "$0.01 of $10.00" — too long for the row, useful on hover.
  const detail = window_.detail ? String(window_.detail) : ''
  const withDetail = (text) => (detail ? `${detail} · ${text}` : text)

  if (at == null) {
    if (!raw) return detail || 'No reset time reported'
    return looksLikeMoney(raw) ? raw : withDetail(`Resets ${raw}`)
  }
  const ms = at * 1000 - Date.now()
  if (ms <= 0) return withDetail('Resetting now')
  const mins = Math.floor(ms / 60_000)
  const rel =
    mins < 60
      ? `${Math.max(1, mins)}m`
      : mins < 48 * 60
        ? `${Math.floor(mins / 60)}h`
        : `${Math.floor(mins / (60 * 24))}d`
  return withDetail(`Resets in ${rel}`)
}

function fetchUsage(rest, force = false) {
  return rest(force ? '/usage?force=true' : '/usage', { timeoutMs: REST_TIMEOUT_MS })
}

async function refreshUsage(rest) {
  const payload = await fetchUsage(rest, true)
  queryClient.setQueryData(QUERY_KEY, payload)
  return payload
}

/** Continuous usage line. Colour carries state; the row text carries the rest. */
const BAR_HEIGHT = '4px'

function UsageBar({ used, ariaLabel }) {
  const pct = Math.max(0, Math.min(100, used))
  const tone = toneFor(pct)

  return jsx('div', {
    role: 'meter',
    'aria-valuemin': 0,
    'aria-valuemax': 100,
    'aria-valuenow': Math.round(pct),
    'aria-label': ariaLabel,
    style: {
      width: '100%',
      height: BAR_HEIGHT,
      borderRadius: '999px',
      background: BAR_TRACK,
      overflow: 'hidden',
    },
    children: jsx('div', {
      style: {
        width: `${pct}%`,
        height: '100%',
        borderRadius: '999px',
        background: tone.fill,
        transition: prefersReducedMotion() ? 'none' : 'width 320ms ease-out',
      },
    }),
  })
}

function WindowRow({ window: w }) {
  const used = w.used_pct ?? 0
  const isBalance = w.id === 'usd_balance' || w.id === 'diem_balance'
  const tone = toneFor(used)
  const label = shortLabel(w)
  const context = isBalance ? '' : formatWhen(w)
  const value = isBalance
    ? formatReset(w.reset_label).replace(/\s*remaining$/i, '') || '—'
    : used >= 100
      ? 'Maxed'
      : // Don't round a live-but-tiny reading down to a flat "0%".
        used > 0 && Math.round(used) === 0
        ? '<1%'
        : `${Math.round(used)}%`
  // A balance isn't "used", and "Maxed used" doesn't parse as English.
  const showsUsed = !isBalance && used < 100

  return jsxs('div', {
    className: 'flex flex-col gap-1 py-1',
    children: [
      jsxs('div', {
        className: 'flex items-baseline gap-1.5',
        children: [
          jsx('span', {
            className: 'min-w-0 flex-1 truncate text-[0.75rem]',
            style: {
              fontWeight: used >= WATCH_AT ? 500 : 450,
              color:
                used >= WATCH_AT
                  ? 'var(--ui-text-primary)'
                  : 'color-mix(in srgb, var(--ui-text-primary) 76%, transparent)',
            },
            children: label,
          }),
          context
            ? jsx(Tip, {
                label: resetTooltip(w),
                children: jsx('span', {
                  className: 'shrink-0 text-[0.625rem] tabular-nums text-(--ui-text-quaternary)',
                  children: context,
                }),
              })
            : null,
          jsxs('span', {
            className: 'shrink-0 text-[0.75rem] font-semibold tabular-nums',
            style: { color: tone.text || 'var(--ui-text-primary)' },
            children: [
              value,
              // "used" stays quiet so the number still leads the row.
              showsUsed
                ? jsx('span', {
                    className: 'text-[0.625rem] text-(--ui-text-quaternary)',
                    style: { fontWeight: 400 },
                    children: ' used',
                  })
                : null,
            ],
          }),
        ],
      }),
      isBalance
        ? null
        : jsx(UsageBar, {
            used,
            ariaLabel: `${label}: ${Math.round(used)} percent used. ${resetTooltip(w)}`,
          }),
    ],
  })
}

/**
 * Connection-health dot beside each provider header.
 *
 * The dot reports what the backend actually verified (a provider-specific
 * authenticated read succeeded recently) — it is NOT a promise that every
 * model/request will infer successfully. Green = recent verification,
 * red = recognized auth/token failure (e.g. dropped OAuth), amber = quota
 * exhausted, gray = unknown/stale. Stale snapshots never render as green.
 *
 * Colours use live theme tokens (not StatusDot). StatusDot's `good` tone maps
 * to `bg-primary`, which is near-white in dark skins — verified would look
 * gray/white instead of green.
 */
const AVAILABILITY_FILL = {
  verified: 'var(--ui-green)',
  auth_error: 'var(--ui-red)',
  exhausted: 'var(--ui-orange)',
  depleted: 'var(--ui-red)',
  unknown: 'color-mix(in srgb, var(--ui-text-primary) 35%, transparent)',
}

function availabilityFill(provider, stale) {
  if (stale) return AVAILABILITY_FILL.unknown
  return AVAILABILITY_FILL[provider?.availability] || AVAILABILITY_FILL.unknown
}

function availabilityLabel(provider, stale) {
  const name = provider?.name || 'Provider'
  const at = provider?.checked_at
    ? ` · ${new Date(provider.checked_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : ''
  if (stale) return `${name} · connection check is stale`
  switch (provider?.availability) {
    case 'verified':
      return `${name} · connection verified${at}`
    case 'auth_error':
      return `${name} · auth failure — re-authenticate${at}`
    case 'exhausted':
      return `${name} · quota exhausted`
    case 'depleted':
      return `${name} · balance depleted — top up or renew`
    default:
      return `${name} · connection unknown`
  }
}

function AvailabilityDot({ provider, stale }) {
  return jsx('span', {
    'aria-hidden': 'true',
    className: 'inline-block size-1.5 shrink-0 rounded-full',
    style: { background: availabilityFill(provider, stale) },
  })
}

function ProviderSection({ provider, stale }) {
  const windows = orderWindows(provider.id, provider.windows || [])
  const hasData = windows.length > 0
  const err = provider.error
  const resets = provider?.capacity?.usage_resets

  return jsxs('section', {
    className: 'flex flex-col gap-0.5',
    children: [
      jsxs('div', {
        className: 'flex items-baseline justify-between gap-2 pt-0.5',
        children: [
          jsx(Tip, {
            label: availabilityLabel(provider, stale),
            children: jsx('h3', {
              // Smaller and more widely tracked than the rows it labels, so
              // headers recede and the quota rows carry the panel.
              className:
                'inline-flex items-center gap-1 text-[0.5625rem] font-semibold uppercase tracking-[0.14em] text-(--ui-text-quaternary)',
              children: [
                jsx(AvailabilityDot, { provider, stale }),
                provider.name,
              ],
            }),
          }),
          provider.id === 'codex' ? jsx(CodexResetPill, { resets }) : null,
        ],
      }),
      hasData
        ? jsx('div', {
            className: 'flex flex-col',
            children: windows.map((w) =>
              jsx(WindowRow, { window: w }, `${provider.id}:${w.id || w.label}`)
            ),
          })
        : jsx('div', {
            className: 'py-1 text-[0.6875rem] text-(--ui-text-quaternary)',
            children: err || 'No plan windows',
          }),
    ],
  })
}

function providersFromPayload(data) {
  if (data?.providers?.length) return data.providers
  if (data?.windows?.length) {
    return [
      {
        id: 'anthropic',
        name: 'Claude Code',
        windows: data.windows,
        error: data.error,
      },
    ]
  }
  return []
}

function worstAcross(providers) {
  let worst = null
  for (const p of providers) {
    for (const w of p.windows || []) {
      // Balances aren't depletion windows — they'd read as 0% and win "worst".
      if (w.id === 'usd_balance' || w.id === 'diem_balance') continue
      if (!worst || (w.used_pct || 0) > (worst.used_pct || 0)) {
        worst = { ...w, provider_name: p.name, provider_id: p.id }
      }
    }
  }
  return worst
}

function useUsage(rest) {
  return useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => fetchUsage(rest, false),
    // Poll every minute against a backend that re-reads the providers every two
    // (see _CACHE_TTL_SEC), so the panel picks up a new snapshot promptly while
    // in-between polls are cheap cache hits.
    refetchInterval: 60_000,
    // Without this React Query stops polling as soon as the window loses focus
    // — exactly when a always-on HUD most needs to stay current.
    refetchIntervalInBackground: true,
    staleTime: 30_000,
    retry: 1,
  })
}

const PROVIDER_OPTIONS = [
  { id: 'anthropic', label: 'Claude Code' },
  { id: 'grok', label: 'Grok' },
  { id: 'codex', label: 'Codex' },
  { id: 'zai', label: 'Z.ai' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'nous', label: 'Nous Research' },
  { id: 'venice', label: 'Venice' },
]

function visibleProviderList(providers) {
  const visible = new Set($visibleProviders.get())
  return providers.filter((provider) => visible.has(provider.id))
}

function SettingsMenu({ storage, providers }) {
  const visible = useValue($visibleProviders)
  const alerts = useValue($alerts)

  const toggleProvider = (id, next) => {
    const current = new Set(visible)
    if (next) current.add(id)
    else current.delete(id)
    const ids = PROVIDER_OPTIONS.map((option) => option.id).filter((id_) => current.has(id_))
    $visibleProviders.set(ids)
    storage.set(PROVIDERS_STORAGE_KEY, ids)
  }

  const setAlertField = (patch) => {
    const next = { ...$alerts.get(), ...patch }
    $alerts.set(next)
    storage.set(ALERTS_STORAGE_KEY, next)
  }

  const commitLeads = (field) => (text) => {
    // Unitless numbers, stored as typed: evaluateAlerts re-normalizes to
    // seconds at read time, so storage stays human-readable ("60", "10, 5").
    const parsed = parseLeadsList(text, 1)
    if (parsed == null) return // invalid input keeps the previous list
    setAlertField({ [field]: parsed })
  }

  const commitCap = (text) => {
    const n = Number(String(text).trim())
    if (!Number.isFinite(n)) return
    setAlertField({ usageCapPct: Math.min(100, Math.max(0, n)) })
  }

  const toggleMute = (id, unmuted) => {
    const set = new Set(alerts.mutedProviders)
    if (unmuted) set.delete(id)
    else set.add(id)
    setAlertField({ mutedProviders: [...set] })
  }

  // Only providers that actually report windows can alert; the list grows as
  // recovered providers start reporting again.
  const alertProviders = (providers || []).filter((p) => (p.windows || []).length > 0)
  const muted = new Set(alerts.mutedProviders)

  const rowClass = 'flex items-center justify-between gap-3'

  return jsxs(Popover, {
    children: [
      jsx(Tip, {
        label: 'LLM Usage settings',
        children: jsx(PopoverTrigger, {
          asChild: true,
          children: jsx('button', {
            type: 'button',
            className: panelBtnClass,
            'data-floating-no-drag': '',
            'aria-label': 'LLM Usage settings',
            children: jsx(Codicon, { name: 'settings-gear', size: '0.75rem' }),
          }),
        }),
      }),
      jsx(PopoverContent, {
        align: 'end',
        side: 'bottom',
        style: { width: '230px', padding: '9px' },
        children: jsxs('div', {
          className: 'flex flex-col gap-2 text-[0.6875rem] text-(--ui-text-secondary)',
          children: [
            jsx('div', {
              className: 'font-medium text-(--ui-text-primary)',
              children: 'Visible providers',
            }),
            ...PROVIDER_OPTIONS.map((option) =>
              jsxs('label', {
                className: rowClass,
                children: [
                  jsx('span', { children: option.label }),
                  jsx(Switch, {
                    id: `llm-usage-provider-${option.id}`,
                    size: 'xs',
                    checked: visible.includes(option.id),
                    onCheckedChange: (next) => toggleProvider(option.id, next),
                  }),
                ],
              }, option.id)
            ),
            jsx('div', {
              className: 'font-medium text-(--ui-text-primary)',
              children: 'Alerts',
            }),
            jsxs('label', {
              className: rowClass,
              children: [
                jsx('span', { children: 'Expiry warnings' }),
                jsx(Switch, {
                  id: 'llm-usage-alerts-enabled',
                  size: 'xs',
                  checked: alerts.enabled,
                  onCheckedChange: (next) => setAlertField({ enabled: next }),
                }),
              ],
            }),
            jsxs('label', {
              className: rowClass,
              children: [
                jsx('span', { children: 'Rollover notices' }),
                jsx(Switch, {
                  id: 'llm-usage-alerts-rollover',
                  size: 'xs',
                  checked: alerts.rollover,
                  onCheckedChange: (next) => setAlertField({ rollover: next }),
                }),
              ],
            }),
            jsxs('div', {
              className: 'flex items-center justify-between gap-2',
              children: [
                jsx('span', {
                  className: 'shrink-0',
                  children: '5h lead (min)',
                }),
                jsx(AlertTextInput, {
                  display: alerts.leadsFiveHourMin.join(', '),
                  placeholder: '60',
                  ariaLabel: 'Minutes before a 5-hour reset to warn, comma-separated',
                  onCommit: commitLeads('leadsFiveHourMin'),
                }),
              ],
            }),
            jsxs('div', {
              className: 'flex items-center justify-between gap-2',
              children: [
                jsx('span', {
                  className: 'shrink-0',
                  children: 'Weekly lead (h)',
                }),
                jsx(AlertTextInput, {
                  display: alerts.leadsWeeklyHours.join(', '),
                  placeholder: '10, 5',
                  ariaLabel: 'Hours before a weekly reset to warn, comma-separated',
                  onCommit: commitLeads('leadsWeeklyHours'),
                }),
              ],
            }),
            jsxs('div', {
              className: 'flex items-center justify-between gap-2',
              children: [
                jsx('span', {
                  className: 'shrink-0',
                  children: 'Warn under % used',
                }),
                jsx(AlertTextInput, {
                  display: String(alerts.usageCapPct),
                  placeholder: '50',
                  width: '52px',
                  ariaLabel: 'Only warn when the window is under this percent used',
                  onCommit: commitCap,
                }),
              ],
            }),
            alertProviders.length
              ? [
                  jsx('div', {
                    key: 'alert-providers-header',
                    className: 'font-medium text-(--ui-text-primary)',
                    children: 'Alert providers',
                  }),
                  ...alertProviders.map((p) =>
                    jsxs('label', {
                      className: rowClass,
                      key: `alert-${p.id}`,
                      children: [
                        jsx('span', { children: p.name }),
                        jsx(Switch, {
                          id: `llm-usage-alert-provider-${p.id}`,
                          size: 'xs',
                          checked: !muted.has(p.id),
                          onCheckedChange: (next) => toggleMute(p.id, next),
                        }),
                      ],
                    })
                  ),
                ]
              : null,
          ],
        }),
      }),
    ],
  })
}

/** Small text field that commits its parsed value on blur/Enter; Escape reverts. */
function AlertTextInput({ display, placeholder, ariaLabel, onCommit, width }) {
  const [draft, setDraft] = useState(null)
  const shown = draft ?? display
  return jsx('input', {
    type: 'text',
    inputMode: 'decimal',
    'aria-label': ariaLabel,
    placeholder,
    className:
      'rounded px-1.5 py-0.5 text-[0.6875rem] tabular-nums text-(--ui-text-primary) outline-none',
    style: {
      width: width || '76px',
      border: '1px solid color-mix(in srgb, var(--ui-text-primary) 18%, transparent)',
      background: 'color-mix(in srgb, var(--ui-text-primary) 4%, transparent)',
    },
    value: shown,
    'data-floating-no-drag': '',
    onChange: (e) => setDraft(e.target.value),
    onBlur: () => {
      if (draft != null && draft !== display) onCommit(draft)
      setDraft(null)
    },
    onKeyDown: (e) => {
      if (e.key === 'Enter') e.currentTarget.blur()
      if (e.key === 'Escape') setDraft(null)
    },
  })
}

const panelBtnClass =
  'grid size-5 place-items-center rounded text-(--ui-text-quaternary) transition-colors hover:bg-(--chrome-action-hover) hover:text-(--ui-text-primary) disabled:opacity-50'

function ResizeHandle({ size, onResize, paneRef }) {
  const drag = useRef(null)

  useEffect(() => {
    const onMove = (event) => {
      if (!drag.current) return
      const next = {
        width: drag.current.startWidth + event.clientX - drag.current.x,
        height: drag.current.startHeight + event.clientY - drag.current.y,
      }
      const clamped = {
        width: Math.max(SIZE_LIMITS.width[0], Math.min(SIZE_LIMITS.width[1], next.width)),
        height: Math.max(SIZE_LIMITS.height[0], Math.min(SIZE_LIMITS.height[1], next.height)),
      }
      drag.current.current = clamped
      onResize(clamped, false, paneRef.current)
    }
    const onUp = () => {
      if (drag.current?.current) onResize(drag.current.current, true, paneRef.current)
      drag.current = null
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [onResize])

  return jsx('button', {
    type: 'button',
    'data-floating-no-drag': '',
    'aria-label': 'Resize LLM Usage window',
    title: 'Resize window',
    onPointerDown: (event) => {
      event.preventDefault()
      event.stopPropagation()
      drag.current = {
        x: event.clientX,
        y: event.clientY,
        startWidth: size.width,
        startHeight: size.height,
        current: size,
      }
    },
    style: {
      position: 'absolute',
      right: '3px',
      bottom: '3px',
      width: '12px',
      height: '12px',
      padding: 0,
      border: 0,
      borderRight: '2px solid color-mix(in srgb, var(--ui-text-primary) 38%, transparent)',
      borderBottom: '2px solid color-mix(in srgb, var(--ui-text-primary) 38%, transparent)',
      borderRadius: '0 0 2px 0',
      background: 'transparent',
      cursor: 'nwse-resize',
    },
  })
}

function UsageBoard({ rest, mode, onClose, onFloat, onModeChange, storage, onResize }) {
  const { data, isLoading, isFetching, error, refetch, isError } = useUsage(rest)
  useValue($visibleProviders)
  const floatingSize = useValue($floatingSize)
  const paneRef = useRef(null)
  const providers = visibleProviderList(providersFromPayload(data))
  const anyWindows = providers.some((p) => (p.windows || []).length > 0)
  const errMsg =
    (error && (error.message || String(error))) || data?.error || null
  const showError = (isError || Boolean(data?.error)) && !anyWindows
  const isPage = mode === 'page'
  const isFloat = mode === 'float'
  const isDocked = mode === 'docked'

  const onRefresh = () => {
    haptic('tap')
    refreshUsage(rest).catch((err) => host.notifyError(err, 'Could not refresh LLM usage'))
  }

  return jsxs('div', {
    ref: paneRef,
    className: cn(
      'relative flex h-full min-h-0 flex-col text-sm',
      isPage ? 'mx-auto w-full max-w-md gap-3 p-5' : 'gap-1.5 p-2'
    ),
    children: [
      // The host's floating-pane header renders only a title and a collapse
      // chevron and ignores declared header actions, so the dock/float switch
      // is an in-panel icon button in this control row for both modes.
      jsxs('div', {
        className: 'flex items-center gap-1.5',
        children: [
          jsx('div', {
            className: 'min-w-0 flex-1 text-[0.6875rem] text-(--ui-text-quaternary)',
            children: isPage
              ? jsxs('div', {
                  children: [
                    jsx('div', {
                      className: 'text-lg font-semibold tracking-tight text-foreground',
                      children: 'LLM Usage',
                    }),
                    jsx('div', {
                      children: 'Account plan windows · not API-key caps',
                    }),
                  ],
                })
              : 'Plan windows',
          }),
          isFetching ? jsx(GlyphSpinner, { className: 'h-3.5 w-3.5 shrink-0' }) : null,
          storage ? jsx(SettingsMenu, { storage, providers: providersFromPayload(data) }) : null,
          isFloat && onModeChange
            ? jsx(Tip, {
                label: 'Dock panel to the right',
                children: jsx('button', {
                  type: 'button',
                  className: panelBtnClass,
                  'data-floating-no-drag': '',
                  'aria-label': 'Dock LLM Usage panel',
                  onClick: () => {
                    haptic('tap')
                    onModeChange('docked')
                  },
                  children: jsx(Codicon, { name: 'layout-sidebar-right', size: '0.75rem' }),
                }),
              })
            : null,
          isDocked && onFloat
            ? jsx(Tip, {
                label: 'Float panel',
                children: jsx('button', {
                  type: 'button',
                  className: panelBtnClass,
                  'aria-label': 'Float LLM Usage panel',
                  onClick: () => {
                    haptic('tap')
                    onFloat()
                  },
                  children: jsx(Codicon, { name: 'multiple-windows', size: '0.75rem' }),
                }),
              })
            : null,
          jsx(Tip, {
            label: 'Refresh (CLI + API, can take ~15s)',
            children: isFloat
              ? jsx('button', {
                  type: 'button',
                  className: panelBtnClass,
                  'aria-label': 'Refresh LLM usage',
                  disabled: isFetching,
                  onClick: onRefresh,
                  children: jsx(Codicon, {
                    name: 'refresh',
                    size: '0.75rem',
                    spinning: isFetching,
                  }),
                })
              : jsx(Button, {
                  size: 'sm',
                  variant: 'ghost',
                  type: 'button',
                  disabled: isFetching,
                  onClick: onRefresh,
                  children: jsxs('span', {
                    className: 'inline-flex items-center gap-1',
                    children: [
                      jsx(Codicon, { name: 'refresh', size: '0.75rem', spinning: isFetching }),
                      'Refresh',
                    ],
                  }),
                }),
          }),
          !isPage && onClose
            ? jsx(Tip, {
                label: 'Close panel (reopen from status bar)',
                children: jsx('button', {
                  type: 'button',
                  className: panelBtnClass,
                  'aria-label': 'Close LLM usage',
                  onClick: () => {
                    haptic('tap')
                    onClose()
                  },
                  children: jsx(Codicon, { name: 'close', size: '0.75rem' }),
                }),
              })
            : null,
        ],
      }),

      isLoading && !data
        ? jsxs('div', {
            className:
              'flex flex-1 flex-col items-center justify-center gap-2 text-(--ui-text-tertiary)',
            children: [
              jsx(GlyphSpinner, { className: 'h-5 w-5' }),
              jsx('span', {
                className: 'text-[0.75rem]',
                children: 'Reading plan windows…',
              }),
            ],
          })
        : null,

      showError
        ? jsx(ErrorState, {
            title: 'Usage unavailable',
            description: errMsg || 'Could not load plan windows.',
            action: jsx(Button, {
              size: 'sm',
              type: 'button',
              onClick: () => {
                haptic('tap')
                void refetch()
              },
              children: 'Retry',
            }),
          })
        : null,

      !isLoading && !showError && !anyWindows
        ? jsx(EmptyState, {
            title: 'No plan windows',
            description: 'No provider reported limits yet.',
          })
        : null,

      anyWindows || (providers.length > 0 && !showError && !isLoading)
        ? jsx(ScrollArea, {
            className: 'min-h-0 flex-1',
            children: jsx('div', {
              className: 'flex flex-col gap-2.5 pr-0.5',
              children: providers.map((p) =>
                jsx(ProviderSection, { provider: p, stale: Boolean(data?.stale) }, p.id)
              ),
            }),
          })
        : null,

      // Footer carries freshness only. It used to echo "Claude · Grok · Codex ·
      // Venice", which is already on screen as the section headers.
      jsxs('div', {
        className: cn(
          'flex items-center justify-between gap-2 pt-0.5',
          'text-[0.5625rem] text-(--ui-text-quaternary)'
        ),
        children: [
          jsx('span', {
            className: 'truncate',
            children: data?.stale ? 'showing last good read' : '',
          }),
          jsx('span', {
            className: 'shrink-0',
            children: data?.refreshed_at
              ? `${data.cached ? 'cached · ' : ''}${formatRefresh(data.refreshed_at)}`
              : '',
          }),
        ],
      }),
      isFloat && onResize ? jsx(ResizeHandle, { size: floatingSize, onResize, paneRef }) : null,
    ],
  })
}

function StatusChip({ rest, onToggle }) {
  const open = useValue($floatingOpen)
  const { data, isFetching, isError } = useUsage(rest)
  useValue($visibleProviders)
  const providers = visibleProviderList(providersFromPayload(data))
  const worst = worstAcross(providers)
  // Chip speaks in used %, same as the panel — it previously showed remaining,
  // so the same quota read "LLM 11%" here and "89%" one click away.
  const label = !worst
    ? isFetching
      ? 'LLM…'
      : isError
        ? 'LLM ?'
        : 'LLM'
    : worst.used_pct >= 100
      ? 'LLM maxed'
      : `LLM ${Math.round(worst.used_pct)}%`
  const chipTone = worst ? toneFor(worst.used_pct) : TONES.calm

  return jsx(Tip, {
    label: open
      ? worst
        ? `${worst.provider_name} ${shortLabel(worst)} · ${Math.round(worst.used_pct)}% used · click to hide`
        : 'Hide LLM usage panel'
      : 'Show LLM usage panel',
    children: jsx('button', {
      type: 'button',
      className: cn(
        'inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem] transition-colors',
        'text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground',
        open ? '' : 'opacity-80'
      ),
      style: { color: chipTone.text || undefined },
      onClick: () => {
        haptic('tap')
        onToggle()
      },
      children: label,
    }),
  })
}

export default {
  id: ID,
  name: 'LLM Usage',
  version: VERSION,
  register(ctx) {
    // Restore last open/closed preference.
    const storedOpen = ctx.storage.get(OPEN_STORAGE_KEY, true)
    $floatingOpen.set(storedOpen !== false)
    const storedMode = ctx.storage.get(MODE_STORAGE_KEY, DEFAULT_PANEL_MODE)
    $panelMode.set(storedMode === 'docked' ? 'docked' : DEFAULT_PANEL_MODE)
    const storedProviders = ctx.storage.get(PROVIDERS_STORAGE_KEY, DEFAULT_VISIBLE_PROVIDERS)
    $visibleProviders.set(
      Array.isArray(storedProviders)
        ? PROVIDER_OPTIONS.map((option) => option.id).filter((id) => storedProviders.includes(id))
        : DEFAULT_VISIBLE_PROVIDERS
    )
    const storedSize = ctx.storage.get(SIZE_STORAGE_KEY, DEFAULT_FLOATING_SIZE)
    $floatingSize.set({
      width:
        Number.isFinite(storedSize?.width)
          ? Math.max(SIZE_LIMITS.width[0], Math.min(SIZE_LIMITS.width[1], storedSize.width))
          : DEFAULT_FLOATING_SIZE.width,
      height:
        Number.isFinite(storedSize?.height)
          ? Math.max(SIZE_LIMITS.height[0], Math.min(SIZE_LIMITS.height[1], storedSize.height))
          : DEFAULT_FLOATING_SIZE.height,
    })
    $alerts.set(normalizeAlerts(ctx.storage.get(ALERTS_STORAGE_KEY, null)))

    /** @type {null | (() => void)} */
    let disposePane = null

    const registerPane = () => {
      if (disposePane) return
      const size = $floatingSize.get()
      const mode = $panelMode.get()
      if (mode === 'docked' && typeof host?.openWorkspace === 'function') {
        // The workspace door CREATES a real right-docked tile (register +
        // revealTreePane). Registering with `placement: 'right'` alone is only
        // a preset hint — on a layout that has never docked this pane there is
        // no remembered tile to claim, so a docked registration renders
        // nowhere and the panel vanishes until the layout happens to gain a
        // matching tile. openWorkspace is the documented door; feature-detect
        // for older desktops and fall back to the old registration below.
        disposePane = host.openWorkspace('llm-usage', {
          dock: { pane: 'workspace', pos: 'right' },
          title: 'LLM Usage',
          render: () =>
            jsx(UsageBoard, {
              rest: ctx.rest,
              mode: 'docked',
              storage: ctx.storage,
              onFloat: () => setPanelMode('float'),
              onClose: () => setOpen(false),
            }),
          onClose: () => {
            // The tab's own ✕: record closed state WITHOUT re-entering the
            // teardown (host already disposed the pane; calling setOpen here
            // would recurse through disposePane → close → onClose).
            $floatingOpen.set(false)
            ctx.storage.set(OPEN_STORAGE_KEY, false)
            disposePane = null
          },
        })
        return
      }
      disposePane = ctx.register({
        // Distinct ids per mode. The host persists its dock layout tree by
        // pane id across sessions, so a shared id lets a remembered dock tile
        // resolve the floating registration and render it a second time
        // (floating layer + dock tile). Keeping 'pane-v2' as the legacy docked
        // id reuses the dock slot a pre-openWorkspace layout may remember;
        // 'pane-float-v1' is fresh so no dock tile can ever claim it.
        // ('pane-v2' itself was versioned once to discard stale off-screen
        // floating geometry.)
        id: mode === 'float' ? 'pane-float-v1' : 'pane-v2',
        area: 'panes',
        title: 'LLM Usage',
        data: {
          placement: mode === 'float' ? 'floating' : 'right',
          anchor: mode === 'float' ? 'top-right' : undefined,
          width: mode === 'float' ? `${size.width}px` : undefined,
          height: mode === 'float' ? `${size.height}px` : undefined,
          headerActions:
            mode === 'float'
              ? [
                  {
                    id: 'dock',
                    label: 'Dock LLM Usage panel',
                    codicon: 'layout-sidebar-right',
                    onClick: () => setPanelMode('docked'),
                  },
                ]
              : undefined,
        },
        render: () =>
          jsx(UsageBoard, {
            rest: ctx.rest,
            mode,
            storage: ctx.storage,
            onResize: mode === 'float' ? resizeFloating : undefined,
            onModeChange: mode === 'float' ? setPanelMode : undefined,
            onFloat: mode === 'docked' ? () => setPanelMode('float') : undefined,
            onClose: () => setOpen(false),
          }),
      })
    }

    const setOpen = (next) => {
      $floatingOpen.set(next)
      ctx.storage.set(OPEN_STORAGE_KEY, next)
      // Registry `when` is not reactive — must re-register to show/hide.
      if (next) {
        registerPane()
      } else if (disposePane) {
        disposePane()
        disposePane = null
      }
    }

    const setPanelMode = (next) => {
      const mode = next === 'docked' ? 'docked' : DEFAULT_PANEL_MODE
      if ($panelMode.get() === mode) return
      $panelMode.set(mode)
      ctx.storage.set(MODE_STORAGE_KEY, mode)
      if (disposePane) {
        disposePane()
        disposePane = null
        registerPane()
      }
    }

    function resizeFloating(next, commit = true, board) {
      const floatingPane = board?.closest?.('[data-floating-pane]')
      if (floatingPane) {
        floatingPane.style.width = `${next.width}px`
        floatingPane.style.height = `${next.height}px`
      }
      if (commit) {
        $floatingSize.set(next)
        ctx.storage.set(SIZE_STORAGE_KEY, next)
      }
    }

    // Mount floating pane if last state was open.
    if ($floatingOpen.get()) {
      setOpen(true)
    }

    ctx.register({
      id: 'page',
      area: ROUTES_AREA,
      data: { path: ROUTE },
      render: () => jsx(UsageBoard, { rest: ctx.rest, mode: 'page', storage: ctx.storage }),
    })

    ctx.register({
      id: 'nav',
      area: SIDEBAR_NAV_AREA,
      data: {
        path: ROUTE,
        label: 'LLM Usage',
        codicon: 'graph',
      },
    })

    ctx.register({
      id: 'chip',
      area: 'statusBar.right',
      order: 125,
      render: () =>
        jsx(StatusChip, {
          rest: ctx.rest,
          onToggle: () => setOpen(!$floatingOpen.get()),
        }),
    })

    ctx.registerMany([
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'llm-usage.open',
          label: 'Show LLM usage panel',
          keywords: ['llm', 'claude', 'grok', 'codex', 'nous', 'venice', 'usage', 'quota'],
          run: () => setOpen(true),
        },
      },
      {
        id: 'hide',
        area: PALETTE_AREA,
        data: {
          id: 'llm-usage.hide',
          label: 'Hide LLM usage panel',
          keywords: ['llm', 'usage', 'close', 'hide'],
          run: () => setOpen(false),
        },
      },
      {
        id: 'page-open',
        area: PALETTE_AREA,
        data: {
          id: 'llm-usage.page',
          label: 'Open LLM usage page',
          keywords: ['llm', 'usage', 'page'],
          run: () => {
            setOpen(true)
            host.navigate(ROUTE)
          },
        },
      },
      {
        id: 'refresh',
        area: PALETTE_AREA,
        data: {
          id: 'llm-usage.refresh',
          label: 'Refresh LLM usage',
          keywords: ['llm', 'claude', 'grok', 'codex', 'nous', 'venice', 'refresh'],
          run: async () => {
            try {
              const payload = await refreshUsage(ctx.rest)
              const providers = visibleProviderList(providersFromPayload(payload))
              const worst = worstAcross(providers)
              host.notify({
                kind: worst && worst.used_pct >= 90 ? 'warning' : 'info',
                message: worst
                  ? `LLM usage refreshed · ${worst.provider_name} ${shortLabel(worst)} ${Math.round(worst.used_pct)}%`
                  : 'LLM usage refreshed',
              })
            } catch (err) {
              host.notifyError(err, 'LLM usage refresh failed')
            }
          },
        },
      },
    ])

    // ── Expiry / rollover notification ticker ─────────────────────────────────
    //
    // Runs every minute for as long as the app runs — including with every
    // pane closed, since the status chip's query (refetchIntervalInBackground)
    // keeps the usage cache warm. When nothing is polling (chip/panes hidden),
    // a direct non-forced fetch covers the gap: it reads the backend's cached
    // snapshot without kicking a fresh provider sweep.
    let alertSeen = ctx.storage.get(ALERT_SEEN_STORAGE_KEY, {}) || {}
    let alertFired = ctx.storage.get(ALERT_FIRED_STORAGE_KEY, {}) || {}
    let alertBusy = false
    let alertPersistedAt = 0

    const persistAlertState = (force) => {
      const nowMs = Date.now()
      if (!force && nowMs - alertPersistedAt < 300_000) return
      alertPersistedAt = nowMs
      try {
        ctx.storage.set(ALERT_SEEN_STORAGE_KEY, alertSeen)
        ctx.storage.set(ALERT_FIRED_STORAGE_KEY, alertFired)
      } catch {
        // A storage hiccup must never kill the ticker — state stays in memory.
      }
    }

    const alertTick = async () => {
      if (alertBusy) return
      alertBusy = true
      try {
        const settings = $alerts.get()
        if (!settings.enabled) {
          // Off means off: drop tracked state so re-enabling starts fresh
          // instead of replaying everything that happened while disabled.
          alertSeen = {}
          alertFired = {}
          return
        }
        let payload = queryClient.getQueryData(QUERY_KEY)
        const refreshedMs = payload?.refreshed_at ? Date.parse(payload.refreshed_at) : 0
        if (!payload || !refreshedMs || Date.now() - refreshedMs > 6 * 60_000) {
          payload = await fetchUsage(ctx.rest, false)
        }
        const providers = providersFromPayload(payload)
        if (!providers.length) return
        const { fires, seenNext, firedNext } = evaluateAlerts({
          providers,
          settings,
          seen: alertSeen,
          fired: alertFired,
          now: Date.now() / 1000,
        })
        alertSeen = seenNext
        alertFired = firedNext
        for (const fire of fires) {
          host.notify({
            kind: fire.kind === 'rollover' ? 'info' : 'warning',
            message: fire.message,
          })
          // The in-app toast only reaches a user who is looking at Hermes.
          // ctx.os.notify is the same Electron pipeline the app's own
          // approval/turn alerts use, and it self-gates to fire only while
          // the window is backgrounded/unfocused — so quota alerts land even
          // when nobody is watching. Silenceable per device under Settings ▸
          // Notifications ▸ "Plugin notifications".
          if (typeof ctx.os?.notify === 'function') {
            try {
              ctx.os.notify({
                title: fire.kind === 'rollover' ? 'Quota window reset' : 'Quota expiring',
                body: fire.message,
              })
            } catch {
              // An OS-notification failure must never affect the in-app toast.
            }
          }
        }
        persistAlertState(fires.length > 0)
      } catch {
        // A failed tick (backend down, network blip) retries next minute.
      } finally {
        alertBusy = false
      }
    }

    if (typeof setInterval === 'function') {
      const timer = setInterval(() => {
        void alertTick()
      }, 60_000)
      ctx.onDispose(() => clearInterval(timer))
    }
    void alertTick()
  },
}
