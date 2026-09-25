;; oxidaw-stub-fallback.wat — PLACEHOLDER WASM engine, non-shared-memory
;; variant, standing in for whatever the MessagePort fallback path's engine
;; build ends up being.
;;
;; *** NOT THE REAL ENGINE, AND NOT NECESSARILY THE REAL FALLBACK ARCHITECTURE
;; *** EITHER — see the "flag: fallback-path WASM build" note in the M1
;; *** report. Rust compiled with `-C target-feature=+atomics` (ADR-0001's
;; *** worklet build) hard-requires a *shared* imported memory; instantiating
;; *** such a module throws `RuntimeError: shared memory not enabled` on a
;; *** page that isn't cross-origin isolated — i.e. exactly the page for
;; *** which the MessagePort fallback exists. Neither ADR-0001 nor ADR-0002
;; *** specifies a second non-atomics engine build for this path. This file
;; *** is my own placeholder guess at what such a build's shape would be
;; *** (same §10 control-block layout, but reached via the worklet's own
;; *** private non-shared memory instead of the main thread's shared one,
;; *** with commands relayed in over the port and written into that private
;; *** memory by the worklet's message handler instead of by the UI thread's
;; *** Atomics.store). It exists so MessagePortTransport can be built and
;; *** tested end-to-end per M1 scope, not as a proposal for what the real
;; *** fallback engine build should be — that's a cross-cutting decision for
;; *** the orchestrator + Rust-core agent, flagged in the M1 report rather
;; *** than decided unilaterally here.
;;
;; This is a hand-rolled stand-in for `oxidaw-wasm`'s raw-ABI worklet build
;; (ADR-0001), used only so the frontend (main-thread setup, AudioWorkletNode
;; wiring, command ring, telemetry seqlock, UI) can be built and tested
;; end-to-end before the real Rust/WASM engine exists. It implements the
;; exact §10 control-block byte layout (docs/ARCHITECTURE.md §10) and the
;; export names ADR-0001 illustrates (`oxidaw_init`, `oxidaw_process`,
;; `oxidaw_shm_ptr`, `oxidaw_shm_len`), but:
;;
;;   - Its "oscillator" is a cheap triangle wave (phase accumulator + abs()),
;;     not a real sine — picked only because WAT has no transcendental
;;     functions built in and hand-rolling a polynomial sine approximation
;;     buys nothing for a throwaway stub. MILESTONES.md's M1 description
;;     calls for a "sine oscillator" — that's the real engine's job.
;;   - `oxidaw_process`'s `ptr_in` parameter is accepted (to match
;;     ADR-0001's illustrated signature) but unused — this stub is a
;;     generator, not a processor of upstream audio.
;;   - The output buffer layout it assumes (`ptr_out`: per-channel planar,
;;     i.e. channel 0's `num_frames` samples contiguous, then channel 1's)
;;     is *my own placeholder convention*, not specified anywhere in
;;     ADR-0001/§10 — ADR-0001 does not pin this down. TBC against the real
;;     ABI during integration; flagged in the M1 report.
;;   - Command application ignores `sample_offset` (applies at the top of
;;     the block instead of at the exact frame) — §10.5 says the real
;;     engine must apply at the given offset for sample accuracy; this stub
;;     does not need that precision to prove the transport/UI wiring.
;;   - Ring-index and seqlock reads/writes inside this module use *plain*
;;     (non-atomic) loads/stores, not the `atomic.*` instruction set. This
;;     is a deliberate simplification for a single hand-written test
;;     fixture, not a statement about what the real engine should do: the
;;     real Rust engine MUST use true atomics per §10.4/§10.5/§10.6 (and
;;     will presumably have its own unit tests proving that). The producer
;;     side (command-ring.ts) already uses real `Atomics.store`/`Atomics.load`
;;     against this same memory, so the transport's atomicity is still
;;     exercised end-to-end from the TS side; only this throwaway consumer
;;     stub cuts the corner.
;;
;; Rebuild with: npm run build:wasm-stub (requires the `wabt` devDependency;
;; see scripts/build-wasm-stub.mjs). The compiled .wasm is committed
;; alongside this source so the standard verify commands (lint/check/test/
;; build/e2e) never need wabt.

(module
  ;; Non-shared memory: this is the whole point of this file existing
  ;; separately from the real engine (shared memory). A regular (non-shared)
  ;; `WebAssembly.Memory` can be constructed and a module can import it
  ;; regardless of cross-origin isolation, which is what makes this variant
  ;; loadable at all on the page the MessagePort fallback targets. It is the
  ;; worklet's own *private* memory in this mode — never handed to the main
  ;; thread — so command bytes arrive via postMessage and get written in by
  ;; the worklet's own message handler; telemetry bytes leave the same way,
  ;; read directly (no seqlock needed — this thread is both the only writer
  ;; and, ordering-wise, its own reader) and packaged into a postMessage
  ;; snapshot by message-port-transport.ts's worklet-side counterpart.
  (import "env" "memory" (memory 256 4096))

  ;; --- internal engine state (not part of the §10 control-block contract —
  ;; free for this stub, or the real engine, to keep however it likes) ---
  (global $base_ptr (mut i32) (i32.const 0))
  (global $ready (mut i32) (i32.const 0))
  (global $sample_rate (mut i32) (i32.const 48000))
  (global $freq_current (mut f32) (f32.const 0))
  (global $freq_target (mut f32) (f32.const 440))
  (global $gain_current (mut f32) (f32.const 0))
  (global $gain_target (mut f32) (f32.const 0))
  (global $phase (mut f32) (f32.const 0))
  (global $block_counter (mut i32) (i32.const 0))
  (global $applied_total (mut i32) (i32.const 0))

  ;; The control block is statically reserved at the base of this module's
  ;; own linear memory (§10.1: "a statically reserved, 64-byte-aligned
  ;; region inside the module's own linear memory").
  (func $oxidaw_shm_ptr (export "oxidaw_shm_ptr") (result i32)
    (i32.const 0))

  (func $oxidaw_shm_len (export "oxidaw_shm_len") (result i32)
    (i32.const 16640)) ;; OXIDAW_SHM_BYTES

  (func $clampf (param $v f32) (param $lo f32) (param $hi f32) (result f32)
    (if (f32.lt (local.get $v) (local.get $lo)) (then (return (local.get $lo))))
    (if (f32.gt (local.get $v) (local.get $hi)) (then (return (local.get $hi))))
    (local.get $v))

  ;; oxidaw_init(sample_rate, ptr, len) -> i32
  ;; Returns 0 on success, -1 if len is too small or ptr misaligned.
  (func $oxidaw_init (export "oxidaw_init")
      (param $sample_rate i32) (param $ptr i32) (param $len i32) (result i32)
    (if (i32.lt_u (local.get $len) (i32.const 16640))
      (then (return (i32.const -1))))
    (if (i32.ne (i32.rem_u (local.get $ptr) (i32.const 64)) (i32.const 0))
      (then (return (i32.const -1))))

    ;; Zero the whole control block first, then overlay the header fields
    ;; that must be non-zero. This is what guarantees every "reserved, zero"
    ;; span in §10.3/§10.4/§10.6 actually is.
    (memory.fill (local.get $ptr) (i32.const 0) (i32.const 16640))

    ;; --- header (§10.3), 0x0000-0x003F ---
    (i32.store offset=0x00 (local.get $ptr) (i32.const 0x5744584f)) ;; magic "OXDW"
    (i32.store offset=0x04 (local.get $ptr) (i32.const 1))          ;; layout_version
    (i32.store offset=0x08 (local.get $ptr) (local.get $sample_rate))
    (i32.store offset=0x0C (local.get $ptr) (i32.const 1024))       ;; command_capacity
    (i32.store offset=0x10 (local.get $ptr) (i32.const 16))         ;; command_slot_size
    (i32.store offset=0x14 (local.get $ptr) (i32.const 2))          ;; channel_count
    (i32.store offset=0x18 (local.get $ptr) (i32.const 0xC0))       ;; command_slots_offset
    (i32.store offset=0x1C (local.get $ptr) (i32.const 0x40C0))     ;; telemetry_offset
    (i32.store offset=0x20 (local.get $ptr) (i32.const 128))        ;; render_quantum

    ;; --- telemetry (§10.6): set ENGINE_READY, everything else already
    ;; zeroed by the memory.fill above, including seq=0 (even/stable). ---
    (i32.store offset=0x40C4 (local.get $ptr) (i32.const 1)) ;; status_flags = ENGINE_READY

    (global.set $base_ptr (local.get $ptr))
    (global.set $sample_rate (local.get $sample_rate))
    (global.set $freq_current (f32.const 0))
    (global.set $freq_target (f32.const 440))
    (global.set $gain_current (f32.const 0))
    (global.set $gain_target (f32.const 0))
    (global.set $phase (f32.const 0))
    (global.set $block_counter (i32.const 0))
    (global.set $applied_total (i32.const 0))
    (global.set $ready (i32.const 1))
    (i32.const 0))

  ;; oxidaw_process(ptr_in, ptr_out, num_frames) — void.
  ;; `ptr_in` unused (placeholder generator, see file header). `ptr_out` is
  ;; planar per-channel: channel 0 at ptr_out+0, channel 1 at
  ;; ptr_out+4*num_frames (this stub's own placeholder convention).
  (func $oxidaw_process (export "oxidaw_process")
      (param $ptr_in i32) (param $ptr_out i32) (param $num_frames i32)
    (local $base i32)
    (local $w i32) (local $r i32) (local $slot i32) (local $tag i32) (local $val f32)
    (local $applied i32)
    (local $i i32)
    (local $sample f32)
    (local $peak f32) (local $sumsq f32) (local $rms f32)
    (local $lo i32) (local $hi i32) (local $lo2 i32) (local $hi2 i32)
    (local $seq i32) (local $status i32) (local $dropped i32)
    (local $coeff f32)

    (if (i32.eqz (global.get $ready)) (then (return)))
    (local.set $base (global.get $base_ptr))
    (local.set $coeff (f32.const 0.05)) ;; one-pole smoothing per-frame, placeholder time constant

    ;; --- drain command ring (§10.5 consumer protocol, plain loads: see
    ;; file header re: atomics simplification in this stub only) ---
    (local.set $r (i32.load offset=0x80 (local.get $base)))
    (local.set $w (i32.load offset=0x40 (local.get $base)))
    (local.set $applied (i32.const 0))
    (block $drain_done
      (loop $drain
        (br_if $drain_done (i32.eq (local.get $r) (local.get $w)))
        (local.set $slot
          (i32.add (i32.add (local.get $base) (i32.const 0xC0))
                   (i32.mul (i32.and (local.get $r) (i32.const 1023)) (i32.const 16))))
        (local.set $tag (i32.load (local.get $slot)))
        (local.set $val (f32.load offset=8 (local.get $slot)))
        (if (i32.eq (local.get $tag) (i32.const 3)) ;; CMD_SET_FREQUENCY
          (then (global.set $freq_target (call $clampf (local.get $val) (f32.const 20) (f32.const 20000)))))
        (if (i32.eq (local.get $tag) (i32.const 4)) ;; CMD_SET_GAIN
          (then (global.set $gain_target (call $clampf (local.get $val) (f32.const 0) (f32.const 1)))))
        (if (i32.eq (local.get $tag) (i32.const 5)) ;; CMD_TRANSPORT_SEEK (layout v2): playhead = target_id
          (then
            (i32.store offset=0x40C8 (local.get $base) (i32.load offset=4 (local.get $slot)))
            (i32.store offset=0x40CC (local.get $base) (i32.const 0))))
        (local.set $applied (i32.add (local.get $applied) (i32.const 1)))
        (local.set $r (i32.add (local.get $r) (i32.const 1)))
        (br $drain)))
    (i32.store offset=0x80 (local.get $base) (local.get $r))
    (global.set $applied_total (i32.add (global.get $applied_total) (local.get $applied)))

    ;; --- render: cheap triangle oscillator, one-pole-smoothed freq/gain ---
    (local.set $peak (f32.const 0))
    (local.set $sumsq (f32.const 0))
    (local.set $i (i32.const 0))
    (block $render_done
      (loop $render
        (br_if $render_done (i32.ge_u (local.get $i) (local.get $num_frames)))

        (global.set $freq_current
          (f32.add (global.get $freq_current)
                   (f32.mul (f32.sub (global.get $freq_target) (global.get $freq_current)) (local.get $coeff))))
        (global.set $gain_current
          (f32.add (global.get $gain_current)
                   (f32.mul (f32.sub (global.get $gain_target) (global.get $gain_current)) (local.get $coeff))))

        (global.set $phase
          (f32.add (global.get $phase)
                   (f32.div (global.get $freq_current) (f32.convert_i32_u (global.get $sample_rate)))))
        (if (f32.ge (global.get $phase) (f32.const 1))
          (then (global.set $phase (f32.sub (global.get $phase) (f32.floor (global.get $phase))))))

        ;; triangle wave in [-1, 1] from phase in [0, 1).
        (local.set $sample
          (f32.mul
            (f32.sub (f32.const 1)
                     (f32.mul (f32.const 4) (f32.abs (f32.sub (global.get $phase) (f32.const 0.5)))))
            (global.get $gain_current)))

        (f32.store
          (i32.add (local.get $ptr_out) (i32.mul (local.get $i) (i32.const 4)))
          (local.get $sample))
        (f32.store
          (i32.add (i32.add (local.get $ptr_out) (i32.mul (local.get $num_frames) (i32.const 4)))
                   (i32.mul (local.get $i) (i32.const 4)))
          (local.get $sample))

        (if (f32.gt (f32.abs (local.get $sample)) (local.get $peak))
          (then (local.set $peak (f32.abs (local.get $sample)))))
        (local.set $sumsq (f32.add (local.get $sumsq) (f32.mul (local.get $sample) (local.get $sample))))

        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $render)))

    ;; --- 64-bit playhead accumulate (unsigned carry into hi) ---
    (local.set $lo (i32.load offset=0x40C8 (local.get $base)))
    (local.set $hi (i32.load offset=0x40CC (local.get $base)))
    (local.set $lo2 (i32.add (local.get $lo) (local.get $num_frames)))
    (if (i32.lt_u (local.get $lo2) (local.get $lo))
      (then (local.set $hi2 (i32.add (local.get $hi) (i32.const 1))))
      (else (local.set $hi2 (local.get $hi))))

    ;; --- telemetry seqlock write (§10.6), plain stores: see file header ---
    (local.set $seq (i32.load offset=0x40C0 (local.get $base)))
    (i32.store offset=0x40C0 (local.get $base) (i32.add (local.get $seq) (i32.const 1))) ;; odd

    (local.set $status (i32.const 1)) ;; ENGINE_READY
    (if (f32.gt (global.get $gain_current) (f32.const 0.0001))
      (then (local.set $status (i32.or (local.get $status) (i32.const 2))))) ;; PLAYING
    (if (f32.ge (local.get $peak) (f32.const 1))
      (then (local.set $status (i32.or (local.get $status) (i32.const 8))))) ;; OUTPUT_CLIPPED

    (local.set $dropped (i32.load offset=0x44 (local.get $base)))
    (if (i32.gt_u (local.get $dropped) (i32.const 0))
      (then (local.set $status (i32.or (local.get $status) (i32.const 4))))) ;; COMMAND_RING_OVERFLOW_SEEN

    (i32.store offset=0x40C4 (local.get $base) (local.get $status))
    (i32.store offset=0x40C8 (local.get $base) (local.get $lo2))
    (i32.store offset=0x40CC (local.get $base) (local.get $hi2))
    (f32.store offset=0x40D0 (local.get $base) (local.get $peak))
    (f32.store offset=0x40D4 (local.get $base) (local.get $peak))
    (local.set $rms (f32.sqrt (f32.div (local.get $sumsq) (f32.convert_i32_u (local.get $num_frames)))))
    (f32.store offset=0x40D8 (local.get $base) (local.get $rms))
    (f32.store offset=0x40DC (local.get $base) (local.get $rms))
    (global.set $block_counter (i32.add (global.get $block_counter) (i32.const 1)))
    (i32.store offset=0x40E0 (local.get $base) (global.get $block_counter))
    (i32.store offset=0x40E4 (local.get $base) (global.get $applied_total))
    (i32.store offset=0x40E8 (local.get $base) (local.get $dropped))

    (i32.store offset=0x40C0 (local.get $base) (i32.add (local.get $seq) (i32.const 2))) ;; even
  )
)
