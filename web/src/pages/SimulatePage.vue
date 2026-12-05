<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  errorHint,
  errorText,
  fetchRecords,
  fetchSubmit,
  fetchTerms,
  fetchZone,
  previewThumbnail,
  previewTrack,
  submitTrack,
} from '../api'
import type {
  ImageMode,
  PreviewRequest,
  PreviewResponse,
  SpeedPattern,
  StepMode,
  SubmitStatus,
  ThumbnailPreviewResponse,
  TrackCheckpoint,
  ZoneCheckpoint,
  ZoneRules,
} from '../api/types'
import {
  CLASSIC_LUCKY_PRESETS,
  buildStepPlan,
  rollLuckySteps,
  speedToCadenceSpm,
  stealthLuckyPresetsOf,
} from '../lib/steps'
import {
  fmtDuration,
  fmtFixed,
  fmtInt,
  fmtKm,
  fmtPace,
  fmtPct,
  fmtWindowValue,
  paceToInput,
  parsePace,
  toDate,
} from '../lib/format'
import {
  buildAutoCheckpointLoop,
  consumePendingRoute,
  deleteSavedRoute,
  loadLastDraftPath,
  loadSavedRoutes,
  measurePathKm,
  saveLastDraftPath,
  saveRouteTemplate,
  type SavedRoute,
} from '../lib/routes'
import { setPreviewCache, isDemoMode, store } from '../store'
import { demoSchoolByKey } from '../lib/demo'
import { toast } from '../lib/toast'
import DiagList from '../components/DiagList.vue'
import DemoSchoolSwitch from '../components/DemoSchoolSwitch.vue'
import SpeedChart from '../components/SpeedChart.vue'
import StepChart from '../components/StepChart.vue'
import TrackMap from '../components/TrackMap.vue'
import UiButton from '../components/ui/UiButton.vue'
import UiCard from '../components/ui/UiCard.vue'
import UiField from '../components/ui/UiField.vue'
import UiModal from '../components/ui/UiModal.vue'
import UiSkeleton from '../components/ui/UiSkeleton.vue'
import UiStatus from '../components/ui/UiStatus.vue'
import UiTag from '../components/ui/UiTag.vue'

const router = useRouter()

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function toLocalTs(text: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(text || '')
  if (!m) return NaN
  const [, y, mo, d, h, mi, se] = m
  return Math.floor(new Date(
    Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se || 0),
  ).getTime() / 1000)
}

function parseClockMinutes(v: unknown): number | null {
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

function toLocalInputSec(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

const MIN_KM = 1.5
const MAX_KM = 10
const MIN_SPEED = 1.2
const MAX_SPEED = 5.6
const MIN_PACE = Math.round(1000 / MAX_SPEED)
const MAX_PACE = Math.round(1000 / MIN_SPEED)
const speedMarks = [
  { value: 1.5, label: '步行' },
  { value: 2.5, label: '慢跑' },
  { value: 3.2, label: '常速' },
  { value: 4.2, label: '快跑' },
  { value: 5.2, label: '冲刺' },
]
const speedPatternLabels = {
  smooth: '平滑速度浮动',
  intervals: '快慢交替',
  steady: '均衡稳速',
} satisfies Record<SpeedPattern, string>

function speedBandLabel(v: number): string {
  if (v < 1.9) return '步行'
  if (v < 2.9) return '慢跑'
  if (v < 3.8) return '常速'
  if (v < 4.8) return '快跑'
  return '冲刺'
}

const defaults = {
  targetKm: 3,
  baseSpeed: 3.2,
  speedPattern: 'smooth',
  speedVariancePct: 40,
  radius: 25,
  noisePct: 8,
} as const

const targetKm = ref<number>(defaults.targetKm)
const paceSec = ref(Math.round(1000 / defaults.baseSpeed))
const paceText = ref(paceToInput(paceSec.value))
const baseSpeed = ref<number>(defaults.baseSpeed)
const speedPattern = ref<SpeedPattern>(defaults.speedPattern)
const speedVariancePct = ref<number>(defaults.speedVariancePct)
const stepMode = ref<StepMode>('auto')
const customSteps = ref<number>(5200)
const cadenceOffset = ref<number>(0)
const seedInput = ref('')
const radius = ref<number>(defaults.radius)
const noisePct = ref<number>(defaults.noisePct)
const startAt = ref(toLocalInputSec(new Date()))

interface UploadedImageInfo {
  dataUrl: string
  name: string
  bytes: number
  width: number
  height: number
}

const imageMode = ref<ImageMode>('auto')
const autoThumb = ref<ThumbnailPreviewResponse | null>(null)
const autoThumbLoading = ref(false)
const customThumb = ref<UploadedImageInfo | null>(null)
const customRecordPhoto = ref<UploadedImageInfo | null>(null)
const thumbInputRef = ref<HTMLInputElement | null>(null)
const recordPhotoInputRef = ref<HTMLInputElement | null>(null)
const thumbDragging = ref(false)

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取图片文件失败'))
    reader.readAsDataURL(file)
  })
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('无法解析该图片文件'))
    img.src = src
  })
}

async function normalizeImageFile(file: File): Promise<UploadedImageInfo> {
  if (!file.type.startsWith('image/') && !/\.(png|jpe?g|webp|bmp)$/i.test(file.name)) {
    throw new Error('请选择 PNG、JPG 或 WebP 格式的图片')
  }
  if (file.size > 15 * 1024 * 1024) {
    throw new Error('图片体积超过 15 MB，请压缩后再试')
  }
  const rawUrl = await readFileAsDataUrl(file)
  const img = await loadHtmlImage(rawUrl)
  const w0 = img.naturalWidth || img.width || 420
  const h0 = img.naturalHeight || img.height || 420
  const isDirectOk =
    /^data:image\/(png|jpe?g);base64,/i.test(rawUrl) &&
    w0 <= 1920 &&
    h0 <= 1920 &&
    file.size <= 5 * 1024 * 1024

  if (isDirectOk) {
    return { dataUrl: rawUrl, name: file.name, bytes: file.size, width: w0, height: h0 }
  }

  const maxSide = 1440
  const scale = Math.min(1, maxSide / Math.max(w0, h0))
  const w = Math.max(1, Math.round(w0 * scale))
  const h = Math.max(1, Math.round(h0 * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器不支持 Canvas 图片转换')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, w, h)
  ctx.drawImage(img, 0, 0, w, h)
  const useJpg = file.type === 'image/jpeg' || /\.jpe?g$/i.test(file.name) || file.size > 2 * 1024 * 1024
  const outUrl = useJpg ? canvas.toDataURL('image/jpeg', 0.92) : canvas.toDataURL('image/png')
  const approxBytes = Math.round(((outUrl.split(',')[1] || '').length * 3) / 4)
  return { dataUrl: outUrl, name: file.name, bytes: approxBytes, width: w, height: h }
}

async function handleThumbFile(file: File | null | undefined): Promise<void> {
  if (!file) return
  try {
    customThumb.value = await normalizeImageFile(file)
    imageMode.value = 'custom'
    toast(`已载入自定义缩略图：${file.name}`, 'success')
  } catch (e) {
    toast(errorText(e), 'danger')
  }
}

function onThumbInputChange(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  void handleThumbFile(file)
  input.value = ''
}

function onThumbDrop(event: DragEvent): void {
  thumbDragging.value = false
  const file = event.dataTransfer?.files?.[0]
  void handleThumbFile(file)
}

async function onRecordPhotoChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    customRecordPhoto.value = await normalizeImageFile(file)
    toast(`已添加运动照片：${file.name}`, 'success')
  } catch (e) {
    toast(errorText(e), 'danger')
  }
}

async function loadAutoThumbPreview(): Promise<void> {
  if (!preview.value || autoThumbLoading.value) return
  autoThumbLoading.value = true
  try {
    const res = await previewThumbnail({
      points: preview.value.points,
      checkpoints: preview.value.checkpoints,
      width: 420,
      height: 420,
    })
    autoThumb.value = res.data
  } catch (e) {
    toast(`缩略图预览失败：${errorText(e)}`, 'danger')
  } finally {
    autoThumbLoading.value = false
  }
}

function downloadDataUrl(dataUrl: string, filename: string): void {
  const a = document.createElement('a')
  a.href = dataUrl
  a.download = filename
  a.click()
}

const startMode = ref<'now' | 'at'>('now')

const nowAnchor = ref(startAt.value)

function onStartInput(): void {
  startMode.value = startAt.value === nowAnchor.value ? 'now' : 'at'
  timeHintStale.value = Boolean(preview.value)
}

watch(startAt, (v) => {
  startMode.value = v === nowAnchor.value ? 'now' : 'at'
})

const timeHintStale = ref(false)

function setStartOffset(minutes: number): void {
  const next = toLocalInputSec(new Date(Date.now() + minutes * 60000))
  startAt.value = next
  if (minutes === 0) {
    nowAnchor.value = next
    startMode.value = 'now'
  } else {
    startMode.value = 'at'
  }
  timeHintStale.value = Boolean(preview.value)
}

const startAtHint = computed(() => {
  const prefix = startMode.value === 'now' ? '［现在模式］' : '［指定时刻］'
  const ts = toLocalTs(startAt.value)
  if (timeHintStale.value && Number.isFinite(ts)) {
    return `${prefix}开始时间已改为 ${startAt.value.replace('T', ' ')}：提交时按新时间计算，点「生成轨迹」可先刷新停表时刻`
  }
  const tc = preview.value?.timeCheck
  if (tc) return `${prefix}${tc.note}`
  if (!Number.isFinite(ts)) return '选择开跑时刻；停表时刻 = 开跑 + 用时 + 115 s'
  return startMode.value === 'now'
    ? '［现在模式］以当前时刻为锚倒推（停表 = 现在）；手填时间会切到「指定时刻」，那时按你填的算'
    : '［指定时刻］已手动指定开始时间，点「生成轨迹」后显示预计停表时刻'
})

const draftPath = ref<Array<[number, number]>>([])
const drawMode = ref(false)
const mapRef = ref<{ undo: () => void; closeLoop: () => void; clearDraft: () => void; fitAll: () => void } | null>(null)

const zoneId = ref('')
const zoneRules = ref<ZoneRules | null>(null)
const zoneCheckpoints = ref<ZoneCheckpoint[]>([])
const selectedIds = ref<string[]>([])
const checkpointsCustom = ref(false)
const savedRoutes = ref<SavedRoute[]>([])
const savingRoute = ref(false)
const routeNameInput = ref('')
const advancedOpen = ref(false)
const todayValidDone = ref(false)

async function checkTodayDone(): Promise<void> {
  try {
    const termsRes = await fetchTerms()
    const tid = termsRes.data?.[0]?.term_id ?? ''
    const recRes = await fetchRecords(tid, 1, 6)
    const now = new Date()
    const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`
    todayValidDone.value = (recRes.data.list ?? []).some((r) => {
      if (Number(r.record_status) !== 1) return false
      const d = toDate(r.start_time)
      return Boolean(d && `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}` === todayKey)
    })
  } catch {
  }
}

async function loadZone(forceSelectAll = false): Promise<void> {
  try {
    const result = await fetchZone()
    zoneId.value = result.data.zone?.id ?? ''
    zoneRules.value = result.data.rules ?? null
    const list = result.data.checkpoints ?? []
    zoneCheckpoints.value = list
    if (forceSelectAll || !checkpointsCustom.value) {
      selectedIds.value = list.map((c) => c.id)
    }
    savedRoutes.value = loadSavedRoutes(zoneId.value)
    if (draftPath.value.length < 2) {
      const last = loadLastDraftPath(zoneId.value)
      if (last.length >= 2) {
        draftPath.value = last
        setTimeout(() => mapRef.value?.fitAll(), 80)
      }
    }
  } catch {
    zoneId.value = ''
    zoneRules.value = null
    zoneCheckpoints.value = []
  }
}

function handleAutoRoute(silent = false): boolean {
  const pickedCps = selectedIds.value.length
    ? zoneCheckpoints.value.filter((c) => selectedIds.value.includes(c.id))
    : zoneCheckpoints.value
  const pool = pickedCps.length ? pickedCps : zoneCheckpoints.value
  const loop = buildAutoCheckpointLoop(pool, Math.floor(Math.random() * 900000) + 1000)
  if (loop.length < 2) {
    if (!silent) toast('当前跑区暂无可用打卡点，请在地图上点击绘制路线', 'warning')
    return false
  }
  draftPath.value = loop
  setTimeout(() => mapRef.value?.fitAll(), 60)
  if (!silent) toast(`已按 ${pool.length} 个打卡点规划校园闭合环线`, 'success')
  return true
}

function startSaveRoute(): void {
  if (draftPath.value.length < 2) {
    toast('请先绘制或生成路线后再收藏', 'warning')
    return
  }
  routeNameInput.value = `校园环线 ${measurePathKm(draftPath.value).toFixed(2)}km`
  savingRoute.value = true
}

function confirmSaveRoute(): void {
  if (draftPath.value.length < 2) {
    savingRoute.value = false
    return
  }
  savedRoutes.value = saveRouteTemplate(routeNameInput.value, draftPath.value, zoneId.value)
  savingRoute.value = false
  routeNameInput.value = ''
  toast('已收藏为常用路线', 'success')
}

function applySavedRoute(route: SavedRoute): void {
  if (!route.path || route.path.length < 2) return
  draftPath.value = route.path.map((p) => [Number(p[0]), Number(p[1])] as [number, number])
  setTimeout(() => mapRef.value?.fitAll(), 60)
  toast(`已载入路线「${route.name}」`, 'info')
}

function removeSavedRoute(id: string): void {
  savedRoutes.value = deleteSavedRoute(id, zoneId.value)
  toast('已删除收藏路线', 'info')
}

watch(
  draftPath,
  (val) => {
    if (val.length >= 2) saveLastDraftPath(zoneId.value, val)
  },
  { deep: true },
)

function toggleCheckpoint(id: string): void {
  checkpointsCustom.value = true
  const idx = selectedIds.value.indexOf(id)
  if (idx >= 0) selectedIds.value.splice(idx, 1)
  else selectedIds.value.push(id)
}

function selectAllCheckpoints(): void {
  checkpointsCustom.value = true
  selectedIds.value = zoneCheckpoints.value.map((c) => c.id)
}

function clearCheckpointPick(): void {
  checkpointsCustom.value = true
  selectedIds.value = []
}

function onPathUpdate(next: Array<[number, number]>): void {
  draftPath.value = next
}

function clearPath(): void {
  draftPath.value = []
  mapRef.value?.clearDraft()
}

function clearPreview(): void {
  preview.value = null
  autoThumb.value = null
  generatedParams.value = null
  previewAt.value = 0
  timeHintStale.value = false
  generateError.value = ''
  generateHint.value = ''
  setPreviewCache(null)
}

function clearAllTrack(): void {
  clearPath()
  clearPreview()
  toast('已清空路线与生成的轨迹', 'info')
}

function resetSimulation(): void {
  clearPath()
  clearPreview()
  imageMode.value = 'auto'
  customThumb.value = null
  customRecordPhoto.value = null
  stepMode.value = 'auto'
  customSteps.value = 5200
  cadenceOffset.value = 0
  targetKm.value = defaults.targetKm
  setSpeed(defaults.baseSpeed)
  speedPattern.value = defaults.speedPattern
  speedVariancePct.value = defaults.speedVariancePct
  seedInput.value = ''
  radius.value = defaults.radius
  noisePct.value = defaults.noisePct
  checkpointsCustom.value = false
  selectedIds.value = zoneCheckpoints.value.map((c) => c.id)
  setStartOffset(0)
  toast('已清空路线与轨迹，并恢复默认参数（打卡点已默认全选）', 'info')
}

function onDemoSchoolChange(): void {
  const school = demoSchoolByKey(store.demoSchool)
  preview.value = null
  setPreviewCache(null)
  checkpointsCustom.value = false
  selectedIds.value = []
  draftPath.value = []
  generateError.value = ''
  generateHint.value = ''
  mapRef.value?.clearDraft()
  void loadZone(true)
  toast(`已切换到 ${school.name}，重新绘制路线后会按该校跑区生成轨迹`, 'info')
}

const pacePresets = [240, 270, 300, 330, 390]

function setSpeed(value: number): void {
  const nextSpeed = Math.round(clamp(Number(value) || defaults.baseSpeed, MIN_SPEED, MAX_SPEED) * 100) / 100
  baseSpeed.value = nextSpeed
  const nextPace = clamp(Math.round(1000 / nextSpeed), MIN_PACE, MAX_PACE)
  paceSec.value = nextPace
  paceText.value = paceToInput(nextPace)
}

function setPace(value: number): void {
  const nextPace = clamp(Math.round(value), MIN_PACE, MAX_PACE)
  paceSec.value = nextPace
  paceText.value = paceToInput(nextPace)
  baseSpeed.value = Math.round((1000 / nextPace) * 100) / 100
}

function onPaceTextChange(): void {
  const parsed = parsePace(paceText.value)
  if (parsed === null) {
    paceText.value = paceToInput(paceSec.value)
    return
  }
  setPace(parsed)
}

function isMarkActive(markValue: number): boolean {
  return Math.abs(baseSpeed.value - markValue) < 0.04
}

const estimatedSpeedRange = computed(() => {
  const amp = speedPattern.value === 'steady' ? 0.045 : speedVariancePct.value / 100
  const lo = Math.max(0.65, +(baseSpeed.value * (1 - amp)).toFixed(2))
  const hi = Math.min(6.3, +(baseSpeed.value * (1 + amp)).toFixed(2))
  const loBand = speedBandLabel(lo)
  const hiBand = speedBandLabel(hi)
  const bandText = loBand === hiBand ? loBand : `${loBand} ↔ ${hiBand}`
  return `${lo.toFixed(2)} ~ ${hi.toFixed(2)} m/s（${bandText}）`
})

function randomSeed(): void {
  seedInput.value = String(Math.floor(Math.random() * 900000) + 100000)
}

const activeSeed = computed<number | null>(() => {
  if (seedInput.value.trim() !== '') return Number(seedInput.value)
  return preview.value?.seed ?? null
})

const naturalStepsEstimate = computed(() => {
  if (preview.value) {
    const autoPlan = buildStepPlan({
      points: preview.value.points,
      usedTime: preview.value.stats.durationSec,
      distanceKm: preview.value.stats.distanceKm,
      stepMode: 'auto',
      cadenceOffset: cadenceOffset.value,
      seed: activeSeed.value,
    })
    return autoPlan.stepNum
  }
  const estSec = Math.max(60, Math.round((Number(targetKm.value || 3) * 1000) / Math.max(1.2, baseSpeed.value)))
  const spm = Math.max(95, speedToCadenceSpm(baseSpeed.value) + cadenceOffset.value)
  return Math.round((estSec * spm) / 60)
})

const liveStepPlan = computed(() => {
  if (!preview.value) return null
  return buildStepPlan({
    points: preview.value.points,
    usedTime: preview.value.stats.durationSec,
    distanceKm: preview.value.stats.distanceKm,
    stepMode: stepMode.value,
    customSteps: customSteps.value,
    cadenceOffset: cadenceOffset.value,
    seed: activeSeed.value,
  })
})

const stealthLuckyList = computed(() => stealthLuckyPresetsOf(naturalStepsEstimate.value, 5))

function pickLuckySteps(steps: number, tag?: string): void {
  stepMode.value = 'custom'
  customSteps.value = clamp(Math.round(steps), 0, 99999)
  if (tag) toast(`已选步数 ${customSteps.value}（${tag}）`, 'info')
}

function handleRollLucky(): void {
  const picked = rollLuckySteps(naturalStepsEstimate.value, customSteps.value)
  pickLuckySteps(picked.steps, picked.tag)
}

function cadenceStyleLabel(offset: number): string {
  if (offset <= -10) return '大步慢频'
  if (offset >= 10) return '小步高频'
  return '标准步频'
}

const preview = ref<PreviewResponse | null>(null)
const generatedParams = ref<{
  targetKm: number
  baseSpeed: number
  speedPattern: SpeedPattern
  speedVariancePct: number
  noisePct: number
  radius: number
  selectedSig: string
} | null>(null)

const currentSelectedSig = computed(() => [...selectedIds.value].sort().join(','))

const timingWarning = computed<string>(() => {
  const usedSec =
    preview.value?.stats.durationSec ??
    Math.max(60, Math.round((Number(targetKm.value || 3) * 1000) / Math.max(1.2, baseSpeed.value)))
  const slack = 115
  const nowSec = Math.floor(Date.now() / 1000)
  let startTs = 0
  let endTs = 0
  if (startMode.value === 'now') {
    endTs = nowSec
    startTs = endTs - usedSec - slack
  } else {
    const parsed = toLocalTs(startAt.value)
    if (!Number.isFinite(parsed)) return ''
    startTs = parsed
    endTs = startTs + usedSec + slack
  }
  const dayKey = (ts: number) => {
    const d = new Date(ts * 1000)
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
  }
  if (dayKey(startTs) !== dayKey(nowSec) || dayKey(endTs) !== dayKey(nowSec)) {
    return '预计开跑或停表时刻不在今天（跨零点或非当日），服务端会判「跑步记录当天内上传才有效」而作废，请调整开始时间。'
  }
  if (endTs > nowSec + 180) {
    return '预计停表时刻晚于当前时间，超前提交可能被服务端拒绝或判异常。'
  }
  const r = zoneRules.value
  if (r?.isCheckTime) {
    const openMin = parseClockMinutes(r.runStartTime)
    const closeMin = parseClockMinutes(r.runEndTime)
    if (openMin !== null && closeMin !== null && closeMin > openMin) {
      const sd = new Date(startTs * 1000)
      const ed = new Date(endTs * 1000)
      const sMin = sd.getHours() * 60 + sd.getMinutes()
      const eMin = ed.getHours() * 60 + ed.getMinutes()
      if (sMin < openMin || eMin > closeMin) {
        return `预计跑步时段超出跑区开放时间窗（${fmtWindowValue(r.runStartTime)} ~ ${fmtWindowValue(r.runEndTime)}），可能不计入有效成绩。`
      }
    }
  }
  return ''
})

const speedChanged = computed(() => {
  if (!preview.value || !generatedParams.value) return false
  const g = generatedParams.value
  return (
    Math.abs(baseSpeed.value - g.baseSpeed) > 0.01 ||
    speedPattern.value !== g.speedPattern ||
    (speedPattern.value !== 'steady' && speedVariancePct.value !== g.speedVariancePct) ||
    Math.abs(Number(targetKm.value) - g.targetKm) > 0.01 ||
    noisePct.value !== g.noisePct ||
    radius.value !== g.radius ||
    currentSelectedSig.value !== g.selectedSig
  )
})
const generating = ref(false)
const generateError = ref('')
const generateHint = ref('')
const previewAt = ref<number>(0)

const mapCheckpoints = computed<TrackCheckpoint[]>(() => {
  const list = preview.value?.checkpoints
  if (list && list.length) {
    return list.map((c) => ({ id: c.id, name: c.name, lat: c.lat, lng: c.lng, hit: c.hit }))
  }
  return zoneCheckpoints.value.map((c) => ({
    id: c.id,
    name: c.name,
    lat: c.lat,
    lng: c.lng,
    hit: false,
  }))
})

const speeds = computed(() => (preview.value?.points ?? []).map((p) => Number(p.s) || 0))

const checkpointIdx = computed(() => {
  const list: number[] = []
  ;(preview.value?.points ?? []).forEach((point, index) => {
    if (point.p !== undefined && point.p !== null) list.push(index)
  })
  return list
})

const hitCount = computed(
  () => (preview.value?.checkpoints ?? []).filter((item) => item.hit).length,
)

function signedKm(value: number): string {
  if (!Number.isFinite(value)) return '--'
  const sign = value > 0 ? '+' : ''
  return `${sign}${value.toFixed(2)}`
}

const statItems = computed(() => {
  const stats = preview.value?.stats
  const total = preview.value?.checkpoints.length ?? 0
  const passed = (preview.value?.diagnostics ?? []).filter((item) => item.level === 'pass').length
  const diagTotal = preview.value?.diagnostics.length ?? 0
  const distance = Number(stats?.distanceKm ?? 0)
  const minS = stats?.minSpeed ?? (speeds.value.length ? Math.min(...speeds.value) : undefined)
  const sp = liveStepPlan.value
  return [
    { label: '实测距离', value: fmtKm(stats?.distanceKm), unit: 'km' },
    { label: '里程偏差', value: signedKm(distance - Number(targetKm.value)), unit: 'km' },
    { label: '用时', value: fmtDuration(stats?.durationSec), unit: '' },
    { label: '平均配速', value: fmtPace(stats?.paceSecPerKm), unit: '/km' },
    { label: '平均速度', value: fmtFixed(stats?.avgSpeed, 2), unit: 'm/s' },
    { label: '速度区间', value: stats ? `${fmtFixed(minS, 2)}~${fmtFixed(stats?.maxSpeed, 2)}` : '--', unit: 'm/s' },
    { label: '轨迹点', value: fmtInt(stats?.pointCount), unit: '个' },
    { label: 'GPS 噪声', value: fmtPct(stats?.noisePct), unit: '' },
    { label: '打卡命中', value: `${hitCount.value}/${total}`, unit: '个' },
    { label: '诊断通过', value: `${passed}/${diagTotal}`, unit: '项' },
    { label: '模拟步数', value: fmtInt(sp?.stepNum ?? 0), unit: '步' },
    { label: '平均步频', value: fmtInt(sp?.avgCadence ?? 0), unit: '步/分' },
  ]
})

const verdict = computed(() => preview.value?.verdict ?? null)

const noiseActual = computed(() => preview.value?.noiseActual ?? null)

async function generate(): Promise<void> {
  if (generating.value) return
  if (draftPath.value.length < 2) {
    if (!handleAutoRoute(true)) {
      toast('请先在地图上绘制路径（至少 2 个点）', 'warning')
      return
    }
  }
  generating.value = true
  generateError.value = ''
  generateHint.value = ''
  try {
    const cleanSpeed = Math.round(clamp(Number(baseSpeed.value) || defaults.baseSpeed, MIN_SPEED, MAX_SPEED) * 100) / 100
    const cleanPace = clamp(Math.round(1000 / cleanSpeed), MIN_PACE, MAX_PACE)
    const cleanKm = clamp(Number(targetKm.value) || MIN_KM, MIN_KM, MAX_KM)
    const cleanVar = clamp(Math.round(Number(speedVariancePct.value) || defaults.speedVariancePct), 5, 45)
    const body: PreviewRequest = {
      targetKm: cleanKm,
      paceSec: cleanPace,
      baseSpeed: cleanSpeed,
      speedPattern: speedPattern.value,
      speedVariancePct: cleanVar,
      stepMode: stepMode.value,
      customSteps: stepMode.value === 'custom' ? clamp(Math.round(Number(customSteps.value) || 0), 0, 99999) : null,
      cadenceOffset: cadenceOffset.value,
      seed: seedInput.value.trim() === '' ? null : Number(seedInput.value),
      startAt: startAt.value || toLocalInputSec(new Date()),
      startMode: startMode.value,
      path: draftPath.value,
      radius: radius.value,
      noisePct: noisePct.value,
      mustHit: selectedIds.value.length ? selectedIds.value : undefined,
    }
    const result = await previewTrack(body)
    preview.value = result.data
    autoThumb.value = null
    generatedParams.value = {
      targetKm: cleanKm,
      baseSpeed: cleanSpeed,
      speedPattern: speedPattern.value,
      speedVariancePct: cleanVar,
      noisePct: noisePct.value,
      radius: radius.value,
      selectedSig: currentSelectedSig.value,
    }
    timeHintStale.value = false
    if (!selectedIds.value.length && result.data.anchored?.length) {
      selectedIds.value = result.data.anchored.map((x) => x.id)
    }
    previewAt.value = Date.now()
    setPreviewCache({
      points: result.data.points,
      checkpoints: result.data.checkpoints,
      stats: result.data.stats,
      diagnostics: result.data.diagnostics,
      verdict: result.data.verdict,
      seed: result.data.seed,
      baseSpeed: result.data.baseSpeed ?? cleanSpeed,
      speedPattern: result.data.speedPattern ?? speedPattern.value,
      speedVariancePct: result.data.speedVariancePct ?? cleanVar,
      createdAt: Date.now(),
      params: {
        targetKm: body.targetKm,
        paceSec: body.paceSec,
        baseSpeed: cleanSpeed,
        speedPattern: speedPattern.value,
        speedVariancePct: cleanVar,
        stepMode: stepMode.value,
        customSteps: customSteps.value,
        cadenceOffset: cadenceOffset.value,
        selectedIds: [...selectedIds.value],
        path: draftPath.value.map((p) => [p[0], p[1]] as [number, number]),
        seed: body.seed,
        startAt: body.startAt,
        startMode: startMode.value,
        radius: radius.value,
        noisePct: noisePct.value,
      },
    })
    toast(
      result.data.verdict.pass ? '变速轨迹已生成，判定通过' : '变速轨迹已生成，' + result.data.verdict.reasons.length + ' 项未通过',
      result.data.verdict.pass ? 'success' : 'warning',
    )
  } catch (e) {
    generateError.value = errorText(e)
    generateHint.value = errorHint(e)
    toast(`生成失败：${errorText(e)}`, 'danger')
  } finally {
    generating.value = false
  }
}

const modalOpen = ref(false)
const submitting = ref(false)
const submitError = ref('')
const submitHint = ref('')
const submitId = ref('')
const submitStatus = ref<SubmitStatus | null>(null)
let pollTimer: number | undefined

function stopPolling(): void {
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer)
    pollTimer = undefined
  }
}

async function pollOnce(): Promise<SubmitStatus | null> {
  if (!submitId.value) return null
  try {
    const result = await fetchSubmit(submitId.value)
    submitStatus.value = result.data
    return result.data
  } catch (e) {
    submitError.value = errorText(e)
    submitHint.value = errorHint(e)
    stopPolling()
    return null
  }
}

function startPolling(): void {
  stopPolling()
  pollTimer = window.setInterval(() => {
    void pollOnce().then((state) => {
      if (!state || state.state !== 'running') stopPolling()
    })
  }, 700)
}

async function runSubmit(): Promise<void> {
  const track = preview.value
  if (!track || speedChanged.value) return
  stopPolling()
  submitting.value = true
  submitError.value = ''
  submitHint.value = ''
  submitId.value = ''
  submitStatus.value = null
  try {
    const ptSpeeds = track.points.map((p) => Number(p.s) || 0).filter((v) => v > 0)
    const minS = ptSpeeds.length ? +Math.min(...ptSpeeds).toFixed(2) : (track.stats.minSpeed ?? 0)
    const maxS = ptSpeeds.length ? +Math.max(...ptSpeeds).toFixed(2) : track.stats.maxSpeed
    const activePattern = track.speedPattern ?? speedPattern.value
    const activeBase = track.baseSpeed ?? baseSpeed.value
    const activeVar = track.speedVariancePct ?? speedVariancePct.value
    const sp = liveStepPlan.value
    const cleanCustomSteps = clamp(Math.round(Number(customSteps.value) || 0), 0, 99999)
    const result = await submitTrack({
      points: track.points,
      checkpoints: track.checkpoints,
      imageMode: imageMode.value,
      ...(imageMode.value === 'custom' && customThumb.value
        ? { customFileImg: customThumb.value.dataUrl }
        : {}),
      ...(customRecordPhoto.value
        ? { customRecordImg: customRecordPhoto.value.dataUrl }
        : {}),
      submittedTrack: {
        speedPattern: activePattern,
        baseSpeed: activeBase,
        speedVariancePct: activeVar,
        minSpeed: minS,
        maxSpeed: maxS,
        stats: track.stats,
        pointCount: track.points.length,
        stepMode: stepMode.value,
        stepNum: sp?.stepNum ?? 0,
        avgCadence: sp?.avgCadence ?? 0,
        imageMode: imageMode.value,
      },
      meta: {
        targetKm: Number(targetKm.value),
        previewKm: track.stats.distanceKm,
        paceSec: track.stats.paceSecPerKm || Number(paceSec.value),
        baseSpeed: activeBase,
        speedPattern: activePattern,
        speedVariancePct: activeVar,
        stepMode: stepMode.value,
        customSteps: stepMode.value === 'custom' ? cleanCustomSteps : null,
        cadenceOffset: cadenceOffset.value,
        seed: activeSeed.value,
        startAt: startAt.value,
        startTs: toLocalTs(startAt.value),
        startMode: startMode.value,
        radius: Number(radius.value),
        pinned: (preview.value?.anchored ?? []).map((x) => x.id).length
          ? (preview.value?.anchored ?? []).map((x) => x.id)
          : (preview.value?.pinned ?? []).map((x: { id: string }) => x.id),
        mobileModel: store.settings.mobileModel,
        mobileDeviceId: store.settings.mobileDeviceId,
        mobileOsVersion: store.settings.mobileOsVersion,
        source: 'web-console',
      },
    })
    submitId.value = result.data.submitId
    const first = await pollOnce()
    if (!first || first.state === 'running') startPolling()
  } catch (e) {
    submitError.value = errorText(e)
    submitHint.value = errorHint(e)
  } finally {
    submitting.value = false
  }
}

function openSubmit(): void {
  if (!preview.value) {
    toast('请先在地图上绘制路径并生成轨迹', 'warning')
    return
  }
  if (speedChanged.value) {
    toast('配速、路线或打卡点已变更，请先点击「生成轨迹」刷新后再提交', 'warning')
    return
  }
  if (imageMode.value === 'custom' && !customThumb.value) {
    toast('已选「自定义图片」模式，请先选择要上传的缩略图（或切回自动合成地图）', 'warning')
    return
  }
  if (timingWarning.value && !isDemoMode()) {
    if (!window.confirm(`${timingWarning.value}\n\n确定仍要继续提交吗？`)) return
  }
  modalOpen.value = true
  void runSubmit()
}

function closeModal(): void {
  modalOpen.value = false
  stopPolling()
}

const submitTone = computed(() => {
  if (submitError.value) return 'danger' as const
  if (!submitStatus.value) return 'primary' as const
  if (submitStatus.value.state === 'failed') return 'danger' as const
  if (submitStatus.value.state === 'done') return submitStatus.value.verdict.pass ? ('success' as const) : ('warning' as const)
  return 'primary' as const
})

const submitLabel = computed(() => {
  if (submitError.value) return '链路中断'
  if (!submitStatus.value) return '待提交'
  if (submitStatus.value.state === 'running') return '执行中'
  if (submitStatus.value.state === 'failed') return '提交失败'
  return submitStatus.value.verdict.pass ? '提交成功' : '已入库 · 未计入有效'
})

function stepTone(state: string): 'success' | 'danger' | 'neutral' {
  if (state === 'ok') return 'success'
  if (state === 'fail') return 'danger'
  return 'neutral'
}

function stepText(state: string): string {
  if (state === 'ok') return '成功'
  if (state === 'fail') return '失败'
  return '跳过'
}

onMounted(() => {
  const cached = store.preview
  if (cached && Array.isArray(cached.params.selectedIds) && cached.params.selectedIds.length > 0) {
    selectedIds.value = [...cached.params.selectedIds]
    checkpointsCustom.value = true
  }
  const pending = consumePendingRoute()
  if (pending && pending.path.length >= 2) {
    draftPath.value = pending.path
    toast(`已载入${pending.label || '历史路线'}（${pending.path.length} 个节点）`, 'success')
    setTimeout(() => mapRef.value?.fitAll(), 80)
  }
  void loadZone()
  void checkTodayDone()
  if (!cached) return
  const cachedBase = cached.baseSpeed ?? cached.params.baseSpeed ?? +(1000 / (cached.params.paceSec || 330)).toFixed(2)
  const cachedPattern: SpeedPattern = cached.speedPattern ?? cached.params.speedPattern ?? 'smooth'
  const cachedVar = cached.speedVariancePct ?? cached.params.speedVariancePct ?? 20
  preview.value = {
    points: cached.points,
    checkpoints: cached.checkpoints,
    stats: cached.stats,
    diagnostics: cached.diagnostics,
    verdict: cached.verdict,
    seed: cached.seed,
    baseSpeed: cachedBase,
    speedPattern: cachedPattern,
    speedVariancePct: cachedVar,
  }
  baseSpeed.value = cachedBase
  speedPattern.value = cachedPattern
  speedVariancePct.value = cachedVar
  if (cached.params.stepMode) stepMode.value = cached.params.stepMode
  if (typeof cached.params.customSteps === 'number') customSteps.value = cached.params.customSteps
  if (typeof cached.params.cadenceOffset === 'number') cadenceOffset.value = cached.params.cadenceOffset
  previewAt.value = cached.createdAt
  targetKm.value = cached.params.targetKm
  paceSec.value = cached.params.paceSec
  paceText.value = paceToInput(cached.params.paceSec)
  if (!pending && Array.isArray(cached.params.path) && cached.params.path.length >= 2) {
    draftPath.value = cached.params.path.map((p) => [Number(p[0]), Number(p[1])] as [number, number])
  }

  radius.value = cached.params.radius
  if (typeof cached.params.noisePct === 'number') noisePct.value = cached.params.noisePct
  generatedParams.value = {
    targetKm: cached.params.targetKm,
    baseSpeed: cachedBase,
    speedPattern: cachedPattern,
    speedVariancePct: cachedVar,
    noisePct: typeof cached.params.noisePct === 'number' ? cached.params.noisePct : 8,
    radius: cached.params.radius,
    selectedSig: currentSelectedSig.value,
  }
  const cachedMode = cached.params.startMode === 'at' ? 'at' : 'now'
  nowAnchor.value = cachedMode === 'now' ? cached.params.startAt : ''
  startAt.value = cached.params.startAt
  startMode.value = cachedMode
  seedInput.value = cached.params.seed === null ? '' : String(cached.params.seed)
})

onBeforeUnmount(() => {
  stopPolling()
})
</script>

<template>
  <div class="page">
    <div class="page__head">
      <div>
        <h2 class="page__title">模拟跑步</h2>
        <p class="page__desc">在地图上手绘路线，按目标里程与配速生成轨迹，预览后提交</p>
      </div>
      <div class="page__actions">
        <UiButton variant="ghost" size="sm" @click="router.push('/device')">前往设备控制台</UiButton>
      </div>
    </div>

    <DemoSchoolSwitch v-if="isDemoMode()" @change="onDemoSchoolChange" />

    <div v-if="generateError" class="alert">
      <span class="alert__text">{{ generateError }}</span>
      <span v-if="generateHint" class="alert__hint">{{ generateHint }}</span>
    </div>

    <div class="sim-grid">
      <UiCard class="area-params" title="参数" desc="支持自动串点环线与模板收藏">
        <div class="form">
          <div class="field-block route-panel">
            <div class="field-head">
              <span class="field-label">路线方案</span>
              <span class="field-value">
                {{ draftPath.length >= 2 ? `已就绪 · ${measurePathKm(draftPath).toFixed(2)} km` : '未绘制' }}
              </span>
            </div>
            <div class="inline-row">
              <UiButton variant="secondary" size="sm" @click="handleAutoRoute(false)">自动串点环线</UiButton>
              <UiButton v-if="draftPath.length >= 2" variant="ghost" size="sm" @click="startSaveRoute">收藏路线</UiButton>
            </div>
            <div v-if="savingRoute" class="route-save">
              <input v-model="routeNameInput" class="inp" type="text" placeholder="路线名称（如 田径场顺跑）" @keydown.enter.prevent="confirmSaveRoute" />
              <div class="inline-row">
                <UiButton variant="primary" size="sm" @click="confirmSaveRoute">确定</UiButton>
                <UiButton variant="ghost" size="sm" @click="savingRoute = false">取消</UiButton>
              </div>
            </div>
            <div v-if="savedRoutes.length" class="lucky-group">
              <span class="lucky-group__title">已收藏路线（点击即载入）</span>
              <div class="chips">
                <span v-for="rt in savedRoutes" :key="rt.id" class="saved-chip">
                  <button type="button" class="saved-chip__main" :title="`${rt.lengthKm.toFixed(2)} km`" @click="applySavedRoute(rt)">
                    {{ rt.name }}
                  </button>
                  <button type="button" class="saved-chip__del" title="删除收藏" @click="removeSavedRoute(rt.id)">×</button>
                </span>
              </div>
            </div>
          </div>

          <div class="field-block">
            <div class="field-head">
              <span class="field-label">目标里程</span>
              <span class="field-value">{{ fmtKm(Number(targetKm)) }} km</span>
            </div>
            <input v-model.number="targetKm" class="range" type="range" :min="MIN_KM" :max="MAX_KM" step="0.1" />
            <div class="field-foot">
              <span class="field-hint">1.5 ~ 10.0 km</span>
              <input v-model.number="targetKm" class="inp field-input" type="number" :min="MIN_KM" :max="MAX_KM" step="0.1" />
            </div>
          </div>

          <div class="field-block speed-panel">
            <label class="field-head" for="sim-base-speed">
              <span class="field-label">速度与配速</span>
              <span class="field-value">
                {{ fmtFixed(baseSpeed, 2) }} m/s · {{ fmtPace(paceSec) }}/km（{{ speedBandLabel(baseSpeed) }}）
              </span>
            </label>
            <input
              id="sim-base-speed"
              class="range"
              type="range"
              :min="MIN_SPEED"
              :max="MAX_SPEED"
              step="0.05"
              :value="baseSpeed"
              :aria-valuetext="`${fmtFixed(baseSpeed, 2)} 米每秒，配速 ${fmtPace(paceSec)}，${speedBandLabel(baseSpeed)}`"
              @input="setSpeed(Number(($event.target as HTMLInputElement).value))"
            />
            <div class="speed-marks" role="group" aria-label="速度刻度">
              <button
                v-for="mark in speedMarks"
                :key="mark.value"
                type="button"
                :style="{ left: `${100 * (mark.value - MIN_SPEED) / (MAX_SPEED - MIN_SPEED)}%` }"
                :aria-label="`${mark.label}，${mark.value} m/s`"
                :aria-pressed="isMarkActive(mark.value)"
                @click="setSpeed(mark.value)"
              >{{ mark.label }}</button>
            </div>
            <div class="dual-inputs">
              <label class="dual-inputs__item">
                <span>速度(m/s)</span>
                <input
                  :value="baseSpeed"
                  class="inp field-input"
                  type="number"
                  :min="MIN_SPEED"
                  :max="MAX_SPEED"
                  step="0.05"
                  @change="setSpeed(Number(($event.target as HTMLInputElement).value))"
                />
              </label>
              <label class="dual-inputs__item">
                <span>配速</span>
                <input
                  v-model="paceText"
                  class="inp field-input"
                  type="text"
                  inputmode="numeric"
                  @change="onPaceTextChange"
                  @blur="onPaceTextChange"
                />
              </label>
            </div>
            <div class="chips">
              <button
                v-for="preset in pacePresets"
                :key="preset"
                type="button"
                class="chip"
                :class="{ 'is-active': paceSec === preset }"
                @click="setPace(preset)"
              >
                {{ fmtPace(preset) }}
              </button>
            </div>

            <div class="field-sub">
              <span class="field-label">变速模式</span>
              <div class="chips" role="group" aria-label="变速模式">
                <button
                  v-for="(label, pattern) in speedPatternLabels"
                  :key="pattern"
                  type="button"
                  class="chip"
                  :class="{ 'is-active': speedPattern === pattern }"
                  :aria-pressed="speedPattern === pattern"
                  @click="speedPattern = pattern"
                >{{ label }}</button>
              </div>
            </div>

            <div v-if="speedPattern !== 'steady'" class="field-sub">
              <div class="field-head">
                <span class="field-label">{{ speedPattern === 'intervals' ? '交替变速幅度' : '平滑浮动幅度' }}</span>
                <span class="field-value">±{{ speedVariancePct }}%</span>
              </div>
              <input v-model.number="speedVariancePct" class="range" type="range" min="5" max="45" step="1" />
              <span class="field-hint">预计波动：{{ estimatedSpeedRange }}</span>
            </div>
            <span v-else class="field-hint">均衡稳速：保留约 ±4.5% 自然呼吸微浮（{{ estimatedSpeedRange }}）</span>
          </div>

          <div class="field-block step-panel">
            <div class="field-head">
              <span class="field-label">步数与步频模拟</span>
              <span class="field-value">
                <template v-if="liveStepPlan">
                  {{ fmtInt(liveStepPlan.stepNum) }} 步 · {{ liveStepPlan.avgCadence }}/分
                </template>
                <template v-else-if="stepMode === 'custom'">
                  {{ fmtInt(customSteps) }} 步（自定义）
                </template>
                <template v-else-if="stepMode === 'zero'">0 步</template>
                <template v-else>约 {{ fmtInt(naturalStepsEstimate) }} 步</template>
              </span>
            </div>

            <div class="seg" role="group" aria-label="步数模拟模式">
              <button
                type="button"
                class="seg__btn"
                :class="{ 'is-active': stepMode === 'auto' }"
                @click="stepMode = 'auto'"
              >拟真联动</button>
              <button
                type="button"
                class="seg__btn"
                :class="{ 'is-active': stepMode === 'custom' }"
                @click="stepMode = 'custom'"
              >吉利 / 自定</button>
              <button
                type="button"
                class="seg__btn"
                :class="{ 'is-active': stepMode === 'zero' }"
                @click="stepMode = 'zero'"
              >零步(0)</button>
            </div>

            <template v-if="stepMode === 'auto'">
              <div class="field-head">
                <span class="field-label">步频风格微调</span>
                <span class="field-value">
                  {{ cadenceOffset > 0 ? `+${cadenceOffset}` : cadenceOffset }} 步/分（{{ cadenceStyleLabel(cadenceOffset) }}）
                </span>
              </div>
              <input v-model.number="cadenceOffset" class="range" type="range" min="-20" max="20" step="1" />
              <span class="field-hint">
                {{ liveStepPlan ? liveStepPlan.note : `随实时速度曲线自动推算每分钟步频（约 150~185 步/分），当前里程预计约 ${fmtInt(naturalStepsEstimate)} 步` }}
              </span>
            </template>

            <template v-else-if="stepMode === 'custom'">
              <div class="inline-row">
                <input
                  v-model.number="customSteps"
                  class="inp"
                  type="number"
                  min="0"
                  max="99999"
                  step="1"
                  placeholder="输入目标总步数"
                />
                <UiButton variant="secondary" size="sm" @click="handleRollLucky">摇靓号</UiButton>
              </div>

              <div class="lucky-group">
                <span class="lucky-group__title">贴合当前里程的隐蔽靓号（步频自然）</span>
                <div class="chips">
                  <button
                    v-for="item in stealthLuckyList"
                    :key="`s-${item.steps}`"
                    type="button"
                    class="chip chip--stealth"
                    :class="{ 'is-active': customSteps === item.steps }"
                    :title="`${item.steps} 步 · ${item.tag}`"
                    @click="pickLuckySteps(item.steps, item.tag)"
                  >{{ item.steps }}</button>
                </div>
              </div>

              <div class="lucky-group">
                <span class="lucky-group__title">经典整活靓号</span>
                <div class="chips">
                  <button
                    v-for="item in CLASSIC_LUCKY_PRESETS"
                    :key="`c-${item.steps}`"
                    type="button"
                    class="chip"
                    :class="{ 'is-active': customSteps === item.steps }"
                    :title="`${item.steps} 步 · ${item.tag}`"
                    @click="pickLuckySteps(item.steps, item.tag)"
                  >{{ item.steps }}</button>
                </div>
              </div>

              <span
                class="field-hint"
                :class="{ 'hint-natural': liveStepPlan?.realism === 'natural', 'hint-playful': liveStepPlan?.realism === 'playful' }"
              >
                {{ liveStepPlan ? liveStepPlan.note : '将按速度曲线起伏等比例分配每分钟步频，保证 step_info 求和精确等于所填步数' }}
              </span>
            </template>

            <template v-else>
              <span class="field-hint">
                保持旧版默认行为：提交 step_num=0 且 step_info 全为 0。
              </span>
            </template>
          </div>

          <UiField
            label="开始时间"
            :hint="startAtHint"
          >
            <input v-model="startAt" class="inp" type="datetime-local" @input="onStartInput" @change="onStartInput" />
            <div class="inline-row start-row">
              <button
                type="button"
                class="chip"
                :class="{ 'is-active': startMode === 'now' }"
                @click="setStartOffset(0)"
              >
                现在
              </button>
              <button type="button" class="chip" @click="setStartOffset(-30)">30 分钟前</button>
              <button type="button" class="chip" @click="setStartOffset(-90)">90 分钟前</button>
            </div>
            <p v-if="timingWarning" class="timing-warn" role="alert">{{ timingWarning }}</p>
          </UiField>

          <div class="field-block">
            <div class="field-head">
              <span class="field-label">必须打卡的点</span>
              <span class="field-value">
                {{
                  !selectedIds.length
                    ? '自动选 2 个'
                    : selectedIds.length === zoneCheckpoints.length && zoneCheckpoints.length > 0
                      ? `全选 ${selectedIds.length} 个`
                      : `${selectedIds.length}/${zoneCheckpoints.length} 个`
                }}
              </span>
            </div>
            <div class="chips chips--cps">
              <button
                v-for="cp in zoneCheckpoints"
                :key="cp.id"
                type="button"
                class="chip"
                :class="{ 'is-active': selectedIds.includes(cp.id) }"
                :title="cp.name"
                @click="toggleCheckpoint(cp.id)"
              >
                {{ cp.name }}
              </button>
              <button
                v-if="zoneCheckpoints.length > 0 && selectedIds.length < zoneCheckpoints.length"
                type="button"
                class="chip chip--ghost"
                @click="selectAllCheckpoints"
              >
                全选
              </button>
              <button
                v-if="selectedIds.length"
                type="button"
                class="chip chip--ghost"
                @click="clearCheckpointPick"
              >
                自动
              </button>
            </div>
            <div class="field-foot">
              <span class="field-hint">
                轨迹会在所选打卡点坐标上精确落脚并驻留若干帧（服务端按「真的跑过」判定）
              </span>
            </div>
          </div>

          <div class="field-block thumb-panel">
            <div class="field-head">
              <span class="field-label">列表缩略图（上传 OSS）</span>
              <span class="field-value">{{ imageMode === 'custom' ? '自定义图片' : '自动合成地图' }}</span>
            </div>

            <div class="seg" role="group" aria-label="缩略图来源">
              <button
                type="button"
                class="seg__btn"
                :class="{ 'is-active': imageMode === 'auto' }"
                @click="imageMode = 'auto'"
              >自动合成地图</button>
              <button
                type="button"
                class="seg__btn"
                :class="{ 'is-active': imageMode === 'custom' }"
                @click="imageMode = 'custom'"
              >上传自定义图片</button>
            </div>

            <template v-if="imageMode === 'auto'">
              <span class="field-hint">
                提交时自动拉取高德街道瓦片，叠加乐跑绿色轨迹与打卡点合成 PNG 并上传至 OSS（file_img）。
              </span>
              <div class="inline-row">
                <UiButton
                  variant="secondary"
                  size="sm"
                  :loading="autoThumbLoading"
                  :disabled="!preview"
                  @click="loadAutoThumbPreview"
                >
                  {{ autoThumb ? '刷新合成预览' : '预览合成缩略图' }}
                </UiButton>
                <UiButton
                  v-if="autoThumb"
                  variant="ghost"
                  size="sm"
                  @click="downloadDataUrl(autoThumb.dataUrl, `lepao-map-${Date.now()}.png`)"
                >保存图片</UiButton>
              </div>
              <div v-if="autoThumb" class="thumb-preview">
                <img :src="autoThumb.dataUrl" alt="自动合成地图缩略图" class="thumb-preview__img" />
                <div class="thumb-preview__meta">
                  <span>{{ autoThumb.width }}×{{ autoThumb.height }} · {{ (autoThumb.bytes / 1024).toFixed(1) }} KB</span>
                  <span>缩放 z={{ autoThumb.zoom }} · 瓦片 {{ autoThumb.tilesOk }}/{{ autoThumb.tilesTotal }}</span>
                </div>
              </div>
            </template>

            <template v-else>
              <input
                ref="thumbInputRef"
                type="file"
                accept="image/png,image/jpeg,image/webp,image/bmp"
                class="sr-file"
                @change="onThumbInputChange"
              />
              <div
                v-if="!customThumb"
                class="upload-drop"
                :class="{ 'is-drag': thumbDragging }"
                role="button"
                tabindex="0"
                @click="thumbInputRef?.click()"
                @keydown.enter.prevent="thumbInputRef?.click()"
                @dragover.prevent="thumbDragging = true"
                @dragleave.prevent="thumbDragging = false"
                @drop.prevent="onThumbDrop"
              >
                <span class="upload-drop__title">点击选择或拖入自定义图片</span>
                <span class="upload-drop__hint">支持 PNG / JPG / WebP，提交时直接上传 OSS 作为记录缩略图</span>
              </div>
              <div v-else class="thumb-preview">
                <img :src="customThumb.dataUrl" :alt="customThumb.name" class="thumb-preview__img" />
                <div class="thumb-preview__meta">
                  <span class="u-ellipsis" :title="customThumb.name">{{ customThumb.name }}</span>
                  <span>{{ customThumb.width }}×{{ customThumb.height }} · {{ (customThumb.bytes / 1024).toFixed(1) }} KB</span>
                </div>
                <div class="inline-row">
                  <UiButton variant="secondary" size="sm" @click="thumbInputRef?.click()">更换图片</UiButton>
                  <UiButton variant="ghost" size="sm" @click="customThumb = null">移除</UiButton>
                </div>
              </div>
            </template>

            <div class="field-sub">
              <div class="field-head">
                <span class="field-label">附加运动照片（record_img，可选）</span>
                <button
                  v-if="!customRecordPhoto"
                  type="button"
                  class="chip"
                  @click="recordPhotoInputRef?.click()"
                >添加照片</button>
              </div>
              <input
                ref="recordPhotoInputRef"
                type="file"
                accept="image/png,image/jpeg,image/webp,image/bmp"
                class="sr-file"
                @change="onRecordPhotoChange"
              />
              <span v-if="!customRecordPhoto" class="field-hint">
                默认留空；若跑区要求附带运动打卡照片，可在此选择自定义图片一并上传 OSS。
              </span>
              <div v-else class="record-photo-bar">
                <img :src="customRecordPhoto.dataUrl" :alt="customRecordPhoto.name" class="record-photo-bar__img" />
                <div class="record-photo-bar__info">
                  <span class="record-photo-bar__name" :title="customRecordPhoto.name">{{ customRecordPhoto.name }}</span>
                  <span class="field-hint">{{ customRecordPhoto.width }}×{{ customRecordPhoto.height }} · {{ (customRecordPhoto.bytes / 1024).toFixed(1) }} KB</span>
                </div>
                <UiButton variant="ghost" size="sm" @click="customRecordPhoto = null">移除</UiButton>
              </div>
            </div>
          </div>

          <div class="field-block adv-box">
            <button type="button" class="adv-toggle" @click="advancedOpen = !advancedOpen">
              <span class="adv-toggle__summary">
                高级参数（噪声 {{ noisePct }}% · 半径 {{ radius }}m · {{ seedInput ? `种子 ${seedInput}` : '随机种子' }}）
              </span>
              <span class="adv-toggle__act">{{ advancedOpen ? '收起' : '展开' }}</span>
            </button>

            <div v-show="advancedOpen" class="adv-body">
              <div class="field-block">
                <div class="field-head">
                  <span class="field-label">GPS 噪声</span>
                  <span class="field-value">{{ noisePct }}%</span>
                </div>
                <input v-model.number="noisePct" class="range" type="range" min="0" max="45" step="1" />
                <div class="field-foot">
                  <span class="field-hint">真实记录约 5%~15%；0 为不加人为抖动</span>
                  <span v-if="noiseActual !== null" class="field-hint">本次实际 {{ noiseActual }}%</span>
                </div>
              </div>

              <div class="field-block">
                <div class="field-head">
                  <span class="field-label">判定半径</span>
                  <span class="field-value">{{ radius }} m</span>
                </div>
                <input v-model.number="radius" class="range" type="range" min="10" max="80" step="5" />
              </div>

              <UiField label="随机种子" hint="留空则每次随机生成全新轨迹；填写数字可复现">
                <div class="inline-row">
                  <input v-model="seedInput" class="inp" type="number" placeholder="留空随机" />
                  <UiButton variant="secondary" size="sm" @click="randomSeed">随机</UiButton>
                </div>
              </UiField>
            </div>
          </div>
        </div>

        <template #footer>
          <span class="foot-note">生成后可在右侧查看结果</span>
        </template>
      </UiCard>

      <UiCard class="area-map" title="轨迹预览" desc="在地图上依次点击绘制路线；圆点为打卡点" flush>
        <template #actions>
          <UiTag tone="neutral">{{ fmtKm(preview?.stats.distanceKm) }} km</UiTag>
          <UiTag tone="primary">{{ hitCount }}/{{ preview?.checkpoints.length ?? 0 }} 命中</UiTag>
          <UiTag v-if="preview?.mode === 'manual'" tone="neutral">手绘 · {{ preview?.pathLengthM }} m</UiTag>
          <UiTag v-if="preview?.playSec" tone="neutral">注入 {{ preview?.playSec }}s</UiTag>
          <UiTag v-if="preview?.anchored?.length" tone="primary">钉住 {{ preview?.anchored?.length }} 点</UiTag>
          <UiTag v-if="noiseActual !== null" tone="neutral">噪声 {{ noiseActual }}%</UiTag>
          <UiTag v-if="preview?.missed?.length" tone="warning">未覆盖 {{ preview?.missed?.length }} 点</UiTag>
          <UiTag v-if="draftPath.length" tone="neutral">手绘 {{ draftPath.length }} 点</UiTag>
          <UiButton v-if="draftPath.length" size="sm" variant="ghost" @click="clearPath">清除手绘</UiButton>
          <UiButton v-if="preview" size="sm" variant="ghost" @click="clearPreview">清除轨迹</UiButton>
        </template>
        <TrackMap
          ref="mapRef"
          drawable
          :path="draftPath"
          @update:path="onPathUpdate"
          @clear="clearAllTrack"
          @auto-route="handleAutoRoute(false)"
          :points="preview?.points ?? []"
          :checkpoints="mapCheckpoints"
          :height="520"
          :loading="generating"
          empty-text="尚未生成轨迹"
        />
      </UiCard>

      <UiCard class="area-result" title="运行结果">
        <template #actions>
          <UiStatus
            v-if="verdict"
            :tone="verdict.pass ? 'success' : 'danger'"
            :label="verdict.pass ? '判定通过' : '判定未通过'"
          />
        <UiTag v-else tone="neutral">未生成</UiTag>
        </template>

        <div v-if="!preview" class="result-empty">
          <p class="result-empty__text">尚未生成轨迹</p>
        <p class="result-empty__hint">设置左侧参数后点击「生成轨迹」</p>
        </div>

        <template v-else>
          <div class="stat-grid">
            <div v-for="item in statItems" :key="item.label" class="stat-item">
              <span class="stat-item__label">{{ item.label }}</span>
              <span class="stat-item__value">
                {{ item.value }}<em v-if="item.unit">{{ item.unit }}</em>
              </span>
            </div>
          </div>

          <div class="diag-block">
            <div class="diag-block__head">
              <span class="diag-block__title">速度曲线</span>
              <span class="diag-block__meta">
                {{ speedPatternLabels[preview.speedPattern ?? 'smooth'] }}
                <template v-if="preview.speedPattern && preview.speedPattern !== 'steady' && preview.speedVariancePct">
                  · ±{{ preview.speedVariancePct }}%
                </template>
              </span>
            </div>
            <SpeedChart :series="speeds" :checkpoints="checkpointIdx" :height="148" />
          </div>

          <div v-if="liveStepPlan" class="diag-block">
            <div class="diag-block__head">
              <span class="diag-block__title">每分钟步频（step_info）</span>
              <span class="diag-block__meta">
                {{ liveStepPlan.mode === 'custom' ? '自定义靓号' : liveStepPlan.mode === 'zero' ? '零步模式' : '拟真联动' }}
                <template v-if="liveStepPlan.avgStrideM > 0"> · 步幅 {{ liveStepPlan.avgStrideM }} m</template>
              </span>
            </div>
            <StepChart
              :steps-list="liveStepPlan.stepInfo.list"
              :bucket-seconds="liveStepPlan.bucketSeconds"
              :height="132"
            />
          </div>

          <div v-if="verdict && !verdict.pass && verdict.reasons.length" class="reasons">
          <p class="reasons__title">未通过原因</p>
            <p v-for="(reason, index) in verdict.reasons" :key="index" class="reasons__item">{{ reason }}</p>
          </div>

          <div class="diag-block">
            <div class="diag-block__head">
              <span class="diag-block__title">数据诊断</span>
              <span class="diag-block__meta">{{ preview.diagnostics.filter((d) => d.level === 'pass').length }} / {{ preview.diagnostics.length }} 项通过</span>
            </div>
            <DiagList :items="preview.diagnostics" compact />
          </div>
        </template>
      </UiCard>
    </div>

    <div class="actions">
      <div class="actions__info">
        <UiTag v-if="todayValidDone" tone="warning">今日已有有效记录</UiTag>
        <span class="actions__hint">
          {{
            speedChanged
              ? '配速、路线或打卡点已变更，请先刷新轨迹'
              : preview
                ? `就绪：${fmtKm(preview.stats.distanceKm)} km · ${fmtPace(preview.stats.paceSecPerKm)}/km · ${fmtInt(liveStepPlan?.stepNum ?? 0)} 步`
                : draftPath.length >= 2
                  ? '路线已绘好，点击「生成轨迹」查看预览'
                  : '懒得画图可直接点「一键串点并生成」'
          }}
        </span>
      </div>
      <div class="actions__btns">
        <UiButton variant="ghost" :disabled="generating" @click="resetSimulation">
          清空重置
        </UiButton>
        <UiButton
          :variant="preview && !speedChanged ? 'secondary' : 'primary'"
          :loading="generating"
          :disabled="generating"
          @click="generate"
        >
          {{ preview && !speedChanged ? '换曲线重生成' : draftPath.length < 2 ? '一键串点并生成' : '生成轨迹' }}
        </UiButton>
        <UiButton
          :variant="preview && !speedChanged ? 'primary' : 'secondary'"
          :disabled="!preview || generating || speedChanged"
          @click="openSubmit"
        >
          {{ isDemoMode() ? '模拟提交' : '提交到服务器' }}
        </UiButton>
      </div>
    </div>

    <UiModal :open="modalOpen" :title="isDemoMode() ? '模拟提交' : '提交到服务器'" :width="640" @close="closeModal">
      <div class="submit">
        <div class="submit__head">
          <UiStatus :tone="submitTone" :label="submitLabel" />
          <span v-if="submitId" class="submit__id u-mono">任务 {{ submitId }}</span>
        </div>

        <div v-if="submitError" class="submit__error">
          <p class="submit__error-text">{{ submitError }}</p>
          <p v-if="submitHint" class="submit__error-hint">{{ submitHint }}</p>
        </div>

        <ol v-if="submitStatus" class="steps">
          <li v-for="(step, index) in submitStatus.steps" :key="step.step" class="step">
            <span class="step__index">{{ String(index + 1).padStart(2, '0') }}</span>
            <span class="step__label">{{ step.label }}</span>
            <UiTag :tone="stepTone(step.state)">{{ stepText(step.state) }}</UiTag>
            <span class="step__ms">{{ step.ms }} ms</span>
            <span class="step__detail">{{ step.detail }}</span>
          </li>
        </ol>

        <div v-else-if="submitting" class="submit__skeleton">
          <UiSkeleton :rows="3" :height="14" />
        </div>

        <div v-if="submitStatus && submitStatus.state !== 'running'" class="submit__verdict">
          <p v-if="submitStatus.submittedTrack" class="submit__reason">
            已提交变速数据：{{ speedPatternLabels[submitStatus.submittedTrack.speedPattern] }} ·
            基准 {{ fmtFixed(submitStatus.submittedTrack.baseSpeed, 2) }} m/s ·
            实测 {{ fmtFixed(submitStatus.submittedTrack.minSpeed, 2) }}~{{ fmtFixed(submitStatus.submittedTrack.maxSpeed, 2) }} m/s（均值 {{ fmtFixed(submitStatus.submittedTrack.stats.avgSpeed, 2) }} m/s）·
            {{ fmtDuration(submitStatus.submittedTrack.stats.durationSec) }} ·
            {{ fmtPace(submitStatus.submittedTrack.stats.paceSecPerKm) }}/km ·
            {{ fmtInt(submitStatus.submittedTrack.pointCount) }} 个轨迹点
            <template v-if="submitStatus.submittedTrack.stepNum !== undefined">
              · {{ fmtInt(submitStatus.submittedTrack.stepNum) }} 步（{{ submitStatus.submittedTrack.avgCadence ?? 0 }} 步/分）
            </template>
            <template v-if="submitStatus.submittedTrack.imageNote"> · {{ submitStatus.submittedTrack.imageNote }}</template>
          </p>
          <UiStatus
            :tone="submitStatus.verdict.pass ? 'success' : 'warning'"
            :label="isDemoMode() ? '模拟提交完成' : submitStatus.verdict.pass ? '服务端判定通过' : '未计入有效成绩（请看下方原因）'"
          />
          <p v-for="(reason, index) in submitStatus.verdict.reasons" :key="index" class="submit__reason">
            {{ reason }}
          </p>
        </div>
      </div>

      <template #footer>
        <UiButton variant="ghost" @click="closeModal">关闭</UiButton>
        <UiButton
          v-if="submitStatus && submitStatus.state === 'done'"
          variant="secondary"
          @click="router.push('/')"
        >返回概览</UiButton>
        <UiButton
          v-if="submitStatus && submitStatus.state === 'done' && submitStatus.recordId"
          variant="primary"
          @click="router.push(`/records/${submitStatus.recordId}`)"
        >查看该条记录详情</UiButton>
        <UiButton v-if="submitError" variant="primary" :loading="submitting" :disabled="speedChanged" @click="runSubmit">重试</UiButton>
      </template>
    </UiModal>
  </div>
</template>

<style scoped>
.sim-grid {
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr) 340px;
  grid-template-areas: 'params map result';
  gap: 16px;
  align-items: start;
}

.area-params {
  grid-area: params;
}

.area-map {
  grid-area: map;
}

.area-map :deep(.card__head) {
  flex-wrap: wrap;
}

.area-map :deep(.card__actions) {
  flex-wrap: wrap;
  max-width: 100%;
}

.area-result {
  grid-area: result;
}

.form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.field-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.route-panel,
.speed-panel,
.step-panel,
.thumb-panel {
  padding: 10px;
  border: 1px solid var(--c-border);
  border-radius: var(--r);
  background: var(--c-surface-2);
  gap: 8px;
}

.route-save {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.saved-chip {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--c-border);
  border-radius: var(--r-sm);
  background: var(--c-surface);
  overflow: hidden;
}

.saved-chip__main {
  border: 0;
  background: transparent;
  padding: 3px 7px;
  font-size: 11px;
  color: var(--c-text-2);
  cursor: pointer;
}

.saved-chip__main:hover {
  color: var(--c-primary);
  background: var(--c-primary-soft);
}

.saved-chip__del {
  border: 0;
  border-left: 1px solid var(--c-border);
  background: transparent;
  padding: 3px 6px;
  font-size: 11px;
  color: var(--c-text-3);
  cursor: pointer;
}

.saved-chip__del:hover {
  color: var(--c-danger);
  background: var(--c-danger-soft);
}

.dual-inputs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.dual-inputs__item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  color: var(--c-text-2);
}

.dual-inputs__item .field-input {
  width: 72px;
}

.adv-box {
  border: 1px solid var(--c-border);
  border-radius: var(--r);
  background: var(--c-surface-2);
  padding: 8px 10px;
}

.adv-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  border: 0;
  padding: 0;
  background: transparent;
  font-size: 11.5px;
  color: var(--c-text-2);
  cursor: pointer;
  text-align: left;
}

.adv-toggle__act {
  color: var(--c-primary);
  flex-shrink: 0;
}

.adv-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 10px;
  margin-top: 6px;
  border-top: 1px dashed var(--c-border);
}

.lucky-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.lucky-group__title {
  font-size: 11px;
  color: var(--c-text-3);
}

.chip--stealth {
  border-color: #bbf7d0;
  background: #f0fdf4;
  color: #166534;
}

.chip--stealth.is-active {
  border-color: #16a34a;
  background: #16a34a;
  color: #ffffff;
}

.hint-natural {
  color: #15803d;
}

.hint-playful {
  color: #b45309;
}

.sr-file {
  display: none;
}

.upload-drop {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 16px 10px;
  border: 1px dashed var(--c-border-strong);
  border-radius: var(--r-sm);
  background: var(--c-surface);
  text-align: center;
  cursor: pointer;
  transition: border-color var(--t), background-color var(--t);
}

.upload-drop:hover,
.upload-drop.is-drag {
  border-color: var(--c-primary);
  background: var(--c-primary-soft);
}

.upload-drop__title {
  font-size: 12px;
  font-weight: 500;
  color: var(--c-text);
}

.upload-drop__hint {
  font-size: 11px;
  color: var(--c-text-3);
  line-height: 1.45;
}

.thumb-preview {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--c-border);
  border-radius: var(--r-sm);
  background: var(--c-surface);
}

.thumb-preview__img {
  width: 100%;
  max-height: 210px;
  object-fit: contain;
  border-radius: 4px;
  background: #f4f3ef;
}

.thumb-preview__meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11px;
  color: var(--c-text-3);
  font-variant-numeric: tabular-nums;
}

.u-ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--c-text-2);
}

.record-photo-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px;
  border: 1px solid var(--c-border);
  border-radius: var(--r-sm);
  background: var(--c-surface);
}

.record-photo-bar__img {
  width: 40px;
  height: 40px;
  object-fit: cover;
  border-radius: 4px;
  flex-shrink: 0;
}

.record-photo-bar__info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.record-photo-bar__name {
  font-size: 12px;
  color: var(--c-text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.field-sub {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--c-border);
}

.field-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--c-text-label);
}

.field-value {
  font-size: 13px;
  font-weight: 600;
  color: var(--c-text);
  font-variant-numeric: tabular-nums;
}

.field-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.field-hint {
  font-size: 11px;
  color: var(--c-text-3);
}

.timing-warn {
  margin-top: 6px;
  padding: 7px 9px;
  border: 1px solid #fde68a;
  border-radius: var(--r-sm);
  background: #fffbeb;
  color: #b45309;
  font-size: 11px;
  line-height: 1.45;
}

.field-input {
  width: 84px;
  height: 28px;
  text-align: right;
}

.speed-marks {
  position: relative;
  height: 24px;
  margin-inline: 8px;
}

.speed-marks button {
  position: absolute;
  top: 0;
  display: grid;
  justify-items: center;
  gap: 2px;
  padding: 0 2px;
  transform: translateX(-50%);
  border: 0;
  background: transparent;
  color: var(--c-text-2);
  font-size: 11px;
  white-space: nowrap;
}

.speed-marks button::before {
  width: 1px;
  height: 4px;
  background: currentColor;
  content: '';
}

.speed-marks button[aria-pressed="true"] {
  color: var(--c-primary);
  font-weight: 600;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--c-border);
  border-radius: var(--r-sm);
  background: var(--c-surface);
  font-size: 11px;
  color: var(--c-text-2);
  font-variant-numeric: tabular-nums;
  transition: border-color var(--t), color var(--t), background-color var(--t);
}

.chip:hover {
  border-color: var(--c-border-strong);
}

.chip.is-active {
  border-color: var(--c-primary-border);
  background: var(--c-primary-soft);
  color: var(--c-primary);
}

.chips--cps {
  max-height: 132px;
  overflow-y: auto;
}

.chips--cps .chip {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip--ghost {
  border-style: dashed;
  color: var(--c-text-3);
}

.seg {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--c-border);
  border-radius: var(--r);
  background: var(--c-surface-2);
  width: 100%;
}

.seg__btn {
  flex: 1;
  height: 28px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--c-text-2);
  transition: background-color var(--t), color var(--t);
}

.seg__btn.is-active {
  background: var(--c-surface);
  border: 1px solid var(--c-border);
  color: var(--c-text);
  font-weight: 500;
}

.inline-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.start-row {
  margin-top: 6px;
  gap: 6px;
}

.foot-note {
  font-size: 11px;
  color: var(--c-text-3);
}

.result-empty {
  padding: 48px 8px;
  text-align: center;
}

.result-empty__text {
  font-size: 13px;
  color: var(--c-text-2);
}

.result-empty__hint {
  margin-top: 4px;
  font-size: 12px;
  color: var(--c-text-3);
}

.stat-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px 10px;
}

.stat-item {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.stat-item__label {
  font-size: 11px;
  color: var(--c-text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.stat-item__value {
  font-size: 15px;
  font-weight: 600;
  color: var(--c-text);
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.01em;
}

.stat-item__value em {
  margin-left: 3px;
  font-style: normal;
  font-size: 10px;
  font-weight: 400;
  color: var(--c-text-3);
}

.reasons {
  margin-top: 12px;
  padding: 10px 12px;
  border: 1px solid var(--c-danger-border);
  border-radius: var(--r);
  background: var(--c-danger-soft);
}

.reasons__title {
  font-size: 12px;
  font-weight: 600;
  color: var(--c-danger);
  margin-bottom: 4px;
}

.reasons__item {
  font-size: 12px;
  line-height: 1.6;
  color: #b91c1c;
}

.diag-block {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--c-border);
}

.diag-block__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.diag-block__title {
  font-size: 12px;
  font-weight: 600;
  color: var(--c-text);
}

.diag-block__meta {
  font-size: 11px;
  color: var(--c-text-3);
  font-variant-numeric: tabular-nums;
}

.actions {
  position: sticky;
  bottom: 12px;
  z-index: 25;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 14px;
  border: 1px solid var(--c-border);
  border-radius: var(--r-lg);
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(8px);
  box-shadow: var(--shadow-hover);
}

.actions__info {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.actions__hint {
  font-size: 12px;
  color: var(--c-text-2);
}

.actions__btns {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.alert {
  padding: 10px 12px;
  border: 1px solid var(--c-danger-border);
  border-radius: var(--r);
  background: var(--c-danger-soft);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.alert__text {
  font-size: 12px;
  color: var(--c-danger);
}

.alert__hint {
  font-size: 11px;
  color: var(--c-text-3);
}

.submit {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.submit__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.submit__id {
  font-size: 11px;
  color: var(--c-text-3);
}

.submit__error {
  padding: 10px 12px;
  border: 1px solid var(--c-danger-border);
  border-radius: var(--r);
  background: var(--c-danger-soft);
}

.submit__error-text {
  font-size: 12px;
  color: var(--c-danger);
}

.submit__error-hint {
  margin-top: 2px;
  font-size: 11px;
  color: var(--c-text-3);
}

.steps {
  display: flex;
  flex-direction: column;
}

.step {
  display: grid;
  grid-template-columns: 26px 1fr auto 64px;
  gap: 8px;
  align-items: center;
  padding: 8px 0;
  border-bottom: 1px solid #f1f5f9;
}

.step:last-child {
  border-bottom: none;
}

.step__index {
  font-size: 11px;
  color: var(--c-text-3);
  font-variant-numeric: tabular-nums;
}

.step__label {
  font-size: 13px;
  color: var(--c-text);
}

.step__ms {
  font-size: 11px;
  color: var(--c-text-3);
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.step__detail {
  grid-column: 2 / -1;
  font-size: 11px;
  line-height: 1.5;
  color: var(--c-text-3);
}

.submit__skeleton {
  padding: 8px 0;
}

.submit__verdict {
  padding-top: 10px;
  border-top: 1px solid var(--c-border);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.submit__reason {
  font-size: 12px;
  color: var(--c-text-2);
}

@media (max-width: 1440px) {
  .sim-grid {
    grid-template-columns: 300px minmax(0, 1fr);
    grid-template-areas:
      'params map'
      'params result';
  }

  .area-result {
    min-height: 0;
  }
}

@media (max-width: 1100px) {
  .sim-grid {
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas:
      'params'
      'map'
      'result';
  }
}
</style>
