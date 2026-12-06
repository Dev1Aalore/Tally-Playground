import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const distClientDir = path.join(rootDir, 'dist', 'client')
const distServerEntry = path.join(rootDir, 'dist', 'server', 'server.js')
const vercelOutDir = path.join(rootDir, '.vercel', 'output')
const staticDir = path.join(vercelOutDir, 'static')
const funcDir = path.join(vercelOutDir, 'functions', 'index.func')
const tempEntry = path.join(rootDir, 'dist', 'server', '__vercel-entry.mjs')

const entrySource = `import { Readable } from 'node:stream'
import serverEntry from './server.js'

export default async function handler(req, res) {
  try {
    const proto = req.headers['x-forwarded-proto'] || 'https'
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost'
    const url = \`\${proto}://\${host}\${req.url || '/'}\`

    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item)
      } else if (v !== undefined) {
        headers.set(k, v)
      }
    }

    const method = (req.method || 'GET').toUpperCase()
    const hasBody = method !== 'GET' && method !== 'HEAD'
    const request = new Request(url, {
      method,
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

    if (!response.body || method === 'HEAD') {
      res.end()
      return
    }
    Readable.fromWeb(response.body).pipe(res)
  } catch (err) {
    console.error('Vercel handler error:', err)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
    }
    res.end('Internal Server Error')
  }
}
`

await fs.access(distServerEntry)
await fs.rm(vercelOutDir, { recursive: true, force: true })
await fs.mkdir(staticDir, { recursive: true })
await fs.mkdir(funcDir, { recursive: true })

// 1. Copy Vite client build into .vercel/output/static
await fs.cp(distClientDir, staticDir, { recursive: true })

// 2. Bundle TanStack Start SSR/API server + Node adapter into one self-contained ESM function
await fs.writeFile(tempEntry, entrySource, 'utf8')
try {
  await esbuild({
    entryPoints: [tempEntry],
    outfile: path.join(funcDir, 'index.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  })
} finally {
  await fs.rm(tempEntry, { force: true })
}

// 3. Write Vercel Build Output API v3 function & routing manifests
await fs.writeFile(
  path.join(funcDir, 'package.json'),
  JSON.stringify({ type: 'module' }, null, 2),
  'utf8',
)

await fs.writeFile(
  path.join(funcDir, '.vc-config.json'),
  JSON.stringify(
    {
      runtime: 'nodejs22.x',
      handler: 'index.mjs',
      launcherType: 'Nodejs',
      shouldAddHelpers: false,
      supportsResponseStreaming: true,
    },
    null,
    2,
  ),
  'utf8',
)

await fs.writeFile(
  path.join(vercelOutDir, 'config.json'),
  JSON.stringify(
    {
      version: 3,
      routes: [
        {
          src: '^/assets/(.*)$',
          headers: { 'cache-control': 'public, max-age=31536000, immutable' },
          continue: true,
        },
        { handle: 'filesystem' },
        { src: '/(.*)', dest: '/index' },
      ],
    },
    null,
    2,
  ),
  'utf8',
)

console.log('Built Vercel Build Output API v3 bundle in .vercel/output')
