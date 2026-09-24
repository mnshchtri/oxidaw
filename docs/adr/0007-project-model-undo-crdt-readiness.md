# ADR-0007: Project model & undo — command-pattern stack now, CRDT-ready shape, no CRDT before M8

## Status
Accepted

## Context

`oxidaw-project` needs a serializable project model (tracks, clips, regions, automation, presets) with undo/redo, versioned schema migrations (`serde`), and — per the brief — an evaluation of whether to design it now so it can *later* sync with a CRDT (`yrs`, the Rust port of Yjs) for real-time collaboration (M8, explicitly a stretch goal).

Two different "undo" problems exist and are easy to conflate:
- **Local undo/redo** (single user, M4 requirement): a linear stack of reversible edits, standard command-pattern territory.
- **Collaborative undo** (only relevant if/when M8 happens): in a CRDT document that multiple users edit concurrently, "undo my last edit" is genuinely harder than popping a stack — another user's edit may have happened in between, and naive undo can violate the CRDT's convergence guarantees or produce surprising results (undo "resurrecting" content in an order the user didn't expect). Real implementations (e.g. Yjs's `UndoManager`) handle this with scoped, origin-tracked undo, not a plain inverse-command stack.

Researched current state of `yrs`: it's a compatible, actively maintained Rust port of Yjs (protocol/binary-compatible), with real production usage and bindings across several languages — mature enough to depend on *if and when* M8 happens, but adopting it now would mean building the entire local-editing experience (M2–M7) on top of CRDT shared-type semantics (`Map`/`Array`/`Text`) instead of plain Rust structs, and solving the collaborative-undo problem years before it's needed.

## Options Considered

**A. Adopt `yrs` as the project model's storage representation from M2 onward.**
Rejected for now: pulls in CRDT complexity (merge semantics, awareness/presence protocol, the harder collaborative-undo problem above) for a single-user feature set (M1–M7) that doesn't need any of it. Would also make the "main thread owns the project model" principle murkier — CRDT documents are usually designed to be replicated, not to have one clear owner.

**B. Plain `serde`-serializable Rust structs + a linear command-pattern undo stack, with no attention to future CRDT compatibility.**
Simplest for M1–M7, but risks painting into a corner: if M8 is attempted later and the edit model turns out to be shaped in a way that doesn't map cleanly onto CRDT shared types (e.g. edits addressed by array index instead of stable ID, or non-decomposable "replace the whole document" style commands), the M8 migration becomes a rewrite rather than an extension.

**C. Plain command-pattern undo stack now (matches B's simplicity for M1–M7), but deliberately shape commands/IDs so a future CRDT migration is additive, not a rewrite.**
Chosen.

## Decision

- **Now (M2 onward):** `oxidaw-project`'s model is a plain `serde`-serializable Rust struct tree (`Project { tracks: Vec<Track>, ... }`, etc.), with a `schema_version: u32` field and explicit migration functions (`migrate_v1_to_v2`, etc.) run on load — standard versioned-schema practice, nothing CRDT-specific.
- **Undo/redo:** a `Command` trait (`apply(&mut Project)`, `invert(&Project) -> Box<dyn Command>` or an equivalent reversible-diff representation) backing a linear undo/redo stack. Every user-initiated edit goes through a command, including ones driven by the audio-thread command ring (ADR-0002) reflecting back into project state (e.g. a fader move recorded for undo).
- **CRDT-readiness design constraints, applied now at negligible extra cost:**
  - Every addressable entity (track, clip, automation point, effect instance) gets a **stable UUID**, assigned at creation and never reused or re-derived from array position. Collections are `HashMap<Uuid, T>`-shaped (or `Vec<T>` with an explicit `id` field, never addressed by index) wherever an item might later need to be an independently-mergeable CRDT element.
  - Commands are kept **granular and field-level** ("set clip `{id}`'s `start_sample` to `X`", "insert automation point `{id}` at `t`") rather than whole-document diffs or full-object replacements — this is both good practice for a clean undo stack *and* the same granularity CRDT operations (`yrs` `Map`/`Array` operations) naturally want, so a future migration would mean re-implementing `Command::apply` to emit CRDT ops instead of mutating the struct directly, not redesigning what a "command" is.
- **Not now:** no `yrs` dependency, no CRDT document representation, no collaborative-undo design. If M8 is undertaken, it gets its own ADR specifically addressing the collaborative-undo problem (likely: local edits stay on the linear stack for solo sessions; a collaborative session switches to origin-scoped undo modeled after Yjs's `UndoManager`) — explicitly flagged here as real, non-trivial future work, not hand-waved as "just add `yrs` later."

## Consequences

**Positive:** M1–M7 get a simple, well-understood undo model with no CRDT overhead or complexity tax. The stable-UUID + granular-command discipline costs little now (it's good practice regardless) and measurably de-risks M8 if it's ever attempted.

**Negative / costs:**
- Some upfront discipline required from M2 onward (UUIDs everywhere, resisting the temptation to write a "replace the whole track list" command for convenience) — worth calling out in code review during M2–M4 since it's easy to drift from without a CRDT already in place to enforce it.
- Collaborative undo remains unsolved and is explicitly *not* addressed by this ADR — it's real, non-trivial future work, deferred honestly rather than assumed away.
- If M8 never happens, the UUID/granular-command discipline was a small insurance cost against a stretch goal — acceptable, since it doesn't meaningfully complicate M1–M7's implementation.

## Links
Related: M8 in the milestone plan (stretch goal, own ADR if undertaken), [ADR-0002](0002-main-thread-audio-thread-communication.md) (the command ring that feeds project-model commands).
