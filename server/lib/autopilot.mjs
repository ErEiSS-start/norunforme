import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { codeRoot, dataRoot, IS_SEA } from './paths.mjs'
import * as sessionStore from './session.mjs'
import { LepaoClient } from './lp-client.mjs'
import { resolveRunZone, isVersionGate } from './zone.mjs'
import { buildRunTrack } from './runtrack.mjs'
import { analyzeStats, meters } from './sim.mjs'
import { buildStepPlan } from './steps.mjs'
import { SubmitJob, jobs, keyedWithFingerprintRepair } from './submit.mjs'
import { refreshSession, verifySession } from '../../scripts/lib/auth.mjs'

const STATE_FILE = () => path.join(dataRoot(), 'data', 'autopilot.json')

const STEALTH_LUCKY_POOL = [
  2222, 2333, 2520, 2666, 2777, 2888, 2999, 3000,
  3141, 3333, 3456, 3666, 3888, 4000, 4321, 4444, 4567, 4888,
]

const DEFAULT_CONFIG = {
  enabled: false,
  windowStart: '19:00',
  windowEnd: '20:30',
  catchUpDeadline: '22:00',
  goalValidRuns: 30,
  endDate: '2026-12-27',
  minKm: 2.6,
  maxKm: 3.3,
  minSpeed: 2.85,
  maxSpeed: 3.45,
  patterns: ['smooth', 'intervals'],
  stepStyle: 'auto',
  autoRefreshSession: true,
  radar: {
    enabled: true,
    startDate: '2026-12-14',
    probeWindowStart: '21:00',
    probeWindowEnd: '22:00',
    minGapMinutes: 90,
    probeFrequency: 'every_2_days',
  },
}

const DEFAULT_STATE = () => ({
  config: structuredClone(DEFAULT_CONFIG),
  radarState: {
    detectedOpen: false,
    lastProbedDate: '',
    passiveMultiHint: '',
    lastRuleCheckAt: '',
  },
  daily: {},
  quotaSnapshot: {
    checkedAt: '',
    totalValidRuns: null,
    totalValidKm: null,
    todayValidCount: 0,
    todayTotalCount: 0,
    lastTodayEndTs: 0,
    zoneName: '',
    openWindow: '',
    explicitDailyMax: null,
  },
  logs: [],
})

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

export function localDateKey (d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d)
  const y = dt.getFullYear()
  const m = String(dt.getMonth() + 1).padStart(2, '0')
  const day = String(dt.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function parseHm (hm, fallbackMin = 19 * 60) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || '').trim())
  if (!m) return fallbackMin
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return fallbackMin
  }
  return hh * 60 + mm
}

export function fmtHm (totalMin) {
  const clean = clamp(Math.round(Number(totalMin) || 0), 0, 23 * 60 + 59)
  const h = Math.floor(clean / 60)
  const m = clean % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

function parseClockMinutes (v) {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'string') {
    const s = v.trim()
    if (!s || s === '0') return null
    const colon = /^(\d{1,2}):(\d{2})/.exec(s)
    if (colon) {
      const h = Number(colon[1]); const m = Number(colon[2])
      return h >= 0 && h < 24 && m >= 0 && m < 60 ? h * 60 + m : null
    }
    if (/^\d{3,4}$/.test(s)) {
      const h = Number(s.slice(0, s.length - 2))
      const m = Number(s.slice(-2))
      return h >= 0 && h < 24 && m >= 0 && m < 60 ? h * 60 + m : null
    }
  }
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return null
  if (n < 24) return Math.round(n) * 60
  if (n >= 100 && n < 2400) {
    const h = Math.floor(n / 100); const m = n % 100
    return h < 24 && m < 60 ? h * 60 + m : null
  }
  return null
}

function daysBetween (aKey, bKey) {
  if (!aKey || !bKey) return 999
  const pa = aKey.split('-').map(Number)
  const pb = bKey.split('-').map(Number)
  if (pa.length !== 3 || pb.length !== 3) return 999
  const ta = new Date(pa[0], pa[1] - 1, pa[2]).getTime()
  const tb = new Date(pb[0], pb[1] - 1, pb[2]).getTime()
  return Math.round((tb - ta) / 86400000)
}

function hashPickInt (seedStr, lo, hi) {
  const a = Math.min(lo, hi)
  const b = Math.max(lo, hi)
  const digest = crypto.createHash('md5').update(String(seedStr)).digest()
  const val = digest.readUInt32BE(0)
  return a + (val % (b - a + 1))
}

function sanitizeConfig (raw = {}, prev = DEFAULT_CONFIG) {
  const base = { ...DEFAULT_CONFIG, ...prev, radar: { ...DEFAULT_CONFIG.radar, ...(prev?.radar || {}) } }
  const next = { ...base }
  if (typeof raw.enabled === 'boolean') next.enabled = raw.enabled
  if (typeof raw.windowStart === 'string' && /^\d{1,2}:\d{2}$/.test(raw.windowStart.trim())) {
    next.windowStart = fmtHm(parseHm(raw.windowStart, 19 * 60))
  }
  if (typeof raw.windowEnd === 'string' && /^\d{1,2}:\d{2}$/.test(raw.windowEnd.trim())) {
    next.windowEnd = fmtHm(parseHm(raw.windowEnd, 20 * 60 + 30))
  }
  if (parseHm(next.windowEnd) < parseHm(next.windowStart)) {
    next.windowEnd = next.windowStart
  }
  if (typeof raw.catchUpDeadline === 'string' && /^\d{1,2}:\d{2}$/.test(raw.catchUpDeadline.trim())) {
    next.catchUpDeadline = fmtHm(parseHm(raw.catchUpDeadline, 22 * 60))
  }
  if (raw.goalValidRuns !== undefined) next.goalValidRuns = clamp(Math.round(Number(raw.goalValidRuns) || 30), 1, 200)
  if (typeof raw.endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.endDate.trim())) next.endDate = raw.endDate.trim()
  if (raw.minKm !== undefined) next.minKm = +clamp(Number(raw.minKm) || 2.6, 1.5, 9.5).toFixed(2)
  if (raw.maxKm !== undefined) next.maxKm = +clamp(Number(raw.maxKm) || 3.3, next.minKm, 10).toFixed(2)
  if (next.maxKm < next.minKm) next.maxKm = next.minKm
  if (raw.minSpeed !== undefined) next.minSpeed = +clamp(Number(raw.minSpeed) || 2.85, 1.2, 5.5).toFixed(2)
  if (raw.maxSpeed !== undefined) next.maxSpeed = +clamp(Number(raw.maxSpeed) || 3.45, next.minSpeed, 5.6).toFixed(2)
  if (next.maxSpeed < next.minSpeed) next.maxSpeed = next.minSpeed
  if (Array.isArray(raw.patterns)) {
    const valid = raw.patterns.filter((p) => p === 'smooth' || p === 'intervals' || p === 'steady')
    next.patterns = valid.length ? [...new Set(valid)] : ['smooth']
  }
  if (raw.stepStyle === 'auto' || raw.stepStyle === 'stealth_lucky') next.stepStyle = raw.stepStyle
  if (typeof raw.autoRefreshSession === 'boolean') next.autoRefreshSession = raw.autoRefreshSession

  if (raw.radar && typeof raw.radar === 'object') {
    const rr = { ...base.radar }
    if (typeof raw.radar.enabled === 'boolean') rr.enabled = raw.radar.enabled
    if (typeof raw.radar.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.radar.startDate.trim())) {
      rr.startDate = raw.radar.startDate.trim()
    }
    if (typeof raw.radar.probeWindowStart === 'string' && /^\d{1,2}:\d{2}$/.test(raw.radar.probeWindowStart.trim())) {
      rr.probeWindowStart = fmtHm(parseHm(raw.radar.probeWindowStart, 21 * 60))
    }
    if (typeof raw.radar.probeWindowEnd === 'string' && /^\d{1,2}:\d{2}$/.test(raw.radar.probeWindowEnd.trim())) {
      rr.probeWindowEnd = fmtHm(parseHm(raw.radar.probeWindowEnd, 22 * 60))
    }
    if (parseHm(rr.probeWindowEnd) < parseHm(rr.probeWindowStart)) {
      rr.probeWindowEnd = rr.probeWindowStart
    }
    if (raw.radar.minGapMinutes !== undefined) rr.minGapMinutes = clamp(Math.round(Number(raw.radar.minGapMinutes) || 90), 20, 480)
    if (raw.radar.probeFrequency === 'every_day' || raw.radar.probeFrequency === 'every_2_days') {
      rr.probeFrequency = raw.radar.probeFrequency
    }
    next.radar = rr
  }
  return next
}

function loadState () {
  const def = DEFAULT_STATE()
  try {
    const file = STATE_FILE()
    if (!fs.existsSync(file)) return def
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) || {}
    return {
      config: sanitizeConfig(raw.config || {}, DEFAULT_CONFIG),
      radarState: { ...def.radarState, ...(raw.radarState || {}) },
      daily: raw.daily && typeof raw.daily === 'object' ? raw.daily : {},
      quotaSnapshot: { ...def.quotaSnapshot, ...(raw.quotaSnapshot || {}) },
      logs: Array.isArray(raw.logs) ? raw.logs.slice(0, 60) : [],
    }
  } catch {
    return def
  }
}

function saveState (st) {
  try {
    const keys = Object.keys(st.daily || {}).sort()
    if (keys.length > 14) {
      for (const oldKey of keys.slice(0, keys.length - 14)) delete st.daily[oldKey]
    }
    st.logs = (st.logs || []).slice(0, 60)
    const file = STATE_FILE()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(st, null, 2))
  } catch {
  }
}

let state = loadState()
let daemonTimer = null
let runningLock = false
let activeJobId = ''
let lastAuthBlockMs = 0

function pushLog (level, tag, msg, recordId = '') {
  state.logs.unshift({
    id: `ap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    level,
    tag,
    msg: String(msg || ''),
    ...(recordId ? { recordId: String(recordId) } : {}),
  })
  if (state.logs.length > 60) state.logs.length = 60
  saveState(state)
}

export function ensureDayPlan (dateKey = localDateKey()) {
  const cfg = state.config
  const w0 = parseHm(cfg.windowStart, 19 * 60)
  const w1 = Math.max(w0, parseHm(cfg.windowEnd, 20 * 60 + 30))
  const r0 = parseHm(cfg.radar.probeWindowStart, 21 * 60)
  const r1 = Math.max(r0, parseHm(cfg.radar.probeWindowEnd, 22 * 60))

  const cur = state.daily[dateKey] || {
    primaryMinute: -1,
    radarMinute: -1,
    primaryDone: false,
    primaryRecordId: '',
    primaryNote: '',
    radarDone: false,
    radarRecordId: '',
    radarNote: '',
  }

  let changed = false
  const primarySig = `${cfg.windowStart}-${cfg.windowEnd}`
  if (!cur.primaryDone && (cur.primaryMinute < w0 || cur.primaryMinute > w1 || cur.primarySig !== primarySig)) {
    cur.primaryMinute = hashPickInt(`primary|${dateKey}|${primarySig}`, w0, w1)
    cur.primarySig = primarySig
    changed = true
  }
  const radarSig = `${cfg.radar.probeWindowStart}-${cfg.radar.probeWindowEnd}`
  if (!cur.radarDone && (cur.radarMinute < r0 || cur.radarMinute > r1 || cur.radarSig !== radarSig)) {
    cur.radarMinute = hashPickInt(`radar|${dateKey}|${radarSig}`, r0, r1)
    cur.radarSig = radarSig
    changed = true
  }
  if (!state.daily[dateKey] || changed) {
    state.daily[dateKey] = cur
    saveState(state)
  }
  return {
    dateKey,
    primaryMinute: cur.primaryMinute,
    primaryClock: fmtHm(cur.primaryMinute),
    primaryDone: Boolean(cur.primaryDone),
    primaryRecordId: cur.primaryRecordId || '',
    primaryNote: cur.primaryNote || '',
    radarMinute: cur.radarMinute,
    radarClock: fmtHm(cur.radarMinute),
    radarDone: Boolean(cur.radarDone),
    radarRecordId: cur.radarRecordId || '',
    radarNote: cur.radarNote || '',
  }
}

function mulberry32 (seed) {
  let a = seed >>> 0
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function buildVarietyRunPayload ({
  checkpoints = [],
  rules = {},
  config = state.config,
  seed = crypto.randomInt(100000, 999999),
  nowMs = Date.now(),
} = {}) {
  const validCps = (checkpoints || []).filter(
    (c) => c && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)),
  )
  if (!validCps.length) throw new Error('跑区没有可用的打卡点')

  const rng = mulberry32((Number(seed) >>> 0) || 1)
  const pts = validCps.map((c) => [Number(c.lat), Number(c.lng)])
  let loopPath
  if (pts.length === 1) {
    const [cla, clo] = pts[0]
    const latScale = 1 / 111320
    const lngScale = 1 / (111320 * Math.cos((cla * Math.PI) / 180))
    loopPath = []
    for (let i = 0; i < 12; i++) {
      const ang = (i / 12) * Math.PI * 2
      loopPath.push([
        +(cla + Math.sin(ang) * 105 * latScale).toFixed(7),
        +(clo + Math.cos(ang) * 145 * lngScale).toFixed(7),
      ])
    }
    loopPath.push(loopPath[0])
  } else {
    const left = pts.map((_, i) => i)
    const startIdx = Math.floor(rng() * left.length)
    const order = [left.splice(startIdx, 1)[0]]
    while (left.length) {
      const cur = pts[order[order.length - 1]]
      let bestPos = 0
      let bestD = Infinity
      for (let i = 0; i < left.length; i++) {
        const d = meters(cur, pts[left[i]])
        if (d < bestD) { bestD = d; bestPos = i }
      }
      order.push(left.splice(bestPos, 1)[0])
    }
    if (order.length >= 4) {
      const d = (i, j) => meters(pts[order[i]], pts[order[j]])
      let improved = true
      let guard = 0
      while (improved && guard < 80) {
        improved = false; guard++
        for (let i = 1; i < order.length - 1; i++) {
          for (let j = i + 2; j < order.length; j++) {
            const nextJ = (j + 1) % order.length
            if (d(i - 1, j) + d(i, nextJ) + 1e-6 < d(i - 1, i) + d(j, nextJ)) {
              const seg = order.slice(i, j + 1).reverse()
              order.splice(i, seg.length, ...seg)
              improved = true
            }
          }
        }
      }
    }
    if (rng() < 0.5) order.reverse()
    const ordered = order.map((k) => [+pts[k][0].toFixed(7), +pts[k][1].toFixed(7)])
    loopPath = []
    for (let i = 0; i < ordered.length; i++) {
      const a = ordered[i]
      const b = ordered[(i + 1) % ordered.length]
      loopPath.push(a)
      const segM = meters(a, b)
      if (segM > 70) {
        const midLat = (a[0] + b[0]) / 2
        const midLng = (a[1] + b[1]) / 2
        const cosLat = Math.cos((midLat * Math.PI) / 180)
        const vx = (b[1] - a[1]) * 111320 * cosLat
        const vy = (b[0] - a[0]) * 111320
        const len = Math.max(1, Math.hypot(vx, vy))
        const perpM = (rng() - 0.5) * Math.min(20, segM * 0.14)
        loopPath.push([
          +(midLat + ((vx / len) * perpM) / 111320).toFixed(7),
          +(midLng + ((-vy / len) * perpM) / (111320 * cosLat)).toFixed(7),
        ])
      }
    }
    loopPath.push(ordered[0])
  }

  const ruleMinKm = Number(rules?.minDistanceKm || 1.5)
  const ruleMaxKm = Number(rules?.maxDistanceKm || 10)
  const kmLo = Math.max(ruleMinKm + 0.35, Number(config?.minKm || 2.6))
  const kmHi = Math.min(ruleMaxKm - 0.2, Math.max(kmLo + 0.05, Number(config?.maxKm || 3.3)))
  const targetKm = +clamp(kmLo + rng() * (kmHi - kmLo), ruleMinKm + 0.1, ruleMaxKm).toFixed(2)

  const ruleMinPace = Number(rules?.minPaceSec || 540)
  const ruleMaxPace = Number(rules?.maxPaceSec || 180)
  const safeSpLo = Math.max(1.35, 1000 / Math.max(240, ruleMinPace - 25))
  const safeSpHi = Math.min(5.1, 1000 / Math.min(400, ruleMaxPace + 20))
  const cfgSpLo = Math.min(safeSpHi, Math.max(safeSpLo, Number(config?.minSpeed || 2.85)))
  const cfgSpHi = Math.max(cfgSpLo, Math.min(safeSpHi, Number(config?.maxSpeed || 3.45)))
  const baseSpeed = +(cfgSpLo + rng() * (cfgSpHi - cfgSpLo)).toFixed(2)

  const patterns = Array.isArray(config?.patterns) && config.patterns.length ? config.patterns : ['smooth']
  const speedPattern = patterns[Math.floor(rng() * patterns.length)] || 'smooth'
  const speedVariancePct = Math.round(22 + rng() * 16)
  const noisePct = Math.round(7 + rng() * 6)

  const built = buildRunTrack({
    path: loopPath,
    checkpoints: validCps,
    mustHit: validCps.map((c) => String(c.id)),
    targetKm,
    speed: baseSpeed,
    speedPattern,
    speedVariancePct,
    intervalMs: 1800,
    noisePct,
    dwellFrames: 6,
    seed,
  })

  const trackCps = validCps.map((c) => {
    let best = Infinity
    for (const f of built.frames) {
      const d = meters([f.a, f.o], [Number(c.lat), Number(c.lng)])
      if (d < best) best = d
    }
    return { id: String(c.id), name: c.name || '', lat: Number(c.lat), lng: Number(c.lng), hit: best <= 5 }
  })
  const submitStats = analyzeStats(built.frames, built.intervalMs || 1800)

  let stepMode = 'auto'
  let customSteps = null
  const cadenceOffset = Math.round(-8 + rng() * 16)
  if (config?.stepStyle === 'stealth_lucky') {
    const autoPlan = buildStepPlan({
      points: built.frames,
      usedTime: submitStats.durationSec,
      distanceKm: submitStats.distanceKm,
      stepMode: 'auto',
      cadenceOffset,
      seed,
    })
    const candidates = STEALTH_LUCKY_POOL.filter(
      (n) => n >= autoPlan.stepNum * 0.84 && n <= autoPlan.stepNum * 1.16,
    )
    if (candidates.length) {
      stepMode = 'custom'
      customSteps = candidates[Math.floor(rng() * candidates.length)]
    }
  }

  const dtNow = new Date(nowMs)
  const pad = (n) => String(n).padStart(2, '0')
  const startAt = `${dtNow.getFullYear()}-${pad(dtNow.getMonth() + 1)}-${pad(dtNow.getDate())}T${pad(dtNow.getHours())}:${pad(dtNow.getMinutes())}:${pad(dtNow.getSeconds())}`

  return {
    points: built.frames,
    checkpoints: trackCps,
    imageMode: 'auto',
    meta: {
      targetKm,
      previewKm: submitStats.distanceKm,
      paceSec: submitStats.paceSecPerKm,
      baseSpeed,
      speedPattern,
      speedVariancePct,
      stepMode,
      customSteps,
      cadenceOffset,
      seed,
      startAt,
      startMode: 'now',
      pinned: built.hits.map((h) => String(h.id)),
      source: 'autopilot',
      rules,
    },
    summary: {
      distanceKm: submitStats.distanceKm,
      durationSec: submitStats.durationSec,
      paceSecPerKm: submitStats.paceSecPerKm,
      speedPattern,
      baseSpeed,
      stepMode,
      customSteps,
    },
  }
}

async function ensureLiveClient (config) {
  const s = sessionStore.load()
  if (!s.token || !s.uid) {
    const e = new Error('未登录会话，无法自动打卡')
    e.code = 'NO_SESSION'
    throw e
  }
  const c = new LepaoClient(s)
  const probe = await c.myZone().catch((err) => ({ status: -2, info: err.message }))
  if (probe.status === 1) return c

  if ((probe.status === 101 || probe.status === 102) && config.autoRefreshSession) {
    if (s.refresh_token) {
      const rf = await refreshSession(s).catch(() => ({ ok: false }))
      if (rf.ok && rf.token) {
        const nextSess = { ...s, token: rf.token, refresh_token: rf.refresh_token || s.refresh_token }
        const v = await verifySession(nextSess).catch(() => ({ ok: false }))
        if (v.ok) {
          sessionStore.save({ token: nextSess.token, refresh_token: nextSess.refresh_token })
          pushLog('ok', '会话修复', '自动使用 refresh_token 续期会话成功')
          return new LepaoClient(sessionStore.load())
        }
      }
    }
    try {
      const { grabAll } = await import('../../scripts/grab.mjs')
      const g = await grabAll({ dry: false, quiet: true })
      if (g.ok && g.session?.token) {
        pushLog('ok', '会话修复', '已自动从连接设备重抓最新会话 token')
        return new LepaoClient(sessionStore.load())
      }
    } catch {
    }
  }

  const e = new Error(
    probe.status === 102
      ? 'token 已被手机端登录顶号（102），请重新同步会话'
      : `会话失效（status=${probe.status} ${probe.info || ''}）`,
  )
  e.code = probe.status === 102 ? 'AUTH_KICKED' : 'AUTH_FAILED'
  throw e
}

async function inspectUpstreamQuota (client) {
  const s = sessionStore.load()
  const brOut = await keyedWithFingerprintRepair(client, s, { mod: 'Run2/beforeRunV260' })
  client = brOut.client
  const zr = brOut.r || {}
  if (isVersionGate(zr)) throw new Error(zr.info || '服务端提示版本过低')
  const d = zr.dec || {}
  const zone = await resolveRunZone(client, s, d)
  if (!zone.points.length) {
    throw new Error(zone.info || zr.info || '未拉取到跑区打卡点')
  }
  const tr = (d.time_rule_arr && d.time_rule_arr[0]) || {}
  const rules = {
    zoneId: String(zone.zoneId || d.run_zone_id || ''),
    zoneName: String(d.run_zone_name || s.zone_name || ''),
    minDistanceKm: Number(tr.min_distance || 1.5),
    maxDistanceKm: Number(tr.max_distance || 10),
    minPaceSec: Number(tr.min_pace || 540),
    maxPaceSec: Number(tr.max_pace || 180),
    minLogNum: Number(tr.min_log_num || 2),
    pointNumOnline: Number(tr.point_num_online || 2),
    termId: String(d.term_id || ''),
    runStartTime: String(d.run_start_time ?? '0'),
    runEndTime: String(d.run_end_time ?? '0'),
    isCheckTime: Number(d.is_check_time ?? 0) === 1,
  }

  let explicitDailyMax = null
  for (const key of ['day_num', 'day_max_num', 'day_limit', 'every_day_num', 'max_day_num']) {
    const val = Number(tr[key] ?? d[key])
    if (Number.isFinite(val) && val > 0) {
      explicitDailyMax = val
      break
    }
  }
  let passiveHint = ''
  if (explicitDailyMax && explicitDailyMax >= 2) {
    passiveHint = `规则字段显示每日上限 ${explicitDailyMax} 次`
  } else if (Array.isArray(d.time_rule_arr) && d.time_rule_arr.length >= 2) {
    passiveHint = `检测到 ${d.time_rule_arr.length} 个规则时段`
  }

  let totalValidRuns = null
  let totalValidKm = null
  let listRows = []
  const trList = await client.terms().catch(() => null)
  const termId = rules.termId || trList?.dec?.[0]?.term_id || trList?.dec?.[0]?.id || ''
  if (termId) {
    const rr = await client.records(termId, 1).catch(() => null)
    if (rr && rr.status === 1 && rr.dec) {
      totalValidRuns = Number(rr.dec.total_score_num ?? rr.dec.valid_num ?? 0)
      totalValidKm = Number(rr.dec.total_score_distance ?? rr.dec.valid_distance ?? 0)
      listRows = Array.isArray(rr.dec.list) ? rr.dec.list : []
    }
  } else {
    const yr = await client.plain('Run2/allRecordList', {
      visit_uid: client.s.uid,
      year: new Date().getFullYear(),
      page: 1,
    }).catch(() => null)
    if (yr && yr.status === 1 && yr.dec) {
      totalValidRuns = Number(yr.dec.total_score_num ?? 0)
      totalValidKm = Number(yr.dec.total_score_distance ?? 0)
      listRows = Array.isArray(yr.dec.list) ? yr.dec.list : []
    }
  }

  const todayKey = localDateKey()
  let todayValidCount = 0
  let todayTotalCount = 0
  let lastTodayEndTs = 0
  for (const row of listRows) {
    const stTs = Number(row.start_time)
    const dObj = Number.isFinite(stTs) && stTs > 1e8 ? new Date(stTs * 1000) : new Date(row.start_time)
    if (Number.isNaN(dObj.getTime()) || localDateKey(dObj) !== todayKey) continue
    todayTotalCount++
    if (Number(row.record_status) === 1) {
      todayValidCount++
      const endTs = Number(row.end_time) || stTs || 0
      if (endTs > lastTodayEndTs) lastTodayEndTs = endTs
    }
  }

  const openStartMin = parseClockMinutes(rules.runStartTime)
  const openEndMin = parseClockMinutes(rules.runEndTime)
  const openWindow = (rules.isCheckTime && openStartMin !== null && openEndMin !== null)
    ? `${fmtHm(openStartMin)} ~ ${fmtHm(openEndMin)}`
    : '全天开放（不限时段）'

  state.quotaSnapshot = {
    checkedAt: new Date().toISOString(),
    totalValidRuns,
    totalValidKm,
    todayValidCount,
    todayTotalCount,
    lastTodayEndTs,
    zoneName: rules.zoneName,
    openWindow,
    explicitDailyMax,
  }
  state.radarState.lastRuleCheckAt = new Date().toISOString()
  if (passiveHint) state.radarState.passiveMultiHint = passiveHint
  if (todayValidCount >= 2 || (explicitDailyMax && explicitDailyMax >= 2)) {
    state.radarState.detectedOpen = true
  }
  saveState(state)

  return { client, rules, checkpoints: zone.points, snapshot: state.quotaSnapshot }
}

function timingViolationReason (durationSec, rules, nowMs = Date.now()) {
  const slack = 115
  const nowSec = Math.floor(nowMs / 1000)
  const startSec = nowSec - Math.max(60, Math.round(durationSec)) - slack
  if (localDateKey(new Date(startSec * 1000)) !== localDateKey(new Date(nowSec * 1000))) {
    return '当前刚过零点，按跑程倒推开跑时刻会落到昨天，将跨天判无效，已推迟等待时段合适再跑'
  }
  if (rules?.isCheckTime) {
    const openMin = parseClockMinutes(rules.runStartTime)
    const closeMin = parseClockMinutes(rules.runEndTime)
    if (openMin !== null && closeMin !== null && closeMin > openMin) {
      const sd = new Date(startSec * 1000)
      const ed = new Date(nowSec * 1000)
      const sMin = sd.getHours() * 60 + sd.getMinutes()
      const eMin = ed.getHours() * 60 + ed.getMinutes()
      if (sMin < openMin || eMin > closeMin) {
        return `当前时刻会超出跑区开放时段（${fmtHm(openMin)}~${fmtHm(closeMin)}）`
      }
    }
  }
  return ''
}

async function runJobToCompletion (job) {
  jobs.set(job.id, job)
  if (jobs.size > 40) {
    for (const [k, v] of jobs) {
      if (v.state !== 'running') {
        jobs.delete(k)
        if (jobs.size <= 40) break
      }
    }
  }
  await job.run()
  return job.toJSON()
}

export async function executeAutoRun ({ reason = 'auto_daily' } = {}) {
  if (runningLock) return { started: false, busy: true, jobId: activeJobId }
  runningLock = true
  const isRadar = reason === 'auto_radar' || reason === 'manual_radar'
  const tag = isRadar ? '配额雷达' : '每日托管'
  const dateKey = localDateKey()
  ensureDayPlan(dateKey)

  try {
    const client = await ensureLiveClient(state.config)
    const { rules, checkpoints, snapshot } = await inspectUpstreamQuota(client)

    if (snapshot.totalValidRuns !== null && snapshot.totalValidRuns >= state.config.goalValidRuns) {
      state.config.enabled = false
      saveState(state)
      pushLog('ok', '目标达成', `本学期有效次数已达 ${snapshot.totalValidRuns}/${state.config.goalValidRuns} 次，自动托管已自动停止`)
      return { started: false, finished: true, goalReached: true }
    }

    if (reason === 'auto_daily' && snapshot.todayValidCount >= 1) {
      state.daily[dateKey].primaryDone = true
      state.daily[dateKey].primaryNote = '检测到今日已有有效记录'
      saveState(state)
      pushLog('info', tag, `今日已有 ${snapshot.todayValidCount} 次有效成绩，今日主打卡自动标记完成`)
      return { started: false, skipped: true }
    }

    const payload = buildVarietyRunPayload({ checkpoints, rules, config: state.config })
    const timeErr = timingViolationReason(payload.summary.durationSec, rules)
    if (timeErr) {
      pushLog('warn', tag, timeErr)
      return { started: false, deferred: true, reason: timeErr }
    }

    const jobId = `auto_${Date.now().toString(36)}`
    activeJobId = jobId
    const job = new SubmitJob(jobId, payload)
    pushLog(
      'info',
      tag,
      `开始生成并提交：${payload.summary.distanceKm.toFixed(2)} km · ${payload.summary.speedPattern} (${payload.summary.baseSpeed} m/s) · ${payload.summary.stepMode === 'custom' ? `${payload.summary.customSteps} 步靓号` : '拟真步频'}`,
    )

    const result = await runJobToCompletion(job)
    const stopStep = (result.steps || []).find((s) => s.step === 'stop')
    const stopDetail = stopStep?.detail || ''

    if (result.state === 'done' && result.verdict?.pass) {
      if (isRadar) {
        state.daily[dateKey].radarDone = true
        state.daily[dateKey].radarRecordId = result.recordId || ''
        state.daily[dateKey].radarNote = '成功补到今日第 2 次'
        state.radarState.lastProbedDate = dateKey
        state.radarState.detectedOpen = true
        pushLog('ok', tag, `雷达命中！学校已放开第 2 次配额，成功补记 ${payload.summary.distanceKm.toFixed(2)} km`, result.recordId)
      } else {
        state.daily[dateKey].primaryDone = true
        state.daily[dateKey].primaryRecordId = result.recordId || ''
        state.daily[dateKey].primaryNote = `有效 ${payload.summary.distanceKm.toFixed(2)} km`
        pushLog('ok', tag, `今日打卡成功并计入有效成绩（${payload.summary.distanceKm.toFixed(2)} km · ${stopDetail.slice(0, 60)}）`, result.recordId)
      }
      await inspectUpstreamQuota(client).catch(() => null)
    } else if (result.state === 'done' && !result.verdict?.pass) {
      const failText = (result.verdict?.reasons || []).join('；') || stopDetail
      if (isRadar) {
        state.daily[dateKey].radarDone = true
        state.daily[dateKey].radarRecordId = result.recordId || ''
        state.daily[dateKey].radarNote = `暂未放开：${failText}`
        state.radarState.lastProbedDate = dateKey
        pushLog('info', tag, `今日探测结束，学校暂未放开第 2 次（${failText}）`, result.recordId)
      } else if (/已达上限|上限/.test(failText)) {
        state.daily[dateKey].primaryDone = true
        state.daily[dateKey].primaryRecordId = result.recordId || ''
        state.daily[dateKey].primaryNote = '服务端回报今日次数已达上限'
        pushLog('info', tag, `服务端回报今日次数已达上限（可能今日已在手机端跑过）`, result.recordId)
      } else {
        pushLog('warn', tag, `记录已提交但未计入有效：${failText}`, result.recordId)
      }
    } else {
      const errMsg = (result.verdict?.reasons || []).join('；') || stopDetail || '提交过程异常'
      pushLog('err', tag, `执行失败：${errMsg}`)
    }

    saveState(state)
    return { started: true, jobId, result }
  } catch (e) {
    if (e.code === 'NO_SESSION' || e.code === 'AUTH_KICKED' || e.code === 'AUTH_FAILED') {
      lastAuthBlockMs = Date.now()
    }
    pushLog('err', tag, e.message || String(e))
    return { started: false, error: e.message || String(e) }
  } finally {
    runningLock = false
    activeJobId = ''
  }
}

export async function tick () {
  if (!state.config.enabled || runningLock) return
  if (Date.now() - lastAuthBlockMs < 15 * 60 * 1000) return

  const now = new Date()
  const dateKey = localDateKey(now)
  const curMin = now.getHours() * 60 + now.getMinutes()
  const day = ensureDayPlan(dateKey)

  if (dateKey > state.config.endDate) {
    state.config.enabled = false
    saveState(state)
    pushLog('info', '自动停止', `已过截止日期 ${state.config.endDate}，自动托管已停止`)
    return
  }

  if (
    state.quotaSnapshot.totalValidRuns !== null &&
    state.quotaSnapshot.totalValidRuns >= state.config.goalValidRuns
  ) {
    state.config.enabled = false
    saveState(state)
    pushLog('ok', '目标达成', `本学期有效次数已达 ${state.quotaSnapshot.totalValidRuns}/${state.config.goalValidRuns} 次，自动托管已停止`)
    return
  }

  const endWindowMin = Math.max(
    parseHm(state.config.windowEnd, 20 * 60 + 30),
    parseHm(state.config.catchUpDeadline, 22 * 60),
  )

  if (!day.primaryDone) {
    if (curMin >= day.primaryMinute && curMin <= endWindowMin) {
      await executeAutoRun({ reason: 'auto_daily' })
    }
    return
  }

  const rCfg = state.config.radar
  if (rCfg.enabled && day.primaryDone && !day.radarDone && dateKey >= rCfg.startDate) {
    const gapSinceProbe = daysBetween(state.radarState.lastProbedDate, dateKey)
    const freqOk =
      state.radarState.detectedOpen ||
      rCfg.probeFrequency === 'every_day' ||
      gapSinceProbe >= 2

    if (!freqOk) return

    const rEnd = parseHm(rCfg.probeWindowEnd, 22 * 60) + 30
    if (curMin >= day.radarMinute && curMin <= rEnd) {
      const nowSec = Math.floor(Date.now() / 1000)
      const lastEnd = Number(state.quotaSnapshot.lastTodayEndTs || 0)
      if (lastEnd > 0 && nowSec - lastEnd < (rCfg.minGapMinutes || 90) * 60) {
        return
      }
      await executeAutoRun({ reason: 'auto_radar' })
    }
  }
}

export function startDaemon () {
  if (daemonTimer) return
  ensureDayPlan()
  daemonTimer = setInterval(() => {
    tick().catch((e) => {
      pushLog('err', '后台调度', e.message || String(e))
    })
  }, 30000)
  daemonTimer.unref?.()
}

export async function triggerManual (mode = 'check_rules', port = 8787) {
  if (mode === 'check_rules') {
    if (runningLock) throw new Error('后台正在执行打卡任务，请稍后再刷新')
    const client = await ensureLiveClient(state.config)
    const out = await inspectUpstreamQuota(client)
    pushLog(
      'info',
      '规则检查',
      `有效 ${out.snapshot.totalValidRuns ?? '--'} 次（今日 ${out.snapshot.todayValidCount} 次）· 跑区 ${out.snapshot.zoneName || '-'} · 时段 ${out.snapshot.openWindow}`,
    )
    return getStatus(port)
  }
  if (mode === 'daily' || mode === 'radar_probe') {
    if (runningLock) return getStatus(port)
    const reason = mode === 'radar_probe' ? 'manual_radar' : 'manual_daily'
    void executeAutoRun({ reason })
    return { ...getStatus(port), running: true }
  }
  return getStatus(port)
}

export function updateConfig (patch = {}, port = 8787) {
  const prevEnabled = state.config.enabled
  state.config = sanitizeConfig(patch, state.config)
  if (state.config.enabled && !prevEnabled) {
    lastAuthBlockMs = 0
    const plan = ensureDayPlan()
    pushLog(
      'ok',
      '托管开启',
      `已启用每日自动花样打卡，今日随机计划时刻：${plan.primaryClock}${state.config.radar.enabled ? `（雷达 ${state.config.radar.startDate} 起 ${plan.radarClock} 试探第 2 次）` : ''}`,
    )
  } else if (!state.config.enabled && prevEnabled) {
    pushLog('info', '托管暂停', '已手动暂停后台自动打卡')
  }
  ensureDayPlan()
  saveState(state)
  return getStatus(port)
}

export function getStatus (port = 8787) {
  const todayPlan = ensureDayPlan()
  return {
    config: state.config,
    radarState: state.radarState,
    todayPlan,
    quotaSnapshot: state.quotaSnapshot,
    logs: state.logs,
    running: runningLock,
    activeJobId: activeJobId || '',
    port,
  }
}

export function buildStartupScript (port = 8787) {
  const rootDir = codeRoot()
  const cmd = IS_SEA
    ? `"${process.execPath}" --port ${port}`
    : `cmd /c cd /d "${rootDir}" && node server/index.mjs --port ${port}`
  const escaped = cmd.replace(/"/g, '""')
  const content = [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run "${escaped}", 0, False`,
    '',
  ].join('\r\n')
  return {
    filename: 'lepao-autostart.vbs',
    content,
    startupFolderHint: '按 Win + R 输入 shell:startup 回车，把下载的 .vbs 文件拖入该文件夹即可开机无黑窗后台自启',
  }
}
