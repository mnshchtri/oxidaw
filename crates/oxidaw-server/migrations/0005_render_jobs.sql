-- Server-side exports (ADR-0018 §6). A job names the project revision it
-- renders, so a concurrent upload can't change what is rendered. The
-- rendered file is at exports/<owner_id>/<job_id>.<ext> until the retention
-- sweep deletes it; it never counts against the account's quota.
CREATE TABLE render_jobs (
    id           uuid        PRIMARY KEY,
    owner_id     uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    project_id   uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    -- The revision whose document this renders.
    revision     bigint      NOT NULL,
    format       text        NOT NULL CHECK (format IN ('wav16', 'wav24', 'wav32f', 'flac16', 'flac24')),
    -- Tail after the last clip, in milliseconds: whole numbers keep this
    -- exact, where seconds would be a float in every language.
    tail_ms      bigint      NOT NULL CHECK (tail_ms BETWEEN 0 AND 30000),
    status       text        NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed')),
    -- Why it failed, for the person who asked for it.
    error        text,
    -- Incremented when a worker claims the job; three claims and it fails.
    attempts     int         NOT NULL DEFAULT 0,
    output_key   text,
    output_bytes bigint,
    created_at   timestamptz NOT NULL DEFAULT now(),
    started_at   timestamptz,
    -- Refreshed by the rendering worker, so a job is only reclaimed when
    -- its worker is really gone.
    heartbeat_at timestamptz,
    finished_at  timestamptz
);

-- The worker's claim: the oldest job nobody else has taken.
CREATE INDEX render_jobs_queue ON render_jobs (created_at) WHERE status = 'pending';

-- Reclaiming jobs whose worker died, and the per-account job limit.
CREATE INDEX render_jobs_running ON render_jobs (heartbeat_at) WHERE status = 'running';
CREATE INDEX render_jobs_owner ON render_jobs (owner_id, created_at DESC);

-- A project's job list, and the retention sweep.
CREATE INDEX render_jobs_project ON render_jobs (project_id, created_at DESC);
CREATE INDEX render_jobs_finished ON render_jobs (finished_at)
    WHERE status IN ('done', 'failed');
