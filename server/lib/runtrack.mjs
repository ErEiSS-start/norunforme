import { meters } from './sim.mjs'
import { weaveCheckpoints } from './pathsim.mjs'

function mulberry32 (seed) {
  let a = seed >>> 0
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const gauss = (rnd) => {
  let u = 0; let v = 0
  while (!u) u = rnd()
  while (!v) v = rnd()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

function offset (lat, lng, de, dn) {
  return [
    lat + dn / 111320,
    lng + de / (111320 * Math.cos((lat * Math.PI) / 180)),
  ]
}

function densify (path, step = 1) {
  const out = []
  let total = 0
  const cum = [0]
  for (let i = 1; i < path.length; i++) {
    const seg = meters(path[i - 1], path[i])
    const n = Math.max(1, Math.round(seg / step))
    for (let k = 0; k < n; k++) {
      const t = k / n
      out.push([
        path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t,
        path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t,
      ])
      total += seg / n
      cum.push(total)
    }
  }
  out.push(path[path.length - 1])
  return { pts: out, cum, total }
}

function at (dense, s, closedLoop = false) {
  const { pts, cum, total } = dense
  if (total <= 0) return pts[0]
  let d
  if (closedLoop) {
    d = ((s % total) + total) % total
  } else {
    const loop = total * 2
    d = ((s % loop) + loop) % loop
    if (d > total) d = loop - d
  }
  let lo = 0
  let hi = cum.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (cum[mid] < d) lo = mid + 1
    else hi = mid
  }
  const i = Math.max(1, lo)
  const segLen = cum[i] - cum[i - 1] || 1
  const t = (d - cum[i - 1]) / segLen
  return [
    pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t,
    pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t,
  ]
}

export function normalizeSpeedPattern (v) {
  return v === 'intervals' || v === 'steady' ? v : 'smooth'
}

export function buildRunTrack (o = {}) {
  const {
    path = [], checkpoints = [], mustHit = null, targetKm = 1.5,
    speed = 3.1, speedPattern = 'smooth', speedVariancePct = 20,
    intervalMs = 1800, noisePct = 8, dwellFrames = 6,
    dwellRadius = 0.5, seed = null, closedLoopSnap = 30,
  } = o

  const clean = (path || []).filter((q) => Array.isArray(q) && Number.isFinite(q[0]) && Number.isFinite(q[1]))
  if (clean.length < 2) throw new Error('至少需要两个端点')

  const snapM = Math.max(5, Number(closedLoopSnap) || 35)
  const endGapM = clean.length >= 3 ? meters(clean[0], clean[clean.length - 1]) : Infinity
  const isClosedLoop = endGapM <= snapM
  const loopReadyClean = isClosedLoop && endGapM > 0.5 ? [...clean, clean[0]] : clean

  const rawDense = densify(loopReadyClean, 1)
  if (rawDense.total < 20) throw new Error('路径过短，请在地图上多画一段（至少 50 米）')

  const dt = Math.max(0.5, Number(intervalMs || 1800) / 1000)
  const baseTargetSpeed = Math.max(0.8, Math.min(6.0, Number(speed) || 3.1))
  const pattern = normalizeSpeedPattern(speedPattern)
  const variancePct = pattern === 'steady'
    ? 5
    : Math.max(5, Math.min(45, Number.isFinite(Number(speedVariancePct)) ? Number(speedVariancePct) : 20))
  const varAmp = variancePct / 100
  const targetMeters = Math.max(200, Number(targetKm) * 1000)

  const hasExplicitMustHit = Array.isArray(mustHit) && mustHit.length > 0
  const wanted = (() => {
    const list = (checkpoints || []).filter((c) => Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)))
    if (hasExplicitMustHit) {
      const ids = mustHit.map(String)
      return list.filter((c) => ids.includes(String(c.id)))
    }
    return list
      .map((c) => {
        let best = Infinity
        for (const p of rawDense.pts) {
          const d = meters(p, [Number(c.lat), Number(c.lng)])
          if (d < best) best = d
        }
        return { c, d: best }
      })
      .sort((x, y) => x.d - y.d)
      .slice(0, 2)
      .map((x) => x.c)
  })()

  const effectivePath = hasExplicitMustHit && wanted.length
    ? weaveCheckpoints(loopReadyClean, wanted, 8, 5.4).waypoints
    : loopReadyClean
  const dense = effectivePath === loopReadyClean ? rawDense : densify(effectivePath, 1)

  const anchors = wanted.map((c) => {
    const cp = [Number(c.lat), Number(c.lng)]
    let best = Infinity
    let bestS = 0
    for (let i = 0; i < dense.pts.length; i++) {
      const d = meters(dense.pts[i], cp)
      if (d < best) { best = d; bestS = dense.cum[i] }
    }
    return { id: String(c.id), name: c.name || '', cp, s: bestS, offsetM: +best.toFixed(1) }
  }).sort((a, b) => a.s - b.s)

  const minAnchorGap = hasExplicitMustHit ? 3 : 40
  const spread = []
  for (const a of anchors) {
    if (spread.length && Math.abs(a.s - spread[spread.length - 1].s) < minAnchorGap) {
      if (hasExplicitMustHit) {
        spread.push({ ...a, s: spread[spread.length - 1].s + minAnchorGap })
      }
      continue
    }
    spread.push(a)
  }
  const useAnchors = spread.length ? spread : anchors

  const lastAnchorS = useAnchors.length ? useAnchors[useAnchors.length - 1].s : 0
  const jitterAmp = Math.max(0, Math.min(45, Number(noisePct) || 0)) / 100
  const resolvedSeed = (seed !== null && seed !== undefined && seed !== '' && Number.isFinite(Number(seed)) && Number(seed) !== 0)
    ? (Math.round(Number(seed)) >>> 0)
    : ((Math.floor(Math.random() * 900000) + 100000) >>> 0)
  const seedNum = resolvedSeed || 1

  function measureSmooth (frames) {
    const sm = frames.map((_, i) => {
      const win = frames.slice(Math.max(0, i - 2), Math.min(frames.length, i + 3))
      return [
        win.reduce((a, x) => a + x.a, 0) / win.length,
        win.reduce((a, x) => a + x.o, 0) / win.length,
      ]
    })
    let raw = 0
    let smd = 0
    let maxSpeedGap = 0
    for (let i = 1; i < frames.length; i++) {
      const dRaw = meters([frames[i - 1].a, frames[i - 1].o], [frames[i].a, frames[i].o])
      raw += dRaw
      maxSpeedGap = Math.max(maxSpeedGap, dRaw)
      smd += meters(sm[i - 1], sm[i])
    }
    return { raw, smd, maxSpeedGap }
  }

  function simulatePass (distScale, speedScale) {
    const rnd = mulberry32(seedNum || 1)
    const speedRnd = mulberry32((seedNum ^ 0x9e3779b9) >>> 0 || 7)
    const ph1 = speedRnd() * Math.PI * 2
    const ph2 = speedRnd() * Math.PI * 2
    const ph3 = speedRnd() * Math.PI * 2
    const baseCycles = pattern === 'intervals'
      ? Math.max(3, Math.min(18, Math.round(Number(targetKm || 3) * 2)))
      : Math.max(2, Math.min(12, Math.round(Number(targetKm || 3) * 1.4)))
    const c1 = Math.max(1.4, baseCycles * (0.68 + speedRnd() * 0.68))
    const c2 = c1 * (1.65 + speedRnd() * 1.15)
    const c3 = c1 * (2.9 + speedRnd() * 1.7)
    const w1 = 0.42 + speedRnd() * 0.26
    const w2 = 0.22 + speedRnd() * 0.2
    const w3 = Math.max(0.1, 1 - w1 - w2)
    const surgeCenter = 0.18 + speedRnd() * 0.64
    const surgeWidth = 0.06 + speedRnd() * 0.1
    const surgeSign = speedRnd() < 0.5 ? 1 : -1
    const surgeAmp = 0.22 + speedRnd() * 0.25
    const intervalSharp = 1.9 + speedRnd() * 1.5
    const intervalSkew = (speedRnd() - 0.5) * 0.42
    const intervalModFreq = 0.7 + speedRnd() * 1.2
    const intervalModPhase = speedRnd() * Math.PI * 2

    const rawWave = (u) => {
      const s1 = Math.sin(u * Math.PI * 2 * c1 + ph1)
      const s2 = Math.sin(u * Math.PI * 2 * c2 + ph2)
      const s3 = Math.sin(u * Math.PI * 2 * c3 + ph3)
      const bump = surgeSign * surgeAmp * Math.exp(-(((u - surgeCenter) / surgeWidth) ** 2))
      return w1 * s1 + w2 * s2 + w3 * s3 + bump
    }
    let wavePeak = 0.001
    for (let k = 0; k <= 80; k++) {
      wavePeak = Math.max(wavePeak, Math.abs(rawWave(k / 80)))
    }

    const needPos = Math.max(targetMeters * distScale, lastAnchorS + 160)
    const effBase = Math.max(0.75, Math.min(6.2, baseTargetSpeed * speedScale))
    const estMoveSec = Math.max(30, needPos / effBase)

    let ou = 0
    const nextSpeed = (moveSec) => {
      const u = Math.min(1.5, Math.max(0, moveSec / estMoveSec))
      ou = 0.9 * ou + Math.sqrt(1 - 0.9 * 0.9) * gauss(speedRnd)
      let factor = 1
      if (pattern === 'intervals') {
        const osc = Math.sin(u * Math.PI * 2 * c1 + ph1) + intervalSkew
        const sq = Math.tanh(intervalSharp * osc) / Math.tanh(intervalSharp)
        const env = 0.84 + 0.16 * Math.sin(u * Math.PI * 2 * intervalModFreq + intervalModPhase)
        factor = 1 + varAmp * sq * env + Math.min(0.05, varAmp * 0.18) * ou
      } else if (pattern === 'smooth') {
        const wave = rawWave(u) / wavePeak
        factor = 1 + varAmp * wave * 0.92 + Math.min(0.08, varAmp * 0.28) * ou
      } else {
        const wave = 0.55 * (rawWave(u) / wavePeak) + 0.45 * ou
        factor = 1 + 0.045 * wave
      }
      const taper = u < 0.025
        ? 0.92 + 0.08 * (u / 0.025)
        : u > 0.975 && u <= 1
          ? 0.92 + 0.08 * ((1 - u) / 0.025)
          : 1
      return Math.max(0.65, Math.min(6.3, effBase * factor * taper))
    }

    const frames = []
    const hits = []
    const push = (lat, lng, jitter, vNow, markCp = false) => {
      let a = lat
      let o2 = lng
      if (jitter) {
        const [ja, jo] = offset(lat, lng, gauss(rnd) * jitter, gauss(rnd) * jitter)
        a = ja
        o2 = jo
      }
      const frame = { a: +a.toFixed(7), o: +o2.toFixed(7), s: +vNow.toFixed(2), l: 1 }
      if (markCp) frame.p = 1
      frames.push(frame)
    }

    let pos = 0
    let ai = 0
    let moveFrames = 0
    const guard = 200000
    while (pos < needPos && frames.length < guard) {
      const vNow = nextSpeed(moveFrames * dt)
      const stepM = Math.max(0.8, Math.min(14, vNow * dt))
      const anchor = useAnchors[ai]
      if (anchor && pos >= anchor.s - stepM * 0.5) {
        const [lat, lng] = anchor.cp
        const anchorIdx = frames.length
        push(lat, lng, 0, Math.max(0.65, vNow * 0.92), true)
        let stayed = 0
        let lastLat = lat
        let lastLng = lng
        let tries = 0
        while (stayed < dwellFrames - 1 && tries < 500) {
          tries++
          const [ja, jo] = offset(lat, lng, (rnd() * 2 - 1) * dwellRadius, (rnd() * 2 - 1) * dwellRadius)
          if (meters([lastLat, lastLng], [ja, jo]) > dwellRadius) continue
          const dip = 0.86 + 0.06 * Math.abs(stayed - (dwellFrames - 2) / 2)
          push(ja, jo, 0, Math.max(0.65, vNow * Math.min(0.95, dip)), false)
          lastLat = ja; lastLng = jo
          stayed++
        }
        hits.push({ id: anchor.id, name: anchor.name, index: anchorIdx, offsetM: anchor.offsetM })
//⁠​‌‌‌​​‌‌‍​‌‌​‌​​‌‍​‌‌​​‌‌‌‍​​‌​‌‌‌‌‍​​‌‌​​​‌‍​‌‌‌‌‌​​‍​​‌‌‌​​‌‍​​‌‌‌​​​‍​​‌‌​‌​‌‍​‌‌​​‌​​‍​​‌‌​‌‌​‍​‌‌​​‌‌​‍​‌‌​​‌​​‍​‌‌​​‌​‌‍​​‌‌​‌​‌‍​​‌‌‌​​‌‍​‌‌​​​‌​‍​​‌‌​‌‌​‍​​‌‌​‌​‌‍​​‌‌‌​​​‍​​‌‌‌​​​‍​​‌‌​​‌‌‍⁣
        pos = anchor.s + stepM * 0.5
        ai++
        continue
      }
      const [lat, lng] = at(dense, pos, isClosedLoop)
      const lateral = stepM * jitterAmp * 3.5
      push(lat, lng, lateral, vNow, false)
      pos += stepM
      moveFrames++
    }
    return { frames, hits, ...measureSmooth(frames) }
  }

  let distScale = 1
  let speedScale = 1
  let pass = simulatePass(distScale, speedScale)
  for (let it = 0; it < 2; it++) {
    const actualDist = pass.smd || targetMeters
    const actualSec = Math.max(dt, pass.frames.length * dt)
    const actualAvg = actualDist / actualSec
    const canScaleDist = targetMeters >= lastAnchorS + 160
    const nextDistScale = canScaleDist
      ? Math.min(1.35, Math.max(0.75, distScale * (targetMeters / Math.max(1, actualDist))))
      : distScale
    const nextSpeedScale = Math.min(1.3, Math.max(0.75, speedScale * (baseTargetSpeed / Math.max(0.4, actualAvg))))
    if (Math.abs(nextDistScale - distScale) < 0.008 && Math.abs(nextSpeedScale - speedScale) < 0.008) break
    distScale = nextDistScale
    speedScale = nextSpeedScale
    pass = simulatePass(distScale, speedScale)
  }

  const { frames, hits, raw, smd, maxSpeedGap } = pass
  const durationSec = Math.round(frames.length * dt)
  const speedList = frames.map((f) => Number(f.s) || 0)
  const minS = speedList.length ? Math.min(...speedList) : 0
  const maxS = speedList.length ? Math.max(...speedList) : 0
  const meanS = speedList.length ? speedList.reduce((a, b) => a + b, 0) / speedList.length : 0
  const stdS = speedList.length
    ? Math.sqrt(speedList.reduce((a, b) => a + (b - meanS) ** 2, 0) / speedList.length)
    : 0
  const avgStepM = frames.length > 1 ? smd / (frames.length - 1) : baseTargetSpeed * dt

  return {
    frames,
    hits,
    seed: seedNum,
    intervalMs,
    speedPattern: pattern,
    speedVariancePct: variancePct,
    baseSpeed: +baseTargetSpeed.toFixed(2),
    anchors: useAnchors.map((a) => ({ id: a.id, name: a.name, s: +a.s.toFixed(1), offsetM: a.offsetM })),
    stats: {
      distanceKm: +(smd / 1000).toFixed(2),
      rawDistanceKm: +(raw / 1000).toFixed(2),
      durationSec,
      pointCount: frames.length,
      speed: +baseTargetSpeed.toFixed(2),
      avgSpeed: +(smd / Math.max(1, durationSec)).toFixed(2),
      minSpeed: +minS.toFixed(2),
      maxSpeed: +maxS.toFixed(2),
      speedStd: +stdS.toFixed(2),
      paceSecPerKm: smd > 0 ? Math.round(durationSec / (smd / 1000)) : Math.round(1000 / baseTargetSpeed),
      noisePct: smd > 0 ? +Math.max(0, ((raw - smd) / smd) * 100).toFixed(1) : 0,
      maxGapM: +maxSpeedGap.toFixed(1),
      stepMeters: +avgStepM.toFixed(2),
    },
  }
}
