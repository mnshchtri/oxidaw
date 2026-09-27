-- Projects in the account (ADR-0017 §3). `doc` is always a current-schema
-- document that passed `oxidaw_project::load`; `revision` counts uploads
-- and is the ETag that `If-Match` checks.

CREATE TABLE projects (
    id          uuid        PRIMARY KEY,
    owner_id    uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name        text        NOT NULL,
    doc         jsonb       NOT NULL,
    revision    bigint      NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX projects_owner ON projects (owner_id, updated_at DESC);

-- Earlier documents, each under the revision it had. The newest 50 are kept.
CREATE TABLE project_versions (
    project_id  uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    revision    bigint      NOT NULL,
    name        text        NOT NULL,
    doc         jsonb       NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, revision)
);
