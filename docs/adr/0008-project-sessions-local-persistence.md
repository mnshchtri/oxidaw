# ADR-0008: Projects & sessions — TypeScript-owned editing model, Rust-owned schema, local-first persistence

## Status
Accepted. Partially supersedes [ADR-0007](0007-project-model-undo-crdt-readiness.md): the undo stack and the live editing model move to TypeScript on the main thread. ADR-0007's schema versioning and CRDT-readiness rules (stable UUIDs, granular field-level edits) still apply unchanged.

## Context

The first thing a user now sees must be a project hub: create a project, open it in an empty session, and add tracks (audio, virtual instrument, drum machine; MIDI and other inputs later). That brings forward two things the milestone plan had put later:

1. **A real project model with undo** (ADR-0007, planned for M2/M4).
2. **Somewhere to save projects.** The backend (M5, ADR-0006) doesn't exist yet, so a project the user creates would be gone on reload.

ADR-0007 and `ARCHITECTURE.md` §5 put `oxidaw-project` (Rust) on the main thread as the "source of truth". Researching what that means in practice:

- The main thread would need a second WASM build of `oxidaw-project` that uses `wasm-bindgen`. It can't be the worklet's raw-ABI module, because that one uses shared memory and is realtime-only.
- Every UI edit would cross the JS↔WASM boundary and be serialized in both directions, just to keep a Svelte view in sync with a Rust struct. Svelte 5's `$state` proxies are the natural reactive model on the main thread. A Rust copy would be a second model to keep in sync.
- The main reason Rust must understand the project is **offline export (M6)**: `oxidaw-render` has to load a saved project natively and render it through the same engine. That needs the **document format** in Rust, not the live editing model.

For storage: audio files and recordings are large binary data, and the project documents are small JSON. OPFS (Origin Private File System, in all modern browsers since 2023) is the fast option for large sequential binary data. IndexedDB is better for small, listable, transactional records, and both share one per-origin quota. The recommended pattern is metadata in IndexedDB and bytes in OPFS, plus a call to `navigator.storage.persist()`. Safari is the most aggressive about evicting data without it.

## Options Considered

**A. Rust `oxidaw-project` on the main thread via a `wasm-bindgen` build, as ADR-0007/§5 describe.**
Rejected. It adds a second WASM build and bridge code for every edit, only to mirror state Svelte already holds. It doesn't make export any easier, because export only needs the document format.

**B. TypeScript owns the live model and undo stack. Rust owns the versioned document schema (serde types + migrations). A shared JSON fixture tested on both sides keeps them in step.**
Chosen.

**C. TypeScript only; Rust learns the format at M6.**
Rejected. The format would drift from what `oxidaw-render` can read, and M6 would become an archaeology job.

For storage: **(i)** wait for the M5 backend; **(ii)** IndexedDB only; **(iii)** IndexedDB for documents, OPFS for audio bytes. Chosen: **(iii)**. In this first phase only the documents exist, so only IndexedDB is used. OPFS arrives with audio import.

## Decision

- **Document format (schema v1)** is defined by Rust types in `oxidaw-project` (`Project`, `Track`, `TrackKind`, …) with `schema_version: 1`, `serde` camelCase JSON, and validation. `crates/oxidaw-project/tests/fixtures/project-v1.json` is the golden example: Rust's tests deserialize and validate it, and the web's tests parse it with the TypeScript types. A change on one side without the other fails CI.
- **Live editing model** is a TypeScript mirror of that schema (`web/src/lib/project/model.ts`) held in Svelte `$state`. Every user edit goes through a small reversible **`Edit`** (`apply` / `revert`) on a linear undo/redo **history**. Edits stay granular and address entities by UUID, per ADR-0007.
- **Persistence:** IndexedDB database `oxidaw`, object store `projects` (key = project UUID, value = the schema-v1 JSON). Autosave is debounced after each edit. `navigator.storage.persist()` is requested once, on the first user action that creates a project. Audio bytes go into OPFS when import lands, keyed by asset UUID, and the document references them by that ID. *(M3 3d: a second store, `presets`, holds user effect presets, and the database version goes to 2 — ADR-0011.)*
- **Syncing to the M5 backend** will upload the same schema-v1 JSON. The server stores it as-is (ADR-0006 already plans JSON project documents in Postgres), so local-first now doesn't create a second format.
- **Routing:** hash routes (`#/` = project hub, `#/project/<uuid>` = session). No router dependency is needed for two routes, and hash routes work unchanged behind any static host or ingress.

## Consequences

**Positive:** projects survive reloads from day one without a backend. The M6 export path gets a Rust-validated format now. The UI keeps one reactive model instead of two.

**Negative / costs:**
- The schema is written twice (Rust types + TS types). The shared fixture test catches drift in the example document, but it can't prove the two sets of types are identical. A field added to only one side and absent from the fixture would slip through. The fixture has to be updated with every schema change, and code review should enforce that.
- Browser storage isn't a backup: it can be cleared by the user or evicted without persistence. Until M5, the hub must say projects are stored in this browser only. Exporting or importing a project file is cheap to add later if it's needed before M5.
- ADR-0007's "undo stack in Rust" is dropped. If M8 (CRDT collaboration) happens, the TS edit layer is what gets re-targeted to emit CRDT operations. The granular-edit rule makes that the same kind of change ADR-0007 anticipated.

## Links
Supersedes part of [ADR-0007](0007-project-model-undo-crdt-readiness.md). Related: [ADR-0006](0006-backend-stack.md) (M5 sync target), [ADR-0005](0005-audio-decoding.md) (import pipeline that will write into OPFS).
