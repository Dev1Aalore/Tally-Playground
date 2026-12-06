import { createServerFn } from '@tanstack/react-start'
import {
  enqueueJob,
  getConnectorStatusSnapshot,
  getJob,
} from '@/lib/tally/queue.server'
import type {
  ConnectorStatusSnapshot,
  JobStatus,
  TallyOperation,
  TallyResult,
} from '@/lib/tally/types'

export interface CreateJobInput {
  operation: TallyOperation
  company?: string
  payload?: Record<string, unknown>
  idempotencyKey?: string
}

export interface CreateJobResponse {
  jobId: string
  status: JobStatus
  operation: TallyOperation
  requestXml: string
  deduplicated: boolean
}

export interface JobStatusResponse {
  found: boolean
  jobId: string
  status: JobStatus | 'missing'
  operation?: TallyOperation
  requestXml?: string
  result?: TallyResult
  error?: string
}

export const createTallyJob = createServerFn({ method: 'POST' })
  .validator((input: CreateJobInput) => input)
  .handler(async ({ data }): Promise<CreateJobResponse> => {
    const { job, deduplicated } = await enqueueJob({
      operation: data.operation,
      company: data.company,
      payload: data.payload,
      idempotencyKey: data.idempotencyKey,
    })

    return {
      jobId: job.id,
      status: job.status,
      operation: job.operation,
      requestXml: job.requestXml,
      deduplicated,
    }
  })

export const getTallyJobStatus = createServerFn({ method: 'GET' })
  .validator((input: { jobId: string }) => input)
  .handler(async ({ data }): Promise<JobStatusResponse> => {
    const job = await getJob(data.jobId)
    if (!job) {
      return {
        found: false,
        jobId: data.jobId,
        status: 'missing',
        error:
          'Job was not found in server memory (the server may have restarted). Verify in TallyPrime before retrying any write operation.',
      }
    }

    return {
      found: true,
      jobId: job.id,
      status: job.status,
      operation: job.operation,
      requestXml: job.requestXml,
      result: job.result,
      error: job.error,
    }
  })

export const getConnectorStatus = createServerFn({ method: 'GET' }).handler(
  async (): Promise<ConnectorStatusSnapshot> => {
    return getConnectorStatusSnapshot()
  },
)
