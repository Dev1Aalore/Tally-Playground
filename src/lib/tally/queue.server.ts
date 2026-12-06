import crypto from 'node:crypto'
import {
  isTallyOperation,
  isWriteOperation,
  validateOperationPayload,
  type ConnectorStatusSnapshot,
  type TallyJob,
  type TallyOperation,
  type TallyResult,
} from './types'
import { buildTallyRequestXml } from './xml'
import { parseTallyResponse } from './response'

const CONNECTOR_ONLINE_MS = 12_000
const STALE_PROCESSING_MS = 90_000
const COMPLETED_JOB_TTL_MS = 10 * 60 * 1000
const MAX_STORED_JOBS = 150
const MAX_DEBUG_XML_CHARS = 120_000

// ---------------- Optional Supabase REST Backend (Zero extra npm packages) ----------------

function getSupabaseConfig(): { url: string; key: string } | null {
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '')
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
  if (!url || !key) return null
  return { url, key }
}

async function sbFetch<T>(
  cfg: { url: string; key: string },
  pathAndQuery: string,
  init?: RequestInit & { prefer?: string },
): Promise<T> {
  const headers: Record<string, string> = {
    apikey: cfg.key,
    Authorization: `Bearer ${cfg.key}`,
    'Content-Type': 'application/json',
  }
  if (init?.prefer) headers.Prefer = init.prefer

  const res = await fetch(`${cfg.url}/rest/v1/${pathAndQuery}`, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  })

  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`Supabase storage error (${res.status}): ${errText.slice(0, 240)}`)
  }

  const text = await res.text()
  return (text ? JSON.parse(text) : null) as T
}

interface SbJobRow {
  id: string
  company: string
  operation: TallyOperation
  payload: Record<string, unknown>
  request_xml: string
  status: TallyJob['status']
  result: TallyResult | null
  error: string | null
  idempotency_key: string | null
  created_at: string
  claimed_at: string | null
  completed_at: string | null
}

interface SbStatusRow {
  id: string
  last_seen_at: string | null
  tally_connected: boolean
  last_tally_connected_at: string | null
  last_error: string
}

function mapSbJob(row: SbJobRow): TallyJob {
  return {
    id: row.id,
    company: row.company || '',
    operation: row.operation,
    payload: row.payload || {},
    requestXml: row.request_xml,
    status: row.status,
    result: row.result ?? undefined,
    error: row.error ?? undefined,
    idempotencyKey: row.idempotency_key ?? undefined,
    createdAt: Date.parse(row.created_at) || Date.now(),
    claimedAt: row.claimed_at ? Date.parse(row.claimed_at) : undefined,
    completedAt: row.completed_at ? Date.parse(row.completed_at) : undefined,
  }
}

// ---------------- Default In-Memory Store (Local / Render / Railway) ----------------

interface QueueStore {
  jobs: Map<string, TallyJob>
  idempotencyIndex: Map<string, string>
  connectorStatus: {
    lastSeen: number
    tallyConnected: boolean
    lastTallyConnectedAt: number
    lastError: string
  }
}

const GLOBAL_STORE_KEY = '__tallyPlaygroundQueueStore__'

function getStore(): QueueStore {
  const g = globalThis as Record<string, unknown>
  if (!g[GLOBAL_STORE_KEY]) {
    g[GLOBAL_STORE_KEY] = {
      jobs: new Map<string, TallyJob>(),
      idempotencyIndex: new Map<string, string>(),
      connectorStatus: {
        lastSeen: 0,
        tallyConnected: false,
        lastTallyConnectedAt: 0,
        lastError: '',
      },
    } satisfies QueueStore
  }
  return g[GLOBAL_STORE_KEY] as QueueStore
}

function expireStaleProcessingJobs(store: QueueStore, now: number): void {
  for (const job of store.jobs.values()) {
    if (job.status === 'processing' && job.claimedAt && now - job.claimedAt > STALE_PROCESSING_MS) {
      if (isWriteOperation(job.operation)) {
        job.status = 'unknown'
        job.error =
          'Operation timed out while processing in TallyPrime. Result is unknown — verify the record in TallyPrime before retrying.'
      } else {
        job.status = 'failed'
        job.error = 'Read operation timed out waiting for the local connector response.'
      }
      job.completedAt = now
    }
  }
}

function pruneOldJobs(store: QueueStore, now: number): void {
  for (const [id, job] of store.jobs.entries()) {
    const isFinished =
      job.status === 'completed' || job.status === 'failed' || job.status === 'unknown'
    if (isFinished && job.completedAt && now - job.completedAt > COMPLETED_JOB_TTL_MS) {
      store.jobs.delete(id)
      if (job.idempotencyKey) {
        store.idempotencyIndex.delete(job.idempotencyKey)
      }
    }
  }

  if (store.jobs.size > MAX_STORED_JOBS) {
    const sorted = Array.from(store.jobs.values()).sort((a, b) => a.createdAt - b.createdAt)
    for (const job of sorted) {
      if (store.jobs.size <= MAX_STORED_JOBS) break
      if (job.status !== 'pending' && job.status !== 'processing') {
        store.jobs.delete(job.id)
        if (job.idempotencyKey) {
          store.idempotencyIndex.delete(job.idempotencyKey)
        }
      }
    }
  }
}

function buildStatusSnapshot(
  lastSeen: number,
  tallyConnected: boolean,
  lastTallyConnectedAt: number,
  lastError: string,
  storageMode: 'memory' | 'supabase',
): ConnectorStatusSnapshot {
  const online = lastSeen > 0 && Date.now() - lastSeen <= CONNECTOR_ONLINE_MS
  return {
    online,
    lastSeen,
    tallyConnected: online && tallyConnected,
    lastTallyConnectedAt,
    lastError: online
      ? lastError
      : lastSeen === 0
        ? 'Local connector has not connected yet. Run `node connector/tally-connector.mjs <APP_URL>` on the Windows PC with TallyPrime.'
        : 'Local connector is offline (heartbeat timed out). Check that `tally-connector.mjs` is running.',
    storageMode,
    serverlessMemoryWarning: storageMode === 'memory' && process.env.VERCEL === '1',
  }
}

// ---------------- Public Queue API ----------------

export async function enqueueJob(input: {
  operation: unknown
  company?: string
  payload?: unknown
  idempotencyKey?: string
}): Promise<{ job: TallyJob; deduplicated: boolean }> {
  if (!isTallyOperation(input.operation)) {
    throw new Error('Unsupported Tally operation.')
  }

  const operation: TallyOperation = input.operation
  const company = typeof input.company === 'string' ? input.company.trim() : ''
  const validatedPayload = validateOperationPayload(operation, company, input.payload)
  const idempotencyKey =
    typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim().slice(0, 128)
      : undefined
  const requestXml = buildTallyRequestXml(operation, company, validatedPayload)

  const sb = getSupabaseConfig()
  if (sb) {
    if (idempotencyKey) {
      const existing = await sbFetch<SbJobRow[]>(
        sb,
        `tally_playground_jobs?idempotency_key=eq.${encodeURIComponent(idempotencyKey)}&limit=1`,
      )
      if (existing?.[0]) {
        return { job: mapSbJob(existing[0]), deduplicated: true }
      }
    }

    const inserted = await sbFetch<SbJobRow[]>(sb, 'tally_playground_jobs', {
      method: 'POST',
      prefer: 'return=representation',
      body: JSON.stringify({
        company,
        operation,
        payload: validatedPayload,
        request_xml: requestXml,
        status: 'pending',
        idempotency_key: idempotencyKey ?? null,
      }),
    })
    if (!inserted?.[0]) throw new Error('Failed to create job in Supabase.')
    return { job: mapSbJob(inserted[0]), deduplicated: false }
  }

  const store = getStore()
  const now = Date.now()
  expireStaleProcessingJobs(store, now)
  pruneOldJobs(store, now)

  if (idempotencyKey) {
    const existingId = store.idempotencyIndex.get(idempotencyKey)
    if (existingId) {
      const existing = store.jobs.get(existingId)
      if (existing) {
        return { job: existing, deduplicated: true }
      }
      store.idempotencyIndex.delete(idempotencyKey)
    }
  }

  const job: TallyJob = {
    id: crypto.randomUUID(),
    company,
    operation,
    payload: validatedPayload,
    requestXml,
    status: 'pending',
    idempotencyKey,
    createdAt: now,
  }

  store.jobs.set(job.id, job)
  if (idempotencyKey) {
    store.idempotencyIndex.set(idempotencyKey, job.id)
  }

  return { job, deduplicated: false }
}

export async function getJob(jobId: string): Promise<TallyJob | null> {
  const sb = getSupabaseConfig()
  if (sb) {
    const rows = await sbFetch<SbJobRow[]>(
      sb,
      `tally_playground_jobs?id=eq.${encodeURIComponent(jobId)}&limit=1`,
    )
    const row = rows?.[0]
    if (!row) return null
    const job = mapSbJob(row)
    if (
      job.status === 'processing' &&
      job.claimedAt &&
      Date.now() - job.claimedAt > STALE_PROCESSING_MS
    ) {
      const isWrite = isWriteOperation(job.operation)
      const nextStatus: TallyJob['status'] = isWrite ? 'unknown' : 'failed'
      const msg = isWrite
        ? 'Operation timed out while processing in TallyPrime. Result is unknown — verify in TallyPrime before retrying.'
        : 'Read operation timed out waiting for the local connector response.'
      await sbFetch(
        sb,
        `tally_playground_jobs?id=eq.${encodeURIComponent(jobId)}&status=eq.processing`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            status: nextStatus,
            error: msg,
            completed_at: new Date().toISOString(),
          }),
        },
      )
      job.status = nextStatus
      job.error = msg
    }
    return job
  }

  const store = getStore()
  expireStaleProcessingJobs(store, Date.now())
  return store.jobs.get(jobId) ?? null
}

export async function recordConnectorHeartbeat(input: {
  tallyConnected: boolean
  lastError?: string
}): Promise<ConnectorStatusSnapshot> {
  const nowIso = new Date().toISOString()
  const cleanError = typeof input.lastError === 'string' ? input.lastError.slice(0, 400) : ''

  const sb = getSupabaseConfig()
  if (sb) {
    const patch: Record<string, unknown> = {
      id: 'default',
      last_seen_at: nowIso,
      tally_connected: Boolean(input.tallyConnected),
      last_error: cleanError,
    }
    if (input.tallyConnected) {
      patch.last_tally_connected_at = nowIso
    }
    await sbFetch(sb, 'tally_playground_status?on_conflict=id', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: JSON.stringify(patch),
    })
    return getConnectorStatusSnapshot()
  }

  const store = getStore()
  const now = Date.now()
  store.connectorStatus.lastSeen = now
  store.connectorStatus.tallyConnected = Boolean(input.tallyConnected)
  store.connectorStatus.lastError = cleanError
  if (input.tallyConnected) {
    store.connectorStatus.lastTallyConnectedAt = now
  }
  return getConnectorStatusSnapshot()
}

export async function getConnectorStatusSnapshot(): Promise<ConnectorStatusSnapshot> {
  const sb = getSupabaseConfig()
  if (sb) {
    const rows = await sbFetch<SbStatusRow[]>(sb, 'tally_playground_status?id=eq.default&limit=1')
    const row = rows?.[0]
    const lastSeen = row?.last_seen_at ? Date.parse(row.last_seen_at) : 0
    const lastTallyOk = row?.last_tally_connected_at ? Date.parse(row.last_tally_connected_at) : 0
    return buildStatusSnapshot(
      lastSeen,
      Boolean(row?.tally_connected),
      lastTallyOk,
      row?.last_error || '',
      'supabase',
    )
  }

  const store = getStore()
  expireStaleProcessingJobs(store, Date.now())
  const { lastSeen, tallyConnected, lastTallyConnectedAt, lastError } = store.connectorStatus
  return buildStatusSnapshot(lastSeen, tallyConnected, lastTallyConnectedAt, lastError, 'memory')
}

export async function claimNextPendingJob(): Promise<{
  id: string
  operation: TallyOperation
  company: string
  isWrite: boolean
  xml: string
} | null> {
  const sb = getSupabaseConfig()
  if (sb) {
    const rows = await sbFetch<SbJobRow[]>(sb, 'rpc/claim_next_tally_playground_job', {
      method: 'POST',
      body: '{}',
    })
    const claimed = rows?.[0]
    if (!claimed) return null
    return {
      id: claimed.id,
      operation: claimed.operation,
      company: claimed.company || '',
      isWrite: isWriteOperation(claimed.operation),
      xml: claimed.request_xml,
    }
  }

  const store = getStore()
  const now = Date.now()
  store.connectorStatus.lastSeen = now
  expireStaleProcessingJobs(store, now)
  pruneOldJobs(store, now)

  for (const job of store.jobs.values()) {
    if (job.status === 'processing') {
      return null
    }
  }

  let oldest: TallyJob | null = null
  for (const job of store.jobs.values()) {
    if (job.status === 'pending') {
      if (!oldest || job.createdAt < oldest.createdAt) {
        oldest = job
      }
    }
  }

  if (!oldest) return null

  oldest.status = 'processing'
  oldest.claimedAt = now

  return {
    id: oldest.id,
    operation: oldest.operation,
    company: oldest.company,
    isWrite: isWriteOperation(oldest.operation),
    xml: oldest.requestXml,
  }
}

export async function completeJob(
  jobId: string,
  rawXml: string,
): Promise<{ found: boolean; alreadyFinished?: boolean; status?: TallyJob['status'] }> {
  const sb = getSupabaseConfig()
  if (sb) {
    const rows = await sbFetch<SbJobRow[]>(
      sb,
      `tally_playground_jobs?id=eq.${encodeURIComponent(jobId)}&limit=1`,
    )
    const row = rows?.[0]
    if (!row) return { found: false }
    if (row.status === 'completed' || row.status === 'failed' || row.status === 'unknown') {
      return { found: true, alreadyFinished: true, status: row.status }
    }

    const parsed = parseTallyResponse(row.operation, rawXml)
    const debugXml =
      rawXml.length > MAX_DEBUG_XML_CHARS
        ? `${rawXml.slice(0, MAX_DEBUG_XML_CHARS)}\n<!-- Truncated for display (${rawXml.length} chars total) -->`
        : rawXml

    const result: TallyResult = {
      success: parsed.success,
      message: parsed.message,
      data: parsed.data,
      rawXml: debugXml,
    }
    const nextStatus: TallyJob['status'] = parsed.success ? 'completed' : 'failed'

    await sbFetch(sb, `tally_playground_jobs?id=eq.${encodeURIComponent(jobId)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        status: nextStatus,
        result,
        error: parsed.success ? null : parsed.message,
        completed_at: new Date().toISOString(),
      }),
    })

    if (parsed.success) {
      await recordConnectorHeartbeat({ tallyConnected: true, lastError: '' })
    }
    return { found: true, status: nextStatus }
  }

  const store = getStore()
  const now = Date.now()
  store.connectorStatus.lastSeen = now

  const job = store.jobs.get(jobId)
  if (!job) return { found: false }

  if (job.status === 'completed' || job.status === 'failed' || job.status === 'unknown') {
    return { found: true, alreadyFinished: true, status: job.status }
  }

  const parsed = parseTallyResponse(job.operation, rawXml)
  const debugXml =
    rawXml.length > MAX_DEBUG_XML_CHARS
      ? `${rawXml.slice(0, MAX_DEBUG_XML_CHARS)}\n<!-- Truncated for display (${rawXml.length} chars total) -->`
      : rawXml

  job.result = {
    success: parsed.success,
    message: parsed.message,
    data: parsed.data,
    rawXml: debugXml,
  }
  job.status = parsed.success ? 'completed' : 'failed'
  job.error = parsed.success ? undefined : parsed.message
  job.completedAt = now

  if (parsed.success) {
    store.connectorStatus.tallyConnected = true
    store.connectorStatus.lastTallyConnectedAt = now
    store.connectorStatus.lastError = ''
  }

  pruneOldJobs(store, now)
  return { found: true, status: job.status }
}

export async function failJob(
  jobId: string,
  errorMessage: string,
  unknown = false,
): Promise<{ found: boolean; alreadyFinished?: boolean; status?: TallyJob['status'] }> {
  const cleanError = (errorMessage || 'Connector failed to execute Tally request.').slice(0, 600)

  const sb = getSupabaseConfig()
  if (sb) {
    const rows = await sbFetch<SbJobRow[]>(
      sb,
      `tally_playground_jobs?id=eq.${encodeURIComponent(jobId)}&limit=1`,
    )
    const row = rows?.[0]
    if (!row) return { found: false }
    if (row.status === 'completed' || row.status === 'failed' || row.status === 'unknown') {
      return { found: true, alreadyFinished: true, status: row.status }
    }

    const isUnknown = Boolean(unknown) && isWriteOperation(row.operation)
    const nextStatus: TallyJob['status'] = isUnknown ? 'unknown' : 'failed'

    await sbFetch(sb, `tally_playground_jobs?id=eq.${encodeURIComponent(jobId)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        status: nextStatus,
        error: cleanError,
        result: { success: false, message: cleanError },
        completed_at: new Date().toISOString(),
      }),
    })

    if (!isUnknown && /econnrefused|not running|port 9000|unreachable/i.test(cleanError)) {
      await recordConnectorHeartbeat({ tallyConnected: false, lastError: cleanError })
    }
    return { found: true, status: nextStatus }
  }

  const store = getStore()
  const now = Date.now()
  store.connectorStatus.lastSeen = now

  const job = store.jobs.get(jobId)
  if (!job) return { found: false }

  if (job.status === 'completed' || job.status === 'failed' || job.status === 'unknown') {
    return { found: true, alreadyFinished: true, status: job.status }
  }

  const isUnknown = Boolean(unknown) && isWriteOperation(job.operation)

  job.status = isUnknown ? 'unknown' : 'failed'
  job.error = cleanError
  job.result = {
    success: false,
    message: cleanError,
  }
  job.completedAt = now

  if (!isUnknown && /econnrefused|not running|port 9000|unreachable/i.test(cleanError)) {
    store.connectorStatus.tallyConnected = false
    store.connectorStatus.lastError = cleanError
  }

  pruneOldJobs(store, now)
  return { found: true, status: job.status }
}

export function resetQueueForTests(): void {
  const store = getStore()
  store.jobs.clear()
  store.idempotencyIndex.clear()
  store.connectorStatus = {
    lastSeen: 0,
    tallyConnected: false,
    lastTallyConnectedAt: 0,
    lastError: '',
  }
}
