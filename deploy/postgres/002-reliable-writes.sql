BEGIN;
SELECT pg_advisory_xact_lock(20771211);
ALTER TABLE vehicle_telemetry ADD COLUMN IF NOT EXISTS event_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicle_telemetry_event_id ON vehicle_telemetry(event_id);
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS event_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_event_id ON alerts(event_id);
CREATE TABLE IF NOT EXISTS dispatch_command_acks (
  command_id TEXT NOT NULL,
  vehicle_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected', 'completed', 'failed')),
  PRIMARY KEY (command_id, vehicle_id)
);
ALTER TABLE dispatch_command_acks DROP CONSTRAINT IF EXISTS dispatch_command_acks_status_check;
ALTER TABLE dispatch_command_acks ADD CONSTRAINT dispatch_command_acks_status_check
  CHECK (status IN ('accepted', 'rejected', 'completed', 'failed', 'cancelled'));
CREATE TABLE IF NOT EXISTS dispatch_task_outbox (
  task_id TEXT PRIMARY KEY,
  request JSONB NOT NULL,
  envelope JSONB NOT NULL,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ
);
ALTER TABLE dispatch_task_outbox ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE dispatch_task_outbox ADD COLUMN IF NOT EXISTS dispatch_started_at TIMESTAMPTZ;
ALTER TABLE dispatch_task_outbox ADD COLUMN IF NOT EXISTS cancel_envelope JSONB;
ALTER TABLE dispatch_task_outbox ADD COLUMN IF NOT EXISTS cancel_expires_at TIMESTAMPTZ;
ALTER TABLE dispatch_task_outbox ADD COLUMN IF NOT EXISTS cancel_published_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_dispatch_task_outbox_cancel_pending
  ON dispatch_task_outbox(cancel_expires_at, task_id)
  WHERE cancel_envelope IS NOT NULL AND cancel_published_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_dispatch_task_outbox_pending
  ON dispatch_task_outbox(queued_at, task_id) WHERE published_at IS NULL;
COMMIT;
