import { execFileSync } from 'node:child_process'
import { runAdb, shellRoot, resolveAdb, PKG, launchApp } from './adb.mjs'

const PAGE = 4096
const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const UUID_RE = new RegExp(`^${UUID}$`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const trim = (v) => String(v ?? '').trim()

let frozen = null
let guardArmed = false

function resumeSync (adb, serial, pid) {
  try {
    execFileSync(resolveAdb(adb), ['-s', String(serial), 'shell', `su -c 'kill -CONT ${pid}'`], { timeout: 8000, windowsHide: true })
  } catch {   }
}

function armGuard () {
  if (guardArmed) return
  guardArmed = true
  const bail = () => {
    if (frozen) resumeSync(frozen.adb, frozen.serial, frozen.pid)
    frozen = null
  }
  process.on('exit', bail)
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try { process.on(sig, () => { bail(); process.exit(130) }) } catch {   }
  }
}

async function freeze ({ adb, serial, pid }) {
  armGuard()
  await shellRoot(`kill -STOP ${pid}`, { adb, serial, timeout: 8000 })
  frozen = { adb, serial, pid }
}

async function thaw ({ adb, serial, pid }) {
  frozen = null
  await shellRoot(`kill -CONT ${pid} 2>/dev/null; true`, { adb, serial, timeout: 8000 })
}

export async function appPids ({ adb, serial, pkg = PKG } = {}) {
  const r = await shellRoot(`ps -A -o PID,NAME | grep -w ${pkg}`, { adb, serial, timeout: 12000 })
  const pids = []
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\S+)\s*$/.exec(line)
    if (m && m[2] === pkg) pids.push(Number(m[1]))
  }
  return pids
}

export async function readMaps ({ adb, serial, pid }) {
  const r = await shellRoot(`cat /proc/${pid}/maps`, { adb, serial, timeout: 15000 })
  const out = []
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    const m = /^([0-9a-f]+)-([0-9a-f]+)\s+(\S+)\s+\S+\s+\S+\s+\S*\s*(.*)$/.exec(line.trim())
    if (!m) continue
    const start = parseInt(m[1], 16)
    const end = parseInt(m[2], 16)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    out.push({ start, end, size: end - start, perms: m[3], name: (m[4] || '').trim() })
  }
  return out
}

function heapRegions (maps) {
  const score = (r) => {
    if (!r.perms.startsWith('rw')) return -1
    if (/dalvik-main space/.test(r.name)) return 0
    if (/dalvik-non moving space/.test(r.name)) return 1
    if (/dalvik-large object space/.test(r.name)) return 2
    return -1
  }
  return maps
    .map((r) => ({ ...r, rank: score(r) }))
    .filter((r) => r.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.start - b.start)
}

function parseFingerprint (text) {
  const pick = (patterns) => {
    for (const re of patterns) {
      const m = re.exec(text)
      if (m && UUID_RE.test(m[1])) return m[1].toLowerCase()
    }
    return ''
  }
  const mobileDeviceId = pick([
    new RegExp(`mobileDeviceId[^A-Za-z0-9]{0,3}(${UUID})`),
    new RegExp(`mobileDeviceId=(${UUID})`),
    new RegExp(`"mobileDeviceId"\\s*:\\s*"(${UUID})"`),
  ])
  if (!mobileDeviceId) return null
  const model = (/mobileModel[^A-Za-z0-9]{0,3}([A-Za-z0-9 ._+-]{2,40}?)mobileOsVersion/.exec(text)
    || /mobileModel=([^&\s]{2,40})/.exec(text)
    || /"mobileModel"\s*:\s*"([^"]{2,40})"/.exec(text)
    || [])[1] || ''
  const os = (/mobileOsVersion[^0-9]{0,3}([0-9][0-9.]*)/.exec(text)
    || /mobileOsVersion=([0-9.]{1,6})/.exec(text)
    || /"mobileOsVersion"\s*:\s*"([^"]{1,6})"/.exec(text)
    || [])[1] || ''
  return { mobileDeviceId, mobileModel: trim(model), mobileOsVersion: trim(os) }
}

async function readChunk ({ adb, serial, pid, start, size }) {
  const skip = Math.floor(start / PAGE)
  const count = Math.ceil(size / PAGE)
  const r = await runAdb(
    ['-s', String(serial), 'exec-out', `su -c 'dd if=/proc/${pid}/mem bs=${PAGE} skip=${skip} count=${count} 2>/dev/null'`],
    { adb, timeout: 60000 },
  )
  return Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout || ''), 'latin1')
}

function scanBuffer (buf) {
  const text = buf.toString('latin1')
  let from = 0
  while (true) {
    const i = text.indexOf('mobileDeviceId', from)
    if (i < 0) break
    const fp = parseFingerprint(text.slice(i, i + 400))
    if (fp && fp.mobileDeviceId) return fp
    from = i + 1
  }
  return null
}

async function screenSize ({ adb, serial }) {
  const r = await runAdb(['-s', String(serial), 'shell', 'wm', 'size'], { adb, encoding: 'utf8', timeout: 10000 })
  const m = /(\d+)x(\d+)/.exec(String(r.stdout || ''))
  return m ? { w: Number(m[1]), h: Number(m[2]) } : { w: 1080, h: 1920 }
}

async function trigger ({ adb, serial, pkg, poke }) {
  if (poke) {
    const { w, h } = await screenSize({ adb, serial })
    await runAdb(['-s', String(serial), 'shell', 'input', 'tap', String(Math.round(w * 0.93)), String(Math.round(h * 0.96))], { adb, encoding: 'utf8', timeout: 10000 })
    await sleep(900)
    await runAdb(['-s', String(serial), 'shell', 'input', 'tap', String(Math.round(w * 0.13)), String(Math.round(h * 0.42))], { adb, encoding: 'utf8', timeout: 10000 })
    return
  }
  await shellRoot(`am start -n ${pkg}/.activities.main.MainActivity >/dev/null 2>&1; true`, { adb, serial, timeout: 15000 })
}

export async function captureFingerprintFromMemory ({ adb, serial, pkg = PKG, rounds = 5, chunkMb = 28, waitMs = 700, log = () => {} } = {}) {
  let pids = await appPids({ adb, serial, pkg })
  if (!pids.length) {
    log('App 没在跑：先拉起')
    await launchApp({ adb, serial })
    await sleep(7000)
    pids = await appPids({ adb, serial, pkg })
  }
  const pid = pids[0]
  if (!pid) return null

  for (let round = 1; round <= rounds; round++) {
    const poke = round > 2
    await thaw({ adb, serial, pid })
    try {
      await trigger({ adb, serial, pkg, poke })
      await sleep(waitMs + round * 120)
      await freeze({ adb, serial, pid })
      const maps = await readMaps({ adb, serial, pid })
      const regions = heapRegions(maps).slice(0, 3)
      for (const r of regions) {
        const size = Math.min(r.size, chunkMb * 1048576)
        const buf = await readChunk({ adb, serial, pid, start: r.start, size })
        if (!buf.length) continue
        const fp = scanBuffer(buf)
        if (fp) {
          log(`第 ${round} 轮命中：${r.name} 前 ${(buf.length / 1048576).toFixed(0)}MB`)
          return fp
        }
      }
      log(`第 ${round} 轮没命中（扫了 ${regions.length} 个堆区）`)
    } finally {
      await thaw({ adb, serial, pid })
    }
    await sleep(500)
  }
  return null
}