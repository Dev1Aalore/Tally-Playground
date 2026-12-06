import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Simple configuration — pass URL as CLI arg, set APP_URL env var, or edit default below.
const APP_URL = (
  process.argv[2] ||
  process.env.APP_URL ||
  'https://tally-playground-vi3a.onrender.com'
).replace(/\/+$/, '')
const TALLY_URL = process.env.TALLY_URL || 'http://127.0.0.1:9000'
const POLL_INTERVAL = Number(process.env.POLL_INTERVAL) || 3000

const API_TIMEOUT_MS = 10_000
const TALLY_PING_TIMEOUT_MS = 4_000
const TALLY_JOB_TIMEOUT_MS = 30_000
const MAX_REQUEST_BYTES = 1024 * 1024
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024

const ALLOWED_OPERATIONS = new Set([
  'test_connection',
  'list_companies',
  'alter_company',
  'list_stock_groups',
  'list_units',
  'list_stock_items',
  'create_stock_item',
  'alter_stock_item',
  'list_ledger_groups',
  'list_customers',
  'create_customer',
  'alter_customer',
  'list_sales_ledgers',
  'list_godowns',
  'check_sales_order_enabled',
  'list_sales_orders',
  'create_sales_order',
  'alter_sales_order',
])

const CONNECTION_TEST_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>List of Companies</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
    </DESC>
  </BODY>
</ENVELOPE>`

function ts() {
  return new Date().toLocaleTimeString('en-GB', { hour12: false })
}

function log(message) {
  console.log(`[${ts()}] ${message}`)
}

export function assertLocalTallyUrl(urlStr) {
  let parsed
  try {
    parsed = new URL(urlStr)
  } catch {
    throw new Error(`Invalid TALLY_URL: ${urlStr}`)
  }
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
  if (parsed.protocol !== 'http:' || !allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-local TALLY_URL (${urlStr}). TallyPrime must be accessed on local 127.0.0.1 / localhost.`,
    )
  }
  return parsed.toString()
}

export function decodeTallyBuffer(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer)
  if (bytes.byteLength > MAX_RESPONSE_BYTES) {
    throw new Error(`TallyPrime response exceeded ${MAX_RESPONSE_BYTES} bytes limit.`)
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  }
  return new TextDecoder('utf-8').decode(bytes)
}

function getErrorCode(err) {
  return err?.cause?.code || err?.code || ''
}

function isConnectionRefused(err) {
  const code = String(getErrorCode(err))
  const msg = String(err?.message || '')
  return code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(msg)
}

function isTimeoutError(err) {
  const name = String(err?.name || '')
  const code = String(getErrorCode(err))
  return name === 'TimeoutError' || name === 'AbortError' || code === 'UND_ERR_HEADERS_TIMEOUT'
}

export async function postToTally(tallyUrl, xml, timeoutMs) {
  if (typeof xml !== 'string' || !xml.trim()) {
    throw new Error('Refusing to send empty XML to TallyPrime.')
  }
  const trimmed = xml.trim()
  if (!trimmed.startsWith('<?xml') && !trimmed.startsWith('<ENVELOPE')) {
    throw new Error('Refusing invalid XML envelope.')
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_REQUEST_BYTES) {
    throw new Error('XML request exceeds maximum allowed size (1 MB).')
  }

  const res = await fetch(tallyUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset=utf-8' },
    body: trimmed,
    signal: AbortSignal.timeout(timeoutMs),
  })

  if (!res.ok) {
    throw new Error(`TallyPrime returned HTTP ${res.status}.`)
  }

  const rawXml = decodeTallyBuffer(await res.arrayBuffer())
  if (!rawXml.trim()) {
    throw new Error('TallyPrime returned an empty response body.')
  }
  return rawXml
}

export async function checkLocalTally(tallyUrl) {
  try {
    const rawXml = await postToTally(tallyUrl, CONNECTION_TEST_XML, TALLY_PING_TIMEOUT_MS)
    if (!/<ENVELOPE[\s>]/i.test(rawXml) && !/<RESPONSE[\s>]/i.test(rawXml)) {
      return {
        connected: false,
        error: `Unexpected non-XML response on ${tallyUrl}. Verify TallyPrime XML server port.`,
      }
    }
    return { connected: true, error: '' }
  } catch (err) {
    if (isConnectionRefused(err)) {
      return {
        connected: false,
        error: `Cannot connect to TallyPrime at ${tallyUrl}. Ensure TallyPrime is running and port 9000 is enabled.`,
      }
    }
    if (isTimeoutError(err)) {
      return {
        connected: false,
        error: `TallyPrime at ${tallyUrl} did not respond within ${TALLY_PING_TIMEOUT_MS / 1000}s.`,
      }
    }
    return {
      connected: false,
      error: `TallyPrime check failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export function createConnectorRunner(config = {}) {
  const appUrl = (config.appUrl || APP_URL).replace(/\/+$/, '')
  const tallyUrl = assertLocalTallyUrl(config.tallyUrl || TALLY_URL)
  const pollInterval = Number(config.pollInterval) || POLL_INTERVAL
  const endpoint = `${appUrl}/api/tally/connector`
  const quiet = Boolean(config.quiet)

  const emit = (msg) => {
    if (!quiet) log(msg)
  }

  let running = false
  let timer = null
  let lastWebsiteState = null
  let lastTallyState = null
  let pendingDelivery = null
  const executedJobIds = new Set()

  function rememberJob(jobId) {
    executedJobIds.add(jobId)
    if (executedJobIds.size > 500) {
      const oldest = executedJobIds.values().next().value
      if (oldest) executedJobIds.delete(oldest)
    }
  }

  async function callApi(payload) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    })

    let json = null
    try {
      json = await res.json()
    } catch {
      // Non-JSON server error (e.g., proxy 502)
    }

    if (res.status === 404) {
      return { status: 404, ok: false, data: json }
    }
    if (!res.ok) {
      throw new Error(json?.error || `Website returned HTTP ${res.status}`)
    }
    return { status: res.status, ok: true, data: json }
  }

  async function flushPendingDelivery() {
    if (!pendingDelivery) return true

    try {
      const res = await callApi(pendingDelivery)
      if (res.status === 404) {
        emit(`Result for job ${pendingDelivery.jobId} dropped (website restarted).`)
      } else {
        emit(`Delivered cached result for job ${pendingDelivery.jobId} without re-executing Tally.`)
      }
      pendingDelivery = null
      return true
    } catch (err) {
      emit(
        `Could not deliver result for job ${pendingDelivery.jobId} (${err instanceof Error ? err.message : String(err)}). Will retry delivery next cycle.`,
      )
      return false
    }
  }

  async function runOnce() {
    // 1. Retry any undelivered Tally response before claiming a new job (never re-runs Tally)
    const delivered = await flushPendingDelivery()
    if (!delivered) return

    // 2. Verify real local TallyPrime connectivity via XML read request
    const tallyCheck = await checkLocalTally(tallyUrl)
    if (tallyCheck.connected !== lastTallyState) {
      lastTallyState = tallyCheck.connected
      emit(tallyCheck.connected ? `Tally connected (${tallyUrl})` : `Tally disconnected: ${tallyCheck.error}`)
    }

    // 3. Send heartbeat to hosted website
    try {
      await callApi({
        action: 'heartbeat',
        tallyConnected: tallyCheck.connected,
        lastError: tallyCheck.error,
      })
      if (lastWebsiteState !== true) {
        lastWebsiteState = true
        emit(`Website connected (${appUrl})`)
      }
    } catch (err) {
      if (lastWebsiteState !== false) {
        lastWebsiteState = false
        emit(`Website unavailable (${appUrl}): ${err instanceof Error ? err.message : String(err)}`)
      }
      return
    }

    // 4. Claim at most one pending job
    let claimRes
    try {
      claimRes = await callApi({ action: 'claim' })
    } catch (err) {
      emit(`Job poll failed: ${err instanceof Error ? err.message : String(err)}`)
      return
    }

    const job = claimRes.data?.job
    if (!job) return

    emit(`Job received: ${job.id} (${job.operation})`)

    if (!ALLOWED_OPERATIONS.has(job.operation)) {
      pendingDelivery = {
        action: 'fail',
        jobId: job.id,
        error: `Rejected unsupported operation: ${job.operation}`,
        unknown: false,
      }
      await flushPendingDelivery()
      return
    }

    if (executedJobIds.has(job.id)) {
      emit(`Skipping duplicate execution for already-processed job ${job.id}`)
      return
    }

    rememberJob(job.id)

    // 5. Execute XML against local TallyPrime
    try {
      const rawXml = await postToTally(tallyUrl, job.xml, TALLY_JOB_TIMEOUT_MS)
      emit(`Job completed in Tally: ${job.id} (${job.operation})`)
      pendingDelivery = {
        action: 'complete',
        jobId: job.id,
        rawXml,
      }
    } catch (err) {
      const refused = isConnectionRefused(err)
      const isUnknownWrite = Boolean(job.isWrite) && !refused
      const errorMessage = refused
        ? `Cannot connect to TallyPrime at ${tallyUrl}. Ensure TallyPrime is open and port 9000 is enabled.`
        : isUnknownWrite
          ? `Write operation timed out or dropped after sending to TallyPrime (${err instanceof Error ? err.message : String(err)}). Result unknown — verify in TallyPrime before retrying.`
          : `TallyPrime request failed: ${err instanceof Error ? err.message : String(err)}`

      emit(`Job ${isUnknownWrite ? 'unknown' : 'failed'}: ${job.id} — ${errorMessage}`)
      pendingDelivery = {
        action: 'fail',
        jobId: job.id,
        error: errorMessage,
        unknown: isUnknownWrite,
      }
    }

    // 6. Send response back to hosted website (cached for retry if website drops)
    await flushPendingDelivery()
  }

  function scheduleNext() {
    if (!running) return
    timer = setTimeout(async () => {
      try {
        await runOnce()
      } catch (err) {
        emit(`Unexpected connector error: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        scheduleNext()
      }
    }, pollInterval)
  }

  return {
    runOnce,
    start() {
      if (running) return
      running = true
      emit('===================================================')
      emit('Tally Playground Local Connector started')
      emit(`Website:  ${appUrl}`)
      emit(`Tally:    ${tallyUrl}`)
      emit(`Interval: ${pollInterval}ms`)
      emit('Waiting for jobs...')
      emit('===================================================')
      runOnce()
        .catch((err) => emit(`Initial cycle error: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => scheduleNext())
    },
    stop() {
      running = false
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
if (isMain) {
  const runner = createConnectorRunner()
  runner.start()

  const shutdown = () => {
    log('Connector stopping...')
    runner.stop()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
