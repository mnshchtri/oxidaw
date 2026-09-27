-- Imported audio kept in object storage (ADR-0017 §4). The bytes are at
-- projects/<project_id>/assets/<id>; a row is `pending` from the moment an
-- upload URL is handed out until the server has checked the object.
CREATE TABLE assets (
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    id uuid NOT NULL,
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    size_bytes bigint NOT NULL CHECK (size_bytes > 0),
    status text NOT NULL CHECK (status IN ('pending', 'ready')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, id)
);

-- The quota sums an owner's assets.
CREATE INDEX assets_owner ON assets (owner_id);
