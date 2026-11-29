import { PKG, runAdb } from './adb.mjs'
import { parseMmkv, mmkvLast, valueAsNumber } from './mmkv.mjs'

export const SNAPSHOT_DIRS = [
  'files/mmkv',
  'files',
  'databases',
  'no_backup',
  'shared_prefs',
  `app_webview_${PKG}`,
  'app_webview',
  `cache/webview_${PKG}`,
  'cache/webview',
]

const field = (h, off, len) => h.toString('latin1', off, off + len).replace(/\0[\s\S]*$/, '').trim()

export function parseTar(buf) {
  const out = []
  let off = 0
  let next = ''
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512)
    let zero = true
    for (const b of h) if (b !== 0) { zero = false; break }
    if (zero) { off += 512; continue }
    const size = parseInt(field(h, 124, 12) || '0', 8) || 0
    const type = String.fromCharCode(h[156] || 0x30)
    const body = buf.subarray(off + 512, Math.min(buf.length, off + 512 + size))
    const prefix = field(h, 345, 155)
    const name = next || (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100))
    next = ''
    if (type === 'L') next = body.toString('utf8').replace(/\0[\s\S]*$/, '')
    else if ((type === '0' || type === '\0') && body.length) {
      out.push({ name: name.replace(/^\.?\//, ''), size, body: Buffer.from(body) })
    }
    off += 512 + Math.ceil(size / 512) * 512
  }
  return out
}

export async function deviceSnapshot({ adb, serial, timeout = 120000, dirs = SNAPSHOT_DIRS } = {}) {
  const t0 = Date.now()
  if (!serial) return { ok: false, error: '没有设备 serial', files: [], ms: Date.now() - t0 }
  const cmd = `cd /data/data/${PKG} && D=""; for d in ${dirs.join(' ')}; do [ -e "$d" ] && D="$D $d"; done; tar -cf - $D 2>/dev/null`
  const r = await runAdb(['-s', String(serial), 'exec-out', `su -c '${cmd.replace(/'/g, "'\\''")}'`], {
    adb,
    timeout,
  })
  const buf = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout ?? ''), 'latin1')
  const err = String(r.stderr || r.error || '').trim().slice(0, 160)
  if (!r.ok || buf.length < 1024) {
    return { ok: false, error: err || '空快照（root 被拒？）', files: [], bytes: buf.length, ms: Date.now() - t0 }
  }
  const files = parseTar(buf)
  if (!files.length) return { ok: false, error: '快照里没有文件', files: [], bytes: buf.length, ms: Date.now() - t0 }
  return { ok: true, files, bytes: buf.length, ms: Date.now() - t0 }
}

const trim = (v) => String(v ?? '').trim()

export function mmkvFields(files) {
  const out = {
    tokens: [], refresh: [], uid: 0, school: 0, student: '',
    zone: '', term: '', nick: '', schoolName: '', model: '',
  }
  const seen = new Set()
  for (const f of files) {
    if (!/mmkv\//i.test(f.name) || /\.crc$/i.test(f.name)) continue
    let parsed
    try { parsed = parseMmkv(f.body) } catch { continue }
    for (const e of parsed.entries) {
      if (e.key !== 'access_token') continue
      const v = trim(e.str)
      if (/^[0-9A-Fa-f]{32}$/.test(v) && !seen.has(v)) {
        seen.add(v)
        out.tokens.push(v)
      }
    }
    const get = (k) => mmkvLast(parsed.entries, k)
    if (!out.refresh.length) {
      out.refresh = parsed.entries.filter((e) => e.key === 'refresh_token').map((e) => trim(e.str))
    }
    out.uid = out.uid || Number(valueAsNumber(get('user_id'))) || 0
    out.school = out.school || Number(valueAsNumber(get('school_id'))) || 0
    out.student = out.student || trim(get('user_num')?.str || get('role_num')?.str)
    out.zone = out.zone || trim(get('run_zone_id')?.str)
    out.term = out.term || trim(get('term_id')?.str)
    out.nick = out.nick || trim(get('user_nickname')?.str || get('user_name')?.str)
    out.schoolName = out.schoolName || trim(get('school_name')?.str)
    out.model = out.model || trim(get('getSystemModel')?.str)
  }
  out.tokens.reverse()
  out.refresh.reverse()
  return out
}

const UUID_TEXT = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

const DEVICE_ID_PATTERNS = [
  /mobileDeviceId=([0-9a-zA-Z-]{8,64})/g,
  /mobileDeviceId%3D([0-9a-zA-Z-]{8,64})/gi,
  /mobileDeviceId["']?\s*[:=]\s*["']([0-9a-zA-Z-]{8,64})/gi,
  new RegExp(`mobileDeviceId[^\\w-]{1,12}(${UUID_TEXT})`, 'g'),
  /mobile_device_id["']?\s*[:=]\s*["']?([0-9a-zA-Z-]{8,64})/gi,
]

const MODEL_PATTERNS = [
  /mobileModel=([^&"'\s]{2,40})/g,
  /mobileModel["']?\s*[:=]\s*["']([^"'\s]{2,40})/gi,
]

const OS_PATTERNS = [
  /mobileOsVersion=([^&"'\s]{1,12})/g,
  /mobileOsVersion["']?\s*[:=]\s*["']?([^"'\s]{1,12})/gi,
]

export function webFingerprint(files) {
  const devs = new Map()
  const models = new Map()
  const vers = new Map()
  const tokens = new Map()
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1)
  for (const f of files) {
    if (f.size > 16 * 1024 * 1024) continue
    const web = /leveldb|Cache_Data|Session Storage|Local Storage/i.test(f.name)
    const broad = !web && f.size < 4 * 1024 * 1024
    if (!web && !broad) continue
    const t = f.body.toString('latin1')
    for (const re of DEVICE_ID_PATTERNS) {
      for (const m of t.matchAll(re)) {
        if (m[1] && m[1] !== '00000000-0000-0000-0000-000000000000') bump(devs, m[1])
      }
    }
    if (!web) continue
    for (const re of MODEL_PATTERNS) for (const m of t.matchAll(re)) bump(models, m[1])
    for (const re of OS_PATTERNS) for (const m of t.matchAll(re)) bump(vers, m[1])
    for (const m of t.matchAll(/[?&]token=([0-9A-Fa-f]{32})(?![0-9A-Za-z])/g)) bump(tokens, m[1])
  }
  const rank = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0])
  return { devs: rank(devs), models: rank(models), vers: rank(vers), tokens: rank(tokens) }
}

export function isWebStore(name) {
  return /leveldb|Cache_Data|Session Storage|Local Storage/i.test(name)
}

export function scanSnapshot(files) {
  const tokens = new Map()
  const uuids = new Map()
  const add = (m, value, file) => {
    if (!m.has(value)) m.set(value, { value, count: 0, files: new Set() })
    const g = m.get(value)
    g.count++
    g.files.add(file)
  }
  for (const f of files) {
    if (!f.size || f.size > 16 * 1024 * 1024) continue
    const t = f.body.toString('latin1')
    for (const m of t.matchAll(/(?<![0-9A-Za-z])[0-9A-Fa-f]{32}(?![0-9A-Za-z])/g)) add(tokens, m[0], f.name)
    for (const m of t.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)) {
      const v = m[0].toLowerCase()
      if (v === '00000000-0000-0000-0000-000000000000') continue
      add(uuids, v, f.name)
    }
  }
  const out = (m) => [...m.values()]
    .map((g) => ({ value: g.value, upper: !/[a-f]/.test(g.value), count: g.count, files: [...g.files] }))
    .sort((a, b) => Number(b.upper) - Number(a.upper) || b.count - a.count)
  return { tokens: out(tokens), uuids: out(uuids), files: files.length }
}