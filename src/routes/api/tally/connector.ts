import { createFileRoute } from '@tanstack/react-router'
import {
  claimNextPendingJob,
  completeJob,
  failJob,
  recordConnectorHeartbeat,
} from '@/lib/tally/queue.server'
import type { ConnectorAction } from '@/lib/tally/types'

const MAX_BODY_BYTES = 5 * 1024 * 1024

interface ConnectorRequestBody {
  action?: ConnectorAction
  tallyConnected?: boolean
  lastError?: string
  jobId?: string
  rawXml?: string
  error?: string
  unknown?: boolean
}

export const Route = createFileRoute('/api/tally/connector')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const contentLength = Number(request.headers.get('content-length') || '0')
          if (contentLength > MAX_BODY_BYTES) {
            return Response.json(
              { ok: false, error: 'Payload exceeds maximum allowed size (5 MB).' },
              { status: 413 },
            )
          }

          const rawText = await request.text()
          if (rawText.length > MAX_BODY_BYTES) {
            return Response.json(
              { ok: false, error: 'Payload exceeds maximum allowed size (5 MB).' },
              { status: 413 },
            )
          }

          let body: ConnectorRequestBody
          try {
            body = JSON.parse(rawText) as ConnectorRequestBody
          } catch {
            return Response.json({ ok: false, error: 'Invalid JSON request body.' }, { status: 400 })
          }

          switch (body.action) {
            case 'heartbeat': {
              const status = await recordConnectorHeartbeat({
                tallyConnected: Boolean(body.tallyConnected),
                lastError: typeof body.lastError === 'string' ? body.lastError : '',
              })
              return Response.json({ ok: true, status })
            }

            case 'claim': {
              const job = await claimNextPendingJob()
              return Response.json({ ok: true, job })
            }

            case 'complete': {
              if (!body.jobId || typeof body.jobId !== 'string') {
                return Response.json({ ok: false, error: 'Missing jobId.' }, { status: 400 })
              }
              if (typeof body.rawXml !== 'string') {
                return Response.json({ ok: false, error: 'Missing rawXml string.' }, { status: 400 })
              }
              const outcome = await completeJob(body.jobId, body.rawXml)
              if (!outcome.found) {
                return Response.json(
                  { ok: false, error: 'Job not found (server may have restarted).' },
                  { status: 404 },
                )
              }
              return Response.json({ ok: true, ...outcome })
            }

            case 'fail': {
              if (!body.jobId || typeof body.jobId !== 'string') {
                return Response.json({ ok: false, error: 'Missing jobId.' }, { status: 400 })
              }
              const outcome = await failJob(
                body.jobId,
                typeof body.error === 'string' ? body.error : 'Connector reported failure.',
                Boolean(body.unknown),
              )
              if (!outcome.found) {
                return Response.json(
                  { ok: false, error: 'Job not found (server may have restarted).' },
                  { status: 404 },
                )
              }
              return Response.json({ ok: true, ...outcome })
            }

            default:
              return Response.json(
                { ok: false, error: 'Invalid action. Use heartbeat, claim, complete, or fail.' },
                { status: 400 },
              )
          }
        } catch (err) {
          return Response.json(
            { ok: false, error: err instanceof Error ? err.message : 'Internal server error.' },
            { status: 500 },
          )
        }
      },
    },
  },
})
