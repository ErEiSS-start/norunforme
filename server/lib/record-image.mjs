import fs from 'node:fs'
import path from 'node:path'
import { dataRoot } from './paths.mjs'
import { ossPut, callbackHeader } from './oss.mjs'
import { renderMapThumbnail, parseCustomImage } from './mapshot.mjs'

const MAP_FILE = () => path.join(dataRoot(), 'data', 'submitted-images.json')

export function isRunPhotoKey (objectKey) {
  return typeof objectKey === 'string' && /^Public\/Upload\/pic\/run_photo/i.test(objectKey.trim())
}

export function normalizeOssImageKey (raw) {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\\\//g, '/')
  if (!trimmed) return null
  const cleanPath = trimmed.split('?')[0].split('#')[0].trim()
  if (!cleanPath) return null

  const idx = cleanPath.indexOf('Public/Upload/pic/')
  if (idx >= 0) {
    const objectKey = cleanPath.slice(idx).replace(/^\/+/, '')
    const publicUrl = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://data.lptiyu.com/${objectKey}`
    return {
      objectKey,
      publicUrl,
      signed: /[?&]Signature=/i.test(trimmed),
    }
  }
  if (/^run_photo/i.test(cleanPath)) {
    const objectKey = `Public/Upload/pic/${cleanPath.replace(/^\/+/, '')}`
    return {
      objectKey,
      publicUrl: `https://data.lptiyu.com/${objectKey}`,
      signed: false,
    }
  }
  return null
}

export function saveSubmittedImage (recordId, info = {}) {
  const id = String(recordId || '').trim()
  const parsed = normalizeOssImageKey(info.fileImg || '')
  if (!id || !parsed || !isRunPhotoKey(parsed.objectKey)) return
  try {
    const file = MAP_FILE()
    let all = {}
    if (fs.existsSync(file)) {
      try { all = JSON.parse(fs.readFileSync(file, 'utf8')) || {} } catch { all = {} }
    }
    all[id] = {
      fileImg: parsed.objectKey,
      ...(info.recordImg ? { recordImg: String(info.recordImg) } : {}),
      ...(info.ossKey ? { ossKey: String(info.ossKey) } : {}),
      savedAt: new Date().toISOString(),
    }
    const keys = Object.keys(all)
    if (keys.length > 500) {
      for (const k of keys.slice(0, keys.length - 500)) delete all[k]
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(all, null, 2))
  } catch {
  }
}

export function loadSubmittedImage (recordId) {
  const id = String(recordId || '').trim()
  if (!id) return null
  try {
    const file = MAP_FILE()
    if (!fs.existsSync(file)) return null
    const all = JSON.parse(fs.readFileSync(file, 'utf8')) || {}
    const row = all[id]
    if (!row || !isRunPhotoKey(row.fileImg)) return null
    return row
  } catch {
    return null
  }
}

const PRIORITY_THUMB_KEYS = [
  'file_img',
  'screenshot_img',
  'screenshot',
  'screen_shot',
  'map_img',
  'share_img',
]

export function extractImageFromRecordObj (obj) {
  if (!obj || typeof obj !== 'object') return null
  for (const k of PRIORITY_THUMB_KEYS) {
    if (typeof obj[k] === 'string' && obj[k].trim()) {
      const hit = normalizeOssImageKey(obj[k])
      if (hit && isRunPhotoKey(hit.objectKey)) return { ...hit, field: k }
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && v.includes('run_photo_screenshotImage')) {
      const hit = normalizeOssImageKey(v)
      if (hit && isRunPhotoKey(hit.objectKey)) return { ...hit, field: k }
    }
  }
  return null
}

function listRowsOf (dec) {
  if (!dec) return []
  if (Array.isArray(dec)) return dec
  if (Array.isArray(dec.list)) return dec.list
  if (Array.isArray(dec.record_list)) return dec.record_list
  if (Array.isArray(dec.data)) return dec.data
  return []
}

function candidateYearsOf (yearNum, detailDec) {
  const years = []
  const st = Number(detailDec?.start_time || 0)
  if (Number.isFinite(st) && st > 1e8) {
    const y = new Date(st * 1000).getFullYear()
    if (y >= 2018 && y <= 2100) years.push(y)
  }
  const yn = Number(yearNum)
  if (Number.isFinite(yn) && yn >= 2018 && yn <= 2100 && !years.includes(yn)) {
    years.push(yn)
  }
  const cur = new Date().getFullYear()
  if (!years.includes(cur)) years.push(cur)
  return years
}

export async function resolveRecordImageInfo (client, recordId, yearNum, detailDec) {
  const idStr = String(recordId || '').trim()
  if (!idStr) return null

  const fromDetail = extractImageFromRecordObj(detailDec)
  if (fromDetail) return { ...fromDetail, source: `detail.${fromDetail.field}` }

  // 1. 查询年度总记录列表 Run2/allRecordList（需传 visit_uid + year，返回带签名的 file_img）
  const visitUid = client?.s?.uid
  if (visitUid) {
    for (const y of candidateYearsOf(yearNum, detailDec)) {
      for (let page = 1; page <= 12; page++) {
        const r = await client.plain('Run2/allRecordList', { visit_uid: visitUid, year: y, page }).catch(() => null)
        if (!r || r.status !== 1) break
        const rows = listRowsOf(r.dec)
        if (!rows.length) break
        const match = rows.find((x) => String(x?.id ?? x?.record_id ?? '') === idStr)
        if (match) {
          const hit = extractImageFromRecordObj(match)
          if (hit) return { ...hit, source: `allRecordList.${hit.field}` }
          break
        }
        if (rows.length < 8) break
      }
    }
  }

  // 2. 回退查询学期记录列表 WpRun/getTermRunRecord（返回带签名的 file_img）
  const tr = await client.terms().catch(() => null)
  const terms = Array.isArray(tr?.dec) ? tr.dec.slice(0, 3) : []
  for (const t of terms) {
    const tid = String(t?.term_id ?? t?.id ?? '')
    if (!tid) continue
    for (let page = 1; page <= 12; page++) {
      const r = await client.records(tid, page).catch(() => null)
      if (!r || r.status !== 1) break
      const rows = listRowsOf(r.dec)
      if (!rows.length) break
      const match = rows.find((x) => String(x?.id ?? x?.record_id ?? '') === idStr)
      if (match) {
        const hit = extractImageFromRecordObj(match)
        if (hit) return { ...hit, source: `termRecord.${hit.field}` }
        break
      }
      if (rows.length < 8) break
    }
  }

  // 3. 回退读取本地提交历史
  const fromLocal = loadSubmittedImage(idStr)
  if (fromLocal?.fileImg) {
    const hit = normalizeOssImageKey(fromLocal.fileImg)
    if (hit && isRunPhotoKey(hit.objectKey)) return { ...hit, source: 'local-history' }
  }

  return null
}

export async function overwriteRecordThumbnail ({
  client,
  getSts,
  recordId,
  yearNum,
  detailDec,
  points = [],
  checkpoints = [],
  mode = 'auto',
  customFileImg = '',
  manualObjectKey = '',
}) {
  let target = null
  if (manualObjectKey && String(manualObjectKey).trim()) {
    target = normalizeOssImageKey(String(manualObjectKey))
    if (!target || !isRunPhotoKey(target.objectKey)) {
      const err = new Error('手动填写的缩略图路径格式不正确（必须是 Public/Upload/pic/run_photo_screenshotImage/... 或 run_photo/...）')
      err.code = 'BAD_IMAGE_KEY'
      throw err
    }
    target.source = 'manual'
  } else {
    target = await resolveRecordImageInfo(client, recordId, yearNum, detailDec)
  }

  if (!target || !target.objectKey) {
    const err = new Error('未能从服务端记录列表中解析到该记录的原缩略图路径')
    err.code = 'NO_IMAGE_KEY'
    err.hint = '如果知道该记录的缩略图 URL 或 Public/Upload/pic/run_photo_screenshotImage/... 路径，可展开「手动指定 OSS 路径」填入后覆盖'
    throw err
  }

  if (!isRunPhotoKey(target.objectKey)) {
    const err = new Error(`安全拦截：目标路径 ${target.objectKey} 不是跑步记录缩略图目录（run_photo*）`)
    err.code = 'BAD_IMAGE_KEY'
    throw err
  }

  let imgBuf = null
  let imgMime = 'image/png'
  if (mode === 'custom') {
    const parsed = parseCustomImage(customFileImg)
    if (!parsed) {
      const err = new Error('未收到有效的 PNG / JPG 自定义图片，请重新选择图片')
      err.code = 'BAD_IMAGE'
      throw err
    }
    imgBuf = parsed.buffer
    imgMime = parsed.mime
  } else {
    if (!Array.isArray(points) || points.length < 2) {
      const err = new Error('该记录没有可用的轨迹点，无法自动合成地图，请改用「上传自定义图片」覆盖')
      err.code = 'NO_TRACK_POINTS'
      throw err
    }
    const shot = await renderMapThumbnail({
      points,
      checkpoints,
      width: 420,
      height: 420,
    })
    if (!shot || !shot.buffer) {
      const err = new Error('地图缩略图合成失败，请检查网络或稍后重试')
      err.code = 'RENDER_FAILED'
      throw err
    }
    imgBuf = shot.buffer
    imgMime = 'image/png'
  }

  const sts = await getSts()
  let up = await ossPut(sts, target.objectKey, imgBuf, imgMime, '')
  if (!up.ok && sts.callback) {
    up = await ossPut(sts, target.objectKey, imgBuf, imgMime, callbackHeader(sts))
  }
  if (!up.ok) {
    const err = new Error(`OSS 同名覆盖上传失败（HTTP ${up.status}）：${(up.body || '').slice(0, 160)}`)
    err.code = 'OSS_OVERWRITE_FAILED'
    err.hint = up.status === 403
      ? '阿里云 OSS 返回 403：可能是临时凭证不支持覆盖已有同名文件，或会话权限受限'
      : '请检查网络连接与登录会话状态后重试'
    throw err
  }

  saveSubmittedImage(recordId, { fileImg: target.objectKey })

  const refreshed = await resolveRecordImageInfo(client, recordId, yearNum, detailDec).catch(() => null)
  const publicUrl = (refreshed && refreshed.objectKey === target.objectKey && refreshed.publicUrl)
    ? refreshed.publicUrl
    : (target.publicUrl || `https://data.lptiyu.com/${target.objectKey}`)
  const cacheBustUrl = `${publicUrl}${publicUrl.includes('?') ? '&' : '?'}_cb=${Date.now()}`

  return {
    replaced: true,
    mode: mode === 'custom' ? 'custom' : 'auto',
    objectKey: target.objectKey,
    source: target.source || refreshed?.source || 'resolved',
    publicUrl,
    cacheBustUrl,
    status: up.status,
    bytes: imgBuf.length,
    previewDataUrl: `data:${imgMime};base64,${imgBuf.toString('base64')}`,
  }
}
