import crypto from 'node:crypto'
import {
  isTallyOperation,
  isWriteOperation,
  validateOperationPayload,
  type ConnectorStatusSnapshot,
  type TallyJob,
  type TallyOperation,
} from './types'
import { buildTallyRequestXml } from './xml'
import { parseTallyResponse } from './response'

const CONNECTOR_ONLINE_MS = 12_000
const STALE_PROCESSING_MS = 90_000
const COMPLETED_JOB_TTL_MS = 10 * 60 * 1000
const MAX_STORED_JOBS = 150
const MAX_DEBUG_XML_CHARS = 120_000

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

  // Hard cap to prevent unbounded memory growth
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

export function enqueueJob(input: {
  operation: unknown
  company?: string
  payload?: unknown
  idempotencyKey?: string
}): { job: TallyJob; deduplicated: boolean } {
  const store = getStore()
  const now = Date.now()
  expireStaleProcessingJobs(store, now)
  pruneOldJobs(store, now)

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

  const requestXml = buildTallyRequestXml(operation, company, validatedPayload)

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

export function getJob(jobId: string): TallyJob | null {
  const store = getStore()
  expireStaleProcessingJobs(store, Date.now())
  return store.jobs.get(jobId) ?? null
}

export function recordConnectorHeartbeat(input: {
  tallyConnected: boolean
  lastError?: string
}): ConnectorStatusSnapshot {
  const store = getStore()
  const now = Date.now()
  store.connectorStatus.lastSeen = now
  store.connectorStatus.tallyConnected = Boolean(input.tallyConnected)
  store.connectorStatus.lastError = typeof input.lastError === 'string' ? input.lastError.slice(0, 400) : ''
  if (input.tallyConnected) {
    store.connectorStatus.lastTallyConnectedAt = now
  }
  return getConnectorStatusSnapshot()
}

export function getConnectorStatusSnapshot(): ConnectorStatusSnapshot {
  const store = getStore()
  const now = Date.now()
  expireStaleProcessingJobs(store, now)
  const { lastSeen, tallyConnected, lastTallyConnectedAt, lastError } = store.connectorStatus
  const online = lastSeen > 0 && now - lastSeen <= CONNECTOR_ONLINE_MS

  return {
    online,
    lastSeen,
    tallyConnected: online && tallyConnected,
    lastTallyConnectedAt,
    lastError: online
      ? lastError
      : lastSeen === 0
        ? 'Local connector has not connected yet. Run `node connector/tally-connector.mjs` on the Windows PC with TallyPrime.'
        : 'Local connector is offline (heartbeat timed out). Check that `tally-connector.mjs` is running.',
  }
}

export function claimNextPendingJob(): {
  id: string
  operation: TallyOperation
  company: string
  isWrite: boolean
  xml: string
} | null {
  const store = getStore()
  const now = Date.now()
  store.connectorStatus.lastSeen = now
  expireStaleProcessingJobs(store, now)
  pruneOldJobs(store, now)

  // Process only one job at a time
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

export function completeJob(
  jobId: string,
  rawXml: string,
): { found: boolean; alreadyFinished?: boolean; status?: TallyJob['status'] } {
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

export function failJob(
  jobId: string,
  errorMessage: string,
  unknown = false,
): { found: boolean; alreadyFinished?: boolean; status?: TallyJob['status'] } {
  const store = getStore()
  const now = Date.now()
  store.connectorStatus.lastSeen = now

  const job = store.jobs.get(jobId)
  if (!job) return { found: false }

  if (job.status === 'completed' || job.status === 'failed' || job.status === 'unknown') {
    return { found: true, alreadyFinished: true, status: job.status }
  }

  const isUnknown = Boolean(unknown) && isWriteOperation(job.operation)
  const cleanError = (errorMessage || 'Connector failed to execute Tally request.').slice(0, 600)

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
