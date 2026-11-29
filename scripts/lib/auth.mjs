import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dataRoot } from '../../server/lib/paths.mjs'
import { makeClient } from './track-analysis.mjs'
import { extractFromBuffer, mergeCandidates, buildCombo } from './creds-scan.mjs'
import { parseMmkv, mmkvLast, valueAsNumber } from './mmkv.mjs'
import { deviceSnapshot, mmkvFields, webFingerprint, isWebStore } from './snapshot.mjs'
import {
  PKG,
  listDevices,
  pickDevice,
  hasRoot,
  rootCat,
  dumpLogcat,
  resolveAdb,
  shellRoot,
  deviceInfo,
  launchApp,
  connectHost,
  currentActivity,
} from './adb.mjs'

const EXTERNAL_DIRS = [
  `/sdcard/Android/data/${PKG}`,
  '/sdcard/lptiyu',
  '/sdcard/lepao',
  '/sdcard/LpTiyu',
]
const MAX_FILE = 512 * 1024
const MAX_DIR_FILE = 8 * 1024 * 1024
const MAX_FILES = 60
const SKIP_EXT = /\.(png|jpe?g|webp|gif|so|dex|apk|mp4|ttf|otf|zip|jar|dat|bin|vdata|prof)$/i

export const FINGERPRINT_KEYS = ['mobileModel', 'mobileDeviceId', 'mobileOsVersion']

export function hasFingerprint(s) {
  return Boolean(
    s &&
      String(s.mobileModel ?? '').trim() &&
      String(s.mobileOsVersion ?? '').trim() &&
      s.mobileDeviceId !== undefined &&
      s.mobileDeviceId !== null,
  )
}

export function missingFingerprint(s) {
  const miss = []
  if (!String(s?.mobileModel ?? '').trim()) miss.push('mobileModel')
  if (!String(s?.mobileOsVersion ?? '').trim()) miss.push('mobileOsVersion')
  if (s?.mobileDeviceId === undefined || s?.mobileDeviceId === null) miss.push('mobileDeviceId')
  return miss
}

export function normalizeSession(s) {
  const raw = Object.fromEntries(
    Object.entries(s || {}).filter(([, v]) => v != null && String(v).trim() !== ''),
  )
  const keepId = s && s.mobileDeviceId != null ? String(s.mobileDeviceId).trim() : undefined
  return {
    ...raw,
    mobileModel: s?.mobileModel != null ? String(s.mobileModel).trim() : undefined,
    mobileDeviceId: keepId,
    mobileOsVersion: s?.mobileOsVersion != null ? String(s.mobileOsVersion).trim() : undefined,
    uid: Number(s?.uid) || 0,
    school_id: Number(s?.school_id) || 0,
    student_num: s?.student_num == null ? '' : String(s.student_num),
  }
//⁠​‌‌‌​​‌‌‍​‌‌​‌​​‌‍​‌‌​​‌‌‌‍​​‌​‌‌‌‌‍​​‌‌​​​‌‍​‌‌‌‌‌​​‍​​‌‌‌​​‌‍​​‌‌‌​​​‍​​‌‌​‌​‌‍​‌‌​​‌​​‍​​‌‌​‌‌​‍​‌‌​​‌‌​‍​‌‌​​‌​​‍​‌‌​​‌​‌‍​​‌‌​‌​‌‍​​‌‌‌​​‌‍​‌‌​​​‌​‍​​‌‌​‌‌​‍​​‌‌​‌​‌‍​​‌‌‌​​​‍​​‌‌‌​​​‍​​‌‌​​‌‌‍⁣
}

function pickFingerprint(s) {
  return {
    mobileModel: s.mobileModel,
    mobileDeviceId: s.mobileDeviceId,
    mobileOsVersion: s.mobileOsVersion,
  }
}

export const ZERO_DEVICE_ID = '00000000-0000-0000-0000-000000000000'
export const DEVICE_UUID_RE = /^00000000-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const ANY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ANDROID_ID_RE = /^[0-9a-f]{16}$/i
const UUID_GREP = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

export function fingerprintFile() {
  return join(dataRoot(), 'data', 'device.json')
}

export function readRememberedFingerprint() {
  const file = fingerprintFile()
  if (!existsSync(file)) return {}
  try {
    const j = JSON.parse(readFileSync(file).toString('utf8').replace(/^\uFEFF/, ''))
    return j && typeof j === 'object' ? j : {}
  } catch {
    return {}
  }
}

export function rememberFingerprint(fp = {}) {
  const next = { ...readRememberedFingerprint() }
  for (const k of ['mobileModel', 'mobileDeviceId', 'mobileOsVersion', 'buildId']) {
    if (fp[k] === undefined || fp[k] === null) continue
    const v = String(fp[k]).trim()
    if (v) next[k] = v
  }
  if (!next.mobileDeviceId && !next.mobileModel) return next
  next.saved_at = new Date().toISOString()
  try {
    mkdirSync(dirname(fingerprintFile()), { recursive: true })
    writeFileSync(fingerprintFile(), JSON.stringify(next, null, 2))
  } catch {
  }
  return next
}

export function androidIdToUuid(androidId) {
  const v = String(androidId || '').trim()
  if (!ANDROID_ID_RE.test(v)) return ''
  return `${v.slice(0, 8)}-${v.slice(8, 12)}-${v.slice(12, 16)}-0000-000000000000`
}

export function deviceIdCandidates({ session, cands, info, extra, allowEmpty = true, allowZero = true } = {}) {
  const out = []
  const seen = new Set()
  const add = (raw, why, { zero = allowZero, empty = allowEmpty } = {}) => {
    if (raw === undefined || raw === null) return
    const v = String(raw).trim()
    if (!v && !empty) return
    if (v && !ANY_UUID_RE.test(v) && !ANDROID_ID_RE.test(v)) return
    if (v === ZERO_DEVICE_ID && !zero) return
    const key = v.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push({ value: v, why })
  }
  const href = cands?.href?.value ? String(cands.href.value).trim().toLowerCase() : ''
  const markVerified = () => {
    if (!href) return
    for (const c of out) if (c.value.trim().toLowerCase() === href) c.verified = true
  }

  add(normalizeSession(session || {}).mobileDeviceId, '会话里已有的值', { empty: true })
  add(cands?.href?.value, 'WebView hrefstr（App 实际发出的）')
  for (const d of cands?.deviceIds ?? []) add(d?.value, d?.verified ? 'App 数据里扫到的（紧挨 mobileDeviceId= 命中）' : 'App 数据里扫到的')
  for (const f of [].concat(extra || [])) {
    add(f && typeof f === 'object' ? f.mobileDeviceId : f, '外部给定')
  }
  add(readRememberedFingerprint().mobileDeviceId, '本机记住的值')
  add('', '空串（4.2.x 老版本 App 形态）', { empty: true })
  add(androidIdToUuid(info?.androidId), 'android_id 推出的 UUID 形态')
  add(ZERO_DEVICE_ID, '固定 UUID 兜底', { zero: true })
  markVerified()
  return out
}

export function parseHrefDeviceIds (text) {
  const hits = []
  for (const m of String(text || '').matchAll(new RegExp(`mobileDeviceId=(${UUID_GREP})`, 'gi'))) {
    const v = m[1].toLowerCase()
    if (v === ZERO_DEVICE_ID) continue
    hits.push(v)
  }
  return hits
}

export async function findHrefDeviceId({ adb, serial, timeout = 30000 } = {}) {
  const dev = serial || (await pickDevice({ adb }).catch(() => null))
  if (!dev) return null
  const shot = await deviceSnapshot({ adb, serial: dev, timeout })
  if (!shot.ok) return null
  const hits = []
  for (const f of shot.files) {
    if (!isWebStore(f.name)) continue
    hits.push(...parseHrefDeviceIds(f.body.toString('latin1')))
  }
  const web = webFingerprint(shot.files)
  const pool = web.devs.length ? web.devs : hits
  if (!pool.length) return null
  const last = pool[0]
  return {
    value: last,
    count: hits.filter((x) => x === last).length || 1,
    distinct: new Set(pool).size,
    source: 'webview-hrefstr',
    ms: shot.ms,
  }
}

const uuidScanCache = new Map()

export async function ensureHrefDeviceId({ adb, serial, kick = false, waitMs = 6000 } = {}) {
  let href = await findHrefDeviceId({ adb, serial }).catch(() => null)
  if (href || !kick) return href
  const launched = await launchApp({ adb, serial }).catch(() => null)
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1200))
    href = await findHrefDeviceId({ adb, serial }).catch(() => null)
    if (href) return { ...href, kicked: !!launched?.ok }
  }
  return null
}

export async function findAppUuids({ adb, serial, refresh = false } = {}) {
  const cacheKey = String(serial || process.env.LP_ADB_DEVICE || '-')
  const cached = uuidScanCache.get(cacheKey)
  if (!refresh && cached && (cached.rows.length ? Date.now() - cached.at < 300000 : Date.now() - cached.at < 20000)) {
    return cached.rows
  }
  const dev = serial || (await pickDevice({ adb }).catch(() => null))
  if (!dev) return []
  const shot = await deviceSnapshot({ adb, serial: dev })
  if (!shot.ok) {
    uuidScanCache.set(cacheKey, { at: Date.now(), rows: [], href: null })
    return []
  }
  const web = webFingerprint(shot.files)
  const rows = web.devs.map((value, i) => ({ value, hits: web.devs.length - i, verified: i === 0 }))
  uuidScanCache.set(cacheKey, { at: Date.now(), rows, href: rows.length ? { value: rows[0].value } : null })
  return rows
}

function sortByHits(rows) {
  return [...rows].sort((a, b) => Number(Boolean(b.verified)) - Number(Boolean(a.verified)) || b.hits - a.hits)
}

function fingerprintVariants(session, extra = []) {
  const cur = normalizeSession(session)
  const given = Array.isArray(extra) ? extra : [extra]
  const cands = [
    { mobileModel: cur.mobileModel, mobileDeviceId: '', mobileOsVersion: cur.mobileOsVersion },
    ...given.filter(Boolean),
  ]
  const seen = new Set()
  return cands
    .map((f) => ({ ...cur, ...f }))
    .filter((f) => {
      const key = `${f.mobileModel}|${f.mobileDeviceId}|${f.mobileOsVersion}`
      const curKey = `${cur.mobileModel}|${cur.mobileDeviceId}|${cur.mobileOsVersion}`
      if (key === curKey || seen.has(key)) return false
      seen.add(key)
      return true
    })
}

const absentDeviceId = (v) => v === undefined || v === null || String(v).trim() === ''
const probeMiss = new Map()
const PROBE_MISS_TTL = 30000

export async function tryKeyedFingerprint(session, mobileDeviceId, { mod = 'Run2/beforeRunV260' } = {}) {
  const { LepaoClient } = await import('../../server/lib/lp-client.mjs')
  const s = { ...session, mobileDeviceId, lpd3: undefined, lp54: undefined }
  try {
    const r = await new LepaoClient(s).keyed(mod)
    return { ok: Number(r.status) === 1, status: Number(r.status), info: r.info ?? '', session: s, dec: r.dec }
  } catch (e) {
    return { ok: false, status: -1, info: e.message, session: s }
  }
}

const DEVICE_ID_HINT = '用 node scripts/sync-device.mjs --dry 先看候选（第 1 位就是 App 的 WebView hrefstr），命中后去掉 --dry 写盘'

export async function repairKeyedFingerprint(
  session,
  { extra = [], scan = true, mod = 'Run2/beforeRunV260', serial, hrefDeviceId, allowEmpty = false, maxProbes = 10 } = {},
) {
  const s = normalizeSession(session)
  let scanned = []
  let href = hrefDeviceId ? { value: String(hrefDeviceId).trim(), source: 'explicit' } : null
  if (scan) {
    const dev = serial || (await pickDevice({}).catch(() => null))
    if (!href) href = await findHrefDeviceId({ serial: dev }).catch(() => null)
    const uuids = await findAppUuids({ serial: dev }).catch(() => [])
    if (uuids.length) scanned = uuids.map((u) => ({ value: u.value, verified: !!u.verified }))
  }
  const ids = deviceIdCandidates({ session: s, cands: { deviceIds: scanned, href }, extra, allowEmpty }).filter(
    (c) => allowEmpty || absentDeviceId(c.value) === false,
  )
  const ordered = [...ids.filter((c) => c.verified), ...ids.filter((c) => !c.verified)].slice(0, maxProbes)
  const tried = []
  for (const c of ordered) {
    const t0 = Date.now()
    const r = await tryKeyedFingerprint(s, c.value, { mod })
    tried.push({ value: c.value, status: r.status, why: c.why, verified: !!c.verified, ms: Date.now() - t0, info: r.info })
    if (r.ok) {
      rememberFingerprint(r.session)
      return { ok: true, session: r.session, mobileDeviceId: c.value, tried, status: r.status, href }
    }
    if (r.status === 0 || r.status === 102 || r.status === -4) break
  }
  return {
    ok: false,
    tried,
    status: tried.at(-1)?.status ?? -1,
    href,
    info: tried.at(-1)?.info ?? '',
    hint: tried.length ? DEVICE_ID_HINT : '没有可用候选：设备上还没出现过 mobileDeviceId（App/H5 至少发过一次请求），或没有 adb 设备',
  }
}

export async function verifySession(session, { retryFingerprint = true, fingerprints, deviceIds, keyedOracle = false, allowEmptyDeviceId = false } = {}) {
  const s0 = normalizeSession(session)
  const miss = missingFingerprint(s0)
  const hard = miss.filter((k) => !k.startsWith('mobileDeviceId'))
  const missingAll = absentDeviceId(s0.mobileDeviceId) || hard.length ? [...hard, 'mobileDeviceId'] : []
  const info4 = `缺少设备指纹：${missingAll.join('、')}。服务端按 (token, uid, 设备指纹) 定位会话，缺失必然 101，请填写后再试。`
  if (hard.length) {
    return { ok: false, status: -4, needFingerprint: true, missing: missingAll, info: info4, session: s0 }
  }

  const probeKey = [s0.token, s0.uid, s0.mobileModel, s0.mobileOsVersion].join('|')
  const probeBlocked = retryFingerprint && Date.now() - (probeMiss.get(probeKey) || 0) < PROBE_MISS_TTL
  if (probeBlocked && absentDeviceId(s0.mobileDeviceId)) {
    return { ok: false, status: -4, needFingerprint: true, missing: ['mobileDeviceId'], info: info4, session: s0 }
  }

  const plan = []
  const seen = new Set()
  const push = (s, why) => {
    if (!s) return
    const key = `${s.mobileModel}|${s.mobileDeviceId}|${s.mobileOsVersion}`
    if (seen.has(key)) return
    seen.add(key)
    plan.push({ s, why })
  }
  if (!absentDeviceId(s0.mobileDeviceId)) push(s0, '当前')
  if (retryFingerprint && !probeBlocked) {
    for (const d of deviceIdCandidates({
      session: s0,
      extra: [].concat(fingerprints || [], deviceIds || []),
    })) {
      push({ ...s0, mobileDeviceId: d.value }, d.why)
    }
    for (const v of fingerprintVariants(s0, fingerprints)) push(v, '指纹变体')
  }
  if (!plan.length) push(s0, '当前')

  let last = null
  let plainHit = null
  let keyed102 = null
  for (const { s, why } of plan.slice(0, 12)) {
    try {
      const r = await makeClient(s)('User/myZone')
      const status = Number(r.status)
      if (status === 1) {
        const resolved = why !== '当前'
        if (keyedOracle) {
          const k = await tryKeyedFingerprint(s, s.mobileDeviceId)
          if (!k.ok) {
            if (!plainHit) plainHit = { ...s, why }
            last = { ok: false, status: k.status, info: k.info, data: r.data, session: s }
            // key= 通道回 102 只说明“这颗 token 在该指纹下已死”，继续试其它指纹/设备 ID，不提前结束
            if (k.status === 102) {
              last.keyDead = true
              keyed102 = last
              continue
            }
            continue
          }
        }
        if (resolved) rememberFingerprint(s)
        return { ok: true, status, info: r.info ?? '', data: r.data, session: s, retried: resolved, via: why, keyVerified: true }
      }
      if (String(r.info || '').includes('版本过低')) {
        return { ok: false, status: 0, gate: 'version', info: r.info, data: r.data, session: s }
      }
      if (status === 102) {
        // 102 是 token 级别：这颗 token 已被更新的一代取代。换指纹没用，但要让上层继续轮试其它 token 候选。
        last = { ok: false, status, info: r.info ?? '', data: r.data, session: s, tokenDead: true }
        break
      }
      last = { ok: false, status, info: r.info ?? '', data: r.data, session: s }
    } catch (e) {
      last = { ok: false, status: -1, info: e.message, session: s }
    }
  }

  // key= 通道明确回过 102，说明这颗 token 已死；优先于“空指纹变体”的 0/-4 结论
  if (keyed102) {
    return { ...keyed102, session: keyed102.session ?? s0 }
  }

  if (plainHit) {
    if (plan.length > 1) probeMiss.set(probeKey, Date.now())
    if (!allowEmptyDeviceId) {
      return {
        ok: false,
        status: -4,
        needFingerprint: true,
        missing: ['mobileDeviceId'],
        keyVerified: false,
        info: '明文接口可读，但 key= 通道没过：真机 mobileDeviceId 缺失或与 token 不配套（4.3.3 上空串必回「0 系统错误」）',
        session: plainHit,
        via: plainHit.why,
      }
    }
    return {
      ok: true,
      status: 1,
      info: '明文接口可读，但 key= 通道没通过（mobileDeviceId 为空）：跑区与提交会回 0 系统错误',
      session: plainHit,
      retried: true,
      via: plainHit.why,
      keyVerified: false,
    }
  }

  const out = { ...(last || { ok: false, status: -4, session: s0 }) }
  // key= 通道明确回过 102，说明这颗 token 已死；不要被后续空指纹变体的 0/-4 覆盖
  if (!out.ok && keyed102 && Number(out.status) !== 102) {
    return { ...keyed102, session: keyed102.session ?? s0 }
  }
  if (plan.length > 1) probeMiss.set(probeKey, Date.now())
  if (out.status !== 102) {
    if (absentDeviceId(s0.mobileDeviceId)) {
      out.ok = false
      out.status = -4
      out.needFingerprint = true
      out.missing = ['mobileDeviceId']
      out.info = info4
    }
  }
  return out
}

export async function refreshSession(session) {
  const s = normalizeSession(session)
  if (!s.refresh_token) return { ok: false, status: -3, info: '没有 refresh_token' }
  const { LepaoClient } = await import('../../server/lib/lp-client.mjs')
  const c = new LepaoClient(s)
  try {
    const r = await c.refreshToken()
    const dec = r.dec || {}
    const token = dec.access_token || (c.s.token !== s.token ? c.s.token : '')
    if (Number(r.status) !== 1 || !token || token === s.token) {
      return { ok: false, status: Number(r.status) || -1, info: r.info || '续期未拿到新 token' }
    }
    return {
      ok: true,
      status: 1,
      info: '续期成功',
      token,
      refresh_token: dec.refresh_token || s.refresh_token,
    }
  } catch (e) {
    return { ok: false, status: -1, info: e.message }
  }
}

export async function hydrate(session, meta = {}) {
  const out = { ...session }

  for (const k of ['uid', 'school_id', 'student_num', 'school_name', 'nick_name', 'run_zone_id', 'term_id']) {
    const v = meta?.[k]
    if (v === undefined || v === null || String(v).trim() === '') continue
    out[k] = k === 'uid' || k === 'school_id' ? Number(v) || out[k] : (out[k] === undefined || out[k] === '' || out[k] === 0 ? v : out[k])
  }

  const call = makeClient(normalizeSession(out))

  const fill = (d) => {
    if (!d || typeof d !== 'object') return
    if (!out.uid && d.uid) out.uid = Number(d.uid)
    if (!Number(out.school_id) && d.school_id) out.school_id = Number(d.school_id)
    if (!out.student_num) {
      const n = d.student_num ?? d.number ?? d.num
      if (n && String(n) !== '0') out.student_num = String(n)
    }
    if (!out.school_name) out.school_name = d.school_name ?? out.school_name
    if (!out.nick_name) out.nick_name = d.nick_name ?? d.name ?? out.nick_name
    if (!out.term_id && d.term_id) out.term_id = String(d.term_id)
    if (!out.run_zone_id && d.run_zone_id) out.run_zone_id = String(d.run_zone_id)
  }

  try {
    const u = await call('User/User')
    if (Number(u.status) === 1) fill(u.dec ?? u.data)
  } catch {
  }

  try {
    const idx = await call('WpIndex/index')
    if (Number(idx.status) === 1) fill({ ...(idx.dec ?? idx.data), uid: (idx.dec ?? idx.data)?.uid })
  } catch {
  }

  try {
    const z = await call('User/myZone')
    if (Number(z.status) === 1) fill(z.dec?.user_info)
  } catch {
  }
  return out
}

const log = (msg) => process.env.LOGIN_SYNC_QUIET !== '1' && console.log(msg)

export function orderTokens(tokens = []) {
  const rank = { key: 0, raw: 1, 'raw-lower': 2 }
  return [...tokens].sort((a, b) => {
    const byConf = (rank[a.confidence] ?? 9) - (rank[b.confidence] ?? 9)
    if (byConf !== 0) return byConf
    // 同一置信度先看文件 mtime（新的在前），再看 buffer 偏移；避免旧 token 因为位置靠前而被优先试
    const at = String(a.mtime ?? '')
    const bt = String(b.mtime ?? '')
    if (at !== bt) return bt.localeCompare(at)
    const ao = a.source === 'logcat' ? -1 : Number(a.offset ?? 0)
    const bo = b.source === 'logcat' ? -1 : Number(b.offset ?? 0)
    return bo - ao
  })
}

export function collectFromDir(dir) {
  const results = []
  const seen = new Set()
  const walk = (d, depth = 0) => {
    if (depth > 6 || seen.size > MAX_FILES * 4) return
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = join(d, e.name)
      if (e.isDirectory()) {
        walk(p, depth + 1)
        continue
      }
      if (SKIP_EXT.test(e.name)) continue
      let size = 0
      try {
        size = statSync(p).size
      } catch {
        continue
      }
      if (size === 0 || size > MAX_DIR_FILE) continue
      if (results.length >= MAX_FILES) return
      try {
        results.push(extractFromBuffer(readFileSync(p), { source: p }))
      } catch {
      }
    }
  }
  walk(dir)
  return results
}

export async function collectFromDevice({ adb, serial, host, allowNoRoot = process.env.LP_ALLOW_NO_ROOT === '1' } = {}) {
  const out = []
  let meta = {}
  if (host) await connectHost(host, { adb })
  const devs = await listDevices(adb)
  if (!devs.ok) {
    return { ok: false, error: `adb 不可用：${adbErrorHint(devs.error)}`, results: out }
  }
  const wanted = serial || host || process.env.LP_ADB_DEVICE || ''
  const dev = (wanted && devs.devices.find((d) => d.serial === wanted)) ||
    devs.devices.find((d) => d.serial === devs.preferred)
  if (!dev) return { ok: false, error: '没有已连接的设备（adb devices 为空）', results: out, devices: devs.devices }
  if (dev.state !== 'device') {
    return {
      ok: false,
      error: `设备状态 ${dev.state}（需先在手机上点「允许 USB 调试」/ 重新 adb connect）`,
      results: out,
      devices: devs.devices,
    }
  }

  const serial2 = dev.serial
  const root = await hasRoot(adb, serial2)
  log(`设备：${serial2}　root：${root ? '有' : '无'}`)
  const info = await deviceInfo({ adb, serial: serial2 })

  if (!root) {
    if (!allowNoRoot) {
      return {
        ok: false,
        code: 'NO_ROOT',
        error: `adb shell 未获得 root（su -c 'id' 没有返回 uid=0），读不到 /data/data/${PKG} 里的最新 token；只用 logcat 兜底会拿到旧 token，校验通常就是 102`,
        hint: '在 Magisk / KernelSU 里给「Shell」授权（或在手机上允许 su 提示），再重试；确实只想用 logcat 兜底可设 LP_ALLOW_NO_ROOT=1',
        root: false,
        privateReadable: false,
        device: dev,
        info,
        results: out,
        meta,
      }
    }
    const lc = await dumpLogcat({ adb, serial: serial2 })
    if (lc.ok && lc.stdout.length > 0) out.push(extractFromBuffer(lc.stdout, { source: 'logcat' }))
    return { ok: true, device: dev, root, privateReadable: false, info, results: out, meta }
  }

  const shot = await deviceSnapshot({ adb, serial: serial2, timeout: 60000 })
  if (!shot.ok) {
    return {
      ok: false,
      code: 'NO_ROOT',
      error: `快照失败：${shot.error}`,
      hint: '确认 root 授权（su -c id 应返回 uid=0），并确认 App 已登录过一次',
      root: true,
      privateReadable: false,
      device: dev,
      info,
      results: out,
      meta,
    }
  }
  log(`快照 ${shot.files.length} 个文件 ${(shot.bytes / 1024 / 1024).toFixed(1)}MB ${shot.ms}ms`)

  const mk = mmkvFields(shot.files)
  meta = Object.fromEntries(
    Object.entries({
      uid: mk.uid,
      school_id: mk.school,
      student_num: mk.student,
      run_zone_id: mk.zone || undefined,
      term_id: mk.term || undefined,
      school_name: mk.schoolName || undefined,
      nick_name: mk.nick || undefined,
    }).filter(([, v]) => v !== undefined && v !== '' && v !== 0),
  )

  for (const f of shot.files) {
    if (!f.size) continue
    if (!isWebStore(f.name) && !/mmkv|shared_prefs/i.test(f.name)) continue
    out.push(extractFromBuffer(f.body, { source: f.name }))
  }

  const web = webFingerprint(shot.files)
  if (web.devs.length) {
    out.push({
      source: '<webview>',
      tokens: [],
      refreshes: [],
      uids: [],
      studentNums: [],
      schoolIds: [],
      deviceIds: web.devs.map((value, i) => ({ value, key: 'mobileDeviceId', verified: i === 0, hits: web.devs.length - i })),
    })
  }

  log(`数据块 ${out.length} 个，token ${mk.tokens.length} 个，deviceId ${web.devs.length} 个`)
  if (Object.keys(meta).length) {
    log(`MMKV 元数据：uid=${meta.uid ?? '-'} school_id=${meta.school_id ?? '-'} student_num=${meta.student_num ?? '-'} zone=${meta.run_zone_id ?? '-'} term=${meta.term_id ?? '-'}`)
  }
  return { ok: true, device: dev, root, privateReadable: true, info, results: out, meta, tokens: mk.tokens, deviceIds: web.devs }
}

export function adbErrorHint(err) {
  const e = String(err ?? '')
  if (/ENOENT/.test(e)) {
    const bin = resolveAdb()
    return bin === 'adb'
      ? '找不到 adb：tools/platform-tools 不存在且 PATH 里没有 adb。把 platform-tools 整个目录放到 tools/platform-tools，或设 LP_ADB 指向 adb.exe'
      : `找不到 adb 可执行文件：${bin}（目录被删/移动了？用 LP_ADB 指定新路径，或重跑 node scripts/adb-doctor.mjs 自检）`
  }
  if (/EPERM|EACCES/.test(e)) return `adb 被系统拒绝执行（EACCES/EPERM）：${e}`
  if (/more than one device/i.test(e)) return '同时连着多台设备，请用 --serial 指定'
  if (/no devices\/emulators found|device '.*' not found/i.test(e)) return '没有已连接设备：adb connect host:5555，或插 USB 并在手机上允许调试'
  return e
}

export async function probeDevice({ adb, serial, host } = {}) {
  const lines = []
  const say = (s) => {
    lines.push(s)
    log(s)
  }

  if (host) {
    const c = await connectHost(host, { adb })
    say(`adb connect ${c.target} → ${c.ok ? '已连接' : c.text}`)
  }

  const devs = await listDevices(adb)
  if (!devs.ok) return { ok: false, error: `adb 不可用：${adbErrorHint(devs.error)}`, lines }
  say(`adb 设备 ${devs.devices.length} 台${devs.preferred ? `，本次使用 ${devs.preferred}` : ''}`)
  for (const d of devs.devices) say(`  · ${d.serial} (${d.state})${d.model ? ` model=${d.model}` : ''}`)
  const dev = (serial && devs.devices.find((d) => d.serial === serial)) ||
    devs.devices.find((d) => d.serial === devs.preferred)
  if (!dev) return { ok: false, error: '没有已连接设备', lines }
  say(`选中 ${dev.serial}（${dev.state}）`)
  if (dev.state !== 'device') return { ok: false, error: `设备状态 ${dev.state}，需在手机上允许 USB 调试`, lines }

  const root = await hasRoot(adb, dev.serial)
  say(`root：${root ? '有' : '无'}`)

  const info = await deviceInfo({ adb, serial: dev.serial })
  say(`机型：${info.mobileModel} / Android ${info.mobileOsVersion} / android_id=${info.androidId || '-'}`)

  if (!root) {
    const lc = await dumpLogcat({ adb, serial: dev.serial, lines: 2000 })
    if (lc.ok) {
      const r = extractFromBuffer(lc.stdout, { source: 'logcat' })
      say(`logcat 候选 token ${r.tokens.length} 个`)
    }
    say('没有 root：读不到 /data/data，看不到 MMKV 与 WebView 存储；在 KernelSU/Magisk 里给「Shell」授权后重试')
    return { ok: false, error: '没有 root', root, info, device: dev.serial, lines }
  }

  const shot = await deviceSnapshot({ adb, serial: dev.serial, timeout: 60000 })
  if (!shot.ok) {
    say(`快照失败：${shot.error}`)
    return { ok: false, error: shot.error, root, info, device: dev.serial, lines }
  }
  say(`快照 ${shot.files.length} 个文件 ${(shot.bytes / 1024 / 1024).toFixed(1)}MB ${shot.ms}ms`)

  const mk = mmkvFields(shot.files)
  const web = webFingerprint(shot.files)
  if (mk.tokens.length) say(`MMKV token ${mk.tokens.length} 颗（最新 ${mk.tokens[0].slice(0, 8)}…）`)
  else say('MMKV 里没有 access_token：先在手机上登录一次 App')
  say(`设备 UUID ${web.devs.length} 个：${web.devs.join(' ') || '（WebView 存储里没有：跑 scripts/capture-fingerprint.mjs 从 App 请求里取）'}`)
  if (mk.uid) say(`uid ${mk.uid}  school ${mk.school}  学号 ${mk.student}  zone ${mk.zone}  term ${mk.term}`)
  for (const f of shot.files.filter((x) => /mmkv\//.test(x.name)).slice(0, 8)) say(`  ${f.name}  ${f.size}B`)

  const app = await currentActivity({ adb, serial: dev.serial })
  say(`前台 Activity：${app || '未检测到'}`)

  const lc = await dumpLogcat({ adb, serial: dev.serial, lines: 2000 })
  if (lc.ok) {
    const r = extractFromBuffer(lc.stdout, { source: 'logcat' })
    say(`logcat 候选 token ${r.tokens.length} 个`)
  }

  return { ok: true, root, info, device: dev.serial, lines }
}

export async function bringAppToFront({ adb, serial } = {}) {
  const s = (await pickDevice({ adb, serial })) || serial
  if (!s) return { ok: false, error: '没有已连接设备' }
  const r = await launchApp({ adb, serial: s })
  return { ok: r.ok, serial: s, info: String(r.stdout || r.stderr).slice(0, 200) }
}

export async function readDeviceMeta({ adb, serial } = {}) {
  const s = (await pickDevice({ adb, serial })) || serial || process.env.LP_ADB_DEVICE || ''
  if (!s) return null
  const r = await rootCat(`/data/data/${PKG}/files/mmkv/setting`, { adb, serial: s })
  const buf = r.ok ? Buffer.from(r.stdout || []) : Buffer.alloc(0)
  if (!buf.length) return null
  let entries = []
  try {
    entries = parseMmkv(buf).entries
  } catch {
    return null
  }
  const get = (k) => mmkvLast(entries, k)
  const str = (k) => String(get(k)?.str ?? '').trim()
  return {
    serial: s,
    uid: Number(valueAsNumber(get('user_id'))) || 0,
    token: str('access_token'),
    refresh_token: str('refresh_token'),
    school_id: Number(valueAsNumber(get('school_id'))) || 0,
    student_num: str('user_num'),
    term_id: str('term_id'),
    run_zone_id: str('run_zone_id'),
    nick_name: str('user_nickname'),
    school_name: str('school_name'),
  }
}

export async function loginFromDevice(opts = {}) {
  let userUid = Number(opts.uid) || 0
  const trace = []

  if (!userUid && !opts.candidates && !opts.dir) {
    const meta0 = await readDeviceMeta({ adb: opts.adb, serial: opts.serial }).catch(() => null)
    if (meta0?.uid) {
      userUid = meta0.uid
      trace.push(`uid：${userUid}（设备 MMKV user_id）`)
    }
  }

  if (!userUid) {
    return {
      ok: false,
      needUid: true,
      error: '缺少 uid：当前 App 里没登录过就没有 uid 可扫。请在网页上填 uid，或在手机上先用微信/QQ 登录一次。',
      trace: ['服务端按 (token, uid) 定位会话，uid 猜错一律得到 101，所以这里不猜。'],
    }
  }

  let results = []
  let freshTokens = []
  let device = null
  let info = null
  let meta = {}
  let root = null
  let privateReadable = null

  if (opts.candidates) {
    results = [opts.candidates]
  } else if (opts.dir) {
    trace.push(`扫描目录 ${opts.dir}`)
    results = collectFromDir(opts.dir)
  } else {
    const r = await collectFromDevice(opts)
    if (!r.ok) {
      return { ok: false, code: r.code ?? null, error: r.error, hint: r.hint ?? '', root: r.root ?? null, trace, devices: r.devices }
    }
    device = r.device
    info = r.info
    meta = r.meta ?? {}
    root = r.root ?? null
    privateReadable = r.privateReadable ?? null
    freshTokens = (r.tokens || []).map((value) => ({ value, source: 'files/mmkv/setting', confidence: 'key', key: 'access_token' }))
    trace.push(`设备 ${r.device.serial}（root=${r.root}，私有目录可读=${r.privateReadable ? '是' : '否'}），命中 ${r.results.length} 个可读数据块`)
    results = r.results
  }

  const cands = mergeCandidates(results)
  const ordered = orderTokens(cands.tokens)
  const mergedTokens = freshTokens.length
    ? [...freshTokens, ...ordered.filter((t) => !freshTokens.some((f) => f.value === t.value))]
    : ordered
  const candsOrdered = { ...cands, tokens: mergedTokens }
  trace.push(`候选 token ${cands.tokens.length} 个、refresh_token ${cands.refreshes.length} 个`)
  trace.push(`uid：${userUid}（手动指定）`)

  const combo = buildCombo(candsOrdered, { uid: userUid })
  if (!combo) {
    return {
      ok: false,
      error: '没有扫到任何 32 位 token 候选。可能 App 加密了本地存储，改用 Frida 通道或抓包 --save。',
      trace,
      cands,
    }
  }

  // token 指纹：只回前 8 位 + 来源文件 + 文件 mtime，方便用户核对“这次发出去的是不是最新那颗”
  const tokenInfoOf = (value, c = {}) => (value
    ? {
        prefix: `${String(value).slice(0, 8)}…${String(value).slice(-4)}`,
        source: c.source ?? '',
        mtime: c.mtime ?? '',
        confidence: c.confidence ?? '',
        key: c.key ?? null,
      }
    : null)

  const schoolId = Number(opts.school_id) || meta.school_id || cands.schoolIds.find((s) => s.value !== 0)?.value || 0
  const studentNum = opts.student_num ? String(opts.student_num) : (meta.student_num ?? cands.studentNums[0]?.value ?? '')

  const latestFirst = candsOrdered.tokens

  const fpGiven = {
    mobileModel: opts.mobileModel != null ? String(opts.mobileModel).trim() : undefined,
    mobileDeviceId: opts.mobileDeviceId != null ? String(opts.mobileDeviceId).trim() : undefined,
    mobileOsVersion: opts.mobileOsVersion != null ? String(opts.mobileOsVersion).trim() : undefined,
  }

  const remembered = readRememberedFingerprint()
  const href = await ensureHrefDeviceId({
    adb: opts.adb,
    serial: device?.serial || opts.serial,
    kick: opts.kick !== false,
  }).catch(() => null)
  if (href) trace.push(`hrefstr：mobileDeviceId=${href.value}${href.kicked ? '（启动 App 后出现）' : ''}`)
  const appDeviceId = (cands.deviceIds ?? [])
    .map((d) => String(d.value))
    .find((v) => ANY_UUID_RE.test(v) || ANDROID_ID_RE.test(v)) || ''
  const firstNonEmpty = (...vals) => {
    for (const v of vals) {
      if (v === undefined || v === null) continue
      const s = String(v).trim()
      if (s) return s
    }
    return undefined
  }

  const session = {
    token: combo.token,
    uid: combo.uid,
    school_id: schoolId,
    student_num: studentNum,
    mobileModel: firstNonEmpty(fpGiven.mobileModel, info?.mobileModel, remembered.mobileModel) ?? '',
    mobileDeviceId: firstNonEmpty(fpGiven.mobileDeviceId, href?.value, appDeviceId, remembered.mobileDeviceId) ?? '',
    mobileOsVersion: firstNonEmpty(fpGiven.mobileOsVersion, info?.mobileOsVersion, remembered.mobileOsVersion) ?? '',
    ...(firstNonEmpty(info?.buildId, remembered.buildId) ? { buildId: firstNonEmpty(info?.buildId, remembered.buildId) } : {}),
    refresh_token: cands.refreshes[0]?.value || undefined,
    ...(meta.run_zone_id ? { run_zone_id: String(meta.run_zone_id) } : {}),
    ...(meta.term_id ? { term_id: String(meta.term_id) } : {}),
    ...(meta.school_name ? { school_name: meta.school_name } : {}),
    ...(meta.nick_name ? { nick_name: meta.nick_name } : {}),
  }

  const ti = tokenInfoOf(combo.token, combo)
  trace.push(`取用：token=${String(combo.token).slice(0, 8)}…（${combo.confidence}${combo.key ? '/' + combo.key : ''}｜${combo.source ?? '-'}${combo.mtime ? ` @ ${combo.mtime}` : ''}）`)
  trace.push(
    `设备指纹：${session.mobileModel || '（缺 mobileModel）'} / ${session.mobileDeviceId ? session.mobileDeviceId : "''（空串，老版本 App 的形态；4.3.3 起应为设备 UUID）"} / ${session.mobileOsVersion || '（缺 mobileOsVersion）'}`,
  )
  if (session.refresh_token) trace.push(`refresh_token=${String(session.refresh_token).slice(0, 8)}…`)

  if (!opts.verify) {
    trace.push('未校验（默认只读设备，不发请求）')
    return { ok: true, session, verified: false, trace, cands, combo, device, root, privateReadable, tokenInfo: ti }
  }

  const altFps = [
    ...(Array.isArray(opts.fingerprints) ? opts.fingerprints : opts.fingerprints ? [opts.fingerprints] : []),
    { mobileDeviceId: '' },
    ...(cands.deviceIds ?? []).slice(0, 3).map((d) => ({ mobileDeviceId: d.value })),
  ]

  const idCandidates = deviceIdCandidates({
    session,
    cands: { ...cands, href },
    info,
    extra: [fpGiven.mobileDeviceId, remembered.mobileDeviceId, ...(opts.fingerprints ? [].concat(opts.fingerprints) : [])],
  }).map((c) => c.value)

  const attempt = async (sess) => {
    const v = await verifySession(sess, {
      fingerprints: altFps,
      deviceIds: idCandidates,
      keyedOracle: opts.keyed !== false,
      allowEmptyDeviceId: opts.allowEmptyDevice === true,
    })
    const fp = v.session
      ? `${v.session.mobileModel}/${v.session.mobileDeviceId || '-'}/a${v.session.mobileOsVersion}`
      : ''
    trace.push(`校验：${v.status} ${v.info || 'ok'}${v.retried ? `（换指纹 ${fp} 后通过）` : ''}`)
    if (v.ok && v.keyVerified === false) {
      trace.push('key= 通道没通过：mobileDeviceId 留空只在明文接口可用，跑区/提交会回 0 系统错误。用 import-har 导入抓包，或 root 后重跑本命令取真值')
    }
    return v
  }

  let v = await attempt(session)
  if (v.ok) {
    const picked = { ...session, ...(v.session ? pickFingerprint(v.session) : {}) }
    rememberFingerprint(picked)
    const full = await hydrate(picked, meta)
    return {
      ok: true,
      session: full,
      verified: true,
      keyVerified: v.keyVerified !== false,
      trace: [...trace, ...(v.retried ? [`指纹已确定：${JSON.stringify(pickFingerprint(v.session))}`] : [])],
      cands,
      combo,
      device,
      root,
      privateReadable,
      tokenInfo: ti,
    }
  }

  if (v.needFingerprint) {
    if (idCandidates.length > 1) {
      trace.push(`已轮试 ${idCandidates.length} 个 mobileDeviceId 候选（含扫到的 UUID 与本机记住的值）都没通过，需要在登录页填 App 真实发出去的那个设备 UUID`)
    }
    return { ok: false, verified: false, status: v.status, needFingerprint: true, missing: v.missing, info: v.info, session: { ...session, mobileDeviceId: v.session?.mobileDeviceId ?? session.mobileDeviceId }, trace, cands, combo, device, root, privateReadable, tokenInfo: ti }
  }

  if ((v.status === 102 || v.status === 101) && v.tokenDead && !opts.refresh) {
    trace.push('当前 token 已失效（102），未自动续期：RefreshToken 已改为显式操作，避免和手机 App 抢 refresh_token')
  }

  let refreshedToken = ''
  if ((v.status === 102 || v.status === 101) && opts.refresh === true && cands.refreshes?.length) {
    const combos = []
    for (const rf of cands.refreshes) {
      const at = cands.tokens.find((t) => t.refresh_of === rf.value || String(t.value).toUpperCase() === String(session.token).toUpperCase())
      combos.push({ refresh: rf.value, access: (at || cands.tokens[0]).value })
    }
    combos.push({ refresh: session.refresh_token, access: session.token })
    const seenRf = new Set()
    trace.push(`refresh 续期：${combos.length} 组候选`)
    for (const c of combos) {
      if (!c.refresh || seenRf.has(c.refresh)) continue
      seenRf.add(c.refresh)
      const rf = await refreshSession({ ...session, token: c.access, refresh_token: c.refresh })
      if (!rf.ok) {
        trace.push(`  续期 ${String(c.refresh).slice(0, 8)}… × ${String(c.access).slice(0, 8)}… → ${rf.status} ${String(rf.info || '').slice(0, 20)}`)
        continue
      }
      refreshedToken = rf.token
      const s2 = { ...session, token: rf.token, refresh_token: rf.refresh_token }
      const v2 = await verifySession(s2, { fingerprints: altFps, deviceIds: idCandidates })
      trace.push(`  续期成功 ${String(c.refresh).slice(0, 8)}… → token=${String(rf.token).slice(0, 8)}… 校验 ${v2.status}`)
      if (v2.ok) {
        const full = await hydrate(s2, meta)
        return { ok: true, session: full, verified: true, trace, cands, combo: { ...combo, token: rf.token }, device, root, privateReadable, refreshed: true, tokenInfo: tokenInfoOf(rf.token, { source: 'Login/RefreshToken', confidence: 'refresh' }) }
      }
    }
  }

  if (v.status === 102 || v.status === 101) {
    const tried = new Set(
      [session.token, refreshedToken].filter(Boolean).map((t) => String(t).toUpperCase()),
    )
    const queue = []
    for (const t of cands.tokens ?? []) {
      const k = String(t.value).toUpperCase()
      if (tried.has(k)) continue
      tried.add(k)
      queue.push(t)
    }
    trace.push(`按序轮试剩余 ${queue.length} 颗候选（含裸串）`)
    for (const t of queue) {
      const s2 = { ...session, token: t.value, mobileDeviceId: v.session?.mobileDeviceId ?? session.mobileDeviceId }
      const v2 = await verifySession(s2, { retryFingerprint: false })
      const mark = v2.ok ? '✓' : '✗'
      trace.push(`  ${mark} ${t.value.slice(0, 8)}…（${t.confidence}${t.key ? '/' + t.key : ''}｜${t.source}${t.mtime ? ` @ ${t.mtime}` : ''}）：${v2.status} ${String(v2.info ?? '').slice(0, 18)}`)
      if (v2.ok) {
        const full = await hydrate(s2, meta)
        return {
          ok: true,
          session: full,
          verified: true,
          trace,
          cands,
          combo: { ...combo, token: t.value, key: t.key ?? null, confidence: t.confidence, source: t.source, mtime: t.mtime },
          device,
          root,
          privateReadable,
          tokenInfo: tokenInfoOf(t.value, t),
        }
      }
    }
    trace.push('全部候选都不可用 —— 手机上那颗有效 token 还没落盘，或已被彻底替换，需要在手机上重新登录一次')
  }
  return { ok: false, verified: true, status: v.status, info: v.info, session, trace, cands, combo, device, root, privateReadable, tokenInfo: ti, tokenDead: !!v.tokenDead }
}

/**
 * 只读扫描：把设备上的 token 候选逐个拿去 User/myZone 试一次，返回每颗的 status / 来源 / mtime。
 * 不写 session.json、不写 device.json、不调用 RefreshToken —— 用于“只重读、不改动”的排查按钮。
 */
export async function scanDeviceTokens({ adb, serial, uid = 0, fingerprint = {}, maxTokens = 12 } = {}) {
  const trace = []
  const r = await collectFromDevice({ adb, serial })
  if (!r.ok) {
    return { ok: false, code: r.code ?? null, error: r.error, hint: r.hint ?? '', root: r.root ?? null, trace, candidates: [] }
  }
  const { LepaoClient } = await import('../../server/lib/lp-client.mjs')
  const cands = mergeCandidates(r.results)
  const fresh = (r.tokens || []).map((value) => ({ value, source: 'files/mmkv/setting', confidence: 'key', key: 'access_token' }))
  const seenTok = new Set()
  const ordered = []
  for (const t of [...fresh, ...orderTokens(cands.tokens)]) {
    const k = String(t?.value ?? '').toUpperCase()
    if (!k || seenTok.has(k)) continue
    seenTok.add(k)
    ordered.push(t)
    if (ordered.length >= Math.max(1, Number(maxTokens) || 12)) break
  }
  const remembered = readRememberedFingerprint()
  const info = r.info ?? {}
  const useUid = Number(uid) || Number(r.meta?.uid) || Number(cands.uids.find((u) => Number(u.value) > 0)?.value) || 0
  const webDev = String((r.deviceIds || [])[0] ?? (cands.deviceIds || [])[0]?.value ?? '').trim()
  const pick = (...vs) => {
    for (const v of vs) if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim()
    return ''
  }
  const fp = {
    mobileModel: pick(info.mobileModel, fingerprint.mobileModel, remembered.mobileModel),
    mobileOsVersion: pick(info.mobileOsVersion, fingerprint.mobileOsVersion, remembered.mobileOsVersion),
    mobileDeviceId: pick(webDev, fingerprint.mobileDeviceId, remembered.mobileDeviceId),
    buildId: pick(info.buildId, remembered.buildId),
  }
  trace.push(`设备 ${r.device?.serial ?? serial ?? '-'}（root=${r.root}）候选 ${cands.tokens.length} 个，取前 ${ordered.length} 个试读`)
  if (!useUid) {
    return { ok: false, code: 'NEED_UID', error: '缺少 uid：无法判断 token 属于谁', hint: '在设备上先登录一次 App，或在请求里带 uid', root: r.root ?? null, trace, candidates: [] }
  }
  const rows = []
  for (const t of ordered) {
    const client = new LepaoClient({
      token: t.value,
      uid: useUid,
      school_id: Number(r.meta?.school_id) || 0,
      student_num: String(r.meta?.student_num ?? ''),
      ...fp,
    })
    let status = -1
    let text = ''
    let decUid = 0
    try {
      const res = await client.myZone()
      status = Number(res.status) || 0
      text = res.info ?? ''
      decUid = Number(res.dec?.uid) || 0
    } catch (e) {
      text = e.message || String(e)
    }
    rows.push({
      token: t.value,
      prefix: `${t.value.slice(0, 8)}…${t.value.slice(-4)}`,
      source: t.source ?? '',
      mtime: t.mtime ?? '',
      confidence: t.confidence ?? '',
      key: t.key ?? null,
      status,
      info: text,
      uid: decUid,
      alive: status === 1,
      school_id: Number(r.meta?.school_id) || 0,
      student_num: String(r.meta?.student_num ?? ''),
      mobileModel: fp.mobileModel,
      mobileOsVersion: fp.mobileOsVersion,
      mobileDeviceId: fp.mobileDeviceId,
    })
    trace.push(`  ${status === 1 ? '✓' : '·'} ${t.value.slice(0, 8)}…（${t.confidence}｜${t.source}${t.mtime ? ` @ ${t.mtime}` : ''}）：${status} ${String(text).slice(0, 24)}`)
  }
  rows.sort((a, b) => Number(b.alive) - Number(a.alive) || b.status - a.status || String(b.mtime).localeCompare(String(a.mtime)))
  const alive = rows.find((x) => x.alive) ?? null
  const all102 = rows.length > 0 && rows.every((x) => x.status === 102)
  const hint = alive
    ? '找到可用 token，可直接用它登录（本次扫描没有改动任何会话）'
    : all102
      ? '设备当前用户空间里没有活 token：确认登录是不是发生在应用双开/手机分身（脚本只读主空间 /data/data），或账号被其它设备顶号；也可能是 App 还没把新 token 落盘'
      : '候选都不可用（101/0）：token 与 uid 或设备指纹不匹配，或扫到的只是 md5 之类的噪声'
  return {
    ok: true,
    serial: r.device?.serial ?? serial ?? null,
    root: r.root ?? null,
    privateReadable: r.privateReadable ?? null,
    uid: useUid,
    school_id: Number(r.meta?.school_id) || 0,
    student_num: String(r.meta?.student_num ?? ''),
    mobileModel: fp.mobileModel,
    mobileOsVersion: fp.mobileOsVersion,
    mobileDeviceId: fp.mobileDeviceId,
    total: cands.tokens.length,
    candidates: rows,
    recommended: alive ? { token: alive.token, prefix: alive.prefix, source: alive.source, mtime: alive.mtime } : null,
    hint,
    trace,
  }
}
