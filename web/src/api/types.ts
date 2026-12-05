export interface ApiFailBody {
  code: string
  message: string
  hint?: string
}

export interface ApiEnvelope<T> {
  ok: boolean
  data?: T
  error?: ApiFailBody
}

export interface SessionMeta {
  token: string
  uid: number
  school_id: number
  student_num: string
  mobileModel?: string
  mobileDeviceId?: string
  mobileOsVersion?: string
  api_host?: string
  [k: string]: unknown
}

export interface Profile {
  nick_name: string
  school_name: string
  avatar: string
  total_valid_num: number
  total_valid_distance: number
  week_num: number
  week_distance: number
}

export interface MetaInfo {
  version: string
  sig?: string
  dataRoot?: string
  sessionFile?: string
  sessionExists?: boolean
  execPath?: string
  sea?: boolean
}

export interface TokenInfo {
  prefix: string
  source?: string
  mtime?: string
  confidence?: string
  key?: string | null
}

export interface TokenCandidate extends TokenInfo {
  token: string
  status: number
  info?: string
  uid: number
  alive: boolean
  school_id?: number
  student_num?: string
  mobileModel?: string
  mobileOsVersion?: string
  mobileDeviceId?: string
}

export interface TokenScanResult {
  ok?: boolean
  serial?: string | null
  root?: boolean | null
  privateReadable?: boolean | null
  uid: number
  school_id?: number
  student_num?: string
  mobileModel?: string
  mobileOsVersion?: string
  mobileDeviceId?: string
  total: number
  candidates: TokenCandidate[]
  recommended?: { token: string; prefix: string; source: string; mtime: string } | null
  hint?: string
  trace?: string[]
}

export interface SessionPayload {
  session: SessionMeta
  profile: Profile
  alive?: boolean
  status?: number
  info?: string
  verified?: boolean
  refreshed?: boolean
  trace?: string[]
  needFingerprint?: boolean
  missing?: string[]
  source?: 'cache' | 'device' | 'refresh'
  stale?: boolean
  root?: boolean | null
  tokenInfo?: TokenInfo | null
}

export interface SessionHealth {
  alive: boolean
  status: number
  info: string
  gate?: string
  version_name?: string
  hint?: string
  fingerprint?: {
    mobileModel?: string
    mobileDeviceId?: string
    mobileOsVersion?: string
  }
  needFingerprint?: boolean
  missing?: string[]
}

export interface Term {
  term_id: string
  term_name: string
  status: string
}

export interface RunRecord {
  id: string
  start_time: string
  end_time: string
  distance: number
  used_time: number
  record_status: number
  error_type?: number
  run_score: number
  title: string
  file_img?: string
}

export interface RecordPage {
  total_num: number
  total_score_num: number
  total_distance: number
  total_score_distance: number
  list: RunRecord[]
}

export interface TrackPointDTO {
  a: number
  o: number
  s: number
  l?: number
  p?: number
}

export interface TrackCheckpoint {
  id: string
  lat: number
  lng: number
  name: string
  hit: boolean
}

export interface TrackStats {
  distanceKm: number
  durationSec: number
  paceSecPerKm: number
  minSpeed?: number
  maxSpeed: number
  avgSpeed: number
  speedStd?: number
  pointCount: number
  noisePct: number
}

export type DiagLevel = 'pass' | 'warn' | 'fail'

export interface DiagnosticItem {
  key: string
  label: string
  level: DiagLevel
  value: string
  detail: string
}

export interface Verdict {
  pass: boolean
  reasons: string[]
}

export interface TrackBlock {
  points: TrackPointDTO[]
  checkpoints: TrackCheckpoint[]
  stats: TrackStats
  diagnostics: DiagnosticItem[]
}
//⁠​‌‌‌​​‌‌‍​‌‌​‌​​‌‍​‌‌​​‌‌‌‍​​‌​‌‌‌‌‍​​‌‌​​​‌‍​‌‌‌‌‌​​‍​​‌‌‌​​‌‍​​‌‌‌​​​‍​​‌‌​‌​‌‍​‌‌​​‌​​‍​​‌‌​‌‌​‍​‌‌​​‌‌​‍​‌‌​​‌​​‍​‌‌​​‌​‌‍​​‌‌​‌​‌‍​​‌‌‌​​‌‍​‌‌​​​‌​‍​​‌‌​‌‌​‍​​‌‌​‌​‌‍​​‌‌‌​​​‍​​‌‌‌​​​‍​​‌‌​​‌‌‍⁣

export interface RecordRaw {
  id?: string
  start_time?: string
  end_time?: string
  distance?: number
  time?: number | string
  used_time?: number
  record_status?: number
  run_score?: number
  step_num?: number | string
  step_info?: { interval?: number; list?: number[] } | null
  title?: string
  run_zone_name?: string
  record_failed_reason?: string
  [k: string]: unknown
}

export interface RecordThumbnailInfo {
  objectKey: string
  publicUrl: string
  source?: string
}

export interface RecordDetail {
  record: RecordRaw
  track: TrackBlock
  thumbnail?: RecordThumbnailInfo | null
}

export interface OverwriteThumbnailRequest {
  mode: ImageMode
  customFileImg?: string
  objectKey?: string
  yearNum?: number
}

export interface OverwriteThumbnailResponse {
  replaced: boolean
  mode: ImageMode
  objectKey: string
  source: string
  publicUrl: string
  cacheBustUrl: string
  status: number
  bytes: number
  previewDataUrl: string
}

export interface ZoneInfo {
  id: string
  name: string
}

export interface ZoneRules {
  minDistanceKm: number
  maxDistanceKm: number
  minPaceSec: number
  maxPaceSec: number
  minLogNum: number
  pointNumOnline: number
  runStartTime: string
  runEndTime: string
  isCheckTime: boolean
}

export interface ZoneCheckpoint {
  id: string
  name: string
  lat: number
  lng: number
}

export interface ZonePayload {
  zone: ZoneInfo
  rules: ZoneRules
  checkpoints: ZoneCheckpoint[]
}

export type SpeedPattern = 'steady' | 'smooth' | 'intervals'
export type ImageMode = 'auto' | 'custom'
export type StepMode = 'auto' | 'custom' | 'zero'

export interface StepInfoPayload {
  interval: number
  list: number[]
}

export interface StepPlan {
  mode: StepMode
  stepNum: number
  stepInfo: StepInfoPayload
  cadenceSeries: number[]
  bucketSeconds: number[]
  cadenceOffset: number
  avgCadence: number
  minCadence: number
  maxCadence: number
  avgStrideM: number
  realism: 'natural' | 'playful' | 'zero'
  note: string
}

export interface ThumbnailPreviewResponse {
  dataUrl: string
  bytes: number
  width: number
  height: number
  zoom: number
  tilesOk: number
  tilesTotal: number
}

export interface PreviewRequest {
  targetKm: number
  paceSec: number
  baseSpeed?: number
  speedPattern?: SpeedPattern
  speedVariancePct?: number
  stepMode?: StepMode
  customSteps?: number | null
  cadenceOffset?: number
  seed: number | null
  startAt: string
  startMode?: 'now' | 'at'
  path: Array<[number, number]>
  radius?: number
  noisePct?: number
  mustHit?: string[]
  hitRadius?: number
}

export interface TimeCheck {
  startAt: number
  endAt: number
  usedTime: number
  spanSlack?: number
  startText: string
  endText: string
  mode?: 'now' | 'at'
  note: string
}

export interface PreviewResponse extends TrackBlock {
  verdict: Verdict
  seed?: number
  baseSpeed?: number
  speedPattern?: SpeedPattern
  speedVariancePct?: number
  stepPlan?: StepPlan
  timeCheck?: TimeCheck
  mode?: 'manual'
  pinned?: Array<{ id: string; idx: number; geoDist: number }>
  snapped?: Array<{ id: string; name: string; distM: number; mode: string }>
  detour?: Array<{ id: string; name: string; distM: number; mode: string }>
  noiseTarget?: number
  noiseActual?: number
  pathLengthM?: number | null
  loops?: number | null
  missed?: Array<{ id: string; name: string; distM: number | null }>
  anchored?: Array<{ id: string; name: string; index: number }>
  playSec?: number
  hitCount?: number
}

export interface SubmitStep {
  step: string
  label: string
  state: 'ok' | 'fail' | 'skip'
  detail: string
  ms: number
}

export interface SubmittedTrackSummary {
  speedPattern: SpeedPattern
  baseSpeed: number
  speedVariancePct: number
  minSpeed: number
  maxSpeed: number
  stats: TrackStats
  pointCount: number
  stepMode?: StepMode
  stepNum?: number
  avgCadence?: number
  imageMode?: ImageMode
  imageNote?: string
}

export interface SubmitStatus {
  state: 'running' | 'done' | 'failed'
  steps: SubmitStep[]
  verdict: Verdict
  recordId?: string
  submittedTrack?: SubmittedTrackSummary | null
}

export interface SubmitCreated {
  submitId: string
}

export interface FridaDetail {
  ready: boolean
  reason: string
  server: boolean
  port: boolean
  client: boolean
  serverPid: number | null
  appPid: number | null
  serial?: string
}

export interface AdbDevice {
  serial: string
  state: string
  model?: string
  product?: string
  tcp?: boolean
}

export interface BridgeStatus {
  up: boolean
  port: number
  device?: string | null
  root?: boolean
  hasSession?: boolean
}

export interface AdbProbe {
  bin: string
  found: boolean
  fromPath: boolean
  isExe: boolean
  exeDir: string | null
  resolved?: string
  candidates: { path: string; exists: boolean }[]
}

export interface DeviceStatus {
  adb: boolean
  adbDetail?: AdbProbe | null
  adbError?: string | null
  serial: string | null
  devices?: AdbDevice[]
  frida: boolean
  fridaDetail?: FridaDetail
  analysis?: { runner?: boolean; agent?: boolean; feed?: boolean }
  appForeground: string | null
  appPid?: number | null
  windowOpen: boolean | null
  now: number
  runWindow: [string, string] | null
  bridge?: BridgeStatus
}

export interface AdbConnectResult {
  ok: boolean
  target: string
  text: string
  serial: string | null
  missing?: boolean
  status?: DeviceStatus
}

export interface DeviceRunState {
  id: string
  state: 'running' | 'done' | 'stopped' | 'failed'
  mode?: 'frida' | 'provider' | 'idle'
  injected: number
  total: number
  distanceKm: number
  elapsedSec: number
  log: string[]
}

export interface DeviceRunCreated {
  runId: string
}

export interface HealthInfo {
  ok: boolean
  version: string
}

export interface AutopilotRadarConfig {
  enabled: boolean
  startDate: string
  probeWindowStart: string
  probeWindowEnd: string
  minGapMinutes: number
  probeFrequency: 'every_day' | 'every_2_days'
}

export interface AutopilotConfig {
  enabled: boolean
  windowStart: string
  windowEnd: string
  catchUpDeadline: string
  goalValidRuns: number
  endDate: string
  minKm: number
  maxKm: number
  minSpeed: number
  maxSpeed: number
  patterns: SpeedPattern[]
  stepStyle: 'auto' | 'stealth_lucky'
  autoRefreshSession: boolean
  radar: AutopilotRadarConfig
}

export interface AutopilotDayPlan {
  dateKey: string
  primaryMinute: number
  primaryClock: string
  primaryDone: boolean
  primaryRecordId: string
  primaryNote: string
  radarMinute: number
  radarClock: string
  radarDone: boolean
  radarRecordId: string
  radarNote: string
}

export interface AutopilotQuotaSnapshot {
  checkedAt: string
  totalValidRuns: number | null
  totalValidKm: number | null
  todayValidCount: number
  todayTotalCount: number
  lastTodayEndTs: number
  zoneName: string
  openWindow: string
  explicitDailyMax: number | null
}

export interface AutopilotLogItem {
  id: string
  at: string
  level: 'info' | 'ok' | 'warn' | 'err'
  tag: string
  msg: string
  recordId?: string
}

export interface AutopilotRadarState {
  detectedOpen: boolean
  lastProbedDate: string
  passiveMultiHint: string
  lastRuleCheckAt: string
}

export interface AutopilotStatus {
  config: AutopilotConfig
  radarState: AutopilotRadarState
  todayPlan: AutopilotDayPlan
  quotaSnapshot: AutopilotQuotaSnapshot
  logs: AutopilotLogItem[]
  running: boolean
  activeJobId: string
  port: number
}

export interface StartupScriptInfo {
  filename: string
  content: string
  startupFolderHint: string
}
