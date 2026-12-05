<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { errorText, fetchRecords, fetchSession, fetchTerms, fetchZone } from '../api'
import type { RecordPage, RunRecord, Term, ZonePayload } from '../api/types'
import {
  fmtDistance,
  fmtDuration,
  fmtKm,
  fmtPace,
  fmtPaceOf,
  fmtShortDateTime,
  fmtWindowValue,
  recordStatusOf,
  toDate,
} from '../lib/format'
import { setProfile, isDemoMode, store } from '../store'
import UiButton from '../components/ui/UiButton.vue'
import DemoSchoolSwitch from '../components/DemoSchoolSwitch.vue'
import UiCard from '../components/ui/UiCard.vue'
import UiSkeleton from '../components/ui/UiSkeleton.vue'
import UiStat from '../components/ui/UiStat.vue'
import UiStatus from '../components/ui/UiStatus.vue'
import UiTable from '../components/ui/UiTable.vue'
import UiTag from '../components/ui/UiTag.vue'

const router = useRouter()

const loading = ref(true)
const error = ref('')
const zone = ref<ZonePayload | null>(null)
const terms = ref<Term[]>([])
const records = ref<RunRecord[]>([])
const totals = ref<RecordPage | null>(null)

const profile = computed(() => store.profile)
const currentTerm = computed(() => terms.value[0] ?? null)

const validNum = computed(() => profile.value?.total_valid_num ?? totals.value?.total_score_num ?? 0)
const validDistance = computed(
  () => profile.value?.total_valid_distance ?? totals.value?.total_score_distance ?? 0,
)
const weekNum = computed(() => profile.value?.week_num ?? 0)
const pointCount = computed(() => zone.value?.checkpoints.length ?? zone.value?.rules.pointNumOnline ?? 0)

const rules = computed(() => zone.value?.rules ?? null)

function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function loadNumberPref(key: string, fallback: number): number {
  try {
    const n = Number(localStorage.getItem(key))
    return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback
  } catch {
    return fallback
  }
}

function loadStrPref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) || fallback
  } catch {
    return fallback
  }
}

const goalRuns = ref<number>(loadNumberPref('lepao.web.goal_runs', 30))
const goalDate = ref<string>(loadStrPref('lepao.web.goal_date', '2026-12-27'))
const editingGoal = ref(false)

function saveGoal(): void {
  goalRuns.value = Math.max(1, Math.min(200, Math.round(Number(goalRuns.value) || 30)))
  if (!/^\d{4}-\d{2}-\d{2}$/.test(goalDate.value)) goalDate.value = '2026-12-27'
  try {
    localStorage.setItem('lepao.web.goal_runs', String(goalRuns.value))
    localStorage.setItem('lepao.web.goal_date', goalDate.value)
  } catch {
  }
  editingGoal.value = false
}

const todayRecord = computed<RunRecord | null>(() => {
  const todayKey = localDayKey(new Date())
  for (const r of records.value) {
    if (Number(r.record_status) !== 1) continue
    const d = toDate(r.start_time)
    if (d && localDayKey(d) === todayKey) return r
  }
  return null
})

const goalMetrics = computed(() => {
  const done = Number(validNum.value) || 0
  const target = Math.max(1, goalRuns.value)
  const remainRuns = Math.max(0, target - done)
  const pct = Math.min(100, Math.round((done / target) * 100))

  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const parts = goalDate.value.split('-').map(Number)
  const endDay = parts.length === 3 && parts.every(Number.isFinite)
    ? new Date(parts[0], parts[1] - 1, parts[2]).getTime()
    : todayStart
  const daysInclusive = Math.max(0, Math.floor((endDay - todayStart) / 86400000) + 1)
  const availQuota = Math.max(0, daysInclusive - (todayRecord.value ? 1 : 0))
  const projectedMax = done + availQuota

  return { done, target, remainRuns, pct, daysInclusive, availQuota, projectedMax }
})

const columns = [
  { key: 'start_time', label: '时间', width: '132px' },
  { key: 'title', label: '类型' },
  { key: 'distance', label: '距离', width: '96px', align: 'right' as const },
  { key: 'used_time', label: '用时', width: '96px', align: 'right' as const },
  { key: 'pace', label: '配速', width: '96px', align: 'right' as const },
  { key: 'record_status', label: '状态', width: '84px', align: 'right' as const },
]

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const [zoneRes, termsRes] = await Promise.allSettled([fetchZone(), fetchTerms()])
    if (zoneRes.status === 'fulfilled') zone.value = zoneRes.value.data
    else throw zoneRes.reason

    terms.value = termsRes.status === 'fulfilled' ? termsRes.value.data : []
    const termId = terms.value[0]?.term_id
    if (termId) {
      const page = await fetchRecords(termId, 1, 8)
      records.value = page.data.list
      totals.value = page.data
    }

    if (!store.profile) {
      try {
        const sessionRes = await fetchSession()
        setProfile(sessionRes.data.profile)
      } catch {
      }
    }
  } catch (e) {
    error.value = errorText(e)
  } finally {
    loading.value = false
  }
}

function openRecord(row: Record<string, unknown>): void {
  const id = String(row.id ?? '')
  if (!id) return
  const d = toDate(row.start_time)
  const qs = d ? `?year=${d.getFullYear()}` : ''
  router.push(`/records/${id}${qs}`)
}

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page__head">
      <div>
        <h2 class="page__title">本学期概览</h2>
        <p class="page__desc">
          {{ currentTerm?.term_name || '未加载学期' }} · 数据来源：乐跑服务端
        </p>
      </div>
      <div class="page__actions">
        <UiButton variant="secondary" size="sm" :loading="loading" @click="load">刷新数据</UiButton>
      </div>
    </div>

    <DemoSchoolSwitch v-if="isDemoMode()" @change="load" />

    <template v-if="loading">
      <div class="grid-stats">
        <div v-for="i in 4" :key="i" class="skeleton-card">
          <UiSkeleton :rows="3" :height="12" />
        </div>
      </div>
      <UiCard title="最近记录">
        <UiSkeleton :rows="6" :height="16" />
      </UiCard>
    </template>

    <template v-else-if="error">
      <UiCard title="数据加载失败">
        <p class="error-text">{{ error }}</p>
        <template #footer>
          <UiButton variant="primary" @click="load">重试</UiButton>
        </template>
      </UiCard>
    </template>

    <template v-else>
      <UiCard flush>
        <div class="sprint-bar">
          <div class="sprint-today">
            <div class="sprint-today__head">
              <span class="sprint-dot" :class="todayRecord ? 'is-done' : 'is-todo'"></span>
              <strong class="sprint-today__title">
                {{ todayRecord ? '今日有效打卡已完成' : '今日尚未完成有效打卡' }}
              </strong>
            </div>
            <p class="sprint-today__desc">
              <template v-if="todayRecord">
                本次 {{ fmtKm(todayRecord.distance) }} km · 用时 {{ fmtDuration(todayRecord.used_time) }} · 每日名额已稳稳落袋
              </template>
              <template v-else>
                每自然日限计 1 次有效成绩，记得在今天 24:00 前完成上传
              </template>
            </p>
            <div class="sprint-today__act">
              <UiButton v-if="todayRecord" variant="secondary" size="sm" @click="openRecord(todayRecord as unknown as Record<string, unknown>)">
                查看今日记录
              </UiButton>
              <UiButton v-else variant="primary" size="sm" @click="router.push('/simulate')">
                去一键模拟打卡
              </UiButton>
              <UiButton variant="ghost" size="sm" @click="router.push('/autopilot')">
                配置自动托管 / 配额雷达
              </UiButton>
            </div>
          </div>

          <div class="sprint-goal">
            <div class="sprint-goal__head">
              <span class="sprint-goal__title">
                学期冲刺进度：<strong>{{ goalMetrics.done }}</strong> / {{ goalMetrics.target }} 次（{{ goalMetrics.pct }}%）
              </span>
              <button type="button" class="link-btn" @click="editingGoal = !editingGoal">
                {{ editingGoal ? '收起' : '调整目标' }}
              </button>
            </div>
            <div class="sprint-progress" role="progressbar" :aria-valuenow="goalMetrics.pct" aria-valuemin="0" aria-valuemax="100">
              <div class="sprint-progress__fill" :style="{ width: `${goalMetrics.pct}%` }"></div>
            </div>
            <p class="sprint-goal__sub">
              <template v-if="goalMetrics.remainRuns <= 0">
                已达成 {{ goalMetrics.target }} 次学期目标，可继续巩固里程！
              </template>
              <template v-else>
                距 {{ goalDate }} 剩 {{ goalMetrics.daysInclusive }} 天 · 按每日 1 次还可拿 {{ goalMetrics.availQuota }} 次（全勤预计 {{ goalMetrics.projectedMax }} 次）
              </template>
            </p>
            <div v-if="editingGoal" class="sprint-edit">
              <label class="sprint-edit__item">
                <span>目标次数</span>
                <input v-model.number="goalRuns" class="inp sprint-inp-num" type="number" min="1" max="200" />
              </label>
              <label class="sprint-edit__item">
                <span>截止日期</span>
                <input v-model="goalDate" class="inp sprint-inp-date" type="date" />
              </label>
              <UiButton variant="secondary" size="sm" @click="saveGoal">保存</UiButton>
            </div>
          </div>
        </div>
      </UiCard>

      <div class="grid-stats">
        <UiStat label="有效次数" :value="validNum" unit="次" delta-label="本学期累计" />
        <UiStat label="有效公里" :value="fmtKm(validDistance)" unit="km" delta-label="本学期累计" />
        <UiStat label="本周次数" :value="weekNum" unit="次" :delta-label="`本周 ${fmtKm(profile?.week_distance)} km`" />
        <UiStat label="打卡点数" :value="pointCount" unit="个" :delta-label="`需经过 ${rules?.minLogNum ?? 0} 个`" />
      </div>

      <div class="grid-main">
        <UiCard title="最近记录" desc="按时间倒序，最多显示 8 条" flush>
          <template #actions>
            <UiButton variant="ghost" size="sm" @click="router.push('/records')">查看全部</UiButton>
          </template>
          <UiTable :columns="columns" :rows="records" clickable @row-click="openRecord">
            <template #cell-start_time="{ value }">
              <span class="cell-time">{{ fmtShortDateTime(value) }}</span>
            </template>
            <template #cell-title="{ value }">
              <span class="cell-title">{{ value || '跑步' }}</span>
            </template>
            <template #cell-distance="{ value }">
              {{ fmtKm(value) }}
            </template>
            <template #cell-used_time="{ value }">
              {{ fmtDuration(value) }}
            </template>
            <template #cell-pace="{ row }">
              {{ fmtPaceOf(row.distance, row.used_time) }}
            </template>
            <template #cell-record_status="{ value }">
              <UiTag :tone="recordStatusOf(value).tone">{{ recordStatusOf(value).text }}</UiTag>
            </template>
            <template #empty>
              <p class="empty-text">本学期还没有跑步记录</p>
              <UiButton variant="primary" size="sm" @click="router.push('/simulate')">去模拟一次</UiButton>
            </template>
          </UiTable>
        </UiCard>

        <UiCard title="跑区与规则" :desc="zone?.zone.name || '未加载'">
          <template #actions>
            <UiStatus
              v-if="rules"
              :tone="rules.isCheckTime ? 'success' : 'neutral'"
              :label="rules.isCheckTime ? '需校验时段' : '不校验时段'"
            />
          </template>

          <div v-if="rules" class="kv">
            <span class="kv__k">跑区编号</span>
            <span class="kv__v">{{ zone?.zone.id }}</span>

            <span class="kv__k">合格里程</span>
            <span class="kv__v">{{ rules.minDistanceKm }} – {{ rules.maxDistanceKm }} km</span>

            <span class="kv__k">配速区间</span>
            <span class="kv__v">{{ fmtPace(rules.maxPaceSec) }} – {{ fmtPace(rules.minPaceSec) }}</span>

            <span class="kv__k">时间窗</span>
            <span class="kv__v">
              {{ fmtWindowValue(rules.runStartTime) }} – {{ fmtWindowValue(rules.runEndTime) }}
            </span>

            <span class="kv__k">打卡点</span>
            <span class="kv__v">{{ zone?.checkpoints.length ?? 0 }} 个 · 需经过 {{ rules.minLogNum }} 个</span>

            <span class="kv__k">在线打卡位</span>
            <span class="kv__v">{{ rules.pointNumOnline }} 个</span>

            <span class="kv__k">本学期有效</span>
            <span class="kv__v">{{ fmtDistance(validDistance) }} / {{ validNum }} 次</span>

            <span class="kv__k">总里程</span>
            <span class="kv__v">{{ fmtDistance(totals?.total_distance) }}</span>
          </div>
          <p v-else class="empty-text">暂无跑区规则</p>
        </UiCard>
      </div>
    </template>
  </div>
</template>

<style scoped>
.sprint-bar {
  display: grid;
  grid-template-columns: 1.05fr 1.25fr;
  gap: 20px;
  padding: 16px 18px;
  align-items: center;
}

.sprint-today {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-right: 16px;
  border-right: 1px solid var(--c-border);
}

.sprint-today__head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sprint-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
}

.sprint-dot.is-done {
  background: var(--c-success);
  box-shadow: 0 0 0 3px var(--c-success-soft);
}

.sprint-dot.is-todo {
  background: var(--c-warning);
  box-shadow: 0 0 0 3px var(--c-warning-soft);
}

.sprint-today__title {
  font-size: 14px;
  font-weight: 600;
  color: var(--c-text);
}

.sprint-today__desc {
  font-size: 12px;
  color: var(--c-text-2);
}

.sprint-today__act {
  margin-top: 2px;
}

.sprint-goal {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.sprint-goal__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.sprint-goal__title {
  font-size: 13px;
  color: var(--c-text-2);
}

.sprint-goal__title strong {
  color: var(--c-text);
  font-size: 15px;
}

.sprint-goal__sub {
  font-size: 12px;
  color: var(--c-text-3);
}

.sprint-progress {
  height: 8px;
  width: 100%;
  border-radius: 999px;
  background: #e2e8f0;
  overflow: hidden;
}

.sprint-progress__fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #2563eb, #10b981);
  transition: width 240ms ease;
}

.sprint-edit {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding-top: 4px;
}

.sprint-edit__item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--c-text-2);
}

.sprint-inp-num {
  width: 72px;
  height: 28px;
}

.sprint-inp-date {
  width: 132px;
  height: 28px;
}

.link-btn {
  padding: 0;
  border: 0;
  background: transparent;
  font-size: 12px;
  color: var(--c-primary);
  cursor: pointer;
}

.link-btn:hover {
  text-decoration: underline;
}

.grid-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}

.skeleton-card {
  background: var(--c-surface);
  border: 1px solid var(--c-border);
  border-radius: var(--r);
  padding: 16px;
}

.grid-main {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 340px;
  gap: 16px;
  align-items: start;
}

.cell-time {
  color: var(--c-text-2);
  font-variant-numeric: tabular-nums;
}

.cell-title {
  color: var(--c-text);
}

.empty-text {
  font-size: 13px;
  color: var(--c-text-3);
  margin-bottom: 10px;
}

.error-text {
  font-size: 13px;
  color: var(--c-danger);
  line-height: 1.6;
}

@media (max-width: 1280px) {
  .grid-main {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 1024px) {
  .sprint-bar {
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
  }

  .sprint-today {
    padding-right: 0;
    padding-bottom: 12px;
    border-right: 0;
    border-bottom: 1px solid var(--c-border);
  }

  .grid-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
