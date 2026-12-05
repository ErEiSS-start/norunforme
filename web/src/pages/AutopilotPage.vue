<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import {
  errorText,
  fetchAutopilot,
  fetchStartupScript,
  saveAutopilotConfig,
  triggerAutopilot,
} from '../api'
import type {
  AutopilotConfig,
  AutopilotLogItem,
  AutopilotStatus,
  SpeedPattern,
  StartupScriptInfo,
} from '../api/types'
import { fmtDateTime, fmtKm } from '../lib/format'
import { toast } from '../lib/toast'
import UiButton from '../components/ui/UiButton.vue'
import UiCard from '../components/ui/UiCard.vue'
import UiSkeleton from '../components/ui/UiSkeleton.vue'
import UiStatus from '../components/ui/UiStatus.vue'
import UiTag from '../components/ui/UiTag.vue'

const router = useRouter()

const loading = ref(true)
const saving = ref(false)
const triggering = ref(false)
const status = ref<AutopilotStatus | null>(null)
const form = ref<AutopilotConfig | null>(null)
const startupInfo = ref<StartupScriptInfo | null>(null)

let pollTimer: number | undefined

const patternOptions: Array<{ value: SpeedPattern; label: string }> = [
  { value: 'smooth', label: '平滑速度浮动' },
  { value: 'intervals', label: '快慢交替' },
  { value: 'steady', label: '均衡稳速' },
]

function applyStatus(next: AutopilotStatus, syncForm = false): void {
  status.value = next
  if (syncForm || !form.value) {
    form.value = JSON.parse(JSON.stringify(next.config)) as AutopilotConfig
  }
}

async function load(syncForm = false): Promise<void> {
  try {
    const res = await fetchAutopilot()
    applyStatus(res.data, syncForm)
  } catch (e) {
    if (loading.value) toast(`读取托管状态失败：${errorText(e)}`, 'danger')
  } finally {
    loading.value = false
  }
}

function schedulePoll(): void {
  if (pollTimer !== undefined) window.clearTimeout(pollTimer)
  const delay = status.value?.running ? 2500 : status.value?.config.enabled ? 12000 : 20000
  pollTimer = window.setTimeout(() => {
    void load(false).finally(() => schedulePoll())
  }, delay)
}

async function toggleEnabled(): Promise<void> {
  if (!form.value || saving.value) return
  saving.value = true
  try {
    const nextEnabled = !status.value?.config.enabled
    form.value.enabled = nextEnabled
    const res = await saveAutopilotConfig(form.value)
    applyStatus(res.data, true)
    toast(nextEnabled ? '已开启每日花样自动打卡与配额雷达' : '已暂停后台自动托管', nextEnabled ? 'success' : 'info')
  } catch (e) {
    toast(errorText(e), 'danger')
  } finally {
    saving.value = false
  }
}

async function handleSave(): Promise<void> {
  if (!form.value || saving.value) return
  if (!form.value.patterns.length) {
    toast('请至少勾选 1 种变速模式', 'warning')
    return
  }
  saving.value = true
  try {
    const res = await saveAutopilotConfig(form.value)
    applyStatus(res.data, true)
    toast('托管与雷达配置已保存', 'success')
  } catch (e) {
    toast(`保存失败：${errorText(e)}`, 'danger')
  } finally {
    saving.value = false
  }
}

function togglePattern(p: SpeedPattern): void {
  if (!form.value) return
  const list = [...form.value.patterns]
  const idx = list.indexOf(p)
  if (idx >= 0) {
    if (list.length <= 1) {
      toast('至少保留 1 种变速模式', 'warning')
      return
    }
    list.splice(idx, 1)
  } else {
    list.push(p)
  }
  form.value.patterns = list
}

function setRadarDate(today = false): void {
  if (!form.value) return
  if (today) {
    const d = new Date()
    form.value.radar.startDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  } else {
    form.value.radar.startDate = '2026-12-14'
  }
}

async function handleTrigger(mode: 'check_rules' | 'daily' | 'radar_probe'): Promise<void> {
  if (triggering.value) return
  triggering.value = true
  try {
    const res = await triggerAutopilot(mode)
    applyStatus(res.data, false)
    if (mode === 'check_rules') {
      toast('已刷新跑区规则与今日配额', 'success')
    } else if (mode === 'daily') {
      toast('已派发今日花样自动打卡，请在右侧日志关注结果', 'info')
    } else {
      toast('已派发配额雷达试探（测试今日第 2 次是否放开）', 'info')
    }
  } catch (e) {
    toast(errorText(e), 'danger')
  } finally {
    triggering.value = false
  }
}

async function handleDownloadStartup(): Promise<void> {
  try {
    const res = await fetchStartupScript()
    startupInfo.value = res.data
    const blob = new Blob([res.data.content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = res.data.filename
    a.click()
    URL.revokeObjectURL(url)
    toast('已生成无黑窗开机自启脚本 .vbs', 'success')
  } catch (e) {
    toast(errorText(e), 'danger')
  }
}

const masterBadge = computed(() => {
  if (!status.value) return { tone: 'neutral' as const, label: '加载中' }
  if (status.value.running) return { tone: 'primary' as const, label: '正在执行打卡…' }
  const total = status.value.quotaSnapshot.totalValidRuns
  if (total !== null && total >= status.value.config.goalValidRuns) {
    return { tone: 'success' as const, label: '已达学期目标' }
  }
  if (status.value.config.enabled) return { tone: 'success' as const, label: '托管运行中' }
  return { tone: 'neutral' as const, label: '已暂停' }
})

const goalProgressText = computed(() => {
  const s = status.value
  if (!s) return '--'
  const have = s.quotaSnapshot.totalValidRuns
  return `${have ?? '--'} / ${s.config.goalValidRuns} 次`
})

function logTone(level: AutopilotLogItem['level']): 'success' | 'warning' | 'danger' | 'neutral' {
  if (level === 'ok') return 'success'
  if (level === 'warn') return 'warning'
  if (level === 'err') return 'danger'
  return 'neutral'
}

onMounted(() => {
  void load(true).finally(() => schedulePoll())
})

onBeforeUnmount(() => {
  if (pollTimer !== undefined) window.clearTimeout(pollTimer)
})
</script>

<template>
  <div class="page">
    <div class="page__head">
      <div>
        <h2 class="page__title">自动托管与配额雷达</h2>
        <p class="page__desc">
          每天在设定时段自动摇出随机时间、不重样路线、随机变速与高德缩略图；期末自动试探学校是否临时放开第 2 次配额
        </p>
      </div>
      <div class="page__actions">
        <UiStatus :tone="masterBadge.tone" :label="masterBadge.label" />
        <UiButton
          :variant="status?.config.enabled ? 'secondary' : 'primary'"
          size="sm"
          :loading="saving"
          :disabled="!form"
          @click="toggleEnabled"
        >
          {{ status?.config.enabled ? '暂停自动托管' : '开启每日托管' }}
        </UiButton>
      </div>
    </div>

    <UiCard v-if="loading || !form || !status">
      <UiSkeleton :rows="6" :height="18" />
    </UiCard>

    <template v-else>
      <UiCard flush>
        <div class="ap-summary">
          <div class="ap-stat">
            <span class="ap-stat__label">学期有效进度</span>
            <strong class="ap-stat__value">{{ goalProgressText }}</strong>
            <span class="ap-stat__sub">
              有效里程 {{ fmtKm(status.quotaSnapshot.totalValidKm) }} km · 截止 {{ status.config.endDate }}
            </span>
          </div>

          <div class="ap-stat">
            <span class="ap-stat__label">今日主打卡（{{ status.todayPlan.dateKey }}）</span>
            <strong class="ap-stat__value">
              {{ status.todayPlan.primaryDone ? '今日已完成' : `计划 ${status.todayPlan.primaryClock}` }}
            </strong>
            <span class="ap-stat__sub">
              {{ status.todayPlan.primaryNote || `时段 ${status.config.windowStart}~${status.config.windowEnd}（最晚补跑 ${status.config.catchUpDeadline}）` }}
            </span>
          </div>

          <div class="ap-stat">
            <span class="ap-stat__label">期末第 2 次配额雷达</span>
            <strong class="ap-stat__value" :class="{ 'is-hit': status.radarState.detectedOpen }">
              {{
                status.radarState.detectedOpen
                  ? '已检测到放开双倍！'
                  : !status.config.radar.enabled
                    ? '未开启'
                    : status.todayPlan.radarDone
                      ? '今日已探测'
                      : `${status.config.radar.startDate} 起 · ${status.todayPlan.radarClock}`
              }}
            </strong>
            <span class="ap-stat__sub">
              {{
                status.radarState.passiveMultiHint ||
                (status.todayPlan.radarNote || (status.radarState.lastProbedDate ? `上次试探：${status.radarState.lastProbedDate}` : '一旦放开自动补满目标次数'))
              }}
            </span>
          </div>

          <div class="ap-stat">
            <span class="ap-stat__label">跑区规则与最近核查</span>
            <strong class="ap-stat__value">{{ status.quotaSnapshot.openWindow || '待核查' }}</strong>
            <span class="ap-stat__sub">
              {{ status.quotaSnapshot.zoneName || '点击右侧刷新按钮拉取规则' }}
            </span>
          </div>
        </div>

        <div class="ap-toolbar">
          <UiButton variant="secondary" size="sm" :loading="triggering" @click="handleTrigger('check_rules')">
            刷新配额与规则
          </UiButton>
          <UiButton variant="secondary" size="sm" :loading="triggering || status.running" @click="handleTrigger('daily')">
            立即花样打卡一次
          </UiButton>
          <UiButton variant="ghost" size="sm" :loading="triggering || status.running" @click="handleTrigger('radar_probe')">
            立即试探今日第 2 次
          </UiButton>
          <UiButton variant="ghost" size="sm" class="ap-toolbar__right" @click="handleDownloadStartup">
            下载开机无窗自启脚本 (.vbs)
          </UiButton>
        </div>
        <div v-if="startupInfo" class="ap-vbs-hint">
          <strong>开机自启提示：</strong>{{ startupInfo.startupFolderHint }}
        </div>
      </UiCard>

      <div class="ap-grid">
        <div class="ap-col">
          <UiCard title="每日花样托管配置" desc="电脑开机运行本控制台期间，到点自动生成全新路线与步频并提交">
            <div class="ap-form">
              <div class="ap-row3">
                <label class="ap-field">
                  <span>时间窗起</span>
                  <input v-model="form.windowStart" class="inp" type="time" />
                </label>
                <label class="ap-field">
                  <span>时间窗止</span>
                  <input v-model="form.windowEnd" class="inp" type="time" />
                </label>
                <label class="ap-field">
                  <span>晚间补跑截止</span>
                  <input v-model="form.catchUpDeadline" class="inp" type="time" />
                </label>
              </div>
              <p class="ap-hint">
                每天会在「时间窗起～止」内确定一个不重复的随机分钟；若当天电脑开得较晚错过该分钟，只要在「晚间补跑截止」前启动服务仍会自动补交今天这 1 次。
              </p>

              <div class="ap-row2">
                <label class="ap-field">
                  <span>目标有效次数</span>
                  <input v-model.number="form.goalValidRuns" class="inp" type="number" min="1" max="200" />
                </label>
                <label class="ap-field">
                  <span>学期截止日期</span>
                  <input v-model="form.endDate" class="inp" type="date" />
                </label>
              </div>

              <div class="ap-row2">
                <label class="ap-field">
                  <span>随机里程下限 (km)</span>
                  <input v-model.number="form.minKm" class="inp" type="number" min="1.5" max="9.5" step="0.1" />
                </label>
                <label class="ap-field">
                  <span>随机里程上限 (km)</span>
                  <input v-model.number="form.maxKm" class="inp" type="number" min="1.6" max="10" step="0.1" />
                </label>
              </div>

              <div class="ap-row2">
                <label class="ap-field">
                  <span>随机基准速度下限 (m/s)</span>
                  <input v-model.number="form.minSpeed" class="inp" type="number" min="1.2" max="5.4" step="0.05" />
                </label>
                <label class="ap-field">
                  <span>随机基准速度上限 (m/s)</span>
                  <input v-model.number="form.maxSpeed" class="inp" type="number" min="1.4" max="5.6" step="0.05" />
                </label>
              </div>

              <div class="ap-field">
                <span>每日随机抽选的变速模式</span>
                <div class="chips">
                  <button
                    v-for="opt in patternOptions"
                    :key="opt.value"
                    type="button"
                    class="chip"
                    :class="{ 'is-active': form.patterns.includes(opt.value) }"
                    @click="togglePattern(opt.value)"
                  >{{ opt.label }}</button>
                </div>
              </div>

              <div class="ap-field">
                <span>步频模拟方式</span>
                <div class="chips">
                  <button
                    type="button"
                    class="chip"
                    :class="{ 'is-active': form.stepStyle === 'auto' }"
                    @click="form.stepStyle = 'auto'"
                  >拟真联动随机步频</button>
                  <button
                    type="button"
                    class="chip"
                    :class="{ 'is-active': form.stepStyle === 'stealth_lucky' }"
                    @click="form.stepStyle = 'stealth_lucky'"
                  >自动挑自然区间的隐蔽靓号</button>
                </div>
              </div>

              <label class="ap-check">
                <input v-model="form.autoRefreshSession" type="checkbox" />
                <span>会话失效（101 / 102）时自动尝试续期或重连设备重抓 token</span>
              </label>
            </div>
          </UiCard>

          <UiCard title="期末第 2 次配额雷达" desc="冲刺阶段自动侦测体育部是否临时放开「每日 2 次」，命中即刻自动补签">
            <div class="ap-form">
              <div class="ap-radar-top">
                <label class="ap-check">
                  <input v-model="form.radar.enabled" type="checkbox" />
                  <span>启用配额雷达（需先完成当天第 1 次后触发）</span>
                </label>
                <div class="chips">
                  <button type="button" class="chip" @click="setRadarDate(true)">从今天起试探</button>
                  <button type="button" class="chip" @click="setRadarDate(false)">12月14日起试探</button>
                </div>
              </div>

              <div class="ap-row3">
                <label class="ap-field">
                  <span>开始探测日期</span>
                  <input v-model="form.radar.startDate" class="inp" type="date" />
                </label>
                <label class="ap-field">
                  <span>探测窗口起</span>
                  <input v-model="form.radar.probeWindowStart" class="inp" type="time" />
                </label>
                <label class="ap-field">
                  <span>探测窗口止</span>
                  <input v-model="form.radar.probeWindowEnd" class="inp" type="time" />
                </label>
              </div>

              <div class="ap-row2">
                <label class="ap-field">
                  <span>距当天第 1 次最小间隔（分钟）</span>
                  <input v-model.number="form.radar.minGapMinutes" class="inp" type="number" min="20" max="480" />
                </label>
                <div class="ap-field">
                  <span>未放开时的试探频率</span>
                  <div class="chips">
                    <button
                      type="button"
                      class="chip"
                      :class="{ 'is-active': form.radar.probeFrequency === 'every_2_days' }"
                      @click="form.radar.probeFrequency = 'every_2_days'"
                    >每 2 天一次（少留废卡）</button>
                    <button
                      type="button"
                      class="chip"
                      :class="{ 'is-active': form.radar.probeFrequency === 'every_day' }"
                      @click="form.radar.probeFrequency = 'every_day'"
                    >每天一次</button>
                  </div>
                </div>
              </div>

              <div class="ap-save-bar">
                <span class="ap-hint">修改参数后请点击右侧保存，开启后无需一直停留在当前网页，后台常驻运行即可。</span>
                <UiButton variant="primary" :loading="saving" @click="handleSave">保存全部配置</UiButton>
              </div>
            </div>
          </UiCard>
        </div>

        <UiCard title="托管与雷达运行日志" :desc="`最近 ${status.logs.length} 条记录（后台每 30 秒巡检一次）`">
          <div v-if="!status.logs.length" class="ap-empty">
            暂无运行日志。点击上方「刷新配额与规则」或开启托管后，每次巡检与自动打卡结果都会记录在这里。
          </div>
          <ol v-else class="ap-logs">
            <li v-for="log in status.logs" :key="log.id" class="ap-log">
              <div class="ap-log__head">
                <UiTag :tone="logTone(log.level)">{{ log.tag }}</UiTag>
                <span class="ap-log__time">{{ fmtDateTime(log.at) }}</span>
              </div>
              <p class="ap-log__msg">{{ log.msg }}</p>
              <button
                v-if="log.recordId"
                type="button"
                class="ap-log__link"
                @click="router.push(`/records/${log.recordId}`)"
              >查看入库记录 #{{ log.recordId }} →</button>
            </li>
          </ol>
        </UiCard>
      </div>
    </template>
  </div>
</template>

<style scoped>
.ap-summary {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  padding: 16px;
  border-bottom: 1px solid var(--c-border);
}

.ap-stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.ap-stat__label {
  font-size: 11px;
  color: var(--c-text-3);
}

.ap-stat__value {
  font-size: 15px;
  font-weight: 600;
  color: var(--c-text);
  font-variant-numeric: tabular-nums;
}

.ap-stat__value.is-hit {
  color: var(--c-success);
}

.ap-stat__sub {
  font-size: 11px;
  color: var(--c-text-2);
  line-height: 1.45;
}

.ap-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 12px 16px;
}

.ap-toolbar__right {
  margin-left: auto;
}

.ap-vbs-hint {
  margin: 0 16px 14px;
  padding: 8px 12px;
  border: 1px solid var(--c-primary-border);
  border-radius: var(--r-sm);
  background: var(--c-primary-soft);
  color: var(--c-primary);
  font-size: 12px;
}

.ap-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(300px, 0.9fr);
  gap: 16px;
  align-items: start;
}

.ap-col {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.ap-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ap-row2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.ap-row3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.ap-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.ap-field > span {
  font-size: 12px;
  color: var(--c-text-label);
  font-weight: 500;
}

.ap-hint {
  font-size: 11.5px;
  color: var(--c-text-3);
  line-height: 1.5;
}

.ap-check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--c-text-2);
  cursor: pointer;
}

.ap-radar-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.ap-save-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--c-border);
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--c-border);
  border-radius: var(--r-sm);
  background: var(--c-surface);
  color: var(--c-text-2);
  font-size: 12px;
  cursor: pointer;
}

.chip.is-active {
  border-color: var(--c-primary);
  background: var(--c-primary-soft);
  color: var(--c-primary);
  font-weight: 500;
}

.ap-empty {
  font-size: 12.5px;
  color: var(--c-text-3);
  line-height: 1.6;
  padding: 12px 0;
}

.ap-logs {
  display: flex;
  flex-direction: column;
  max-height: 620px;
  overflow-y: auto;
}

.ap-log {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 0;
  border-bottom: 1px solid var(--c-border);
}

.ap-log:last-child {
  border-bottom: none;
}

.ap-log__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ap-log__time {
  font-size: 11px;
  color: var(--c-text-3);
  font-variant-numeric: tabular-nums;
}

.ap-log__msg {
  font-size: 12.5px;
  color: var(--c-text-2);
  line-height: 1.5;
}

.ap-log__link {
  align-self: flex-start;
  padding: 0;
  border: 0;
  background: transparent;
  font-size: 12px;
  color: var(--c-primary);
  cursor: pointer;
}

.ap-log__link:hover {
  text-decoration: underline;
}

@media (max-width: 1120px) {
  .ap-summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .ap-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 640px) {
  .ap-summary,
  .ap-row2,
  .ap-row3 {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
