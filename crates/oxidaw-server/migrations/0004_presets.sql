-- Effect presets in the account (ADR-0017 §5). The id is the one the
-- browser gave the preset, so moving one from the browser keeps it.
CREATE TABLE presets (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name text NOT NULL,
    doc jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX presets_owner ON presets (owner_id);
