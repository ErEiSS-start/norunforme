<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

interface BarItem {
  index: number
  x: number
  y: number
  w: number
  h: number
  cadence: number
  steps: number
  sec: number
}

const props = withDefaults(
  defineProps<{
    stepsList: number[]
    bucketSeconds?: number[]
    height?: number
  }>(),
  { bucketSeconds: () => [], height: 136 },
)

const PAD = { l: 34, r: 10, t: 16, b: 20 }

const wrap = ref<HTMLDivElement | null>(null)
const width = ref(640)
const hoverIndex = ref<number | null>(null)
let observer: ResizeObserver | null = null

onMounted(() => {
  if (!wrap.value) return
  observer = new ResizeObserver((entries) => {
    const w = entries[0]?.contentRect.width ?? 640
    width.value = Math.max(240, Math.round(w))
  })
  observer.observe(wrap.value)
})

onBeforeUnmount(() => {
  observer?.disconnect()
  observer = null
})

const geom = computed(() => {
  const rawSteps = props.stepsList.map((v) => (Number.isFinite(v) ? Math.max(0, Math.round(Number(v))) : 0))
  const w = width.value
  const h = props.height
  const innerW = Math.max(20, w - PAD.l - PAD.r)
  const innerH = Math.max(20, h - PAD.t - PAD.b)

  if (!rawSteps.length) {
    return {
      empty: true,
      w,
      h,
      innerW,
      innerH,
      bars: [] as BarItem[],
      yTicks: [] as Array<{ y: number; label: string }>,
      xTicks: [] as Array<{ x: number; label: string }>,
      meanY: null as number | null,
      totalSteps: 0,
      avgCadence: 0,
    }
  }

  const secs = rawSteps.map((_, i) => Math.max(1, Number(props.bucketSeconds[i]) || 60))
  const cadences = rawSteps.map((st, i) => Math.round(st / (secs[i] / 60)))
  const totalSteps = rawSteps.reduce((a, b) => a + b, 0)
  const totalSec = secs.reduce((a, b) => a + b, 0)
  const avgCadence = totalSec > 0 ? Math.round((totalSteps / totalSec) * 60) : 0

  const maxC = Math.max(...cadences, 10)
  const nonZero = cadences.filter((c) => c > 0)
  const minC = nonZero.length ? Math.min(...nonZero) : 0
  const yMin = totalSteps === 0 ? 0 : Math.max(0, Math.floor((minC * 0.72) / 10) * 10)
  const yMax = totalSteps === 0 ? 180 : Math.max(yMin + 30, Math.ceil((maxC * 1.1) / 10) * 10)
  const span = Math.max(1, yMax - yMin)

  const yAt = (v: number) => PAD.t + innerH * (1 - clamp((v - yMin) / span, 0, 1))
  const n = rawSteps.length
  const slotW = innerW / n
  const gap = n > 30 ? 1.5 : n > 16 ? 2.5 : 4
  const barW = Math.max(2, Math.min(24, slotW - gap))

  const bars: BarItem[] = rawSteps.map((st, i) => {
    const c = cadences[i]
    const top = c > 0 ? yAt(c) : PAD.t + innerH
    const bh = Math.max(c > 0 ? 2 : 0, PAD.t + innerH - top)
    return {
      index: i,
      x: +(PAD.l + i * slotW + (slotW - barW) / 2).toFixed(1),
      y: +(PAD.t + innerH - bh).toFixed(1),
      w: +barW.toFixed(1),
      h: +bh.toFixed(1),
      cadence: c,
      steps: st,
      sec: secs[i],
    }
  })

  const yTicks = [0, 1, 2].map((k) => {
    const val = Math.round(yMin + (span * k) / 2)
    return { y: yAt(val), label: String(val) }
  })

  const xTicks =
    n === 1
      ? [{ x: PAD.l + innerW / 2, label: '第 1 分钟' }]
      : [
          { x: PAD.l + slotW / 2, label: '1m' },
          { x: PAD.l + innerW / 2, label: `${Math.ceil(n / 2)}m` },
          { x: PAD.l + innerW - slotW / 2, label: `${n}m` },
        ]

  const meanY = avgCadence > 0 && avgCadence >= yMin && avgCadence <= yMax ? yAt(avgCadence) : null

  return {
    empty: false,
    w,
    h,
    innerW,
    innerH,
    bars,
    yTicks,
    xTicks,
    meanY,
    totalSteps,
    avgCadence,
  }
})

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

const readout = computed(() => {
  if (geom.value.empty) return ''
  const hi = hoverIndex.value
  const b = hi !== null ? geom.value.bars[hi] : undefined
  if (b) {
    const partial = b.sec < 60 ? `（末段 ${b.sec}s 计 ${b.steps} 步）` : `（本分钟 ${b.steps} 步）`
    return `第 ${b.index + 1} 分钟 · ${b.cadence} 步/分${partial}`
  }
  return `总计 ${geom.value.totalSteps.toLocaleString()} 步 · 均频 ${geom.value.avgCadence} 步/分`
})

function onMove(event: PointerEvent): void {
  if (geom.value.empty || !geom.value.bars.length) return
  const rect = (event.currentTarget as SVGSVGElement).getBoundingClientRect()
  const rel = event.clientX - rect.left - PAD.l
  const idx = Math.floor((rel / geom.value.innerW) * geom.value.bars.length)
  hoverIndex.value = clamp(idx, 0, geom.value.bars.length - 1)
}

function onLeave(): void {
  hoverIndex.value = null
}
</script>

<template>
  <div ref="wrap" class="step-chart">
    <svg
      class="step-chart__svg"
      :width="geom.w"
      :height="geom.h"
      :viewBox="`0 0 ${geom.w} ${geom.h}`"
      role="img"
      aria-label="每分钟步频柱状图"
      @pointermove="onMove"
      @pointerleave="onLeave"
    >
      <g>
        <line
          v-for="tick in geom.yTicks"
          :key="`g-${tick.label}-${tick.y}`"
          :x1="PAD.l"
          :x2="geom.w - PAD.r"
          :y1="tick.y"
          :y2="tick.y"
          class="step-chart__grid"
        />
        <text
          v-for="tick in geom.yTicks"
          :key="`t-${tick.label}-${tick.y}`"
          :x="PAD.l - 6"
          :y="tick.y + 3"
          class="step-chart__ylabel"
          text-anchor="end"
        >
          {{ tick.label }}
        </text>
      </g>

      <template v-if="!geom.empty">
        <line
          v-if="geom.meanY !== null"
          :x1="PAD.l"
          :x2="geom.w - PAD.r"
          :y1="geom.meanY"
          :y2="geom.meanY"
          class="step-chart__mean"
        />

        <rect
          v-for="bar in geom.bars"
          :key="bar.index"
          :x="bar.x"
          :y="bar.y"
          :width="bar.w"
          :height="bar.h"
          rx="2"
          class="step-chart__bar"
          :class="{ 'is-hover': hoverIndex === bar.index }"
        />

        <text
          :x="geom.w - PAD.r"
          :y="PAD.t - 4"
          class="step-chart__readout"
          text-anchor="end"
        >
          {{ readout }}
        </text>

        <text
          v-for="xt in geom.xTicks"
          :key="xt.label"
          :x="xt.x"
          :y="geom.h - 5"
          class="step-chart__xlabel"
          text-anchor="middle"
        >
          {{ xt.label }}
        </text>
      </template>
    </svg>
  </div>
</template>

<style scoped>
.step-chart {
  width: 100%;
  overflow: hidden;
}

.step-chart__svg {
  display: block;
  width: 100%;
  user-select: none;
  touch-action: pan-y;
}

.step-chart__grid {
  stroke: var(--c-border);
  stroke-width: 1;
}

.step-chart__mean {
  stroke: var(--c-primary);
  stroke-width: 1;
  stroke-dasharray: 3 3;
  opacity: 0.55;
}

.step-chart__bar {
  fill: #10b981;
  opacity: 0.78;
  transition: opacity 0.12s ease, fill 0.12s ease;
}

.step-chart__bar.is-hover {
  fill: var(--c-primary);
  opacity: 1;
}

.step-chart__ylabel,
.step-chart__xlabel {
  font-size: 10px;
  fill: var(--c-text-3);
  font-variant-numeric: tabular-nums;
}

.step-chart__readout {
  font-size: 10.5px;
  fill: var(--c-text-2);
  font-variant-numeric: tabular-nums;
}
</style>
