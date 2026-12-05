export interface SavedRoute {
  id: string
  name: string
  zoneId: string
  path: Array<[number, number]>
  lengthKm: number
  savedAt: number
}

const KEY_SAVED = 'lepao.web.saved_routes'
const KEY_DRAFT = 'lepao.web.last_draft'
const KEY_PENDING = 'lepao.web.pending_route'

function metersBetween(a: [number, number], b: [number, number]): number {
  const dLat = (b[0] - a[0]) * 111320
  const dLng = (b[1] - a[1]) * 111320 * Math.cos((((a[0] + b[0]) / 2) * Math.PI) / 180)
  return Math.hypot(dLat, dLng)
}

export function measurePathKm(path: Array<[number, number]>): number {
  if (!Array.isArray(path) || path.length < 2) return 0
  let m = 0
  for (let i = 1; i < path.length; i++) {
    m += metersBetween(path[i - 1], path[i])
  }
  return +(m / 1000).toFixed(3)
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function buildAutoCheckpointLoop(
  checkpoints: Array<{ lat: number; lng: number }>,
  seed = Date.now(),
): Array<[number, number]> {
  const valid = (checkpoints || [])
    .map((c) => [Number(c.lat), Number(c.lng)] as [number, number])
    .filter(([la, lo]) => Number.isFinite(la) && Number.isFinite(lo) && (la !== 0 || lo !== 0))

  if (!valid.length) return []
  const roundPt = (p: [number, number]): [number, number] => [+p[0].toFixed(7), +p[1].toFixed(7)]

  if (valid.length === 1) {
    const [cla, clo] = valid[0]
    const latScale = 1 / 111320
    const lngScale = 1 / (111320 * Math.cos((cla * Math.PI) / 180))
    const ring: Array<[number, number]> = []
    for (let i = 0; i < 12; i++) {
      const ang = (i / 12) * Math.PI * 2
      ring.push(roundPt([cla + Math.sin(ang) * 105 * latScale, clo + Math.cos(ang) * 145 * lngScale]))
    }
    ring.push(ring[0])
    return ring
  }

  const left = valid.map((_, i) => i)
  const rng = mulberry32((Math.round(Number(seed) || Date.now()) >>> 0) || 1)
  const startIdx = Math.floor(rng() * left.length)
  const order = [left.splice(startIdx, 1)[0]]
  while (left.length) {
    const cur = valid[order[order.length - 1]]
    let bestPos = 0
    let bestD = Infinity
    for (let i = 0; i < left.length; i++) {
      const d = metersBetween(cur, valid[left[i]])
      if (d < bestD) {
        bestD = d
        bestPos = i
      }
    }
    order.push(left.splice(bestPos, 1)[0])
  }

  const dist = (i: number, j: number) => metersBetween(valid[order[i]], valid[order[j]])
  if (order.length >= 4) {
    let improved = true
    let guard = 0
    while (improved && guard < 80) {
      improved = false
      guard++
      for (let i = 1; i < order.length - 1; i++) {
        for (let j = i + 2; j < order.length; j++) {
          const nextJ = (j + 1) % order.length
          const before = dist(i - 1, i) + dist(j, nextJ)
          const after = dist(i - 1, j) + dist(i, nextJ)
          if (after + 1e-6 < before) {
            const seg = order.slice(i, j + 1).reverse()
            order.splice(i, seg.length, ...seg)
            improved = true
          }
        }
      }
    }
  }

  const ordered = order.map((idx) => roundPt(valid[idx]))
  const out: Array<[number, number]> = []
  for (let i = 0; i < ordered.length; i++) {
    const a = ordered[i]
    const b = ordered[(i + 1) % ordered.length]
    out.push(a)
    const segM = metersBetween(a, b)
    if (segM > 70) {
      const midLat = (a[0] + b[0]) / 2
      const midLng = (a[1] + b[1]) / 2
      const cosLat = Math.cos((midLat * Math.PI) / 180)
      const vx = (b[1] - a[1]) * 111320 * cosLat
      const vy = (b[0] - a[0]) * 111320
      const len = Math.max(1, Math.hypot(vx, vy))
      const perpM = (rng() - 0.5) * Math.min(20, segM * 0.12)
      const nx = -vy / len
      const ny = vx / len
      out.push(roundPt([midLat + (ny * perpM) / 111320, midLng + (nx * perpM) / (111320 * cosLat)]))
    }
  }
  out.push(ordered[0])
  return out
}

export function extractRouteFromPoints(
  points: Array<{ a: number; o: number }>,
  maxWaypoints = 26,
): Array<[number, number]> {
  const clean = (points || [])
    .map((p) => [Number(p.a), Number(p.o)] as [number, number])
    .filter(([la, lo]) => Number.isFinite(la) && Number.isFinite(lo))
  if (clean.length < 2) return []

  const picked: Array<[number, number]> = [clean[0]]
  let last = clean[0]
  for (let i = 1; i < clean.length - 1; i++) {
    if (metersBetween(last, clean[i]) >= 35) {
      picked.push(clean[i])
      last = clean[i]
    }
  }
  picked.push(clean[clean.length - 1])

  let res = picked
  if (res.length > maxWaypoints) {
    const slim: Array<[number, number]> = [res[0]]
    const step = (res.length - 1) / (maxWaypoints - 1)
    for (let k = 1; k < maxWaypoints - 1; k++) {
      slim.push(res[Math.round(k * step)])
    }
    slim.push(res[res.length - 1])
    res = slim
  }
  return res.map(([la, lo]) => [+la.toFixed(7), +lo.toFixed(7)])
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch {
  }
}

export function loadSavedRoutes(zoneId = ''): SavedRoute[] {
  const list = readJson<SavedRoute[]>(KEY_SAVED, [])
  if (!Array.isArray(list)) return []
  const z = String(zoneId || '').trim()
  if (!z) return list
  const matched = list.filter((r) => r.zoneId === z || !r.zoneId)
  const others = list.filter((r) => r.zoneId && r.zoneId !== z)
  return [...matched, ...others]
}

export function saveRouteTemplate(
  name: string,
  path: Array<[number, number]>,
  zoneId = '',
): SavedRoute[] {
  const cleanName = String(name || '').trim() || `校园路线 ${new Date().toLocaleDateString('zh-CN')}`
  const cleanPath = (path || []).map(([la, lo]) => [+Number(la).toFixed(7), +Number(lo).toFixed(7)] as [number, number])
  const all = readJson<SavedRoute[]>(KEY_SAVED, [])
  const next: SavedRoute = {
    id: `rt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: cleanName.slice(0, 24),
    zoneId: String(zoneId || '').trim(),
    path: cleanPath,
    lengthKm: measurePathKm(cleanPath),
    savedAt: Date.now(),
  }
  const updated = [next, ...(Array.isArray(all) ? all : [])].slice(0, 10)
  writeJson(KEY_SAVED, updated)
  return loadSavedRoutes(zoneId)
}

export function deleteSavedRoute(id: string, zoneId = ''): SavedRoute[] {
  const all = readJson<SavedRoute[]>(KEY_SAVED, [])
  const updated = (Array.isArray(all) ? all : []).filter((r) => r.id !== id)
  writeJson(KEY_SAVED, updated)
  return loadSavedRoutes(zoneId)
}

export function saveLastDraftPath(zoneId: string, path: Array<[number, number]>): void {
  if (!Array.isArray(path) || path.length < 2) return
  const map = readJson<Record<string, Array<[number, number]>>>(KEY_DRAFT, {})
  const key = String(zoneId || 'default')
  map[key] = path.map(([la, lo]) => [+Number(la).toFixed(7), +Number(lo).toFixed(7)])
  writeJson(KEY_DRAFT, map)
}

export function loadLastDraftPath(zoneId: string): Array<[number, number]> {
  const map = readJson<Record<string, Array<[number, number]>>>(KEY_DRAFT, {})
  const key = String(zoneId || 'default')
  const list = map[key] || map.default
  return Array.isArray(list) && list.length >= 2 ? list : []
}

export function stashPendingRoute(path: Array<[number, number]>, label = ''): void {
  if (!Array.isArray(path) || path.length < 2) return
  writeJson(KEY_PENDING, {
    path: path.map(([la, lo]) => [+Number(la).toFixed(7), +Number(lo).toFixed(7)]),
    label,
  })
}

export function consumePendingRoute(): { path: Array<[number, number]>; label: string } | null {
  const item = readJson<{ path?: Array<[number, number]>; label?: string } | null>(KEY_PENDING, null)
  writeJson(KEY_PENDING, null)
  if (!item || !Array.isArray(item.path) || item.path.length < 2) return null
  return { path: item.path, label: String(item.label || '') }
}
