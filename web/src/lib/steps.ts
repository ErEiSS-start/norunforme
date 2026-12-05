import type { StepMode, StepPlan, TrackPointDTO } from '../api/types'

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function normalizeStepMode(mode: unknown): StepMode {
  if (mode === 'custom' || mode === 'zero') return mode
  return 'auto'
}

export function deriveStepSeed(points: TrackPointDTO[] = [], explicitSeed: number | null = null): number {
  if (explicitSeed !== null && explicitSeed !== undefined && Number.isFinite(Number(explicitSeed))) {
    return ((Math.round(Number(explicitSeed)) ^ 0x5deece66) >>> 0) || 1
  }
  const n = points.length
  const first = points[0] ?? { a: 0, o: 0, s: 0 }
  const last = points[n - 1] ?? first
  const h =
    (Math.imul(n, 2654435761) ^
      Math.round((Number(first.a) || 0) * 1e6) ^
      Math.round((Number(first.o) || 0) * 1e6) ^
      Math.round((Number(first.s) || 0) * 1000) ^
      Math.round((Number(last.s) || 0) * 10000)) >>> 0
  return h || 20261203
}

export function speedToCadenceSpm(v: number): number {
  const s = Number(v) || 0
  if (s < 0.45) return 0
  if (s < 1.85) return 98 + ((s - 0.45) / 1.4) * 32
  if (s < 2.85) return 146 + (s - 1.85) * 17
  if (s < 4.05) return 163 + (s - 2.85) * 11.5
  return Math.min(198, 176.8 + (s - 4.05) * 9.5)
}

export interface BuildStepPlanInput {
  points?: TrackPointDTO[]
  intervalMs?: number
  usedTime?: number
  distanceKm?: number
  stepMode?: StepMode
  customSteps?: number | null
  cadenceOffset?: number
  seed?: number | null
}

export function buildStepPlan(input: BuildStepPlanInput = {}): StepPlan {
  const points = input.points ?? []
  const mode = normalizeStepMode(input.stepMode)
  const dt = Math.max(0.2, (Number(input.intervalMs) || 1800) / 1000)
  const totalSec = Math.max(
    60,
    Math.round(Number(input.usedTime) > 0 ? Number(input.usedTime) : Math.max(1, points.length - 1) * dt),
  )
  const bucketCount = Math.max(1, Math.min(180, Math.ceil(totalSec / 60)))
  const offset = clamp(Math.round(Number(input.cadenceOffset) || 0), -25, 25)

  const bucketSeconds: number[] = []
  for (let m = 0; m < bucketCount; m++) {
    const t0 = m * 60
    const t1 = Math.min(totalSec, (m + 1) * 60)
    bucketSeconds.push(Math.max(1, t1 - t0))
  }

  if (mode === 'zero') {
    const zeros = new Array<number>(bucketCount).fill(0)
    return {
      mode: 'zero',
      stepNum: 0,
      stepInfo: { interval: 60, list: zeros },
      cadenceSeries: [...zeros],
      bucketSeconds,
      cadenceOffset: offset,
      avgCadence: 0,
      minCadence: 0,
      maxCadence: 0,
      avgStrideM: 0,
      realism: 'zero',
      note: '零步模式（提交 step_num=0 与全零步频数组）',
    }
  }

  const rnd = mulberry32(deriveStepSeed(points, input.seed ?? null))
  const rawSteps = new Array<number>(bucketCount).fill(0)
  let ou = 0

  for (let m = 0; m < bucketCount; m++) {
    const t0 = m * 60
    const t1 = t0 + bucketSeconds[m]
    const i0 = clamp(Math.floor((t0 / totalSec) * points.length), 0, Math.max(0, points.length - 1))
    const i1 = clamp(Math.ceil((t1 / totalSec) * points.length), i0 + 1, Math.max(1, points.length))
    let vSum = 0
    let activeFrames = 0
    let frameCount = 0
    for (let i = i0; i < i1 && i < points.length; i++) {
      const sv = Number(points[i]?.s) || 0
      vSum += sv
      if (sv >= 0.45) activeFrames++
      frameCount++
    }
    const meanSpeed = frameCount > 0 ? vSum / frameCount : 2.8
    const activeRatio = frameCount > 0 ? activeFrames / frameCount : 1

    ou = 0.62 * ou + (rnd() - 0.5) * 6.8
    const progress = bucketCount > 1 ? m / (bucketCount - 1) : 0.5
    const fatigueDrift = m === 0 ? -2.4 : progress > 0.7 ? (progress - 0.7) * 5.0 : 0
    const baseSpm = speedToCadenceSpm(meanSpeed)
    const spm = baseSpm > 0
      ? clamp((baseSpm + offset + fatigueDrift + ou) * (0.35 + 0.65 * activeRatio), 85, 212)
      : 0

    rawSteps[m] = Math.max(0, spm * (bucketSeconds[m] / 60))
  }

  let list: number[]
  if (mode === 'custom') {
    const target = clamp(Math.round(Number(input.customSteps) || 0), 0, 99999)
    if (target <= 0) {
      list = new Array<number>(bucketCount).fill(0)
    } else {
      const rawSum = rawSteps.reduce((a, b) => a + b, 0)
      const exact = rawSteps.map((x, idx) =>
        rawSum > 0 ? (target * x) / rawSum : (target * bucketSeconds[idx]) / totalSec,
      )
      const floored = exact.map((x) => Math.floor(x))
      let rem = target - floored.reduce((a, b) => a + b, 0)
      const order = exact
        .map((x, idx) => ({ idx, frac: x - floored[idx] }))
        .sort((a, b) => b.frac - a.frac || a.idx - b.idx)
      for (let k = 0; k < order.length && rem > 0; k++, rem--) {
        floored[order[k].idx] += 1
      }
      list = floored
    }
  } else {
    list = rawSteps.map((x) => Math.max(0, Math.round(x)))
  }

  const stepNum = list.reduce((a, b) => a + b, 0)
  const cadenceSeries = list.map((steps, idx) => Math.round(steps / (bucketSeconds[idx] / 60)))
  const nonZeroCadence = cadenceSeries.filter((c) => c > 0)
  const avgCadence = totalSec > 0 ? Math.round((stepNum / totalSec) * 60) : 0
  const minCadence = nonZeroCadence.length ? Math.min(...nonZeroCadence) : 0
  const maxCadence = nonZeroCadence.length ? Math.max(...nonZeroCadence) : 0

  const distM = Number(input.distanceKm) > 0 ? Number(input.distanceKm) * 1000 : 0
  const avgStrideM = stepNum > 0 && distM > 0 ? +((distM / stepNum).toFixed(2)) : 0

  const naturalCadence = avgCadence >= 120 && avgCadence <= 205
  const naturalStride = avgStrideM === 0 || (avgStrideM >= 0.65 && avgStrideM <= 1.75)
  const isNatural = stepNum > 0 && naturalCadence && naturalStride

  const note = stepNum === 0
    ? '当前总步数为 0'
    : isNatural
      ? `拟真自然 · 均频 ${avgCadence} 步/分${avgStrideM ? ` · 步幅 ${avgStrideM} m` : ''}`
      : `趣味自定义步数 · 均频 ${avgCadence} 步/分${avgStrideM ? ` · 步幅 ${avgStrideM} m` : ''}（不卡步数的跑区可放心整活）`

  return {
    mode,
    stepNum,
    stepInfo: { interval: 60, list },
    cadenceSeries,
    bucketSeconds,
    cadenceOffset: offset,
    avgCadence,
    minCadence,
    maxCadence,
    avgStrideM,
    realism: stepNum === 0 ? 'zero' : isNatural ? 'natural' : 'playful',
    note,
  }
}

export interface LuckyPreset {
  steps: number
  tag: string
}

export const CLASSIC_LUCKY_PRESETS: LuckyPreset[] = [
  { steps: 2333, tag: '哈哈' },
  { steps: 3344, tag: '生生世世' },
  { steps: 5200, tag: '5200' },
  { steps: 6666, tag: '顺顺' },
  { steps: 8888, tag: '发发' },
  { steps: 9999, tag: '久久' },
]

const SPECIAL_NUMBERS: LuckyPreset[] = [
  { steps: 1314, tag: '一生一世' },
  { steps: 1666, tag: '一路顺' },
  { steps: 1888, tag: '一路发' },
  { steps: 1999, tag: '长久' },
  { steps: 2000, tag: '整千' },
  { steps: 2026, tag: '今年' },
  { steps: 2222, tag: '豹子' },
  { steps: 2333, tag: '2333' },
  { steps: 2345, tag: '顺子' },
  { steps: 2520, tag: '爱我爱你' },
  { steps: 2580, tag: '顺键' },
  { steps: 2666, tag: '顺顺' },
  { steps: 2777, tag: '三连' },
  { steps: 2888, tag: '发发' },
  { steps: 2999, tag: '久久' },
  { steps: 3000, tag: '整千' },
  { steps: 3141, tag: '圆周率' },
  { steps: 3210, tag: '倒数' },
  { steps: 3333, tag: '豹子' },
  { steps: 3344, tag: '双对' },
  { steps: 3456, tag: '顺子' },
  { steps: 3666, tag: '顺顺' },
  { steps: 3888, tag: '发发' },
  { steps: 3999, tag: '久久' },
  { steps: 4000, tag: '整千' },
  { steps: 4321, tag: '倒顺' },
  { steps: 4444, tag: '四连' },
  { steps: 4567, tag: '顺子' },
  { steps: 4888, tag: '发发' },
  { steps: 5000, tag: '整千' },
  { steps: 5200, tag: '表白' },
  { steps: 5201, tag: '唯一' },
  { steps: 5555, tag: '豹子' },
  { steps: 5678, tag: '顺子' },
  { steps: 5888, tag: '发发' },
  { steps: 6000, tag: '整千' },
  { steps: 6666, tag: '六六大顺' },
  { steps: 6789, tag: '步步高' },
  { steps: 6888, tag: '顺发' },
  { steps: 7777, tag: '豹子' },
  { steps: 8000, tag: '整千' },
  { steps: 8888, tag: '八方来财' },
  { steps: 9999, tag: '长长久久' },
]

export function stealthLuckyPresetsOf(naturalSteps: number, limit = 5): LuckyPreset[] {
  const center = Math.max(1200, Math.round(naturalSteps || 2800))
  const lo = center * 0.78
  const hi = center * 1.24
  return SPECIAL_NUMBERS
    .filter((x) => x.steps >= lo && x.steps <= hi)
    .sort((a, b) => Math.abs(a.steps - center) - Math.abs(b.steps - center))
    .slice(0, limit)
    .sort((a, b) => a.steps - b.steps)
}

export function rollLuckySteps(naturalSteps: number, currentSteps?: number): LuckyPreset {
  const stealth = stealthLuckyPresetsOf(naturalSteps, 8)
  const pool = [...stealth, ...CLASSIC_LUCKY_PRESETS]
  const filtered = pool.filter((x) => x.steps !== currentSteps)
  const pickPool = filtered.length ? filtered : pool
  return pickPool[Math.floor(Math.random() * pickPool.length)] ?? { steps: 6666, tag: '六六大顺' }
}
