-- Server-side exports (ADR-0018 §6). A job keeps a copy of the document it
-- renders; its output is at exports/<owner_id>/<id>.<ext> once done.
CREATE TABLE render_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    revision bigint NOT NULL,
    doc jsonb NOT NULL,
    format text NOT NULL,
    tail_ms integer NOT NULL CHECK (tail_ms BETWEEN 0 AND 30000),
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'done', 'failed')),
    error text,
    attempts integer NOT NULL DEFAULT 0,
    output_key text,
    output_bytes bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    heartbeat_at timestamptz,
    finished_at timestamptz
);

CREATE INDEX render_jobs_project ON render_jobs (project_id, created_at DESC);
CREATE INDEX render_jobs_owner ON render_jobs (owner_id) WHERE status IN ('pending', 'running');
-- The worker claims the oldest pending job.
CREATE INDEX render_jobs_pending ON render_jobs (created_at) WHERE status = 'pending';
