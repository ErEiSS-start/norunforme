import {
  currentDemoSchool,
  demoProfile,
  demoSchoolByInput,
  demoSession,
  type DemoSchool,
} from '../lib/demo'
import { analyzeTrack, haversine, trackLength, type Analysis, type TrackPoint } from './track'
import { buildStepPlan } from '../lib/steps'
import type {
  AdbConnectResult,
  DeviceRunCreated,
  DeviceRunState,
  DeviceStatus,
  DiagnosticItem,
  FridaDetail,
  HealthInfo,
  ImageMode,
  OverwriteThumbnailResponse,
  PreviewRequest,
  PreviewResponse,
  RecordDetail,
  RecordPage,
  RunRecord,
  SessionPayload,
  SpeedPattern,
  SubmitCreated,
  SubmitStatus,
  SubmittedTrackSummary,
  Term,
  ThumbnailPreviewResponse,
  TimeCheck,
  TokenScanResult,
  TrackBlock,
  TrackCheckpoint,
  TrackPointDTO,
  TrackStats,
  Verdict,
  ZonePayload,
  AutopilotConfig,
  AutopilotStatus,
  StartupScriptInfo,
} from './types'

const DT = 3

const RULES = {
  minDistanceKm: 1.5,
  maxDistanceKm: 10,
  minPaceSec: 540,
  maxPaceSec: 180,
  minLogNum: 2,
  pointNumOnline: 4,
  runStartTime: '04:00',
  runEndTime: '23:00',
  isCheckTime: true,
}

const TERMS: Term[] = [
  { term_id: '1', term_name: '2026-2027 学年第一学期', status: 'active' },
  { term_id: '2', term_name: '2025-2026 学年第二学期', status: 'closed' },
]

function schoolOf(ctx?: { query?: URLSearchParams; body?: Record<string, unknown> } | null): DemoSchool {
  const q = ctx?.query?.get('school')
  if (q) return demoSchoolByInput(q)
  const b = ctx?.body?.school
  if (b !== undefined && b !== null && String(b).trim() !== '') return demoSchoolByInput(b)
  return currentDemoSchool()
}

function zoneNameOf(school: DemoSchool): string {
  return school.zoneName || `${school.name} · 学生跑区`
}

function checkpointsOf(school: DemoSchool) {
  return school.checkpoints.map((cp) => ({ id: cp.id, name: cp.name, lat: cp.lat, lng: cp.lng }))
}

function sessionOf(school: DemoSchool) {
  return demoSession(school)
}

function profileOf(school: DemoSchool) {
  return demoProfile(school)
}

function clone<T>(v: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(v)
    } catch {
    }
  }
  return JSON.parse(JSON.stringify(v)) as T
}

function prng(seed: number): () => number {
  let s = (seed || 1) >>> 0
  return () => {
    s ^= s << 13
    s >>>= 0
    s ^= s >> 17
    s ^= s << 5
    s >>>= 0
    return s / 4294967296
  }
}

function round(v: number, digits = 2): number {
  const p = Math.pow(10, digits)
  return Math.round(v * p) / p
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function isoAt(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(
    d.getMinutes(),
  )}:${pad2(d.getSeconds())}`
}

function hashString(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

interface GenOptions {
  targetKm: number
  paceSec: number
  baseSpeed?: number
  speedPattern?: SpeedPattern
  speedVariancePct?: number
  path?: Array<[number, number]>
  seed: number
  startAt: number
}

interface GenResult extends TrackBlock {
  startAt: number
  baseSpeed: number
  speedPattern: SpeedPattern
  speedVariancePct: number
}

function normalizePattern(v: unknown): SpeedPattern {
  return v === 'intervals' || v === 'steady' ? v : 'smooth'
}

function generateTrack(opts: GenOptions, school: DemoSchool = currentDemoSchool()): GenResult {
  const targetM = Math.max(0.3, opts.targetKm) * 1000
  const targetBaseSpeed = opts.baseSpeed && opts.baseSpeed > 0
    ? Math.min(5.6, Math.max(1.2, opts.baseSpeed))
    : 1000 / Math.max(160, opts.paceSec)
  const pattern = normalizePattern(opts.speedPattern)
  const variancePct = pattern === 'steady'
    ? 5
    : Math.min(45, Math.max(5, Number(opts.speedVariancePct) || 20))
  const varAmp = variancePct / 100
  const rand = prng(opts.seed)
  const ph1 = rand() * Math.PI * 2
  const ph2 = rand() * Math.PI * 2
  const ph3 = rand() * Math.PI * 2
  const baseCycles = pattern === 'intervals'
    ? Math.max(3, Math.min(18, Math.round(opts.targetKm * 2)))
    : Math.max(2, Math.min(12, Math.round(opts.targetKm * 1.4)))
  const c1 = Math.max(1.4, baseCycles * (0.68 + rand() * 0.68))
  const c2 = c1 * (1.65 + rand() * 1.15)
  const c3 = c1 * (2.9 + rand() * 1.7)
  const w1 = 0.42 + rand() * 0.26
  const w2 = 0.22 + rand() * 0.2
  const w3 = Math.max(0.1, 1 - w1 - w2)
  const surgeCenter = 0.18 + rand() * 0.64
  const surgeWidth = 0.06 + rand() * 0.1
  const surgeSign = rand() < 0.5 ? 1 : -1
  const surgeAmp = 0.22 + rand() * 0.25
  const intervalSharp = 1.9 + rand() * 1.5
  const intervalSkew = (rand() - 0.5) * 0.42
  const rawWave = (u: number): number => {
    const s1 = Math.sin(u * Math.PI * 2 * c1 + ph1)
    const s2 = Math.sin(u * Math.PI * 2 * c2 + ph2)
    const s3 = Math.sin(u * Math.PI * 2 * c3 + ph3)
    const bump = surgeSign * surgeAmp * Math.exp(-(((u - surgeCenter) / surgeWidth) ** 2))
    return w1 * s1 + w2 * s2 + w3 * s3 + bump
  }
  let wavePeak = 0.001
  for (let k = 0; k <= 80; k++) wavePeak = Math.max(wavePeak, Math.abs(rawWave(k / 80)))
  const estDuration = Math.max(30, targetM / targetBaseSpeed)

  const drawn = (opts.path || []).filter(
    (q) => Array.isArray(q) && q.length >= 2 && Number.isFinite(Number(q[0])) && Number.isFinite(Number(q[1])),
  )
  const usePath = drawn.length >= 2
  const segs: Array<{ a: [number, number]; b: [number, number]; d: number; start: number }> = []
  let pathTotal = 0
  if (usePath) {
    for (let i = 1; i < drawn.length; i++) {
      const d = haversine(drawn[i - 1][0], drawn[i - 1][1], drawn[i][0], drawn[i][1])
      segs.push({ a: drawn[i - 1], b: drawn[i], d, start: pathTotal })
      pathTotal += d
    }
  }
  const pathPointAt = (dist: number): [number, number] => {
    if (pathTotal <= 0) return drawn[0] ?? [school.center.lat, school.center.lng]
    const loop = pathTotal * 2
    let d = ((dist % loop) + loop) % loop
    if (d > pathTotal) d = loop - d
    for (const g of segs) {
      if (d <= g.start + g.d) {
        const t = g.d === 0 ? 0 : (d - g.start) / g.d
        return [g.a[0] + (g.b[0] - g.a[0]) * t, g.a[1] + (g.b[1] - g.a[1]) * t]
      }
    }
    return drawn[drawn.length - 1]
  }

  const latM = 111320
  const lngM = 111320 * Math.cos((school.center.lat * Math.PI) / 180)
  const aM = school.rx * lngM
  const bM = school.ry * latM

  let theta = rand() * Math.PI * 2
  let driftLat = 0
  let driftLng = 0
  let traveled = 0
  let posM = 0
  let t = 0
  let guard = 0
  let ou = 0

  const points: TrackPointDTO[] = []
  const hit = new Set<string>()

  const firstCoord: [number, number] = usePath
    ? pathPointAt(0)
    : [school.center.lat + school.ry * Math.sin(theta), school.center.lng + school.rx * Math.cos(theta)]
  let prevLat = firstCoord[0]
  let prevLng = firstCoord[1]

  while (traveled < targetM && guard < 40000) {
    guard++
    const u = Math.min(1.5, t / estDuration)
    ou = 0.88 * ou + (rand() - 0.5) * 0.65
    let factor = 1
    if (pattern === 'intervals') {
      const sq = Math.tanh(intervalSharp * (Math.sin(u * Math.PI * 2 * c1 + ph1) + intervalSkew)) / Math.tanh(intervalSharp)
      factor = 1 + varAmp * sq + 0.025 * ou
    } else if (pattern === 'smooth') {
      const w = rawWave(u) / wavePeak
      factor = 1 + varAmp * w * 0.92 + Math.min(0.08, varAmp * 0.25) * ou
    } else {
      factor = 1 + 0.045 * (0.55 * (rawWave(u) / wavePeak) + 0.45 * ou)
    }
    const taper = u < 0.025
      ? 0.92 + 0.08 * (u / 0.025)
      : u > 0.975 && u <= 1
        ? 0.92 + 0.08 * ((1 - u) / 0.025)
        : 1
    const speed = Math.min(6.3, Math.max(0.65, targetBaseSpeed * factor * taper))

    driftLat = driftLat * 0.82 + (rand() - 0.5) * 0.0000125
    driftLng = driftLng * 0.82 + (rand() - 0.5) * 0.0000145

    let baseLat: number
    let baseLng: number
    if (usePath && pathTotal >= 20) {
      ;[baseLat, baseLng] = pathPointAt(posM)
    } else {
      baseLat = school.center.lat + school.ry * Math.sin(theta)
      baseLng = school.center.lng + school.rx * Math.cos(theta)
    }
    const lat = round(baseLat + driftLat, 6)
    const lng = round(baseLng + driftLng, 6)

    const stepM = haversine(prevLat, prevLng, lat, lng)
    traveled += stepM
    prevLat = lat
    prevLng = lng

    const point: TrackPointDTO = { a: lat, o: lng, s: round(speed, 2) }

    school.checkpoints.forEach((cp, idx) => {
      if (hit.has(cp.id)) return
      if (haversine(lat, lng, cp.lat, cp.lng) <= 22) {
        hit.add(cp.id)
        point.p = idx + 1
      }
    })

    points.push(point)

    const advance = speed * DT
    posM += advance
    const arcPerRad = Math.sqrt((aM * Math.sin(theta)) ** 2 + (bM * Math.cos(theta)) ** 2)
    theta += advance / Math.max(20, arcPerRad)
    t += DT

    if (points.length > 12000) break
  }

  if (points.length < 2) {
    points.push({ a: school.center.lat, o: school.center.lng + school.rx, s: round(targetBaseSpeed, 2) })
  }

  const durationSec = Math.max(1, (points.length - 1) * DT)
  const analysis = analyzeTrack(points as TrackPoint[], { time: durationSec })
  const safe: Analysis = analysis ?? {
    points: points.length,
    distance: 0,
    rawDistance: 0,
    smoothDistance: 0,
    gpsNoisePct: 0,
    duration: durationSec,
    pace: '--',
    speed: { avg: 0, max: 0, std: 0, min: 0 },
    maxAccel: 0,
    autocorr: 0,
    speedAutocorr: 0,
    stoppedRatio: 0,
    checkpointHits: 0,
    segments: [],
    speedSeries: [],
  }

  const distanceKm = round(safe.distance, 2)
  const stats: TrackStats = {
    distanceKm,
    durationSec,
    paceSecPerKm: distanceKm > 0 ? Math.round(durationSec / distanceKm) : 0,
    minSpeed: round(safe.speed.min, 2),
    maxSpeed: round(safe.speed.max, 2),
    avgSpeed: durationSec > 0 ? round((distanceKm * 1000) / durationSec, 2) : 0,
    speedStd: round(safe.speed.std, 2),
    pointCount: points.length,
    noisePct: round(Math.abs(safe.gpsNoisePct), 1),
  }

  const paceSec = stats.paceSecPerKm
  const durationOk = durationSec >= 240 && durationSec <= 10800
  const noiseOk = stats.noisePct >= 1.2 && stats.noisePct <= 18

  const diagnostics: DiagnosticItem[] = [
    {
      key: 'pace',
      label: '配速区间',
      level: paceSec >= RULES.maxPaceSec && paceSec <= RULES.minPaceSec ? 'pass' : 'warn',
      value: `${Math.floor(paceSec / 60)}'${pad2(paceSec % 60)}"`,
      detail:
        paceSec >= RULES.maxPaceSec && paceSec <= RULES.minPaceSec
          ? '落在跑区允许的 3\'00" ~ 9\'00" 区间'
          : '超出跑区允许的配速区间，可能判无效',
    },
    {
      key: 'speed_std',
      label: '速度波动',
      level: safe.speed.std > 0.08 ? 'pass' : 'warn',
      value: `${round(safe.speed.std, 2)} m/s`,
      detail: safe.speed.std > 0.08 ? '存在自然起伏，符合真实跑动特征' : '速度过于均匀，特征偏机械',
    },
    {
      key: 'max_speed',
      label: '最高速度',
      level: safe.speed.max < 12 ? 'pass' : 'fail',
      value: `${round(safe.speed.max, 2)} m/s`,
      detail: safe.speed.max < 12 ? '未超过人类极限 12 m/s' : '超过人类极限，判定为异常轨迹',
    },
    {
      key: 'accel',
      label: '最大加速度',
      level: safe.maxAccel < 10 ? 'pass' : 'fail',
      value: `${round(safe.maxAccel, 2)} m/s²`,
      detail: safe.maxAccel < 10 ? '加减速连续，无跳变' : '存在瞬时跳变，加速度异常',
    },
    {
      key: 'autocorr',
      label: '轨迹连续性',
      level: safe.speedAutocorr > 0.2 ? 'pass' : safe.speedAutocorr > 0 ? 'warn' : 'fail',
      value: `${round(safe.speedAutocorr, 3)}`,
      detail:
        safe.speedAutocorr > 0.2
          ? '速度自相关 > 0.2，轨迹连贯'
          : safe.speedAutocorr > 0
            ? '速度自相关偏低，建议复核'
            : '速度自相关为负，轨迹跳变明显',
    },
    {
      key: 'gps_noise',
      label: 'GPS 噪声',
      level: noiseOk ? 'pass' : stats.noisePct < 1.2 ? 'warn' : 'fail',
      value: `${stats.noisePct}%`,
      detail: noiseOk
        ? '原始/平滑距离偏差在真实 GPS 范围内'
        : stats.noisePct < 1.2
          ? '过于平滑，真实设备不会如此干净'
          : '噪声过大，疑似轨迹拼接',
    },
    {
      key: 'duration',
      label: '时长合理性',
      level: durationOk ? 'pass' : 'warn',
      value: `${Math.floor(durationSec / 60)} 分 ${pad2(durationSec % 60)} 秒`,
      detail: durationOk ? '时长与里程、配速自洽' : '时长与里程不匹配，需人工复核',
    },
  ]

  const checkpoints: TrackCheckpoint[] = school.checkpoints.map((cp) => ({
    id: cp.id,
    lat: cp.lat,
    lng: cp.lng,
    name: cp.name,
    hit: hit.has(cp.id),
  }))

  return {
    points,
    checkpoints,
    stats,
    diagnostics,
    startAt: opts.startAt,
    baseSpeed: round(targetBaseSpeed, 2),
    speedPattern: pattern,
    speedVariancePct: variancePct,
  }
}

function buildVerdict(diagnostics: DiagnosticItem[]): Verdict {
  const bad = diagnostics.filter((d) => d.level !== 'pass')
  return {
    pass: diagnostics.every((d) => d.level !== 'fail') && bad.filter((d) => d.level === 'warn').length <= 2,
    reasons: bad.map((d) => `${d.label}：${d.detail}`),
  }
}

function mockClock(ts: number): string {
  const d = new Date(ts * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function mockTimeCheck(startAt: number, usedTime: number, startMode: 'now' | 'at'): TimeCheck {
  const now = Math.floor(Date.now() / 1000)
  const spanSlack = 115
  const wanted = Math.floor(startAt / 1000)
  const used = Math.max(60, Math.round(usedTime))
  const exact = startMode === 'at' && wanted > 0
  const startTs = exact ? wanted : now - used - spanSlack
  const endTs = exact ? wanted + used + spanSlack : now
  return {
    startAt: startTs,
    endAt: endTs,
    usedTime: used,
    spanSlack,
    startText: mockClock(startTs),
    endText: mockClock(endTs),
    mode: exact ? 'at' : 'now',
    note: exact
      ? `按「开始时间」${mockClock(startTs)} 起跑，${mockClock(endTs)} 停表`
      : `以当前时刻为锚倒推：${mockClock(startTs)} 起跑、${mockClock(endTs)} 停表`,
  }
}

interface RecordSeed {
  record: RunRecord
  seed: number
}

function buildRecords(): RecordSeed[] {
  const rand = prng(20261104)
  const out: RecordSeed[] = []
  const base = Date.now() - 2 * 3600 * 1000

  for (let i = 0; i < 23; i++) {
    const daysAgo = i * 2 + Math.floor(rand() * 2)
    const hour = 6 + Math.floor(rand() * 15)
    const start = new Date(base - daysAgo * 86400000)
    start.setHours(hour, Math.floor(rand() * 60), 0, 0)
    const km = round(1.6 + rand() * 3.6, 2)
    const paceSec = Math.round(300 + rand() * 130)
    const used = Math.round(km * paceSec)
    const statusRoll = rand()
    const status = statusRoll > 0.16 ? 1 : statusRoll > 0.07 ? 0 : 2
    const score = status === 1 ? Math.round(72 + rand() * 26) : Math.round(40 + rand() * 30)

    out.push({
      seed: hashString(`record-${i}`) || i + 7,
      record: {
        id: `R${260001 + i}`,
        start_time: isoAt(start.getTime()),
        end_time: isoAt(start.getTime() + used * 1000),
        distance: km,
        used_time: used,
        record_status: status,
        run_score: score,
        title: hour < 9 ? '晨间跑步' : hour < 15 ? '午间跑步' : hour < 19 ? '傍晚跑步' : '晚间跑步',
      },
    })
  }
  return out
}

const RECORDS = buildRecords()

function recordTotals(list: RunRecord[], all: RunRecord[]) {
  const valid = all.filter((r) => Number(r.record_status) === 1)
  return {
    total_num: all.length,
    total_score_num: valid.length,
    total_distance: round(
      all.reduce((a, r) => a + (Number(r.distance) || 0), 0),
      2,
    ),
    total_score_distance: round(
      valid.reduce((a, r) => a + (Number(r.distance) || 0), 0),
      2,
    ),
    list,
  }
}

function recordsForTerm(termId: string): RecordSeed[] {
  if (termId === '2') return RECORDS.slice(0, 9)
  return RECORDS
}

function detailForId(id: string, school: DemoSchool = currentDemoSchool()): RecordDetail {
  const found = RECORDS.find((r) => r.record.id === id)
  const seed = found?.seed ?? (hashString(id) || 1234)
  const startAt = found ? new Date(found.record.start_time).getTime() : Date.now() - 86400000
  const km = found?.record.distance ?? 3.2
  const used = found?.record.used_time ?? 1180
  const paceSec = Math.max(180, Math.min(540, Math.round(used / Math.max(0.5, km))))
  const track = generateTrack({ targetKm: km, paceSec, seed, startAt }, school)

  const record = found
    ? { ...found.record }
    : {
        id,
        start_time: isoAt(startAt),
        end_time: isoAt(startAt + used * 1000),
        distance: km,
        used_time: used,
        record_status: 1,
        run_score: 88,
        title: '历史记录',
      }

  const stepPlan = buildStepPlan({
    points: track.points,
    usedTime: track.stats.durationSec,
    distanceKm: track.stats.distanceKm,
    stepMode: 'auto',
    seed,
  })

  return {
    record: {
      ...record,
      step_num: stepPlan.stepNum,
      step_info: stepPlan.stepInfo,
      run_zone_name: zoneNameOf(school),
    },
    track: {
      points: track.points,
      checkpoints: track.checkpoints,
      stats: track.stats,
      diagnostics: track.diagnostics,
    },
  }
}

const submissions = new Map<string, { createdAt: number; submittedTrack?: SubmittedTrackSummary }>()

const SUBMIT_STEPS: Array<{ step: string; label: string; ms: number; detail: string }> = [
  { step: 'session', label: '校验会话', ms: 42, detail: 'token / uid 有效，服务端返回 200' },
  { step: 'upload', label: '上传轨迹文件', ms: 268, detail: '变速轨迹已加密上传，OSS 返回 204' },
  { step: 'before', label: '开始跑步', ms: 312, detail: 'beforeRunV260 返回当前跑区与规则' },
  { step: 'points', label: '逐点注入轨迹', ms: 1240, detail: '按采样间隔上报全部变速轨迹点' },
  { step: 'end', label: '结束跑步', ms: 286, detail: 'endRun 返回记录 ID' },
  { step: 'verify', label: '回查记录', ms: 174, detail: '记录已入库，当前状态：待审核' },
]

//⁠​‌‌‌​​‌‌‍​‌‌​‌​​‌‍​‌‌​​‌‌‌‍​​‌​‌‌‌‌‍​​‌‌​​​‌‍​‌‌‌‌‌​​‍​​‌‌‌​​‌‍​​‌‌‌​​​‍​​‌‌​‌​‌‍​‌‌​​‌​​‍​​‌‌​‌‌​‍​‌‌​​‌‌​‍​‌‌​​‌​​‍​‌‌​​‌​‌‍​​‌‌​‌​‌‍​​‌‌‌​​‌‍​‌‌​​​‌​‍​​‌‌​‌‌​‍​​‌‌​‌​‌‍​​‌‌‌​​​‍​​‌‌‌​​​‍​​‌‌​​‌‌‍⁣
function submitStatusOf(id: string): SubmitStatus {
  const job = submissions.get(id)
  const createdAt = job?.createdAt ?? Date.now()
  const elapsed = Date.now() - createdAt

  let cursor = 0
  let done = 0
  for (const s of SUBMIT_STEPS) {
    cursor += s.ms
    if (elapsed >= cursor) done++
  }
  const finished = done >= SUBMIT_STEPS.length
  const st = job?.submittedTrack

  return {
    state: finished ? 'done' : 'running',
    steps: SUBMIT_STEPS.slice(0, Math.max(1, done)).map((s, i) => ({
      step: s.step,
      label: s.label,
      state: 'ok' as const,
      detail: i === SUBMIT_STEPS.length - 1 && !finished
        ? '等待响应…'
        : s.step === 'upload' && st
          ? `变速轨迹已加密上传（${st.pointCount} 点 · 速度 ${st.minSpeed}~${st.maxSpeed} m/s）${st.imageNote ? ' + ' + st.imageNote : ''}，OSS 返回 204`
          : s.step === 'end' && st?.stepNum !== undefined
            ? `endRun 返回记录 ID · 步数 ${st.stepNum}（均频 ${st.avgCadence ?? 0}/分）`
            : s.detail,
      ms: s.ms,
    })),
    verdict: { pass: true, reasons: [] },
    recordId: finished ? 'R260001' : undefined,
    submittedTrack: finished ? job?.submittedTrack : undefined,
  }
}

const deviceRuns = new Map<
  string,
  { total: number; distanceKm: number; startedAt: number; stopped: boolean }
>()

function deviceRunState(id: string): DeviceRunState {
  const run = deviceRuns.get(id)
  if (!run) {
    return {
      id,
      state: 'failed',
      injected: 0,
      total: 0,
      distanceKm: 0,
      elapsedSec: 0,
      log: ['未找到该运行任务'],
    }
  }
  const elapsedMs = run.stopped ? 0 : Date.now() - run.startedAt
  const ratePerSec = Math.max(4, Math.ceil(run.total / 90))
  const injected = run.stopped
    ? Math.min(run.total, Math.round(run.total * 0.35))
    : Math.min(run.total, Math.floor((elapsedMs / 1000) * ratePerSec))
  const ratio = run.total > 0 ? injected / run.total : 0
  const state: DeviceRunState['state'] = run.stopped
    ? 'stopped'
    : injected >= run.total
      ? 'done'
      : 'running'

  const log: string[] = [`[adb] 已连接设备模拟器，开始注入 ${run.total} 个轨迹点`]
  const milestones = [0.25, 0.5, 0.75, 1]
  milestones.forEach((m, i) => {
    if (ratio >= m) {
      log.push(`[inject] 已注入 ${Math.round(run.total * m)} / ${run.total} 点（${Math.round(m * 100)}%）`)
    }
  })
  if (state === 'done') log.push('[done] 全部轨迹点注入完成')
  if (state === 'stopped') log.push('[stop] 收到停止指令，注入已中止')

  return {
    id,
    state,
    injected,
    total: run.total,
    distanceKm: round(run.distanceKm * ratio, 2),
    elapsedSec: Math.round(elapsedMs / 1000),
    log,
  }
}

interface Ctx {
  method: string
  pathname: string
  query: URLSearchParams
  body: Record<string, unknown>
}

type Handler = (ctx: Ctx) => unknown

const routes: Array<{ method: string; pattern: RegExp; handler: Handler }> = [
  {
    method: 'POST',
    pattern: /^\/api\/session$/,
    handler: (ctx) => {
      const school = schoolOf(ctx)
      return clone<SessionPayload>({ session: sessionOf(school), profile: profileOf(school) })
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/session$/,
    handler: (ctx) => {
      const school = schoolOf(ctx)
      return clone<SessionPayload>({ session: sessionOf(school), profile: profileOf(school), alive: true, status: 200 })
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/session$/,
    handler: () => ({
      cleared: true,
      hadSession: true,
      purged: [],
      fileRemoved: true,
      fileEmptied: false,
      fileExists: false,
    }),
  },
  {
    method: 'GET',
    pattern: /^\/api\/session\/health$/,
    handler: (ctx) => {
      const school = schoolOf(ctx)
      return { alive: true, status: 1, info: `本地演示会话（${school.name}）` }
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/session\/sync$/,
    handler: (ctx) => {
      const school = schoolOf(ctx)
      return clone<SessionPayload>({
        session: sessionOf(school),
        profile: profileOf(school),
        alive: true,
        status: 1,
        source: 'device',
        tokenInfo: { prefix: 'DEMO0000…DEMO', source: 'demo', mtime: '', confidence: 'demo' },
      })
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/session\/scan$/,
    handler: (ctx) => {
      const school = schoolOf(ctx)
      const s = sessionOf(school)
      return clone<TokenScanResult>({
        ok: true,
        serial: 'emulator-5554',
        root: true,
        privateReadable: true,
        uid: s.uid,
        total: 1,
        candidates: [
          {
            token: s.token,
            prefix: `${String(s.token).slice(0, 8)}…${String(s.token).slice(-4)}`,
            source: 'files/mmkv/setting',
            mtime: '演示数据',
            confidence: 'key',
            key: 'access_token',
            status: 1,
            info: '',
            uid: s.uid,
            alive: true,
          },
        ],
        recommended: {
          token: s.token,
          prefix: `${String(s.token).slice(0, 8)}…${String(s.token).slice(-4)}`,
          source: 'files/mmkv/setting',
          mtime: '演示数据',
        },
        hint: '演示模式：只读扫描不会改动任何会话',
      })
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/session\/refresh$/,
    handler: (ctx) => {
      const school = schoolOf(ctx)
      return clone<SessionPayload>({
        session: sessionOf(school),
        profile: profileOf(school),
        refreshed: true,
        source: 'refresh',
      })
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/terms$/,
    handler: () => clone<Term[]>(TERMS),
  },
  {
    method: 'GET',
    pattern: /^\/api\/records$/,
    handler: (ctx) => {
      const termId = ctx.query.get('term_id') ?? TERMS[0].term_id
      const page = Math.max(1, Number(ctx.query.get('page') ?? 1) || 1)
      const pageSize = Math.max(1, Math.min(100, Number(ctx.query.get('pageSize') ?? 10) || 10))
      const all = recordsForTerm(termId).map((r) => r.record)
      const start = (page - 1) * pageSize
      const slice = all.slice(start, start + pageSize)
      return clone<RecordPage>(recordTotals(slice, all))
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/records\/([^/]+)\/thumbnail$/,
    handler: (ctx) => {
      const parts = ctx.pathname.split('/')
      const id = decodeURIComponent(parts[parts.length - 2] ?? 'R260001')
      const det = detailForId(id, schoolOf(ctx))
      const mode: ImageMode = ctx.body.mode === 'custom' ? 'custom' : 'auto'
      const objectKey = typeof ctx.body.objectKey === 'string' && ctx.body.objectKey.trim()
        ? ctx.body.objectKey.trim()
        : `Public/Upload/pic/run_photo_screenshotImage/2026-12-02/318/demo_${id}.png`

      let previewDataUrl = typeof ctx.body.customFileImg === 'string' ? ctx.body.customFileImg : ''
      if (mode === 'auto' || !previewDataUrl) {
        const w = 420; const h = 420
        const canvas = document.createElement('canvas')
        canvas.width = w; canvas.height = h
        const g = canvas.getContext('2d')
        const pts = det.track.points
        if (g && pts.length >= 2) {
          g.fillStyle = '#f4f3ef'; g.fillRect(0, 0, w, h)
          g.strokeStyle = '#e5e7eb'; g.lineWidth = 1
          for (let k = 0; k <= w; k += 42) {
            g.beginPath(); g.moveTo(k, 0); g.lineTo(k, h); g.stroke()
            g.beginPath(); g.moveTo(0, k); g.lineTo(w, k); g.stroke()
          }
          const lats = pts.map((p) => p.a); const lngs = pts.map((p) => p.o)
          const minLat = Math.min(...lats); const maxLat = Math.max(...lats)
          const minLng = Math.min(...lngs); const maxLng = Math.max(...lngs)
          const pad = 42
          const spanLat = Math.max(1e-5, maxLat - minLat)
          const spanLng = Math.max(1e-5, maxLng - minLng)
          const scale = Math.min((w - pad * 2) / spanLng, (h - pad * 2) / spanLat)
          const ox = (w - spanLng * scale) / 2; const oy = (h - spanLat * scale) / 2
          const sx = (lo: number) => ox + (lo - minLng) * scale
          const sy = (la: number) => h - (oy + (la - minLat) * scale)
          g.lineCap = 'round'; g.lineJoin = 'round'
          g.strokeStyle = '#20c659'; g.lineWidth = 4.2
          g.beginPath()
          pts.forEach((p, idx) => { if (idx === 0) g.moveTo(sx(p.o), sy(p.a)); else g.lineTo(sx(p.o), sy(p.a)) })
          g.stroke()
        }
        previewDataUrl = canvas.toDataURL('image/png')
      }
      const publicUrl = `https://data.lptiyu.com/${objectKey}`
      return clone<OverwriteThumbnailResponse>({
        replaced: true,
        mode,
        objectKey,
        source: 'demo',
        publicUrl,
        cacheBustUrl: previewDataUrl,
        status: 200,
        bytes: Math.round((previewDataUrl.length * 3) / 4),
        previewDataUrl,
      })
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/records\/([^/]+)$/,
    handler: (ctx) => {
      const id = decodeURIComponent(ctx.pathname.split('/').pop() ?? '')
      const det = detailForId(id, schoolOf(ctx))
      const objectKey = `Public/Upload/pic/run_photo_screenshotImage/2026-12-02/318/demo_${id}.png`
      return clone<RecordDetail>({
        ...det,
        thumbnail: {
          objectKey,
          publicUrl: `https://data.lptiyu.com/${objectKey}`,
          source: 'demo',
        },
      })
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/zone$/,
    handler: (ctx) => {
      const school = schoolOf(ctx)
      return clone<ZonePayload>({
        zone: { id: school.zoneId, name: zoneNameOf(school) },
        rules: { ...RULES, minLogNum: school.minLogNum },
        checkpoints: checkpointsOf(school),
      })
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/track\/preview$/,
    handler: (ctx) => {
      const body = ctx.body as Partial<PreviewRequest>
      const school = schoolOf(ctx)
      const targetKm = Math.min(10, Math.max(1.5, Number(body.targetKm) || 3))
      const baseSpeed = body.baseSpeed && Number(body.baseSpeed) > 0
        ? Math.min(5.6, Math.max(1.2, Number(body.baseSpeed)))
        : undefined
      const paceSec = baseSpeed
        ? Math.round(1000 / baseSpeed)
        : Math.min(900, Math.max(160, Number(body.paceSec) || 330))
      const speedPattern = normalizePattern(body.speedPattern)
      const speedVariancePct = Math.min(45, Math.max(5, Number(body.speedVariancePct) || 20))
      const seed =
        body.seed === null || body.seed === undefined
          ? Math.floor(Math.random() * 900000) + 100000
          : Number(body.seed) || 1
      const startMs = body.startAt ? new Date(String(body.startAt)).getTime() : Date.now()
      const startAt = Number.isFinite(startMs) ? startMs : Date.now()
      const track = generateTrack(
        { targetKm, paceSec, baseSpeed, speedPattern, speedVariancePct, path: body.path, seed, startAt },
        school,
      )
      const timeCheck = mockTimeCheck(startAt, track.stats.durationSec, body.startMode === 'at' ? 'at' : 'now')
      const stepPlan = buildStepPlan({
        points: track.points,
        usedTime: track.stats.durationSec,
        distanceKm: track.stats.distanceKm,
        stepMode: body.stepMode ?? 'auto',
        customSteps: body.customSteps ?? null,
        cadenceOffset: body.cadenceOffset ?? 0,
        seed,
      })
      const resp: PreviewResponse = {
        points: track.points,
        checkpoints: track.checkpoints,
        stats: track.stats,
        diagnostics: track.diagnostics,
        verdict: buildVerdict(track.diagnostics),
        seed,
        baseSpeed: track.baseSpeed,
        speedPattern: track.speedPattern,
        speedVariancePct: track.speedVariancePct,
        stepPlan,
        timeCheck,
      }
      return clone<PreviewResponse>(resp)
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/track\/thumbnail$/,
    handler: ({ body }) => {
      const pts = (Array.isArray(body.points) ? body.points : []) as TrackPointDTO[]
      const cps = (Array.isArray(body.checkpoints) ? body.checkpoints : []) as TrackCheckpoint[]
      const w = Math.min(640, Math.max(240, Number(body.width) || 420))
      const h = Math.min(640, Math.max(240, Number(body.height) || 420))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const g = canvas.getContext('2d')
      if (g && pts.length >= 2) {
        g.fillStyle = '#f4f3ef'
        g.fillRect(0, 0, w, h)
        g.strokeStyle = '#e5e7eb'
        g.lineWidth = 1
        for (let k = 0; k <= w; k += 42) {
          g.beginPath(); g.moveTo(k, 0); g.lineTo(k, h); g.stroke()
          g.beginPath(); g.moveTo(0, k); g.lineTo(w, k); g.stroke()
        }
        const lats = pts.map((p) => p.a)
        const lngs = pts.map((p) => p.o)
        const minLat = Math.min(...lats); const maxLat = Math.max(...lats)
        const minLng = Math.min(...lngs); const maxLng = Math.max(...lngs)
        const pad = 42
        const spanLat = Math.max(1e-5, maxLat - minLat)
        const spanLng = Math.max(1e-5, maxLng - minLng)
        const scale = Math.min((w - pad * 2) / spanLng, (h - pad * 2) / spanLat)
        const ox = (w - spanLng * scale) / 2
        const oy = (h - spanLat * scale) / 2
        const sx = (lo: number) => ox + (lo - minLng) * scale
        const sy = (la: number) => h - (oy + (la - minLat) * scale)
        g.lineCap = 'round'; g.lineJoin = 'round'
        g.strokeStyle = '#149442'; g.lineWidth = 5.4
        g.beginPath()
        pts.forEach((p, idx) => { if (idx === 0) g.moveTo(sx(p.o), sy(p.a)); else g.lineTo(sx(p.o), sy(p.a)) })
        g.stroke()
        g.strokeStyle = '#20c659'; g.lineWidth = 4
        g.stroke()
        const drawDot = (x: number, y: number, r: number, color: string) => {
          g.fillStyle = '#ffffff'; g.beginPath(); g.arc(x, y, r + 1.5, 0, Math.PI * 2); g.fill()
          g.fillStyle = color; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill()
          g.fillStyle = '#ffffff'; g.beginPath(); g.arc(x, y, r * 0.36, 0, Math.PI * 2); g.fill()
        }
        cps.filter((c) => c.hit).forEach((c) => drawDot(sx(c.lng), sy(c.lat), 5.6, '#16a34a'))
        drawDot(sx(pts[0].o), sy(pts[0].a), 6.4, '#15803d')
        drawDot(sx(pts[pts.length - 1].o), sy(pts[pts.length - 1].a), 6.4, '#10b981')
      }
      const dataUrl = canvas.toDataURL('image/png')
      return clone<ThumbnailPreviewResponse>({
        dataUrl,
        bytes: Math.round((dataUrl.length * 3) / 4),
        width: w,
        height: h,
        zoom: 16,
        tilesOk: 4,
        tilesTotal: 4,
      })
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/submit$/,
    handler: ({ body }) => {
      const createdAt = Date.now()
      const submitId = `sub_${createdAt.toString(36)}_${submissions.size.toString(36)}`
      const submitted = body.submittedTrack as SubmittedTrackSummary | undefined
      const mode: ImageMode = body.imageMode === 'custom' ? 'custom' : 'auto'
      const hasCustom = typeof body.customFileImg === 'string' && body.customFileImg.startsWith('data:image/')
      const hasRec = typeof body.customRecordImg === 'string' && body.customRecordImg.startsWith('data:image/')
      const imageNote = (mode === 'custom' && hasCustom ? '自定义缩略图已上传' : '自动合成地图缩略图已上传') +
        (hasRec ? ' + 附加运动照片已上传' : '')
      submissions.set(submitId, {
        createdAt,
        submittedTrack: submitted ? clone({ ...submitted, imageMode: mode, imageNote }) : undefined,
      })
      return clone<SubmitCreated>({ submitId })
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/submit\/([^/]+)$/,
    handler: (ctx) => {
      const id = decodeURIComponent(ctx.pathname.split('/').pop() ?? '')
      return clone<SubmitStatus>(submitStatusOf(id))
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/device\/status$/,
    handler: () =>
      clone<DeviceStatus>({
        adb: true,
        serial: 'emulator-5554',
        devices: [{ serial: 'emulator-5554', state: 'device', model: 'SDY_AN00', tcp: true }],
        frida: true,
        fridaDetail: { ready: true, reason: 'ok', server: true, port: true, client: true, serverPid: 4242, appPid: 4243 },
        appForeground: 'com.lptiyu.run/.MainActivity',
        appPid: 4243,
        windowOpen: null,
        now: Date.now(),
        runWindow: [RULES.runStartTime, RULES.runEndTime],
        bridge: { up: false, port: 8790 },
      }),
  },
  {
    method: 'POST',
    pattern: /^\/api\/device\/connect$/,
    handler: (ctx) =>
      clone<AdbConnectResult>({
        ok: true,
        target: String(ctx.body.host ?? 'emulator-5554'),
        text: 'demo: already connected',
        serial: 'emulator-5554',
      }),
  },
  {
    method: 'POST',
    pattern: /^\/api\/device\/run$/,
    handler: (ctx) => {
      const points = Array.isArray(ctx.body.points) ? (ctx.body.points as unknown[]) : []
      const total = Math.max(points.length, 1)
      let km = 0
      if (points.length > 1) {
        const pts = points as TrackPoint[]
        km = round(trackLength(pts) / 1000, 2)
      }
      const runId = `run_${Date.now().toString(36)}`
      deviceRuns.set(runId, {
        total,
        distanceKm: km || 3.02,
        startedAt: Date.now(),
        stopped: false,
      })
      return clone<DeviceRunCreated>({ runId })
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/device\/run\/([^/]+)$/,
    handler: (ctx) => {
      const id = decodeURIComponent(ctx.pathname.split('/').pop() ?? '')
      return clone<DeviceRunState>(deviceRunState(id))
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/device\/run\/([^/]+)\/stop$/,
    handler: (ctx) => {
      const parts = ctx.pathname.split('/')
      const id = decodeURIComponent(parts[parts.length - 2] ?? '')
      const run = deviceRuns.get(id)
      if (run) run.stopped = true
      return { ok: true }
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/device\/devices$/,
    handler: () =>
      clone({
        ok: true,
        list: [{ serial: 'emulator-5554', state: 'device', model: 'SDY_AN00', tcp: true }],
        adbDetail: null,
      }),
  },
  {
    method: 'POST',
    pattern: /^\/api\/device\/(probe|frida\/start|frida\/stop)$/,
    handler: () =>
      clone<FridaDetail>({
        ready: true,
        reason: 'demo: frida 未真正注入，仅演示状态',
        server: true,
        port: true,
        client: true,
        serverPid: 4242,
        appPid: 4243,
        serial: 'emulator-5554',
      }),
  },
  {
    method: 'GET',
    pattern: /^\/api\/health$/,
    handler: () => ({ ok: true, version: '1.4.0-demo' }) as HealthInfo,
  },
  {
    method: 'GET',
    pattern: /^\/api\/autopilot$/,
    handler: () => clone<AutopilotStatus>(demoAutopilotState()),
  },
  {
    method: 'POST',
    pattern: /^\/api\/autopilot\/config$/,
    handler: (ctx) => {
      const b = ctx.body as Partial<AutopilotConfig>
      demoAutopilot = {
        ...demoAutopilot,
        ...b,
        radar: { ...demoAutopilot.radar, ...(b.radar ?? {}) },
      }
      demoAutopilotLogs.unshift({
        id: `demo_${Date.now()}`,
        at: new Date().toISOString(),
        level: 'info',
        tag: '演示模式',
        msg: demoAutopilot.enabled ? '已开启每日托管配置（演示）' : '已更新并保存托管配置（演示）',
      })
      return clone<AutopilotStatus>(demoAutopilotState())
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/autopilot\/trigger$/,
    handler: (ctx) => {
      const mode = String(ctx.body.mode || 'check_rules')
      demoAutopilotLogs.unshift({
        id: `demo_${Date.now()}`,
        at: new Date().toISOString(),
        level: mode === 'radar_probe' ? 'ok' : 'info',
        tag: mode === 'radar_probe' ? '配额雷达' : mode === 'daily' ? '每日托管' : '规则检查',
        msg:
          mode === 'radar_probe'
            ? '演示：雷达试探第 2 次配额模拟通过'
            : mode === 'daily'
              ? '演示：已模拟生成今日花样轨迹并提交'
              : '演示：当前跑区 06:00 ~ 22:30，已有效 5 次',
        recordId: mode !== 'check_rules' ? 'R260001' : undefined,
      })
      return clone<AutopilotStatus>(demoAutopilotState())
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/autopilot\/startup-script$/,
    handler: () =>
      clone<StartupScriptInfo>({
        filename: 'lepao-autostart.vbs',
        content: 'Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "lepao.exe", 0, False\r\n',
        startupFolderHint: 'Win + R 输入 shell:startup 回车，把 .vbs 文件拖进去即可开机后台运行',
      }),
  },
]

let demoAutopilot: AutopilotConfig = {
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

const demoAutopilotLogs: AutopilotStatus['logs'] = [
  {
    id: 'demo_init',
    at: new Date().toISOString(),
    level: 'info',
    tag: '演示模式',
    msg: '等待用户开启每日自动花样托管与配额雷达',
  },
]

function demoAutopilotState(): AutopilotStatus {
  const now = new Date()
  const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  return {
    config: demoAutopilot,
    radarState: {
      detectedOpen: false,
      lastProbedDate: '',
      passiveMultiHint: '',
      lastRuleCheckAt: new Date().toISOString(),
    },
    todayPlan: {
      dateKey: key,
      primaryMinute: 19 * 60 + 42,
      primaryClock: '19:42',
      primaryDone: false,
      primaryRecordId: '',
      primaryNote: '',
      radarMinute: 21 * 60 + 26,
      radarClock: '21:26',
      radarDone: false,
      radarRecordId: '',
      radarNote: '',
    },
    quotaSnapshot: {
      checkedAt: new Date().toISOString(),
      totalValidRuns: 5,
      totalValidKm: 13.84,
      todayValidCount: 0,
      todayTotalCount: 0,
      lastTodayEndTs: 0,
      zoneName: '演示跑区',
      openWindow: '06:00 ~ 22:30',
      explicitDailyMax: 1,
    },
    logs: demoAutopilotLogs.slice(0, 30),
    running: false,
    activeJobId: '',
    port: 8787,
  }
}

export function mockResolve<T>(
  method: string,
  url: string,
  body: unknown,
): T | undefined {
  const raw = String(url ?? '')
  const qIndex = raw.indexOf('?')
  const pathname = qIndex >= 0 ? raw.slice(0, qIndex) : raw
  const query = new URLSearchParams(qIndex >= 0 ? raw.slice(qIndex + 1) : '')
  const ctx: Ctx = {
    method: method.toUpperCase(),
    pathname,
    query,
    body: body && typeof body === 'object' ? (body as Record<string, unknown>) : {},
  }

  for (const route of routes) {
    if (route.method !== ctx.method) continue
    if (!route.pattern.test(pathname)) continue
    try {
      return route.handler(ctx) as T
    } catch {
      return undefined
    }
  }
  return undefined
}
