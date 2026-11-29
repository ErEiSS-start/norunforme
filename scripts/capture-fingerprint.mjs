#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { listDevices, connectHost, hasRoot, shellRoot, runAdb, launchApp } from './lib/adb.mjs'
import { rememberFingerprint } from './lib/auth.mjs'
import { dataRoot } from '../server/lib/paths.mjs'
import { grabAll } from './grab.mjs'

const argv = process.argv.slice(2)
const opt = (n, d = '') => {
  const i = argv.indexOf('--' + n)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d
}
const has = (f) => argv.includes('--' + f)

const HOST = opt('host', '')
const SERIAL_ARG = opt('serial', '')
const WAIT = Number(opt('wait', '30')) || 30
const PY = process.env.LP_PYTHON || 'python'
const TMP = path.join(dataRoot(), 'data', 'tmp')
const APP = 'com.lptiyu.tanke'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const say = (s) => console.log(s)

const AGENT = `'use strict'
const HIT = /mobileDeviceId|mobileModel|mobileOsVersion/i
const report = (tag, value) => send({ tag: tag, value: String(value).slice(0, 2000) })
const latin = (b, off, len) => {
  let out = ''
  try {
    for (let i = 0; i < len; i++) {
      const x = b[off + i] & 0xff
      out += x >= 32 && x < 127 ? String.fromCharCode(x) : '.'
    }
  } catch (e) {
    return ''
  }
  return out
}
Java.perform(function () {
  try {
    const MD = Java.use('java.security.MessageDigest')
    const u1 = MD.update.overload('[B')
    u1.implementation = function (b) {
      if (b) {
        const s = latin(b, 0, b.length)
        if (HIT.test(s)) report('sign', s)
      }
      return u1.call(this, b)
    }
    const u3 = MD.update.overload('[B', 'int', 'int')
    u3.implementation = function (b, off, len) {
      if (b) {
        const s = latin(b, off, len)
        if (HIT.test(s)) report('sign', s)
      }
      return u3.call(this, b, off, len)
    }
    const dg = MD.digest.overload('[B')
    dg.implementation = function (b) {
      if (b) {
        const s = latin(b, 0, b.length)
        if (HIT.test(s)) report('sign', s)
      }
      return dg.call(this, b)
    }
  } catch (e) {
    report('err-md5', e)
  }
  try {
    const Buf = Java.use('okio.Buffer')
    const wu = Buf.writeUtf8.overload('java.lang.String')
    wu.implementation = function (s) {
      if (typeof s === 'string' && HIT.test(s)) report('sign', s)
      return wu.call(this, s)
    }
  } catch (e) {
    report('err-okio', e)
  }
  report('ready', 'hooks installed')
})`

const DRIVER = `import json
import sys
import time
import frida

pid = int(sys.argv[1])
secs = float(sys.argv[2])
agent = sys.argv[3]
dev = frida.get_remote_device()
session = dev.attach(pid)
with open(agent, encoding='utf-8') as f:
    code = f.read()
script = session.create_script(code)


def on_msg(message, data):
    if message.get('type') == 'send':
        print(json.dumps(message.get('payload'), ensure_ascii=False), flush=True)
    elif message.get('type') == 'error':
        print(json.dumps({'tag': 'error', 'value': message.get('description')}, ensure_ascii=False), flush=True)


script.on('message', on_msg)
script.load()
t0 = time.time()
while time.time() - t0 < secs:
    time.sleep(1)
`

async function ensureFrida(serial) {
  const running = await shellRoot('ps -A -o PID,NAME | grep -e frida-server -e f16', { serial, timeout: 12000 })
  if (/frida-server|\bf16\b/.test(String(running.stdout))) {
    say('frida-server 已在运行')
  } else {
    const found = await shellRoot('ls -l /data/local/tmp/frida-server /data/local/tmp/f16 2>/dev/null', { serial, timeout: 12000 })
    const out = String(found.stdout)
    const bin = /\/data\/local\/tmp\/frida-server/.test(out)
      ? '/data/local/tmp/frida-server'
      : (/\/data\/local\/tmp\/f16/.test(out) ? '/data/local/tmp/f16' : '')
    if (!bin) {
      throw new Error('设备上没有 frida-server：先放到 /data/local/tmp/frida-server（或 f16）再重跑')
    }
    await shellRoot(`chmod 755 ${bin}; nohup ${bin} -l 0.0.0.0:27042 >/data/local/tmp/frida-fp.log 2>&1 &`, { serial, timeout: 15000 })
    say(`已启动 ${bin}`)
    await sleep(2500)
  }
  const fwd = await runAdb(['-s', String(serial), 'forward', 'tcp:27042', 'tcp:27042'], { encoding: 'utf8', timeout: 12000 })
  if (!fwd.ok && !/already/.test(String(fwd.stderr))) {
    throw new Error('adb forward 失败：' + String(fwd.stderr).slice(0, 120))
  }
  return true
}

async function appPids(serial) {
  const ps = await shellRoot(`ps -A -o PID,NAME | grep -w ${APP}`, { serial, timeout: 12000 })
  const pids = []
  for (const line of String(ps.stdout).split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+com\.lptiyu\.tanke\b/.exec(line)
    if (m) pids.push(Number(m[1]))
  }
  return pids
}

async function screenSize(serial) {
  const r = await runAdb(['-s', String(serial), 'shell', 'wm', 'size'], { encoding: 'utf8', timeout: 10000 })
  const m = /(\d+)x(\d+)/.exec(String(r.stdout))
  return m ? { w: Number(m[1]), h: Number(m[2]) } : { w: 1080, h: 1920 }
}

async function poke(serial) {
  const { w, h } = await screenSize(serial)
  const tap = (x, y) => runAdb(['-s', String(serial), 'shell', 'input', 'tap', String(x), String(y)], { encoding: 'utf8', timeout: 10000 })
  const key = (k) => runAdb(['-s', String(serial), 'shell', 'input', 'keyevent', String(k)], { encoding: 'utf8', timeout: 10000 })
  await tap(Math.round(w * 0.93), Math.round(h * 0.96))
  await sleep(2200)
  await tap(Math.round(w * 0.13), Math.round(h * 0.42))
  await sleep(2200)
  await key(4)
}

function parseBlob(blob) {
  const id = /mobileDeviceId([0-9a-fA-F-]{20,40})mobileModel/.exec(blob)
  const model = /mobileModel([A-Za-z0-9 ._-]*?)mobileOsVersion/.exec(blob)
  const os = /mobileOsVersion([0-9][0-9.]*)/.exec(blob)
  return {
    mobileDeviceId: id ? id[1] : '',
    mobileModel: model ? model[1] : '',
    mobileOsVersion: os ? os[1] : '',
  }
}

function readLines(child, onLine) {
  let buf = ''
  child.stdout.on('data', (d) => {
    buf += String(d)
    const parts = buf.split(/\r?\n/)
    buf = parts.pop() ?? ''
    for (const line of parts) onLine(line)
  })
}

function waitReady(child, ms) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(v)
    }
    const timer = setTimeout(() => finish(false), ms)
    readLines(child, (line) => {
      if (!line.startsWith('{')) return
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (msg.tag === 'ready') finish(true)
      if (msg.tag === 'error') finish(false)
    })
    child.on('exit', () => finish(false))
  })
}

function watchHit(child) {
  let hit = null
  readLines(child, (line) => {
    if (hit || !line.startsWith('{')) return
    let msg
    try { msg = JSON.parse(line) } catch { return }
    const v = parseBlob(String(msg.value || ''))
    if (v.mobileDeviceId && v.mobileModel && v.mobileOsVersion) hit = v
  })
  return () => hit
}

async function capture(serial) {
  await ensureFrida(serial)

  fs.mkdirSync(TMP, { recursive: true })
  const agentPath = path.join(TMP, 'fingerprint-hook.js')
  const driverPath = path.join(TMP, 'fingerprint-hook.py')
  fs.writeFileSync(agentPath, AGENT)
  fs.writeFileSync(driverPath, DRIVER)

  let pids = await appPids(serial)
  if (!pids.length) {
    await launchApp({ serial })
    await sleep(6000)
    pids = await appPids(serial)
  }
  if (!pids.length) throw new Error('App 没有运行：先在设备上把乐跑打开并登录')

  const run = (pid, secs) => spawn(PY, [driverPath, String(pid), String(secs), agentPath], { windowsHide: true })
  let pid = 0
  for (const p of pids) {
    const probe = run(p, 6)
    const ok = await waitReady(probe, 8000)
    try { probe.kill() } catch {   }
    if (ok) {
      pid = p
      break
    }
  }
  if (!pid) throw new Error('frida attach 失败：设备上的 frida-server 版本要和本机 frida 一致（pip install -U frida）')

  say(`attach pid ${pid}：驱动界面触发请求，最多等 ${WAIT}s`)
  const child = run(pid, WAIT)
  const getHit = watchHit(child)
  for (let round = 0; round < 3 && !getHit(); round++) {
    await sleep(1200)
    await launchApp({ serial }).catch(() => null)
    await sleep(2600)
    await poke(serial).catch(() => null)
  }
  for (let i = 0; i < WAIT && !getHit(); i++) await sleep(1000)
  const hit = getHit()
  try { child.kill() } catch {   }
  if (!hit) throw new Error('没抓到指纹：确认本机 python 装了 frida，且 App 在前台发过请求')
  return hit
}

const devs = await listDevices()
if (!devs.ok) throw new Error(`adb 不可用：${devs.error}`)
if (HOST) await connectHost(HOST)
const serial = SERIAL_ARG || HOST || process.env.LP_ADB_DEVICE || devs.preferred || devs.devices[0]?.serial
if (!serial) throw new Error('没有在线设备（USB 打开调试，或 adb connect ip:5555）')
if (!(await hasRoot(undefined, serial))) throw new Error('需要 root：frida-server 要 root 才能挂 App')

const fp = await capture(serial)
say(`抓到指纹：${fp.mobileModel} / ${fp.mobileDeviceId} / ${fp.mobileOsVersion}`)
rememberFingerprint({ ...fp, source: 'frida:messagedigest' })
say(`已写入 ${path.join(dataRoot(), 'data', 'device.json')}`)

if (!has('no-sync')) {
  const r = await grabAll({ serial, quiet: false })
  if (!r.ok) process.exitCode = 1
}