-- Optional persistent queue tables for Vercel serverless production deployment.
-- Run this once in your Supabase SQL Editor, then add SUPABASE_URL and
-- SUPABASE_SERVICE_ROLE_KEY to Vercel Project Settings -> Environment Variables.
-- Locally or on Render/Railway (single Node.js server), this file is NOT required.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS tally_playground_status (
  id text PRIMARY KEY,
  last_seen_at timestamptz,
  tally_connected boolean NOT NULL DEFAULT false,
  last_tally_connected_at timestamptz,
  last_error text NOT NULL DEFAULT ''
);

INSERT INTO tally_playground_status (id, tally_connected, last_error)
VALUES ('default', false, '')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS tally_playground_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company text NOT NULL DEFAULT '',
  operation text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_xml text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'unknown')),
  result jsonb,
  error text,
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_tp_jobs_pending
  ON tally_playground_jobs (created_at ASC)
  WHERE status = 'pending';

CREATE UNIQUE INDEX IF NOT EXISTS uq_tp_jobs_idempotency
  ON tally_playground_jobs (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Atomic single-job claim (prevents duplicate claims and enforces 1 job at a time)
CREATE OR REPLACE FUNCTION claim_next_tally_playground_job()
RETURNS SETOF tally_playground_jobs
LANGUAGE plpgsql
AS $$
DECLARE
  v_in_flight int;
BEGIN
  -- Expire stale processing jobs (>90s): mark writes unknown, reads failed
  UPDATE tally_playground_jobs
  SET status = CASE
        WHEN operation IN (
          'alter_company', 'create_stock_item', 'alter_stock_item',
          'create_customer', 'alter_customer', 'create_sales_order', 'alter_sales_order'
        ) THEN 'unknown'
        ELSE 'failed'
      END,
      error = CASE
        WHEN operation IN (
          'alter_company', 'create_stock_item', 'alter_stock_item',
          'create_customer', 'alter_customer', 'create_sales_order', 'alter_sales_order'
        ) THEN 'Operation timed out while processing in TallyPrime. Result is unknown — verify in TallyPrime before retrying.'
        ELSE 'Read operation timed out waiting for the local connector.'
      END,
      completed_at = now()
  WHERE status = 'processing'
    AND claimed_at < now() - interval '90 seconds';

  -- Clean up finished jobs older than 1 hour
  DELETE FROM tally_playground_jobs
  WHERE status IN ('completed', 'failed', 'unknown')
    AND completed_at < now() - interval '1 hour';

  -- Enforce one active job at a time
  SELECT count(*) INTO v_in_flight
  FROM tally_playground_jobs
  WHERE status = 'processing';

  IF v_in_flight > 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE tally_playground_jobs
  SET status = 'processing',
      claimed_at = now()
  WHERE id = (
    SELECT id
    FROM tally_playground_jobs
    WHERE status = 'pending'
    ORDER BY created_at ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1
  )
  RETURNING *;
END;
$$;

-- Keep tables private from browser anon/authenticated keys (service_role bypasses RLS)
ALTER TABLE tally_playground_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE tally_playground_jobs ENABLE ROW LEVEL SECURITY;
