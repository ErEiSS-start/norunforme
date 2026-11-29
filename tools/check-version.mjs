import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const expect = (process.argv[2] || '').trim().replace(/^v/, '')

const read = (rel) => {
  try {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8')
  } catch {
    return null
  }
}
const pick = (rel, re) => {
  const t = read(rel)
  return t === null ? null : (t.match(re) || [])[1] || null
}

const pkgText = read('package.json')
if (pkgText === null) {
  console.error('[version] 读不到 package.json')
  process.exit(1)
}
let version = ''
try {
  version = String(JSON.parse(pkgText).version || '')
} catch {
  console.error('[version] package.json 解析失败')
  process.exit(1)
}
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`[version] package.json 版本格式不对：${version || '(空)'}`)
  process.exit(1)
}

// 所有需要跟着版本走的地方
const spots = [
  ['package.json', pick('package.json', /"version"\s*:\s*"([^"]+)"/)],
  ['package-lock.json', pick('package-lock.json', /"version"\s*:\s*"([^"]+)"/)],
  ['web/package.json', pick('web/package.json', /"version"\s*:\s*"([^"]+)"/)],
  ['web/package-lock.json', pick('web/package-lock.json', /"version"\s*:\s*"([^"]+)"/)],
  ['server/index.mjs', pick('server/index.mjs', /const VERSION = '([^']+)'/)],
  ['web/src/components/AppSidebar.vue', (pick('web/src/components/AppSidebar.vue', /side__ver">v?([^<\s]+)</) || '')],
  ['web/src/api/mock.ts', pick('web/src/api/mock.ts', /version:\s*'([^']+)-demo'/)],
]

const bad = []
for (const [file, got] of spots) {
  if (!got) bad.push(`${file} 找不到版本号`)
  else if (got !== version) bad.push(`${file} 是 ${got}，应为 ${version}`)
}

// lockfile 里 packages[""] 的版本（npm 会同时写两处）
for (const rel of ['package-lock.json', 'web/package-lock.json']) {
  const t = read(rel)
  if (t === null) { bad.push(`${rel} 缺失`); continue }
  let lock = null
  try { lock = JSON.parse(t) } catch { bad.push(`${rel} 解析失败`); continue }
  const inline = lock?.packages?.['']?.version
  if (inline !== version) bad.push(`${rel} packages[""] 是 ${inline ?? '(空)'}，应为 ${version}`)
}

if (expect && expect !== version) bad.push(`期望版本 ${expect} 与 package.json 的 ${version} 不一致`)

if (bad.length) {
  console.error(`[version] 不一致（目标 ${expect || version}）：`)
  for (const b of bad) console.error('  - ' + b)
  process.exit(1)
}

console.log(`[version] ok ${version}${expect ? '（与 tag 一致）' : ''}`)