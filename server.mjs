import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import serverEntry from './dist/server/server.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_DIR = path.resolve(__dirname, 'dist/client')
const PORT = Number(process.env.PORT) || 3000
const HOST = process.env.HOST || '0.0.0.0'

const MIME_TYPES = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
}

function tryServeStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  const pathname = new URL(req.url || '/', 'http://localhost').pathname
  if (!pathname || pathname === '/') return false

  const candidate = path.resolve(CLIENT_DIR, `.${pathname}`)
  if (!candidate.startsWith(CLIENT_DIR + path.sep)) return false
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return false

  const ext = path.extname(candidate).toLowerCase()
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': pathname.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  })
  if (req.method === 'HEAD') {
    res.end()
    return true
  }
  fs.createReadStream(candidate).pipe(res)
  return true
}

const server = http.createServer(async (req, res) => {
  try {
    if (tryServeStatic(req, res)) return

    const proto = req.headers['x-forwarded-proto'] || 'http'
    const host = req.headers.host || `localhost:${PORT}`
    const url = `${proto}://${host}${req.url || '/'}`

    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item)
      } else if (v !== undefined) {
        headers.set(k, v)
      }
    }

    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    const request = new Request(url, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      ...(hasBody ? { duplex: 'half' } : {}),
    })

    const response = await serverEntry.fetch(request)

    const outHeaders = {}
    response.headers.forEach((value, key) => {
      outHeaders[key] = value
    })
    res.writeHead(response.status, outHeaders)

    if (!response.body || req.method === 'HEAD') {
      res.end()
      return
    }
    Readable.fromWeb(response.body).pipe(res)
  } catch (err) {
    console.error('Server error:', err)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
    }
    res.end('Internal Server Error')
  }
})

server.listen(PORT, HOST, () => {
  console.log(`Tally Playground listening on http://${HOST}:${PORT}`)
})
