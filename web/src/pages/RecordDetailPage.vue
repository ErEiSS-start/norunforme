<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  errorHint,
  errorText,
  fetchRecordDetail,
  overwriteRecordThumbnail,
  previewThumbnail,
} from '../api'
import type { ImageMode, OverwriteThumbnailResponse, RecordDetail, ThumbnailPreviewResponse } from '../api/types'
import { isDemoMode } from '../store'
import { toast } from '../lib/toast'
import {
  fmtDateTime,
  fmtDuration,
  fmtInt,
  fmtKm,
  fmtPace,
  fmtPct,
  recordStatusOf,
} from '../lib/format'
import { extractRouteFromPoints, stashPendingRoute } from '../lib/routes'
import DiagList from '../components/DiagList.vue'
import DemoSchoolSwitch from '../components/DemoSchoolSwitch.vue'
import SpeedChart from '../components/SpeedChart.vue'
import StepChart from '../components/StepChart.vue'
import TrackMap from '../components/TrackMap.vue'
import UiButton from '../components/ui/UiButton.vue'
import UiCard from '../components/ui/UiCard.vue'
import UiSkeleton from '../components/ui/UiSkeleton.vue'
import UiTag from '../components/ui/UiTag.vue'

const route = useRoute()
const router = useRouter()

const recordId = String(route.params.id ?? '')
const queryYear = computed(() => Number(route.query.year) || new Date().getFullYear())

const detail = ref<RecordDetail | null>(null)
const loading = ref(true)
const error = ref('')

const record = computed(() => detail.value?.record ?? null)
const track = computed(() => detail.value?.track ?? null)
const stats = computed(() => track.value?.stats ?? null)

const speeds = computed(() => (track.value?.points ?? []).map((p) => Number(p.s) || 0))

const recordStepsList = computed<number[]>(() => {
  const list = record.value?.step_info?.list
  if (!Array.isArray(list)) return []
  return list.map((v) => Math.max(0, Math.round(Number(v) || 0)))
})

const recordBucketSeconds = computed<number[]>(() => {
  const n = recordStepsList.value.length
  if (!n) return []
  const totalSec = Math.max(
    60,
    Math.round(Number(record.value?.time ?? record.value?.used_time ?? stats.value?.durationSec ?? n * 60)),
  )
  return recordStepsList.value.map((_, i) => {
    const t0 = i * 60
    const t1 = Math.min(totalSec, (i + 1) * 60)
    return Math.max(1, t1 - t0)
  })
})

const recordAvgCadence = computed(() => {
  const totalSteps = Number(record.value?.step_num ?? 0)
  const totalSec = Number(record.value?.time ?? record.value?.used_time ?? stats.value?.durationSec ?? 0)
  if (totalSteps <= 0 || totalSec <= 0) return 0
  return Math.round((totalSteps / totalSec) * 60)
})

const checkpointIdx = computed(() => {
  const list: number[] = []
  ;(track.value?.points ?? []).forEach((p, index) => {
    if (p.p !== undefined && p.p !== null) list.push(index)
  })
  return list
})

const diagPassed = computed(
  () => (track.value?.diagnostics ?? []).filter((item) => item.level === 'pass').length,
)

const status = computed(() =>
  recordStatusOf(record.value?.record_status, record.value?.record_failed_reason, !isDemoMode()),
)

const replaceMode = ref<ImageMode>('auto')
const thumbLoadBroken = ref(false)
const cacheBust = ref(Date.now())
const autoPreview = ref<ThumbnailPreviewResponse | null>(null)
const autoPreviewLoading = ref(false)
const autoPreviewError = ref('')
const customFile = ref<{ dataUrl: string; name: string; bytes: number; width: number; height: number } | null>(null)
const customInputRef = ref<HTMLInputElement | null>(null)
const manualKeyOpen = ref(false)
const manualKey = ref('')
const overwriting = ref(false)
const overwriteResult = ref<OverwriteThumbnailResponse | null>(null)
const overwriteError = ref('')
const overwriteHint = ref('')

const resolvedObjectKey = computed(
  () => overwriteResult.value?.objectKey || detail.value?.thumbnail?.objectKey || '',
)

const currentThumbUrl = computed(() => {
  const base = overwriteResult.value?.publicUrl || detail.value?.thumbnail?.publicUrl
  if (!base) return ''
  return `${base}${base.includes('?') ? '&' : '?'}_cb=${cacheBust.value}`
})

function reloadCurrentThumbnail(): void {
  thumbLoadBroken.value = false
  cacheBust.value = Math.max(Date.now(), cacheBust.value + 1)
}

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

async function onCustomFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    if (file.size > 15 * 1024 * 1024) throw new Error('图片超过 15 MB，请压缩后再试')
    const rawUrl = await readFileAsDataUrl(file)
    const img = await loadHtmlImage(rawUrl)
    const w0 = img.naturalWidth || img.width || 420
    const h0 = img.naturalHeight || img.height || 420
    if (/^data:image\/(png|jpe?g);base64,/i.test(rawUrl) && w0 <= 1920 && h0 <= 1920 && file.size <= 5 * 1024 * 1024) {
      customFile.value = { dataUrl: rawUrl, name: file.name, bytes: file.size, width: w0, height: h0 }
    } else {
      const scale = Math.min(1, 1440 / Math.max(w0, h0))
      const w = Math.max(1, Math.round(w0 * scale))
      const h = Math.max(1, Math.round(h0 * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w; canvas.height = h
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('浏览器不支持 Canvas 转换')
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h)
      ctx.drawImage(img, 0, 0, w, h)
      const useJpg = file.type === 'image/jpeg' || /\.jpe?g$/i.test(file.name)
      const outUrl = useJpg ? canvas.toDataURL('image/jpeg', 0.92) : canvas.toDataURL('image/png')
      const bytes = Math.round(((outUrl.split(',')[1] || '').length * 3) / 4)
      customFile.value = { dataUrl: outUrl, name: file.name, bytes, width: w, height: h }
    }
    replaceMode.value = 'custom'
    toast(`已载入替换图片：${file.name}`, 'success')
  } catch (e) {
    toast(errorText(e), 'danger')
  }
}

async function handlePreviewAuto(): Promise<void> {
  const pts = track.value?.points ?? []
  if (pts.length < 2 || autoPreviewLoading.value) return
  autoPreviewLoading.value = true
  autoPreviewError.value = ''
  try {
    const res = await previewThumbnail({
      points: pts,
      checkpoints: track.value?.checkpoints ?? [],
      width: 420,
      height: 420,
    })
    autoPreview.value = res.data
  } catch (e) {
    autoPreviewError.value = errorText(e)
  } finally {
    autoPreviewLoading.value = false
  }
}

async function handleOverwrite(): Promise<void> {
  if (overwriting.value) return
  if (replaceMode.value === 'custom' && !customFile.value) {
    toast('请先选择要用于覆盖的自定义图片', 'warning')
    return
  }
  overwriting.value = true
  overwriteError.value = ''
  overwriteHint.value = ''
  try {
    const autoKey = detail.value?.thumbnail?.objectKey || ''
    const trimmedManual = manualKey.value.trim()
    const useManualKey = manualKeyOpen.value && trimmedManual && trimmedManual !== autoKey
    const res = await overwriteRecordThumbnail(recordId, {
      mode: replaceMode.value,
      ...(replaceMode.value === 'custom' && customFile.value ? { customFileImg: customFile.value.dataUrl } : {}),
      ...(useManualKey ? { objectKey: trimmedManual } : {}),
      yearNum: queryYear.value,
    })
    overwriteResult.value = res.data
    reloadCurrentThumbnail()
    toast('OSS 已接受上传请求，可在下方查看本次图片', 'success')
  } catch (e) {
    overwriteError.value = errorText(e)
    overwriteHint.value = errorHint(e)
    if (!resolvedObjectKey.value) manualKeyOpen.value = true
    toast(`覆盖失败：${errorText(e)}`, 'danger')
  } finally {
    overwriting.value = false
  }
}

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  thumbLoadBroken.value = false
  overwriteResult.value = null
  autoPreview.value = null
  autoPreviewError.value = ''
  try {
    const result = await fetchRecordDetail(recordId, queryYear.value)
    detail.value = result.data
    if (result.data.thumbnail?.objectKey) {
      manualKey.value = result.data.thumbnail.objectKey
    }
  } catch (e) {
    error.value = errorText(e)
  } finally {
    loading.value = false
  }
}

onMounted(load)

function onDemoSchoolChange(): void {
  detail.value = null
  void load()
}

function reuseRouteForSimulate(): void {
  const pts = track.value?.points ?? []
  const waypoints = extractRouteFromPoints(pts, 26)
  if (waypoints.length < 2) {
    toast('当前记录轨迹点不足，无法复用路线', 'warning')
    return
  }
  stashPendingRoute(waypoints, `记录 #${recordId} 路线`)
  void router.push('/simulate')
}
</script>

<template>
  <div class="page">
    <div class="page__head">
      <div>
        <h2 class="page__title">{{ record?.title || '跑步记录详情' }}</h2>
        <p class="page__desc">
          {{ fmtDateTime(record?.start_time) }} · 记录编号 {{ recordId }}
        </p>
      </div>
      <div class="page__actions">
        <UiTag :tone="status.tone">{{ status.text }}</UiTag>
        <UiButton
          v-if="(track?.points.length ?? 0) >= 2"
          variant="primary"
          size="sm"
          @click="reuseRouteForSimulate"
        >复用此路线去模拟</UiButton>
        <UiButton variant="secondary" size="sm" @click="router.push('/records')">返回列表</UiButton>
      </div>
    </div>

    <DemoSchoolSwitch v-if="isDemoMode()" @change="onDemoSchoolChange" />

    <UiCard v-if="loading" title="记录详情">
      <UiSkeleton :rows="5" :height="16" />
    </UiCard>

    <UiCard v-else-if="error" title="记录加载失败">
      <p class="error-text">{{ error }}</p>
      <template #footer>
        <UiButton variant="primary" @click="load">重试</UiButton>
      </template>
    </UiCard>

    <div v-else class="detail-wrap">
      <div
        v-if="record?.record_failed_reason"
        :class="status.tone === 'success' ? 'ok-banner' : 'fail-banner'"
        :role="status.tone === 'success' ? 'status' : 'alert'"
      >
        <strong>{{ status.tone === 'success' ? '已计入有效成绩：' : '未计入有效成绩：' }}</strong>{{ record.record_failed_reason }}
      </div>

      <div class="detail-grid">
      <UiCard title="轨迹" desc="按实时速度着色，圆点为跑区打卡点" flush>
        <TrackMap
          :points="track?.points ?? []"
          :checkpoints="track?.checkpoints ?? []"
          :height="520"
          empty-text="该记录没有可用的轨迹点"
        />
      </UiCard>

      <div class="detail-side">
        <UiCard title="指标">
          <div class="metrics">
            <div class="metric">
              <span class="metric__label">距离</span>
              <span class="metric__value">{{ fmtKm(stats?.distanceKm) }}<em>km</em></span>
            </div>
            <div class="metric">
              <span class="metric__label">时长</span>
              <span class="metric__value">{{ fmtDuration(stats?.durationSec) }}</span>
            </div>
            <div class="metric">
              <span class="metric__label">配速</span>
              <span class="metric__value">{{ fmtPace(stats?.paceSecPerKm) }}</span>
            </div>
            <div class="metric">
              <span class="metric__label">步数</span>
              <span class="metric__value">{{ fmtInt(record?.step_num) }}</span>
            </div>
            <div class="metric">
              <span class="metric__label">评分</span>
              <span class="metric__value">{{ record?.run_score ?? '--' }}</span>
            </div>
            <div class="metric">
              <span class="metric__label">打卡点</span>
              <span class="metric__value">
                {{ (track?.checkpoints ?? []).filter((c) => c.hit).length }}<em>个</em>
              </span>
            </div>
          </div>
        </UiCard>

        <UiCard title="列表缩略图修复（OSS 同名覆盖）" desc="用真实轨迹合成高德地图（或自选图）覆盖原 OSS 路径">
          <div class="fix-panel">
            <div v-if="resolvedObjectKey || currentThumbUrl" class="fix-current">
              <div class="fix-current__media">
                <img
                  v-if="currentThumbUrl && !thumbLoadBroken"
                  :src="currentThumbUrl"
                  alt="当前 OSS 缩略图"
                  class="fix-current__img"
                  @error="thumbLoadBroken = true"
                />
                <div v-else class="fix-current__empty">
                  {{ thumbLoadBroken ? '网页暂时读不到这张图片' : '暂无可读取的图片地址' }}
                </div>
              </div>
              <div class="fix-current__meta">
                <span class="fix-current__label">网页读取的 OSS 图片</span>
                <code class="fix-current__key">{{ resolvedObjectKey }}</code>
                <UiButton v-if="currentThumbUrl" variant="secondary" size="sm" @click="reloadCurrentThumbnail">
                  重试读取
                </UiButton>
              </div>
            </div>
            <p v-else class="fix-note">
              暂未自动解析到原缩略图路径，可点下方「手动指定 OSS 路径」粘贴路径后覆盖。
            </p>

            <div class="seg" role="group" aria-label="覆盖图像来源">
              <button
                type="button"
                class="seg__btn"
                :class="{ 'is-active': replaceMode === 'auto' }"
                @click="replaceMode = 'auto'"
              >自动合成高德地图</button>
              <button
                type="button"
                class="seg__btn"
                :class="{ 'is-active': replaceMode === 'custom' }"
                @click="replaceMode = 'custom'"
              >上传自定义图片</button>
            </div>

            <template v-if="replaceMode === 'auto'">
              <p class="fix-note">
                读取本条记录的真实轨迹与打卡点，合成 420×420 高德街道缩略图并重新 PUT 到同一 OSS 路径覆盖旧图。
              </p>
              <div class="fix-actions">
                <UiButton
                  variant="secondary"
                  size="sm"
                  :loading="autoPreviewLoading"
                  :disabled="(track?.points.length ?? 0) < 2"
                  @click="handlePreviewAuto"
                >
                  {{ autoPreview ? '刷新合成预览' : '先预览合成效果' }}
                </UiButton>
                <UiButton
                  variant="primary"
                  size="sm"
                  :loading="overwriting"
                  :disabled="(track?.points.length ?? 0) < 2"
                  @click="handleOverwrite"
                >
                  一键合成并覆盖 OSS
                </UiButton>
              </div>
              <p v-if="(track?.points.length ?? 0) < 2" class="fix-note">这条记录没有足够的轨迹点，无法合成地图预览。</p>
              <p v-if="autoPreviewError" class="fix-alert fix-alert--err" role="alert">合成预览失败：{{ autoPreviewError }}</p>
              <div v-if="autoPreview" class="fix-preview">
                <img :src="autoPreview.dataUrl" alt="待覆盖的合成地图预览" class="fix-preview__img" />
                <span class="fix-note">
                  待覆盖预览：{{ autoPreview.width }}×{{ autoPreview.height }} · {{ (autoPreview.bytes / 1024).toFixed(1) }} KB（瓦片 {{ autoPreview.tilesOk }}/{{ autoPreview.tilesTotal }}）
                </span>
              </div>
            </template>

            <template v-else>
              <input
                ref="customInputRef"
                type="file"
                accept="image/png,image/jpeg,image/webp,image/bmp"
                class="sr-file"
                @change="onCustomFileChange"
              />
              <div class="fix-actions">
                <UiButton variant="secondary" size="sm" @click="customInputRef?.click()">
                  {{ customFile ? '更换图片' : '选择本地图片' }}
                </UiButton>
                <UiButton
                  variant="primary"
                  size="sm"
                  :loading="overwriting"
                  :disabled="!customFile"
                  @click="handleOverwrite"
                >
                  用此图覆盖 OSS
                </UiButton>
              </div>
              <div v-if="customFile" class="fix-preview">
                <img :src="customFile.dataUrl" :alt="customFile.name" class="fix-preview__img" />
                <span class="fix-note">
                  {{ customFile.name }} · {{ customFile.width }}×{{ customFile.height }} · {{ (customFile.bytes / 1024).toFixed(1) }} KB
                </span>
              </div>
            </template>

            <div class="fix-manual">
              <button type="button" class="link-btn" @click="manualKeyOpen = !manualKeyOpen">
                {{ manualKeyOpen ? '收起手动路径' : '手动指定 / 核对 OSS 路径' }}
              </button>
              <input
                v-if="manualKeyOpen"
                v-model="manualKey"
                type="text"
                class="inp"
                placeholder="Public/Upload/pic/run_photo_screenshotImage/2026-12-02/.../xxx.png"
              />
            </div>

            <div v-if="overwriteError" class="fix-alert fix-alert--err">
              <p>{{ overwriteError }}</p>
              <p v-if="overwriteHint" class="fix-alert__sub">{{ overwriteHint }}</p>
            </div>

            <div v-if="overwriteResult" class="fix-alert fix-alert--ok">
              <p>OSS 已接受上传请求（HTTP {{ overwriteResult.status }} · {{ (overwriteResult.bytes / 1024).toFixed(1) }} KB）</p>
              <p class="fix-alert__sub">
                下方显示本次上传的图片。手机列表读取到的图片仍需在 App 内核对。
              </p>
            </div>
            <div v-if="overwriteResult?.previewDataUrl" class="fix-preview">
              <img :src="overwriteResult.previewDataUrl" alt="本次上传的图片" class="fix-preview__img" />
              <span class="fix-note">本次上传的图片</span>
            </div>
          </div>
        </UiCard>

        <UiCard title="速度曲线" :desc="`GPS 噪声 ${fmtPct(stats?.noisePct)}`">
          <SpeedChart :series="speeds" :checkpoints="checkpointIdx" :height="150" />
        </UiCard>

        <UiCard
          v-if="recordStepsList.length > 0"
          title="步频分布（step_info）"
          :desc="recordAvgCadence > 0 ? `总步数 ${fmtInt(record?.step_num)} · 均频 ${recordAvgCadence} 步/分` : `总步数 ${fmtInt(record?.step_num)}`"
        >
          <StepChart :steps-list="recordStepsList" :bucket-seconds="recordBucketSeconds" :height="136" />
        </UiCard>

        <UiCard title="数据诊断" :desc="`${diagPassed} / ${track?.diagnostics.length ?? 0} 项通过`">
          <DiagList :items="track?.diagnostics ?? []" compact />
          <p class="diag-note">诊断基于轨迹的物理与统计特征，仅作参考，不作为判定依据。</p>
        </UiCard>
      </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.detail-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.fail-banner {
  padding: 10px 14px;
  border: 1px solid var(--c-danger-border);
  border-radius: var(--r);
  background: var(--c-danger-soft);
  color: var(--c-danger);
  font-size: 13px;
  line-height: 1.5;
}

.ok-banner {
  padding: 10px 14px;
  border: 1px solid var(--c-success-border);
  border-radius: var(--r);
  background: var(--c-success-soft);
  color: var(--c-success);
  font-size: 13px;
  line-height: 1.5;
}

.detail-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 380px;
  gap: 16px;
  align-items: start;
}

.detail-side {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.metrics {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px 12px;
}

.metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.metric__label {
  font-size: 11px;
  color: var(--c-text-3);
}

.metric__value {
  font-size: 17px;
  font-weight: 600;
  color: var(--c-text);
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.01em;
}

.metric__value em {
  margin-left: 3px;
  font-style: normal;
  font-size: 11px;
  font-weight: 400;
  color: var(--c-text-3);
}

.diag-note {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--c-border);
  font-size: 11px;
  line-height: 1.6;
  color: var(--c-text-3);
}

.error-text {
  font-size: 13px;
  color: var(--c-danger);
}

.fix-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.fix-current {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 8px;
  border: 1px solid var(--c-border);
  border-radius: var(--r-sm);
  background: var(--c-surface-2);
}

.fix-current__media {
  width: 72px;
  height: 72px;
  flex-shrink: 0;
  border-radius: 6px;
  overflow: hidden;
  border: 1px solid var(--c-border);
  background: #f4f3ef;
  display: flex;
  align-items: center;
  justify-content: center;
}

.fix-current__img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.fix-current__empty {
  padding: 4px;
  font-size: 10px;
  line-height: 1.35;
  text-align: center;
  color: var(--c-text-3);
}

.fix-current__meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.fix-current__label {
  font-size: 11px;
  color: var(--c-text-3);
}

.fix-current__key {
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.45;
  color: var(--c-text-2);
  word-break: break-all;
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

.fix-note {
  font-size: 11px;
  line-height: 1.55;
  color: var(--c-text-3);
}

.fix-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.fix-preview {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--c-border);
  border-radius: var(--r-sm);
  background: var(--c-surface-2);
}

.fix-preview__img {
  width: 100%;
  max-height: 200px;
  object-fit: contain;
  border-radius: 4px;
  background: #f4f3ef;
}

.fix-manual {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.link-btn {
  align-self: flex-start;
  padding: 0;
  border: 0;
  background: transparent;
  font-size: 11px;
  color: var(--c-primary);
  cursor: pointer;
}

.link-btn:hover {
  text-decoration: underline;
}

.sr-file {
  display: none;
}

.fix-alert {
  padding: 8px 10px;
  border-radius: var(--r-sm);
  font-size: 12px;
  line-height: 1.5;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.fix-alert--ok {
  border: 1px solid #bbf7d0;
  background: #f0fdf4;
  color: #166534;
}

.fix-alert--err {
  border: 1px solid var(--c-danger-border);
  background: var(--c-danger-soft);
  color: var(--c-danger);
}

.fix-alert__sub {
  font-size: 11px;
  opacity: 0.9;
}

@media (max-width: 1280px) {
  .detail-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
