import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import QRCode from 'qrcode'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA = path.join(__dirname, 'data')
const STATIC = path.join(__dirname, 'static')
const TMP = path.join(DATA, 'tmp')
const THUMBS = path.join(DATA, 'thumbs')
fs.mkdirSync(path.join(DATA, 'files'), { recursive: true })
fs.mkdirSync(STATIC, { recursive: true })
fs.mkdirSync(TMP, { recursive: true })
fs.mkdirSync(THUMBS, { recursive: true })

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8788').replace(/\/+$/, '')
const UPLOAD_KEY = process.env.UPLOAD_KEY
if (!UPLOAD_KEY || UPLOAD_KEY.length < 24) {
  console.error('FATAL: UPLOAD_KEY missing or too short')
  process.exit(1)
}

const db = new Database(path.join(DATA, 'app.db'))
db.pragma('journal_mode = WAL')
db.exec("CREATE TABLE IF NOT EXISTS shares (id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT, owner_token_hash TEXT, password_hash TEXT, status TEXT DEFAULT 'active', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)")
db.exec("CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY, share_id INTEGER NOT NULL, filename TEXT NOT NULL, mime TEXT, size INTEGER, storage_key TEXT NOT NULL, created_at INTEGER NOT NULL)")
try { db.exec('ALTER TABLE files ADD COLUMN thumb_key TEXT') } catch (e) {}

const app = Fastify({ logger: true })
await app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024, files: 1 } })
await app.register(fastifyStatic, { root: STATIC, prefix: '/static/' })

const now = () => Math.floor(Date.now() / 1000)
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.tif', '.tiff', '.dng', '.cr2', '.cr3', '.nef', '.arw', '.raf', '.orf', '.rw2', '.pef', '.srw', '.zip'])
function sha256(str) { return crypto.createHash('sha256').update(String(str)).digest('hex') }

function getCookie(req, name) {
  const h = req.headers.cookie || ''
  const parts = h.split(';')
  for (const part of parts) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1))
  }
  return ''
}


function lockPage(slug) {
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>需要密码</title><style>body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#f5f5f7;color:#1d1d1f}.box{max-width:360px;margin:80px auto;background:#fff;border-radius:14px;padding:24px;text-align:center}h1{font-size:17px;margin:0 0 8px}p{color:#86868b;font-size:13px;margin:0 0 16px}input{width:100%;padding:10px 12px;border:1px solid #e5e5ea;border-radius:9px;font-size:14px;box-sizing:border-box}button{width:100%;margin-top:12px;padding:10px;border:none;border-radius:9px;background:#0071e3;color:#fff;font-size:14px;cursor:pointer}.err{color:#c00;font-size:12px;min-height:16px;margin-top:8px}</style></head><body><div class="box"><h1>这个分享需要密码</h1><p>输入密码后查看</p><input id="pw" type="password" placeholder="密码" autofocus><button id="go">打开</button><div class="err" id="err"></div></div><script>document.getElementById("go").onclick=async function(){var e=document.getElementById("err");e.textContent="";try{var r=await fetch("/s/' + slug + '/unlock",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:document.getElementById("pw").value})});var j=await r.json();if(j.ok){location.reload()}else{e.textContent="密码不对，再试试"}}catch(x){e.textContent="网络错误"}};document.getElementById("pw").addEventListener("keydown",function(ev){if(ev.key==="Enter")document.getElementById("go").click()})</script></body></html>'
  return html
}

const RAW_EXT = new Set(['.dng', '.cr2', '.cr3', '.nef', '.arw', '.raf', '.orf', '.rw2', '.pef', '.srw'])

function makeSlug(len = 8) {
  let s = ''
  for (let i = 0; i < len; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)]
  return s
}

function humanSize(n) {
  if (n < 1024) return n + ' B'
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1048576).toFixed(1) + ' MB'
}

function generateRawThumb(fileId, absPath) {
  const thumbKey = 'thumbs/' + fileId + '.jpg'
  const thumbPath = path.join(DATA, thumbKey)
  const tmpPreview = path.join(TMP, 'prev-' + fileId + '.jpg')
  const finish = (buf) => {
    try {
      fs.writeFileSync(thumbPath, buf)
      db.prepare('UPDATE files SET thumb_key=? WHERE id=?').run(thumbKey, fileId)
      app.log.info('[thumb] generated for file ' + fileId + ' (' + buf.length + ' bytes)')
    } catch (e) { app.log.warn('[thumb] write failed: ' + e.message) }
  }
  execFile('exiftool', ['-b', '-PreviewImage', absPath], { maxBuffer: 128 * 1024 * 1024 }, (err, stdout) => {
    if (!err && stdout && stdout.length > 500) {
      fs.writeFileSync(tmpPreview, stdout)
      execFile('convert', [tmpPreview, '-resize', '480x480>', '-quality', '82', thumbPath], (e2) => {
        if (!e2) {
          fs.rmSync(tmpPreview, { force: true })
          db.prepare('UPDATE files SET thumb_key=? WHERE id=?').run(thumbKey, fileId)
          app.log.info('[thumb] preview resized for ' + fileId)
          return
        }
        // no imagemagick: use preview as-is if small enough (usually 100KB)
        try {
          const st = fs.statSync(tmpPreview)
          if (st.size <= 3 * 1024 * 1024) {
            fs.renameSync(tmpPreview, thumbPath)
            db.prepare('UPDATE files SET thumb_key=? WHERE id=?').run(thumbKey, fileId)
            app.log.info('[thumb] preview used directly for ' + fileId + ' (' + st.size + ' bytes)')
            return
          }
        } catch (e) {}
        fs.rmSync(tmpPreview, { force: true })
        execFile('exiftool', ['-b', '-ThumbnailImage', absPath], { maxBuffer: 32 * 1024 * 1024 }, (e3, stdout3) => {
          if (!e3 && stdout3 && stdout3.length > 200) finish(stdout3)
        })
      })
      return
    }
    // no preview: try thumbnail
    execFile('exiftool', ['-b', '-ThumbnailImage', absPath], { maxBuffer: 32 * 1024 * 1024 }, (e2, stdout2) => {
      if (!e2 && stdout2 && stdout2.length > 200) finish(stdout2)
    })
  })
}

const buckets = new Map()
function allow(key, max, windowMs) {
  const t = Date.now()
  let b = buckets.get(key)
  if (!b || t > b.reset) { b = { n: 0, reset: t + windowMs }; buckets.set(key, b) }
  b.n++
  return b.n <= max
}
setInterval(() => {
  const t = Date.now()
  for (const [k, b] of buckets) if (t > b.reset) buckets.delete(k)
}, 60000).unref()

app.addHook('onRequest', async (req, reply) => {
  reply.header('Access-Control-Allow-Origin', '*')
  reply.header('Access-Control-Allow-Headers', 'Content-Type, X-Upload-Key')
  reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  if (req.method === 'OPTIONS') return reply.code(204).send()
  const isApi = req.url.startsWith('/api/')
  const limit = isApi ? 200 : 120
  if (!allow((isApi ? 'api:' : 'page:') + req.ip, limit, 60000)) {
    return reply.code(429).send({ error: 'too many requests' })
  }
})

app.addHook('onSend', async (req, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff')
  reply.header('X-Frame-Options', 'DENY')
  reply.header('Referrer-Policy', 'no-referrer')
  return payload
})

function cleanupExpired() {
  const t = now()
  const rows = db.prepare('SELECT * FROM shares WHERE expires_at < ?').all(t)
  for (const s of rows) {
    const files = db.prepare('SELECT * FROM files WHERE share_id=?').all(s.id)
    for (const f of files) {
      try { fs.rmSync(path.join(DATA, f.storage_key), { force: true }) } catch {}
    }
    db.prepare('DELETE FROM files WHERE share_id=?').run(s.id)
    db.prepare('DELETE FROM shares WHERE id=?').run(s.id)
  }
  if (rows.length) app.log.info('[cleanup] removed ' + rows.length + ' expired shares')
  return rows.length
}
setInterval(cleanupExpired, 3600 * 1000).unref()

app.get('/', async () => ({ ok: true, service: 'photo-share' }))

function getShare(slug) {
  const s = db.prepare('SELECT * FROM shares WHERE slug=?').get(slug)
  if (!s) return { err: 404 }
  if (s.expires_at < now()) return { err: 410 }
  return { share: s, url: BASE_URL + '/s/' + s.slug }
}

function checkKey(req, reply) {
  if (req.headers['x-upload-key'] !== UPLOAD_KEY) {
    reply.code(401).send({ error: 'bad key' })
    return false
  }
  return true
}

app.post('/api/v1/shares', async (req, reply) => {
  if (!checkKey(req, reply)) return
  const password = String(req.query.password || '').trim()
  const slug = makeSlug()
  const ph = password ? sha256(password) : null
  db.prepare('INSERT INTO shares (slug, created_at, expires_at, password_hash) VALUES (?,?,?,?)').run(slug, now(), now() + 7 * 86400, ph)
  return { slug, share_url: BASE_URL + '/s/' + slug, qr_url: BASE_URL + '/qr/' + slug, has_password: !!ph }
})

app.get('/api/v1/shares/:slug', async (req, reply) => {
  const { share, url } = getShare(req.params.slug)
  if (!share) return reply.code(404).send({ error: 'not found' })
  return { slug: share.slug, url, expires_at: share.expires_at }
})

const uploads = new Map()

app.post('/api/v1/shares/:slug/files/init', async (req, reply) => {
  if (!checkKey(req, reply)) return
  const { share, err } = getShare(req.params.slug)
  if (err) return reply.code(err).send({ error: 'share not found' })
  const uploadId = crypto.randomUUID()
  const tmp = path.join(TMP, uploadId)
  uploads.set(uploadId, { shareId: share.id, tmp, bytes: 0, parts: new Map() })
  return { upload_id: uploadId }
})

app.post('/api/v1/shares/:slug/files/part', async (req, reply) => {
  if (!checkKey(req, reply)) return
  const uploadId = req.query.upload_id
  const index = Number(req.query.index || 0)
  const up = uploads.get(uploadId)
  if (!up) return reply.code(404).send({ error: 'upload not found' })
  const data = await req.file()
  if (!data) return reply.code(400).send({ error: 'no file' })
  const partPath = up.tmp + '.part' + index
  await pipeline(data.file, fs.createWriteStream(partPath))
  up.parts.set(index, partPath)
  return { received_parts: up.parts.size, index }
})

app.post('/api/v1/shares/:slug/files/finish', async (req, reply) => {
  if (!checkKey(req, reply)) return
  const { upload_id, filename, mime, total_parts } = req.body || {}
  const up = uploads.get(upload_id)
  if (!up) return reply.code(404).send({ error: 'upload not found' })
  const { share, err } = getShare(req.params.slug)
  if (err) return reply.code(err).send({ error: 'share not found' })

  const ext = path.extname(filename || '').toLowerCase()
  if (!ALLOWED_EXT.has(ext)) {
    for (const f of up.parts.values()) fs.rmSync(f, { force: true })
    uploads.delete(upload_id)
    return reply.code(415).send({ error: 'unsupported file type', ext })
  }

  const total = Number(total_parts || up.parts.size)
  const fileId = crypto.randomUUID()
  const key = 'files/' + fileId
  const finalPath = path.join(DATA, key)
  const out = fs.openSync(finalPath, 'w')
  try {
    for (let i = 0; i < total; i++) {
      const part = up.parts.get(i)
      if (!part || !fs.existsSync(part)) throw new Error('missing part ' + i)
      fs.writeSync(out, fs.readFileSync(part))
      fs.rmSync(part, { force: true })
    }
  } catch (e) {
    fs.closeSync(out)
    fs.rmSync(finalPath, { force: true })
    for (const f of up.parts.values()) fs.rmSync(f, { force: true })
    uploads.delete(upload_id)
    return reply.code(400).send({ error: 'merge failed: ' + e.message })
  }
  fs.closeSync(out)
  uploads.delete(upload_id)

  const size = fs.statSync(finalPath).size
  const ins = db.prepare('INSERT INTO files (share_id, filename, mime, size, storage_key, created_at) VALUES (?,?,?,?,?,?)')
    .run(share.id, filename || 'unnamed', mime || 'application/octet-stream', size, key, now())
  if (RAW_EXT.has(ext)) generateRawThumb(ins.lastInsertRowid, finalPath)
  return { file_id: ins.lastInsertRowid, filename, size }
})

app.post('/api/v1/shares/:slug/files', async (req, reply) => {
  if (!checkKey(req, reply)) return
  const { share, err } = getShare(req.params.slug)
  if (err) return reply.code(err).send({ error: err === 404 ? 'share not found' : 'expired' })

  const data = await req.file()
  if (!data) return reply.code(400).send({ error: 'no file' })

  const ext = path.extname(data.filename || '').toLowerCase()
  if (!ALLOWED_EXT.has(ext)) {
    data.file.resume()
    return reply.code(415).send({ error: 'unsupported file type', ext })
  }

  const fileId = crypto.randomUUID()
  const key = 'files/' + fileId
  const abs = path.join(DATA, key)
  try {
    await pipeline(data.file, fs.createWriteStream(abs))
  } catch (e) {
    fs.rmSync(abs, { force: true })
    return reply.code(500).send({ error: 'write failed' })
  }
  const size = fs.statSync(abs).size
  const ins = db.prepare('INSERT INTO files (share_id, filename, mime, size, storage_key, created_at) VALUES (?,?,?,?,?,?)')
    .run(share.id, data.filename, data.mimetype, size, key, now())
  if (RAW_EXT.has(ext)) generateRawThumb(ins.lastInsertRowid, abs)
  return { file_id: ins.lastInsertRowid, filename: data.filename, size }
})

app.post('/api/v1/shares/:slug/files/:fileId/thumb', async (req, reply) => {
  if (!checkKey(req, reply)) return
  const { share, err } = getShare(req.params.slug)
  if (err) return reply.code(err).send({ error: 'share not found' })
  const file = db.prepare('SELECT * FROM files WHERE id=? AND share_id=?').get(Number(req.params.fileId), share.id)
  if (!file) return reply.code(404).send({ error: 'file not found' })
  const data = await req.file()
  if (!data) return reply.code(400).send({ error: 'no thumb' })
  const thumbKey = 'thumbs/' + file.id + '.jpg'
  await pipeline(data.file, fs.createWriteStream(path.join(DATA, thumbKey)))
  db.prepare('UPDATE files SET thumb_key=? WHERE id=?').run(thumbKey, file.id)
  return { ok: true, thumb_key: thumbKey }
})

app.get('/thumb/:slug/:fileId', async (req, reply) => {
  const { share, err } = getShare(req.params.slug)
  if (err) return reply.code(err).send({ error: 'not found' })
  const file = db.prepare('SELECT * FROM files WHERE id=? AND share_id=?').get(Number(req.params.fileId), share.id)
  if (!file || !file.thumb_key) return reply.code(404).send({ error: 'no thumb' })
  const abs = path.join(DATA, file.thumb_key)
  if (!fs.existsSync(abs)) return reply.code(404).send({ error: 'missing' })
  reply.header('Cache-Control', 'public, max-age=86400')
  reply.type('image/jpeg')
  return reply.send(fs.createReadStream(abs))
})

app.get('/qr/:slug', async (req, reply) => {
  const { url, err } = getShare(req.params.slug)
  if (err) return reply.code(err).send({ error: 'not found' })
  const buf = await QRCode.toBuffer(url, { width: 512, margin: 2, errorCorrectionLevel: 'H', color: { dark: '#111111', light: '#ffffff' } })
  reply.header('Cache-Control', 'public, max-age=3600')
  reply.type('image/png').send(buf)
})

app.post('/s/:slug/unlock', async (req, reply) => {
  const { share } = getShare(req.params.slug)
  if (!share || !share.password_hash) return reply.code(404).send({ ok: false })
  const pw = String((req.body && req.body.password) || '')
  if (!pw || sha256(pw) !== share.password_hash) return reply.code(403).send({ ok: false })
  reply.header('Set-Cookie', 'sl_' + share.slug + '=' + share.password_hash + '; Path=/; Max-Age=604800; HttpOnly; SameSite=Lax')
  return { ok: true }
})

app.get('/s/:slug', async (req, reply) => {
  const { share, url, err } = getShare(req.params.slug)
  if (err) return reply.code(err).type('text/plain').send(err === 404 ? '分享不存在' : '分享已过期')

  if (share.password_hash) {
    const cookie = getCookie(req, 'sl_' + share.slug)
    if (cookie !== share.password_hash) {
      return reply.type('text/html; charset=utf-8').send(lockPage(share.slug))
    }
  }

  const files = db.prepare('SELECT * FROM files WHERE share_id=? ORDER BY id').all(share.id)
  const items = files.map(f => '<li class="file"><img class="thumb" src="/thumb/' + share.slug + '/' + f.id + '" alt="" onerror="this.classList.add(\'noimg\')"><div class="meta"><a href="/d/' + share.slug + '/' + f.id + '" download>' + esc(f.filename) + '</a><span class="size">' + humanSize(f.size) + '</span></div></li>').join('') || '<li class="empty">还没有文件</li>'

  reply.type('text/html; charset=utf-8')
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>照片分享</title><style>body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#f5f5f7;color:#1d1d1f}h1{font-size:18px;margin:0 0 16px}.qr{background:#fff;border-radius:12px;padding:16px;text-align:center;margin-bottom:16px}.qr img{width:180px;height:180px;display:block;margin:0 auto 8px}.qr p{margin:0;color:#86868b;font-size:12px;word-break:break-all}ul{list-style:none;padding:0;margin:0}li{background:#fff;border-radius:10px;padding:14px 16px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center}li.file{align-items:center;gap:12px}li.empty{justify-content:center;color:#86868b}.thumb{width:56px;height:56px;border-radius:8px;object-fit:cover;background:#f0f0f0;flex:none}.thumb.noimg{display:none}.meta{display:flex;flex-direction:column;gap:2px;min-width:0}.meta a{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}a{color:#0066cc;text-decoration:none;font-weight:500}.size{color:#86868b;font-size:13px}footer{margin-top:24px;color:#86868b;font-size:12px}</style></head><body><h1>照片分享</h1><div class="qr"><img src="/qr/' + share.slug + '" alt="二维码"><p>' + esc(url) + '</p></div><ul>' + items + '</ul><footer>链接有效期至 ' + new Date(share.expires_at * 1000).toLocaleString('zh-CN') + '</footer></body></html>'
})

app.get('/d/:slug/:fileId', async (req, reply) => {
  const { share, err } = getShare(req.params.slug)
  if (err) return reply.code(err).send({ error: 'not found' })

  const file = db.prepare('SELECT * FROM files WHERE id=? AND share_id=?').get(Number(req.params.fileId), share.id)
  if (!file) return reply.code(404).send({ error: 'file not found' })

  const abs = path.join(DATA, file.storage_key)
  if (!fs.existsSync(abs)) return reply.code(404).send({ error: 'missing on disk' })

  const size = fs.statSync(abs).size
  reply.header('Accept-Ranges', 'bytes')
  reply.header('Content-Type', file.mime || 'application/octet-stream')
  reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(file.filename))

  const range = req.headers.range
  if (!range) {
    reply.header('Content-Length', size)
    return reply.send(fs.createReadStream(abs))
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(range)
  if (!m) return reply.code(416).header('Content-Range', 'bytes */' + size).send()
  let start = m[1] ? parseInt(m[1], 10) : 0
  let end = m[2] ? parseInt(m[2], 10) : size - 1
  if (isNaN(start) || isNaN(end) || start > end || start >= size) {
    return reply.code(416).header('Content-Range', 'bytes */' + size).send()
  }
  reply.code(206)
  reply.header('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
  reply.header('Content-Length', end - start + 1)
  return reply.send(fs.createReadStream(abs, { start, end }))
})

await app.listen({ port: 8788, host: '0.0.0.0' })
