-- Render jobs for server-side export (ADR-0018 §6). The worker claims the
-- oldest pending job, renders it with oxidaw-render and uploads the result
-- to object storage at exports/<owner_id>/<job_id>.<ext>.
CREATE TABLE render_jobs (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    -- The project revision this job renders.
    revision bigint NOT NULL,
    -- Output format: wav16, wav24, wav32f, flac16, flac24.
    format text NOT NULL,
    -- Seconds of tail after the last clip (0–30).
    tail_ms integer NOT NULL,
    -- pending → running → done | failed
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
    error text,
    -- How many times this job was claimed (max 3).
    attempts integer NOT NULL DEFAULT 0,
    output_key text,
    output_bytes bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    -- Updated periodically while running; a job idle for 10 minutes goes
    -- back to pending.
    heartbeat_at timestamptz,
    finished_at timestamptz,
    PRIMARY KEY (id)
);

CREATE INDEX render_jobs_pending ON render_jobs (created_at) WHERE status = 'pending';
CREATE INDEX render_jobs_owner ON render_jobs (owner_id, created_at DESC);
