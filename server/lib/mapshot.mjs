import zlib from 'node:zlib'

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function crc32 (buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk (type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, crcInput, crcBuf])
}

export function encodePng (width, height, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colorType 2 = RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowBytes = width * 3 + 1
  const raw = Buffer.alloc(rowBytes * height)
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowBytes
    raw[rowOff] = 1 // Sub filter for better compression
    let prevR = 0
    let prevG = 0
    let prevB = 0
    for (let x = 0; x < width; x++) {
      const si = (y * width + x) * 4
      const r = rgba[si]
      const g = rgba[si + 1]
      const b = rgba[si + 2]
      const di = rowOff + 1 + x * 3
      raw[di] = (r - prevR) & 0xff
      raw[di + 1] = (g - prevG) & 0xff
      raw[di + 2] = (b - prevB) & 0xff
      prevR = r
      prevG = g
      prevB = b
    }
  }
  const compressed = zlib.deflateSync(raw, { level: 6 })
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function paeth (a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

export function decodePng (buf) {
  if (!buf || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null
  let off = 8
  let width = 0
  let height = 0
  let bitDepth = 8
  let colorType = 2
  let interlace = 0
  let palette = null
  let trns = null
  const idats = []

  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.subarray(off + 4, off + 8).toString('ascii')
    const dataStart = off + 8
    const dataEnd = dataStart + len
    if (dataEnd + 4 > buf.length) break
    const chunk = buf.subarray(dataStart, dataEnd)
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0)
      height = chunk.readUInt32BE(4)
      bitDepth = chunk[8]
      colorType = chunk[9]
      interlace = chunk[12]
    } else if (type === 'PLTE') {
      palette = chunk
    } else if (type === 'tRNS') {
      trns = chunk
    } else if (type === 'IDAT') {
      idats.push(chunk)
    } else if (type === 'IEND') {
      break
    }
    off = dataEnd + 4
  }

  if (!width || !height || interlace !== 0 || !idats.length) return null
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0
  if (!channels) return null
  const bitsPerPixel = channels * bitDepth
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8))
  const stride = Math.ceil((width * bitsPerPixel) / 8)

  let inflated
  try {
    inflated = zlib.inflateSync(Buffer.concat(idats))
  } catch {
    return null
  }
  if (inflated.length < (stride + 1) * height) return null

  const recon = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const f = inflated[y * (stride + 1)]
    const srcOff = y * (stride + 1) + 1
    const dstOff = y * stride
    const prevOff = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const raw = inflated[srcOff + x]
      const left = x >= bpp ? recon[dstOff + x - bpp] : 0
      const up = y > 0 ? recon[prevOff + x] : 0
      const upLeft = y > 0 && x >= bpp ? recon[prevOff + x - bpp] : 0
      let val = raw
      if (f === 1) val = (raw + left) & 0xff
      else if (f === 2) val = (raw + up) & 0xff
      else if (f === 3) val = (raw + ((left + up) >> 1)) & 0xff
      else if (f === 4) val = (raw + paeth(left, up, upLeft)) & 0xff
      recon[dstOff + x] = val
    }
  }

  const out = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride
    for (let x = 0; x < width; x++) {
      const di = (y * width + x) * 4
      if (colorType === 3) {
        if (!palette) return null
        let idx = 0
        if (bitDepth === 8) {
          idx = recon[rowOff + x]
        } else if (bitDepth === 4) {
          const byte = recon[rowOff + (x >> 1)]
          idx = (x & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f
        } else if (bitDepth === 2) {
          const byte = recon[rowOff + (x >> 2)]
          const shift = 6 - ((x & 3) * 2)
          idx = (byte >> shift) & 0x03
        } else if (bitDepth === 1) {
          const byte = recon[rowOff + (x >> 3)]
          const shift = 7 - (x & 7)
          idx = (byte >> shift) & 0x01
        }
        const pi = idx * 3
        out[di] = palette[pi] ?? 245
        out[di + 1] = palette[pi + 1] ?? 243
        out[di + 2] = palette[pi + 2] ?? 239
        out[di + 3] = trns && idx < trns.length ? trns[idx] : 255
      } else if (colorType === 2 && bitDepth === 8) {
        const si = rowOff + x * 3
        out[di] = recon[si]
        out[di + 1] = recon[si + 1]
        out[di + 2] = recon[si + 2]
        out[di + 3] = 255
      } else if (colorType === 6 && bitDepth === 8) {
        const si = rowOff + x * 4
        out[di] = recon[si]
        out[di + 1] = recon[si + 1]
        out[di + 2] = recon[si + 2]
        out[di + 3] = recon[si + 3]
      } else if (colorType === 0) {
        let g = 245
        if (bitDepth === 8) g = recon[rowOff + x]
        else if (bitDepth === 4) {
          const byte = recon[rowOff + (x >> 1)]
          g = (((x & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f) * 17)
        } else if (bitDepth === 1) {
          const byte = recon[rowOff + (x >> 3)]
          g = ((byte >> (7 - (x & 7))) & 1) ? 255 : 0
        }
        out[di] = g; out[di + 1] = g; out[di + 2] = g; out[di + 3] = 255
      } else if (colorType === 4 && bitDepth === 8) {
        const si = rowOff + x * 2
        const g = recon[si]
        out[di] = g; out[di + 1] = g; out[di + 2] = g; out[di + 3] = recon[si + 1]
      }
    }
  }
  return { width, height, data: out }
}

function lngToWorldX (lng, zoom) {
  return ((lng + 180) / 360) * 256 * Math.pow(2, zoom)
}

function latToWorldY (lat, zoom) {
  const rad = (Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 256 * Math.pow(2, zoom)
}

function blendPixel (rgba, width, height, x, y, r, g, b, alpha) {
  if (x < 0 || x >= width || y < 0 || y >= height || alpha <= 0) return
  const i = (y * width + x) * 4
  const a = alpha > 1 ? 1 : alpha
  const inv = 1 - a
  rgba[i] = Math.round(rgba[i] * inv + r * a)
  rgba[i + 1] = Math.round(rgba[i + 1] * inv + g * a)
  rgba[i + 2] = Math.round(rgba[i + 2] * inv + b * a)
  rgba[i + 3] = 255
}

function distToSegmentSq (px, py, x1, y1, x2, y2) {
  const dx = x2 - x1
  const dy = y2 - y1
  const lenSq = dx * dx + dy * dy
  if (lenSq <= 1e-6) return (px - x1) ** 2 + (py - y1) ** 2
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq
  if (t < 0) t = 0
  else if (t > 1) t = 1
  const cx = x1 + t * dx
  const cy = y1 + t * dy
  return (px - cx) ** 2 + (py - cy) ** 2
}

function drawPolyline (rgba, width, height, screenPts, radius, r, g, b, maxAlpha = 1) {
  if (screenPts.length < 2) return
  const pad = Math.ceil(radius + 1.5)
  const alphaMask = new Float32Array(width * height)

  for (let k = 1; k < screenPts.length; k++) {
    const [x1, y1] = screenPts[k - 1]
    const [x2, y2] = screenPts[k]
    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - pad))
    const maxX = Math.min(width - 1, Math.ceil(Math.max(x1, x2) + pad))
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - pad))
    const maxY = Math.min(height - 1, Math.ceil(Math.max(y1, y2) + pad))

    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5
        const d = Math.sqrt(distToSegmentSq(px, py, x1, y1, x2, y2))
        if (d >= radius + 0.7) continue
        const a = d <= radius - 0.5 ? 1 : Math.max(0, (radius + 0.7 - d) / 1.2)
        const idx = y * width + x
        if (a > alphaMask[idx]) alphaMask[idx] = a
      }
    }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = alphaMask[y * width + x]
      if (a > 0) blendPixel(rgba, width, height, x, y, r, g, b, a * maxAlpha)
    }
  }
}

function drawCircle (rgba, width, height, cx, cy, radius, r, g, b, maxAlpha = 1) {
  const pad = Math.ceil(radius + 1.5)
  const minX = Math.max(0, Math.floor(cx - pad))
  const maxX = Math.min(width - 1, Math.ceil(cx + pad))
  const minY = Math.max(0, Math.floor(cy - pad))
  const maxY = Math.min(height - 1, Math.ceil(cy + pad))

  for (let y = minY; y <= maxY; y++) {
    const dy = y + 0.5 - cy
    for (let x = minX; x <= maxX; x++) {
      const dx = x + 0.5 - cx
      const d = Math.hypot(dx, dy)
      if (d >= radius + 0.7) continue
      const a = d <= radius - 0.5 ? 1 : Math.max(0, (radius + 0.7 - d) / 1.2)
      blendPixel(rgba, width, height, x, y, r, g, b, a * maxAlpha)
    }
  }
}

function drawPinBadge (rgba, width, height, cx, cy, outerR, fillR, fillG, fillB) {
  drawCircle(rgba, width, height, cx, cy + 1.0, outerR + 0.9, 15, 23, 42, 0.18)
  drawCircle(rgba, width, height, cx, cy, outerR + 0.8, 255, 255, 255, 0.92)
  drawCircle(rgba, width, height, cx, cy, outerR, fillR, fillG, fillB, 1)
  drawCircle(rgba, width, height, cx, cy, Math.max(2.0, outerR * 0.35), 255, 255, 255, 0.96)
}

const TILE_CACHE = new Map()
const MAX_TILE_CACHE = 160
const TILE_TTL_MS = 6 * 3600 * 1000

async function fetchTile (tx, ty, z) {
  const maxTile = (1 << z) - 1
  if (ty < 0 || ty > maxTile) return null
  const wrappedX = ((tx % (1 << z)) + (1 << z)) % (1 << z)
  const cacheKey = `${z}/${wrappedX}/${ty}`
  const cached = TILE_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.at < TILE_TTL_MS) {
    TILE_CACHE.delete(cacheKey)
    TILE_CACHE.set(cacheKey, cached)
    return cached.tile
  }
  const sub = ((wrappedX + ty) % 4) + 1
  const url = `https://webrd0${sub}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x=${wrappedX}&y=${ty}&z=${z}`
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36',
      },
      signal: AbortSignal.timeout(4500),
    })
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    const decoded = decodePng(buf)
    if (decoded) {
      if (TILE_CACHE.size >= MAX_TILE_CACHE) {
        const oldestKey = TILE_CACHE.keys().next().value
        if (oldestKey !== undefined) TILE_CACHE.delete(oldestKey)
      }
      TILE_CACHE.set(cacheKey, { tile: decoded, at: Date.now() })
    }
    return decoded
  } catch {
    return null
  }
}

export async function renderMapThumbnail ({ points = [], checkpoints = [], width = 420, height = 420 } = {}) {
  const validPts = (points || [])
    .map((p) => [Number(p.a ?? p.lat), Number(p.o ?? p.lng)])
    .filter((q) => Number.isFinite(q[0]) && Number.isFinite(q[1]))
  if (validPts.length < 2) return null

  const hitCps = (checkpoints || [])
    .filter((c) => c && (c.hit === undefined || c.hit))
    .map((c) => [Number(c.lat), Number(c.lng)])
    .filter((q) => Number.isFinite(q[0]) && Number.isFinite(q[1]))

  const allCoords = [...validPts, ...hitCps]
  let minLat = Infinity; let maxLat = -Infinity
  let minLng = Infinity; let maxLng = -Infinity
  for (const [la, lo] of allCoords) {
    if (la < minLat) minLat = la
    if (la > maxLat) maxLat = la
    if (lo < minLng) minLng = lo
    if (lo > maxLng) maxLng = lo
  }

  let zoom = 16
  for (let z = 17; z >= 13; z--) {
    const dx = Math.abs(lngToWorldX(maxLng, z) - lngToWorldX(minLng, z))
    const dy = Math.abs(latToWorldY(minLat, z) - latToWorldY(maxLat, z))
    if (dx <= width * 0.72 && dy <= height * 0.72) {
      zoom = z
      break
    }
    zoom = z
  }

  const cxWorld = (lngToWorldX(minLng, zoom) + lngToWorldX(maxLng, zoom)) / 2
  const cyWorld = (latToWorldY(minLat, zoom) + latToWorldY(maxLat, zoom)) / 2
  const originX = Math.round(cxWorld - width / 2)
  const originY = Math.round(cyWorld - height / 2)

  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 244
    rgba[i * 4 + 1] = 243
    rgba[i * 4 + 2] = 239
    rgba[i * 4 + 3] = 255
  }

  const minTx = Math.floor(originX / 256)
  const maxTx = Math.floor((originX + width - 1) / 256)
  const minTy = Math.floor(originY / 256)
  const maxTy = Math.floor((originY + height - 1) / 256)

  const jobs = []
  for (let ty = minTy; ty <= maxTy; ty++) {
    for (let tx = minTx; tx <= maxTx; tx++) {
      jobs.push(fetchTile(tx, ty, zoom).then((tile) => ({ tx, ty, tile })))
    }
  }
  const tiles = await Promise.all(jobs)
  let tilesOk = 0
  for (const { tx, ty, tile } of tiles) {
    if (!tile) continue
    tilesOk++
    const dstX0 = tx * 256 - originX
    const dstY0 = ty * 256 - originY
    for (let sy = 0; sy < tile.height; sy++) {
      const dy = dstY0 + sy
      if (dy < 0 || dy >= height) continue
      for (let sx = 0; sx < tile.width; sx++) {
        const dx = dstX0 + sx
        if (dx < 0 || dx >= width) continue
        const si = (sy * tile.width + sx) * 4
        const a = tile.data[si + 3] / 255
        blendPixel(rgba, width, height, dx, dy, tile.data[si], tile.data[si + 1], tile.data[si + 2], a)
      }
    }
  }

  // Smooth the displayed polyline slightly (3-point moving average) so raw GPS noise looks like AMap's rendered path
  const smoothCoords = validPts.map((p, i) => {
    if (i === 0 || i === validPts.length - 1) return p
    const prev = validPts[i - 1]
    const next = validPts[i + 1]
    return [(prev[0] + p[0] + next[0]) / 3, (prev[1] + p[1] + next[1]) / 3]
  })

  const screenPts = []
  for (let i = 0; i < smoothCoords.length; i++) {
    const sx = lngToWorldX(smoothCoords[i][1], zoom) - originX
    const sy = latToWorldY(smoothCoords[i][0], zoom) - originY
    const prev = screenPts[screenPts.length - 1]
    if (!prev || i === smoothCoords.length - 1 || Math.hypot(sx - prev[0], sy - prev[1]) >= 1.4) {
      screenPts.push([sx, sy])
    }
  }

  // Lepao green track line (outer subtle dark-green edge + crisp bright-green core)
  drawPolyline(rgba, width, height, screenPts, 2.7, 20, 148, 66, 0.85)
  drawPolyline(rgba, width, height, screenPts, 2.0, 32, 198, 89, 1)

  // Hit checkpoints
  for (const [la, lo] of hitCps) {
    const sx = lngToWorldX(lo, zoom) - originX
    const sy = latToWorldY(la, zoom) - originY
    drawPinBadge(rgba, width, height, sx, sy, 5.6, 22, 163, 74)
  }

  // Start & End badges
  const startPt = screenPts[0]
  const endPt = screenPts[screenPts.length - 1]
  if (startPt) drawPinBadge(rgba, width, height, startPt[0], startPt[1], 6.4, 21, 128, 61)
  if (endPt) drawPinBadge(rgba, width, height, endPt[0], endPt[1], 6.4, 16, 185, 129)

  return {
    buffer: encodePng(width, height, rgba),
    width,
    height,
    zoom,
    tilesOk,
    tilesTotal: jobs.length,
  }
}

export function parseCustomImage (dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return null
  const m = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim())
  if (!m) return null
  const rawSubtype = m[1].toLowerCase()
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64')
  if (!buf.length || buf.length > 12 * 1024 * 1024) return null

  const isPng = buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)
  const isJpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  if (isPng) return { buffer: buf, mime: 'image/png', ext: 'png' }
  if (isJpg) return { buffer: buf, mime: 'image/jpeg', ext: 'jpg' }
  if (rawSubtype === 'png' || rawSubtype === 'jpg' || rawSubtype === 'jpeg') return null
  return null
}
