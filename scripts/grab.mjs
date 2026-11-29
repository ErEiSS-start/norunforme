#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { listDevices, connectHost, hasRoot, deviceInfo, launchApp } from './lib/adb.mjs'
import { deviceSnapshot, mmkvFields, webFingerprint, scanSnapshot } from './lib/snapshot.mjs'
import { captureFingerprintFromMemory } from './lib/mem-scan.mjs'
import { rememberFingerprint, readRememberedFingerprint, tryKeyedFingerprint } from './lib/auth.mjs'
import { dataRoot } from '../server/lib/paths.mjs'
import { LepaoClient } from '../server/lib/lp-client.mjs'

const argv = process.argv.slice(2)
const has = (f) => argv.includes('--' + f)
const opt = (n, d = '') => {
  const i = argv.indexOf('--' + n)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d
}

const DRY = has('dry')
const JSONOUT = has('json')
const NO_KICK = has('no-kick')
const NO_MEM = has('no-mem')
const SERIAL_ARG = opt('serial', '')
const HOST = opt('host', '')
const ID_ARG = opt('device-id', '')
const KICK_WAIT = Number(opt('wait', '4500')) || 4500

const NO_ID_HINT = 'WebView 存储里没有 mobileDeviceId，App 数据里也没扫到可用候选：App 得先登录并让页面发过请求（会自动拉起 App 重试），或手动指定 --device-id'

const trace = []
let quietMode = false
const say = (s) => {
  trace.push(s)
  if (!JSONOUT && !quietMode) console.log(s)
}

const trim = (v) => String(v ?? '').trim()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const absent = (v) => v === undefined || v === null || trim(v) === ''

async function probe (session) {
  const c = new LepaoClient(session)
  try {
    const z = await c.myZone()
    return { status: Number(z.status), info: trim(z.info), nick: trim(z.dec?.user_info?.nick_name), zone: trim(z.dec?.school_name) }
  } catch (e) {
    return { status: -1, info: e.message, nick: '', zone: '' }
  }
}

async function readFacts (serial) {
  const shot = await deviceSnapshot({ serial })
  if (!shot.ok) throw new Error(`快照失败：${shot.error}`)
  return {
    shot,
    mk: mmkvFields(shot.files),
    web: webFingerprint(shot.files),
    info: await deviceInfo({ serial }).catch(() => ({})),
    ms: shot.ms,
    bytes: shot.bytes,
  }
}

function candidatesFrom (facts, remembered) {
  const out = []
  const seen = new Set()
  const add = (value, why) => {
    const v = trim(value)
    if (!v || seen.has(v.toLowerCase())) return
    seen.add(v.toLowerCase())
    out.push({ value: v, why })
  }
  for (const v of facts.web.devs) add(v, 'WebView 存储')
  add(ID_ARG, '命令行给定')
  add(remembered.mobileDeviceId, '本机记住的值 data/device.json')
  if (!facts.web.devs.length) {
    for (const u of scanSnapshot(facts.shot.files).uuids) add(u.value, `App 数据里扫到的 UUID（${u.count} 处）`)
  }
  return out
}

async function probeAll ({ cands, tokens, mk, base }) {
  let winner = null
  let weak = null
  for (const token of tokens) {
    const idx = mk.tokens.indexOf(token)
    const refresh = idx >= 0 ? (mk.refresh[idx] || '') : ''
    for (const cand of cands) {
      const s = { ...base, token, mobileDeviceId: cand.value, ...(refresh ? { refresh_token: refresh } : {}) }
      const r = await probe(s)
      if (r.status !== 1) {
        say(`  · ${token.slice(0, 8)}… × ${cand.value.padEnd(38).slice(0, 38)} ${r.status} ${r.info.slice(0, 20)}`)
        continue
      }
      const k = await tryKeyedFingerprint({ ...s, lpd3: undefined, lp54: undefined }, cand.value).catch(() => null)
      const keyedOk = Boolean(k && k.ok)
      say(`  ${keyedOk ? '✓' : '~'} ${token.slice(0, 8)}… × ${cand.value.padEnd(38).slice(0, 38)} 明文 1${keyedOk ? ' keyed 1' : ` keyed ${k ? k.status : '-'}`}（${cand.why}）`)
      const hit = { ...s, nick: r.nick, zone: r.zone, keyedOk, why: cand.why }
      if (keyedOk) return { winner: hit, weak }
      if (!weak) weak = hit
    }
  }
  return { winner, weak }
}

async function run (opts = {}) {
  const serialWanted = opts.serial || SERIAL_ARG
  const dry = opts.dry === undefined ? DRY : !!opts.dry
  quietMode = opts.quiet === true
  trace.length = 0

  if (HOST) await connectHost(HOST)
  const devs = await listDevices()
  if (!devs.ok) throw new Error(`adb 不可用：${devs.error}`)
  const serial = serialWanted || HOST || process.env.LP_ADB_DEVICE || devs.preferred || devs.devices[0]?.serial
  if (!serial) throw new Error('没有在线设备（USB 打开调试，或 adb connect ip:5555）')
  say(`设备 ${serial}`)

  const root = await hasRoot(undefined, serial)
  say(`root ${root ? '有' : '无'}`)
  if (!root) throw new Error('快照与内存读取都需要 root（KSU/Magisk 均可）；无 root 请改用 HAR 导入')

  const t0 = Date.now()
  let facts = await readFacts(serial)
  say(`快照 ${facts.shot.files.length} 个文件 ${(facts.bytes / 1024 / 1024).toFixed(1)}MB ${facts.ms}ms`)

  const remembered = readRememberedFingerprint()

  if (!facts.web.devs.length && !NO_KICK && absent(ID_ARG) && absent(remembered.mobileDeviceId)) {
    say('WebView 存储里还没有设备 UUID：拉起 App 等页面发一次请求后重扫')
    await launchApp({ serial }).catch(() => null)
    await sleep(KICK_WAIT)
    const again = await readFacts(serial).catch(() => null)
    if (again) {
      facts = again
      say(`重扫 ${facts.shot.files.length} 个文件 ${facts.ms}ms，UUID 候选 ${facts.web.devs.length}`)
    }
  }

  const mk = facts.mk
  const web = facts.web
  const info = facts.info || {}
  let model = web.models[0] || trim(info.mobileModel) || mk.model
  let osVer = web.vers[0] || trim(info.mobileOsVersion)
  const tokens = [...new Set([...mk.tokens, ...web.tokens])]

  say(`token 候选 ${tokens.length}：${tokens.map((t) => t.slice(0, 8)).join(' ')}`)
  const cands = candidatesFrom(facts, remembered)
  say(`mobileDeviceId 候选 ${cands.length}：${cands.map((c) => `${c.value}（${c.why}）`).join('  ') || '（无）'}`)
  say(`指纹 ${model || '(缺 model)'} / ${osVer || '(缺 os)'}`)
  if (mk.uid) say(`uid ${mk.uid}  school ${mk.school}  学号 ${mk.student}  zone ${mk.zone}  term ${mk.term}`)

  if (!tokens.length) throw new Error('MMKV 里没有 access_token：先在手机上登录一次 App')

  const baseOf = (m, o) => ({
    uid: mk.uid,
    school_id: mk.school,
    student_num: mk.student,
    run_zone_id: mk.zone,
    term_id: mk.term,
    nick_name: mk.nick,
    school_name: mk.schoolName,
    mobileModel: m,
    mobileOsVersion: o,
  })

  let { winner, weak } = await probeAll({ cands, tokens, mk, base: baseOf(model, osVer) })

  if (!winner && !NO_MEM) {
    say('候选都不通：从 App 进程内存里读签名原文（会临时暂停 App 一两秒）')
    const fp = await captureFingerprintFromMemory({ serial, log: say }).catch(() => null)
    if (fp) {
      model = fp.mobileModel || model
      osVer = fp.mobileOsVersion || osVer
      say(`内存里读到：${model} / ${fp.mobileDeviceId} / ${osVer}`)
      const more = [{ value: fp.mobileDeviceId, why: 'App 进程内存（签名原文）' }, ...cands]
      const second = await probeAll({ cands: more, tokens, mk, base: baseOf(model, osVer) })
      winner = second.winner
      weak = weak || second.weak
    } else {
      say('内存里也没读到：App 可能没在发请求，或进程被加固保护')
    }
  }

  if (!winner && weak) {
    winner = weak
    say('明文通道通过、key= 通道没过：跑区/提交可能回 0 系统错误，先按这颗值写盘并在登录页核对')
  }
  if (!winner) throw new Error(NO_ID_HINT)

  const session = {
    mobileModel: winner.mobileModel,
    mobileDeviceId: winner.mobileDeviceId,
    mobileOsVersion: winner.mobileOsVersion,
    token: winner.token,
    uid: winner.uid,
    school_id: winner.school_id,
    student_num: winner.student_num,
    ...(winner.refresh_token ? { refresh_token: winner.refresh_token } : {}),
    run_zone_id: winner.run_zone_id || '1',
    term_id: winner.term_id || '1',
    ...(winner.school_name ? { school_name: winner.school_name } : {}),
    ...(winner.nick_name ? { nick_name: winner.nick_name } : {}),
    saved_at: new Date().toISOString(),
    source: `grab:${serial}`,
  }

  rememberFingerprint(session)
  say(`写入设备指纹 data/device.json：${session.mobileModel} / ${session.mobileDeviceId} / ${session.mobileOsVersion}`)

  if (!dry) {
    const FILE = path.join(dataRoot(), 'data', 'session.json')
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(session, null, 2))
    say(`已写入 ${FILE}`)
  } else {
    say('（--dry 不写盘）')
  }
  say(`会话 ${winner.nick || ''} ${winner.zone || ''}  总耗时 ${Date.now() - t0}ms`)

  const out = { ok: true, session, trace, ms: Date.now() - t0, device: serial, root, keyed: winner.keyedOk !== false }
  if (JSONOUT) console.log(JSON.stringify(out, null, 2))
  return out
}

export async function grabAll (opts = {}) {
  try {
    return await run(opts)
  } catch (e) {
    const out = { ok: false, error: e.message, trace: [...trace] }
    if (JSONOUT) console.log(JSON.stringify(out, null, 2))
    else if (!opts.quiet) console.error('失败：' + e.message)
    return out
  }
}

const invokedDirectly = (() => {
  try {
    const self = path.resolve(fileURLToPath(import.meta.url))
    const entry = process.argv[1] ? path.resolve(process.argv[1]) : ''
    return entry === self
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  grabAll({}).then((r) => {
    if (!r.ok) process.exitCode = 1
  })
}