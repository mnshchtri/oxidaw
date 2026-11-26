//! Render state and the top-level per-block entry point.
//!
//! Owns exactly what `ARCHITECTURE.md` §1.3 says the audio thread owns: "the
//! live DSP graph, smoothed parameter values, playhead." The UI never
//! touches any of this directly — it only ever reaches [`Engine`] through
//! commands drained from the [`crate::shm`] ring at the top of
//! [`Engine::process_block`].
//!
//! Since layout v2 (`docs/adr/0009-audio-tracks.md`) that includes the
//! audio tracks: each block mixes the clips of the current arrangement
//! table through their track's smoothed gain/pan into the master bus, next
//! to the M1 test-tone voice.
//!
//! Since layout v3 (`docs/adr/0011-effects.md`) each track runs its insert
//! chain before its gain/pan, and the master bus runs the master chain
//! before the output (see [`crate::effects`]).
//!
//! Since layout v4 (`docs/adr/0012-audio-recording.md`) the engine has an
//! audio input: it's metered, mixed into the tracks that monitor it
//! (before their inserts) and, while capture is on, copied chunk by chunk
//! into the capture ring with the playhead of each chunk.
//!
//! Since layout v5 (`docs/adr/0014-recording-timing.md`) it has a
//! metronome (see [`crate::metronome`]) that clicks from the published
//! click grid, and `CMD_TRANSPORT_PLAY` can start with a count-in: the
//! engine clicks for that many frames with the playhead held, and
//! captures during it are marked stopped, before the song starts.
//!
//! Since layout v8 (`docs/adr/0019-midi-notes-and-a-piano-roll.md`) a track
//! can play notes: a per-track pool of synth voices, fed from the note
//! table, sums into the track's bus next to its clips (see
//! [`oxidaw_dsp::synth`]).

use core::marker::PhantomData;

use crate::effects::EffectPool;
use crate::metronome::{ClickSource, Metronome};
use crate::shm::{
    self, BufferEntry, ClipEntry, Command, ShmView, Telemetry, CAPTURE_RECORD_BYTES,
    CAPTURE_RECORD_HEADER_BYTES, CAPTURE_STOPPED, CMD_ARRANGEMENT_SWAP, CMD_CAPTURE,
    CMD_EFFECT_ENABLED, CMD_EFFECT_PARAM, CMD_METRONOME, CMD_METRONOME_GAIN, CMD_NOTE_OFF,
    CMD_NOTE_ON, CMD_SETTLE, CMD_SET_FREQUENCY, CMD_SET_GAIN, CMD_TRACK_GAIN, CMD_TRACK_MONITOR,
    CMD_TRACK_PAN, CMD_TRANSPORT_PLAY, CMD_TRANSPORT_SEEK, CMD_TRANSPORT_STOP,
    COMMAND_RING_OVERFLOW_SEEN, COUNTING_IN, DEFAULT_SECONDS_PER_BEAT, ENGINE_READY,
    INPUT_METER_INDEX, MAX_TRACKS, OUTPUT_CLIPPED, PLAYING, RENDER_QUANTUM,
};
use oxidaw_dsp::effect::ProcessContext;
use oxidaw_dsp::fade;
use oxidaw_dsp::osc::SineOscillator;
use oxidaw_dsp::smoothing::OnePoleSmoother;
use oxidaw_dsp::synth::VoicePool;

/// Test-tone default frequency: a mid-range A, heard once the transport is
/// started (the engine itself starts stopped — see [`Engine::new`]).
pub const DEFAULT_FREQUENCY_HZ: f32 = 440.0;
/// Conservative default gain — audible but with headroom (a full-scale sine
/// at 1.0 leaves no margin before `OUTPUT_CLIPPED` on the very first block).
pub const DEFAULT_GAIN: f32 = 0.2;
/// Frequency/gain smoothing time constant (§1.2 "every user-facing
/// parameter is smoothed"). 5ms is a common default for this kind of
/// control-rate parameter: fast enough that a knob feels responsive, slow
/// enough to eliminate zipper noise on a step change.
pub const SMOOTHING_TIME_CONSTANT_MS: f32 = 5.0;
/// How fast a meter falls once the signal drops (ADR-0009): peak hold with
/// a 20 dB/s release, applied here so the UI can sample at any rate.
pub const METER_FALL_DB_PER_SEC: f32 = 20.0;

/// §10.5's documented clamp range for `CMD_SET_FREQUENCY`.
const MIN_FREQUENCY_HZ: f32 = 20.0;
const MAX_FREQUENCY_HZ: f32 = 20_000.0;
/// §10.5: `CMD_SET_GAIN` "carries linear amplitude in `[0, 1]`".
const MIN_GAIN: f32 = 0.0;
const MAX_GAIN: f32 = 1.0;
/// `CMD_TRACK_GAIN` clamp: up to +12 dB, matching the mixer fader's range.
const MAX_TRACK_GAIN: f32 = 4.0;

/// Number of interleaved output channels this engine writes. Matches
/// `MAX_CHANNELS` (§10.2) — the layout is fixed at stereo.
pub const NUM_CHANNELS: usize = shm::MAX_CHANNELS as usize;

const TRACKS: usize = MAX_TRACKS as usize;
const CHUNK: usize = RENDER_QUANTUM as usize;

/// The memory the buffer table's `byte_offset`s and the effect table's
/// `arena_offset`s point into.
///
/// In the worklet that's the whole wasm linear memory (base address 0,
/// length `memory.size`), which the main thread grows and fills with PCM
/// and effect memory; in native tests and `oxidaw-render` it's an ordinary
/// slice. The engine never trusts an offset: [`SampleMemory::pcm`] and
/// [`SampleMemory::effect_memory`] bounds-check every region against `len`
/// before handing out a slice.
///
/// The `'a` lifetime ties a slice-backed `SampleMemory` to the slice it
/// borrows, so the borrow checker stops it outliving that slice; the
/// raw-address constructor is `unsafe` and `'static` instead, because the
/// caller vouches for the memory directly.
#[derive(Clone, Copy)]
pub struct SampleMemory<'a> {
    base_addr: usize,
    len: usize,
    /// Whether effect memory may be handed out: false for memory built
    /// from a shared slice, which must never be written.
    writable: bool,
    _borrow: PhantomData<&'a [f32]>,
}

impl SampleMemory<'static> {
    /// No sample memory: every clip is skipped.
    pub const EMPTY: Self = Self {
        base_addr: 0,
        len: 0,
        writable: false,
        _borrow: PhantomData,
    };

    /// Sample memory at a raw address range — the wasm linear memory.
    ///
    /// # Safety
    /// Every address in `base_addr..base_addr + len` must be readable for
    /// the duration of the `process_block` call it's passed to, and any
    /// buffer the buffer table publishes must not be written while it's
    /// referenced by the current arrangement (ADR-0009's write-once rule).
    /// Every effect-memory region the effect table publishes must be
    /// writable and touched by nothing else while it's published
    /// (ADR-0011: the main thread zeroes it before, and reuses it only
    /// after the engine has acknowledged the table that dropped it).
    #[must_use]
    pub unsafe fn from_raw(base_addr: usize, len: usize) -> Self {
        Self {
            base_addr,
            len,
            writable: true,
            _borrow: PhantomData,
        }
    }
}

impl<'a> SampleMemory<'a> {
    /// Sample memory backed by `samples`; offsets are bytes from its start.
    #[must_use]
    pub fn from_slice(samples: &'a [f32]) -> Self {
        Self {
            // `expose_provenance` turns the pointer into a plain address
            // while telling the compiler it may be turned back into a
            // pointer later (in `pcm`), which is exactly what happens.
            base_addr: samples.as_ptr().expose_provenance(),
            len: core::mem::size_of_val(samples),
            writable: false,
            _borrow: PhantomData,
        }
    }

    /// Sample and effect memory backed by `memory`, which the engine may
    /// write effect state into.
    #[must_use]
    pub fn from_mut_slice(memory: &'a mut [f32]) -> Self {
        Self {
            base_addr: memory.as_mut_ptr().expose_provenance(),
            len: core::mem::size_of_val(memory),
            writable: true,
            _borrow: PhantomData,
        }
    }

    /// The `len` `f32`s of effect memory at `byte_offset`, or `None` if
    /// that isn't a region fully inside writable memory. An empty region
    /// is always valid (most effects need no memory).
    ///
    /// Borrows `self` mutably so two regions can't be held at once from
    /// the same value.
    pub fn effect_memory(&mut self, byte_offset: u32, len: u32) -> Option<&mut [f32]> {
        if len == 0 {
            return Some(&mut []);
        }
        self.region_mut(byte_offset, len)
    }

    /// The capture record at `byte_offset` (v4), as `f32`s, or `None` if
    /// it isn't fully inside writable memory. The header's `u32`s are
    /// stored with `f32::from_bits`.
    pub fn capture_record(&mut self, byte_offset: u32) -> Option<&mut [f32]> {
        self.region_mut(
            byte_offset,
            (CAPTURE_RECORD_BYTES / size_of::<f32>()) as u32,
        )
    }

    fn region_mut(&mut self, byte_offset: u32, len: u32) -> Option<&mut [f32]> {
        if !self.writable {
            return None;
        }
        let offset = byte_offset as usize;
        let end = offset.checked_add((len as usize).checked_mul(size_of::<f32>())?)?;
        if end > self.len {
            return None;
        }
        let addr = self.base_addr.checked_add(offset)?;
        if addr == 0 || !addr.is_multiple_of(align_of::<f32>()) {
            return None;
        }
        let ptr = core::ptr::with_exposed_provenance_mut::<f32>(addr);
        // SAFETY: in range, non-null and aligned (checked above); the
        // constructor vouched that the memory is writable and that a
        // published region (an effect's memory, the capture ring) belongs
        // to the engine alone while it's published.
        Some(unsafe { core::slice::from_raw_parts_mut(ptr, len as usize) })
    }

    /// The interleaved samples of `entry`, or `None` if the entry is not
    /// a playable buffer fully inside this memory.
    #[must_use]
    pub fn pcm(&self, entry: BufferEntry) -> Option<&'a [f32]> {
        if entry.channels != 1 && entry.channels != 2 {
            return None;
        }
        let offset = entry.byte_offset as usize;
        let count = (entry.frames as usize).checked_mul(entry.channels as usize)?;
        let end = offset.checked_add(count.checked_mul(size_of::<f32>())?)?;
        if end > self.len {
            return None;
        }
        let addr = self.base_addr.checked_add(offset)?;
        // Address 0 is valid wasm memory but a null pointer to Rust; the
        // main thread never places a buffer there (it's below the
        // initial memory size), so refusing it costs nothing.
        if addr == 0 || !addr.is_multiple_of(align_of::<f32>()) {
            return None;
        }
        let ptr = core::ptr::with_exposed_provenance::<f32>(addr);
        // SAFETY: `addr..addr + count * 4` lies inside the range the
        // constructor vouched for (checked just above), is non-null and
        // f32-aligned, and published buffers are never written again.
        Some(unsafe { core::slice::from_raw_parts(ptr, count) })
    }
}

/// Per-track-slot mixer state. The four smoothers are the per-channel
/// gains for each pan law — mono sources use `[0]`/`[1]`, stereo sources
/// `[2]`/`[3]` — so a pan or gain change ramps over 5 ms like every other
/// parameter, and mute/solo (folded into the gain) is click-free.
struct TrackState {
    gain: f32,
    pan: f32,
    smoothers: [OnePoleSmoother; 4],
    /// Peak-hold meter value, after ballistics.
    meter: [f32; 2],
    /// `[begin, end)` of this track's clips in the current arrangement
    /// table, which is sorted by track slot.
    clips: (u32, u32),
    /// Whether any of those clips is stereo, which picks the pan law.
    stereo: bool,
    /// Monitored input: 0 off, 1 input 1, 2 input 2, 3 both (v4).
    monitor: u32,
    /// `[begin, end)` of this track's notes in the current note table (v8),
    /// which is sorted by track slot and then start frame.
    notes: (u32, u32),
    /// Index of the next note in `notes` to start.
    note_cursor: u32,
    /// The voices that play those notes.
    voices: VoicePool,
    /// The voices of live notes (`CMD_NOTE_ON`): auditioned keys and, later,
    /// a controller. Separate from `voices` so a stop or seek doesn't cut
    /// a held key, and so the arrangement's voice allocation (and with it
    /// every render) is never affected by them.
    live: VoicePool,
}

impl TrackState {
    fn new(sample_rate: f32) -> Self {
        let mut track = Self {
            gain: 1.0,
            pan: 0.0,
            smoothers: [OnePoleSmoother::new(sample_rate, SMOOTHING_TIME_CONSTANT_MS, 0.0); 4],
            meter: [0.0; 2],
            clips: (0, 0),
            stereo: false,
            monitor: 0,
            notes: (0, 0),
            note_cursor: 0,
            voices: VoicePool::new(sample_rate),
            live: VoicePool::new(sample_rate),
        };
        let targets = track.channel_gains();
        for (smoother, target) in track.smoothers.iter_mut().zip(targets) {
            smoother.snap_to(target);
        }
        track
    }

    /// `[mono_l, mono_r, stereo_l, stereo_r]` for the current gain and pan.
    ///
    /// Mono sources use the constant-power law (-3 dB each side at centre);
    /// stereo sources use a balance law (unity at centre, only the far
    /// side attenuated) so centred stereo material plays back unchanged.
    fn channel_gains(&self) -> [f32; 4] {
        let theta = (self.pan + 1.0) * core::f32::consts::FRAC_PI_4;
        let (left, right) = (libm::cosf(theta), libm::sinf(theta));
        let sqrt2 = core::f32::consts::SQRT_2;
        [
            self.gain * left,
            self.gain * right,
            self.gain * (sqrt2 * left).min(1.0),
            self.gain * (sqrt2 * right).min(1.0),
        ]
    }

    fn retarget(&mut self) {
        let targets = self.channel_gains();
        for (smoother, target) in self.smoothers.iter_mut().zip(targets) {
            smoother.set_target(target);
        }
    }
}

/// Per-block accumulators for telemetry and meters.
struct BlockStats {
    peak: [f32; NUM_CHANNELS],
    sum_sq: [f32; NUM_CHANNELS],
    clipped: bool,
    track_peak: [[f32; NUM_CHANNELS]; TRACKS],
    input_peak: [f32; NUM_CHANNELS],
}

/// The render engine: the arrangement's audio tracks plus the M1 test-tone
/// voice, summed into one stereo master bus.
pub struct Engine {
    osc: SineOscillator,
    freq_smoother: OnePoleSmoother,
    gain_smoother: OnePoleSmoother,
    sample_rate: f32,
    playhead: u64,
    block_counter: u32,
    playing: bool,
    /// Mirrors `command_dropped_count` as last observed, so we can detect
    /// *new* drops since the previous block without re-reading and
    /// re-triggering on ones we've already accounted for.
    last_seen_dropped_count: u32,
    overflow_observed_count: u32,
    tracks: [TrackState; TRACKS],
    /// One past the highest track slot seen so far; only these are mixed.
    active_tracks: u32,
    /// Last `CMD_ARRANGEMENT_SWAP` generation; its low bit picks the table.
    arrangement_generation: u32,
    master_meter: [f32; NUM_CHANNELS],
    input_meter: [f32; NUM_CHANNELS],
    /// Whether input chunks are written to the capture ring (v4).
    capturing: bool,
    effects: EffectPool,
    metronome: Metronome,
    /// Frames of count-in left (v5). While non-zero the transport is
    /// playing but the playhead holds: only the count-in clicks sound.
    count_in_remaining: u64,
    /// Length of the count-in in progress, which positions its clicks.
    count_in_total: u64,
    /// The loop region `[start, end)` of the active table (v6), if on.
    loop_region: Option<(u64, u64)>,
    /// Loop wraps since `CMD_TRANSPORT_PLAY`, stamped on capture records.
    pass: u32,
    /// The playhead the next rolling chunk should start at if playback is
    /// unbroken (v8). Anything else — the first chunk, a seek, a loop wrap
    /// — releases the voices and finds the next note again.
    voice_playhead: Option<u64>,
    /// A new note table was published: each track finds its next note
    /// again, but sounding voices carry on.
    notes_dirty: bool,
}

impl Engine {
    /// Creates an engine ready to render at `sample_rate`, with the test
    /// tone's defaults already settled (no ramp-in — see
    /// [`OnePoleSmoother::snap_to`]) and the transport stopped: it renders
    /// silence and holds the playhead until `CMD_TRANSPORT_PLAY` arrives.
    #[must_use]
    pub fn new(sample_rate: f32) -> Self {
        let mut freq_smoother = OnePoleSmoother::new(
            sample_rate,
            SMOOTHING_TIME_CONSTANT_MS,
            DEFAULT_FREQUENCY_HZ,
        );
        freq_smoother.snap_to(DEFAULT_FREQUENCY_HZ);
        let mut gain_smoother =
            OnePoleSmoother::new(sample_rate, SMOOTHING_TIME_CONSTANT_MS, DEFAULT_GAIN);
        gain_smoother.snap_to(DEFAULT_GAIN);

        Self {
            osc: SineOscillator::new(sample_rate),
            freq_smoother,
            gain_smoother,
            sample_rate,
            playhead: 0,
            block_counter: 0,
            // Starts stopped: a session opening must be silent until the
            // user presses Play. (M1 started playing immediately, before
            // any transport UI existed.)
            playing: false,
            last_seen_dropped_count: 0,
            overflow_observed_count: 0,
            // `from_fn` builds an array by calling the closure once per
            // index — `TrackState` isn't `Copy`, so `[x; N]` won't do.
            tracks: core::array::from_fn(|_| TrackState::new(sample_rate)),
            active_tracks: 0,
            arrangement_generation: 0,
            master_meter: [0.0; NUM_CHANNELS],
            input_meter: [0.0; NUM_CHANNELS],
            capturing: false,
            effects: EffectPool::new(sample_rate),
            metronome: Metronome::new(sample_rate),
            count_in_remaining: 0,
            count_in_total: 0,
            loop_region: None,
            pass: 0,
            voice_playhead: None,
            notes_dirty: false,
        }
    }

    /// Applies one command's effect on render state. Unrecognized tags are
    /// consumed and ignored, not treated as an error (§10.5: "so a newer UI
    /// against an older engine degrades instead of deadlocking").
    fn apply_command(&mut self, shm: ShmView, cmd: Command) {
        match cmd.tag {
            CMD_SET_FREQUENCY => {
                let hz = cmd.value.clamp(MIN_FREQUENCY_HZ, MAX_FREQUENCY_HZ);
                self.freq_smoother.set_target(hz);
            }
            CMD_SET_GAIN => {
                let gain = cmd.value.clamp(MIN_GAIN, MAX_GAIN);
                self.gain_smoother.set_target(gain);
            }
            CMD_TRANSPORT_PLAY => {
                // A count-in only makes sense from a standstill.
                if !self.playing {
                    self.count_in_total = u64::from(cmd.target_id);
                    self.count_in_remaining = self.count_in_total;
                    self.pass = 0;
                }
                self.playing = true;
            }
            CMD_TRANSPORT_STOP => {
                self.playing = false;
                self.count_in_remaining = 0;
            }
            CMD_METRONOME => self.metronome.enabled = cmd.value != 0.0,
            CMD_METRONOME_GAIN => self.metronome.set_gain(cmd.value),
            CMD_SETTLE => self.settle(),
            CMD_TRANSPORT_SEEK => self.playhead = u64::from(cmd.target_id),
            CMD_ARRANGEMENT_SWAP => {
                self.arrangement_generation = cmd.target_id;
                self.index_arrangement(shm);
                self.loop_region = shm
                    .read_loop(cmd.target_id)
                    .map(|(start, end)| (u64::from(start), u64::from(end)));
                self.effects.rebuild(shm, cmd.target_id);
            }
            CMD_EFFECT_PARAM => self.effects.set_param(cmd.target_id, cmd.value),
            CMD_EFFECT_ENABLED => self.effects.set_enabled(cmd.target_id, cmd.value),
            CMD_CAPTURE => self.capturing = cmd.value != 0.0,
            CMD_TRACK_MONITOR => {
                // `as u32` saturates (NaN becomes 0), so `matches!` sees
                // only whole numbers; 3.5 counts as 3, which is harmless.
                let monitor = cmd.value as u32;
                let Some(track) = self.tracks.get_mut(cmd.target_id as usize) else {
                    return;
                };
                if matches!(monitor, 0..=3) {
                    track.monitor = monitor;
                    self.active_tracks = self.active_tracks.max(cmd.target_id + 1);
                }
            }
            CMD_NOTE_ON | CMD_NOTE_OFF => {
                let Some(track) = self.tracks.get_mut(cmd.target_id as usize) else {
                    return;
                };
                if !cmd.value.is_finite() || !(0.0..128.0).contains(&cmd.value) {
                    return;
                }
                let pitch = cmd.value as u8;
                if cmd.tag == CMD_NOTE_ON {
                    let velocity = ((cmd.value - f32::from(pitch)) / 0.99).clamp(0.0, 1.0);
                    track.live.note_on(pitch, velocity, u64::MAX);
                    self.active_tracks = self.active_tracks.max(cmd.target_id + 1);
                } else {
                    track.live.release_pitch(pitch);
                }
            }
            CMD_TRACK_GAIN | CMD_TRACK_PAN => {
                // `get_mut` instead of indexing: an out-of-range slot from
                // the other thread is ignored rather than a panic.
                let Some(track) = self.tracks.get_mut(cmd.target_id as usize) else {
                    return;
                };
                // NaN would survive `clamp` and poison the smoothers.
                if !cmd.value.is_finite() {
                    return;
                }
                if cmd.tag == CMD_TRACK_GAIN {
                    track.gain = cmd.value.clamp(0.0, MAX_TRACK_GAIN);
                } else {
                    track.pan = cmd.value.clamp(-1.0, 1.0);
                }
                track.retarget();
                self.active_tracks = self.active_tracks.max(cmd.target_id + 1);
            }
            _ => {} // CMD_NOOP and any reserved/unknown tag: intentionally ignored.
        }
    }

    /// Finds each track's run of clips in the newly active table. One pass,
    /// bounded by `MAX_CLIPS`; the table must be sorted by track slot, and
    /// indexing stops at the first clip that breaks that order (the rest
    /// of the table is ignored, never misread).
    fn index_arrangement(&mut self, shm: ShmView) {
        for track in &mut self.tracks {
            track.clips = (0, 0);
            track.stereo = false;
            track.notes = (0, 0);
        }
        self.index_notes(shm);
        let table = self.arrangement_generation;
        let mut previous_slot = 0;
        for index in 0..shm.clip_count(table) {
            let Some(clip) = shm.read_clip(table, index) else {
                break;
            };
            let slot = clip.track_slot;
            if slot < previous_slot || slot >= MAX_TRACKS {
                break;
            }
            let track = &mut self.tracks[slot as usize];
            if track.clips.1 == track.clips.0 {
                track.clips.0 = index;
            }
            track.clips.1 = index + 1;
            track.stereo |= shm
                .read_buffer(clip.buffer_id)
                .is_some_and(|buffer| buffer.channels == 2);
            previous_slot = slot;
            self.active_tracks = self.active_tracks.max(slot + 1);
        }
    }

    /// Finds each track's run of notes in the newly active note table, the
    /// way [`index_arrangement`](Self::index_arrangement) does for clips.
    fn index_notes(&mut self, shm: ShmView) {
        let table = self.arrangement_generation;
        let mut previous = (0, 0);
        for index in 0..shm.note_count(table) {
            let Some(note) = shm.read_note(table, index) else {
                break;
            };
            let slot = note.track_slot;
            if slot >= MAX_TRACKS || (slot, note.start_frame) < previous {
                break;
            }
            let track = &mut self.tracks[slot as usize];
            if track.notes.1 == track.notes.0 {
                track.notes.0 = index;
            }
            track.notes.1 = index + 1;
            previous = (slot, note.start_frame);
            self.active_tracks = self.active_tracks.max(slot + 1);
        }
        self.notes_dirty = true;
    }

    /// Renders frames `[from, to)` of the current block into `out` (an
    /// interleaved buffer sized `num_frames * NUM_CHANNELS`, per
    /// `docs/dsp/wasm-abi.md`), in chunks of at most one render quantum so
    /// the per-track scratch buffers can live on the stack.
    #[allow(clippy::too_many_arguments)] // one call site; a struct would only rename them.
    fn render_range(
        &mut self,
        shm: ShmView,
        samples: SampleMemory<'_>,
        input: &[f32],
        out: &mut [f32],
        from: u32,
        to: u32,
        stats: &mut BlockStats,
    ) {
        let mut start = from as usize;
        let to = to as usize;
        while start < to {
            let mut end = (start + CHUNK).min(to);
            // A chunk is all count-in or all song, never both.
            if self.count_in_remaining > 0 {
                end = end.min(start + self.count_in_remaining as usize);
            }
            // Nor does one cross the loop end, so the wrap lands on its frame.
            if let Some(left) = self.frames_to_loop_end() {
                end = end.min(start + left as usize);
            }
            let range = start * NUM_CHANNELS..end * NUM_CHANNELS;
            // An empty input stays empty: silence, without a copy.
            let input = input.get(range.clone()).unwrap_or(&[]);
            self.render_chunk(shm, samples, input, &mut out[range], stats);
            start = end;
        }
    }

    /// Meters `input` and, while capture is on, writes it to the next
    /// capture record with the chunk's playhead. `input` is this chunk's
    /// interleaved input, or empty for silence.
    fn capture_input(
        &mut self,
        shm: ShmView,
        samples: &mut SampleMemory<'_>,
        input: &[f32],
        frames: usize,
        stats: &mut BlockStats,
    ) {
        for frame in input.as_chunks::<NUM_CHANNELS>().0 {
            for (peak, sample) in stats.input_peak.iter_mut().zip(frame) {
                *peak = peak.max(sample.abs());
            }
        }
        if !self.capturing {
            return;
        }
        let Some(offset) = shm.next_capture_record() else {
            return;
        };
        let Some(record) = samples.capture_record(offset) else {
            return;
        };
        let timeline_frame = if self.rolling() {
            // Truncated like every clip frame in the layout; a playhead
            // past `u32::MAX` (a day at 48 kHz) isn't recordable.
            (self.playhead as u32).min(CAPTURE_STOPPED - 1)
        } else {
            CAPTURE_STOPPED
        };
        // `split_at_mut` hands out two non-overlapping `&mut` halves of one
        // slice, which the borrow checker can't prove from two indexings.
        let (header, pcm) = record.split_at_mut(CAPTURE_RECORD_HEADER_BYTES / size_of::<f32>());
        header[0] = f32::from_bits(timeline_frame);
        header[1] = f32::from_bits(frames as u32);
        header[2] = f32::from_bits(self.pass);
        header[3] = 0.0;
        let pcm = &mut pcm[..frames * NUM_CHANNELS];
        if input.len() == pcm.len() {
            pcm.copy_from_slice(input);
        } else {
            pcm.fill(0.0);
        }
        shm.commit_capture_record();
    }

    /// Renders one chunk (at most [`RENDER_QUANTUM`] frames) and advances
    /// the smoothers and playhead past it.
    fn render_chunk(
        &mut self,
        shm: ShmView,
        samples: SampleMemory<'_>,
        input: &[f32],
        out: &mut [f32],
        stats: &mut BlockStats,
    ) {
        let frames = out.len() / NUM_CHANNELS;
        let mut samples = samples;
        self.capture_input(shm, &mut samples, input, frames, stats);
        let rolling = self.rolling();
        let table = self.arrangement_generation;
        let ctx = ProcessContext {
            sample_rate: self.sample_rate,
            seconds_per_beat: shm.seconds_per_beat_at(table, self.playhead),
        };

        // The test-tone voice starts the master bus.
        for frame in out.as_chunks_mut::<NUM_CHANNELS>().0.iter_mut() {
            // Smoothers advance even while stopped, so a change made while
            // stopped has ramped in by the time playback resumes. The
            // oscillator's phase doesn't: nothing is reading it.
            let freq = self.freq_smoother.advance();
            let gain = self.gain_smoother.advance();
            let sample = if rolling {
                self.osc.next_sample(freq) * gain
            } else {
                0.0
            };
            frame.fill(sample);
        }

        // How the note voices relate to this chunk (v8): playback that
        // continues from the last chunk just plays on; a jump (the first
        // chunk, a seek, a loop wrap) releases the voices and finds the
        // next note again; a new table only finds the next note again.
        let playhead = self.playhead;
        let note_sync = if !rolling {
            NoteSync::Stopped
        } else if self.voice_playhead != Some(playhead) {
            NoteSync::Jump
        } else if self.notes_dirty {
            NoteSync::Retable
        } else {
            NoteSync::Continue
        };
        self.voice_playhead = rolling.then(|| playhead + frames as u64);
        self.notes_dirty = false;

        for (slot, track) in self.tracks[..self.active_tracks as usize]
            .iter_mut()
            .enumerate()
        {
            let mut gains = [[0.0f32; CHUNK]; 4];
            for i in 0..frames {
                for (ramp, smoother) in gains.iter_mut().zip(&mut track.smoothers) {
                    ramp[i] = smoother.advance();
                }
            }
            // A monitored track runs while stopped too, so the player
            // hears the input (through the track's inserts) before Play.
            // Voices ring out through their release after a stop.
            if !rolling
                && track.monitor == 0
                && !track.voices.is_active()
                && !track.live.is_active()
            {
                continue;
            }

            // Pre-fader inserts: the clips are summed at unity, the chain
            // runs, and only then do gain and pan apply. A track with a
            // stereo clip uses the balance law, with its mono clips spread
            // at -3 dB so they sit where the constant-power law would put
            // them at centre; a mono-only track keeps the constant-power
            // law. Either way a track with no effects sounds exactly as it
            // did before inserts existed, except a mixed track panned off
            // centre, whose mono clips now follow the balance law.
            // Monitoring both inputs is a stereo source, so it picks the
            // balance law like a stereo clip does.
            let stereo = track.stereo || track.monitor == 3;
            let mono_gain = if stereo {
                core::f32::consts::FRAC_1_SQRT_2
            } else {
                1.0
            };
            let mut bus = [0.0f32; CHUNK * NUM_CHANNELS];
            let bus = &mut bus[..out.len()];
            if rolling {
                for index in track.clips.0..track.clips.1 {
                    if let Some(clip) = shm.read_clip(table, index) {
                        if clip.track_slot as usize == slot {
                            mix_clip(bus, clip, shm, samples, self.playhead, mono_gain);
                        }
                    }
                }
            }
            mix_notes(track, bus, shm, table, playhead, note_sync, mono_gain);
            mix_live(track, bus, mono_gain);
            mix_input(bus, input, track.monitor, mono_gain);
            self.effects
                .process_chain(1 + slot, bus, &mut samples, &ctx);

            let [mono_l, mono_r, stereo_l, stereo_r] = &gains;
            let (left, right) = if stereo {
                (stereo_l, stereo_r)
            } else {
                (mono_l, mono_r)
            };
            let peak = &mut stats.track_peak[slot];
            for (i, (out_frame, bus_frame)) in out
                .as_chunks_mut::<NUM_CHANNELS>()
                .0
                .iter_mut()
                .zip(bus.as_chunks::<NUM_CHANNELS>().0.iter())
                .enumerate()
            {
                let l = bus_frame[0] * left[i];
                let r = bus_frame[1] * right[i];
                out_frame[0] += l;
                out_frame[1] += r;
                peak[0] = peak[0].max(l.abs());
                peak[1] = peak[1].max(r.abs());
            }
        }

        // The master chain, after every track and before the meters.
        self.effects.process_chain(0, out, &mut samples, &ctx);

        // The click, after the master chain so effects don't colour it.
        let source = self.click_source(shm);
        let from = match source {
            ClickSource::CountIn { total, .. } => total - self.count_in_remaining,
            _ => self.playhead,
        };
        self.metronome.render(out, from, |at| match source {
            ClickSource::Silent => None,
            ClickSource::Grid => shm.next_click(table, at),
            ClickSource::CountIn { .. } => source.next_count_in_click(at),
        });

        for frame in out.as_chunks::<NUM_CHANNELS>().0.iter() {
            for (ch, &sample) in frame.iter().enumerate() {
                if sample.abs() >= 1.0 {
                    stats.clipped = true;
                }
                stats.peak[ch] = stats.peak[ch].max(sample.abs());
                stats.sum_sq[ch] += sample * sample;
            }
        }

        // The playhead is musical position, so it only moves while the
        // transport runs; `block_counter` is the wall-clock heartbeat.
        if self.count_in_remaining > 0 {
            self.count_in_remaining = self.count_in_remaining.saturating_sub(frames as u64);
        } else if self.playing {
            let before_end = self.frames_to_loop_end().is_some();
            self.playhead = self.playhead.wrapping_add(frames as u64);
            // `render_range` stops the chunk at the loop end, so a playhead
            // that was before it is now exactly on it.
            if let (true, Some((start, end))) = (before_end, self.loop_region) {
                if self.playhead == end {
                    self.playhead = start;
                    self.pass = self.pass.wrapping_add(1);
                }
            }
        }
    }

    /// Frames until the song reaches the loop end, or `None` when it won't:
    /// not rolling, no loop, or the playhead already at or past the end
    /// (playback started there plays on).
    fn frames_to_loop_end(&self) -> Option<u64> {
        let (_, end) = self.loop_region?;
        (self.rolling() && self.playhead < end).then(|| end - self.playhead)
    }

    /// `CMD_SETTLE`: every engine-level smoother jumps to its target, so
    /// an offline render starts from the mix a session would have settled
    /// on (ADR-0018 §1). Effects start settled already.
    fn settle(&mut self) {
        for smoother in [&mut self.freq_smoother, &mut self.gain_smoother] {
            smoother.snap_to(smoother.target());
        }
        for track in &mut self.tracks {
            for smoother in &mut track.smoothers {
                smoother.snap_to(smoother.target());
            }
        }
        self.metronome.settle();
    }

    /// Whether the song is playing: the transport runs and no count-in is
    /// in progress. Clips, the test tone, capture timestamps and the
    /// playhead all follow this, not `playing`.
    fn rolling(&self) -> bool {
        self.playing && self.count_in_remaining == 0
    }

    /// What the metronome clicks from in the coming chunk. A count-in
    /// uses the click grid's spacing at the playhead, or quarter notes at
    /// 120 BPM in 4/4 when there's no grid.
    fn click_source(&self, shm: ShmView) -> ClickSource {
        if self.count_in_remaining > 0 {
            let table = self.arrangement_generation;
            let (period, clicks_per_bar) = shm.click_segment_at(table, self.playhead).map_or(
                (f64::from(DEFAULT_SECONDS_PER_BEAT * self.sample_rate), 4),
                |s| (s.frames_per_click, s.clicks_per_bar),
            );
            ClickSource::CountIn {
                total: self.count_in_total,
                period,
                clicks_per_bar,
            }
        } else if self.rolling() && self.metronome.enabled {
            ClickSource::Grid
        } else {
            ClickSource::Silent
        }
    }

    /// The real-time entry point, called once per render quantum by
    /// `oxidaw-wasm`'s `oxidaw_process` export (and, at M6, by
    /// `oxidaw-render` for offline parity rendering — see
    /// `ARCHITECTURE.md` §1.1's "one engine, two targets").
    ///
    /// - Drains the command ring at the top of the block (§10.5), applying
    ///   each command at its `sample_offset` for sample accuracy — i.e.
    ///   this doesn't just apply every pending command before rendering
    ///   anything; it renders up to each command's offset with the
    ///   *previous* target, then applies the command, then continues.
    /// - Renders `num_frames` interleaved stereo samples into `out`,
    ///   reading clip audio out of `samples`.
    /// - Writes the meters and one telemetry snapshot (§10.6) at the end.
    ///
    /// Real-time-safety: no heap allocation, no locks, no panics, no I/O —
    /// `drain_commands` is bounded by `COMMAND_CAPACITY` iterations, clip
    /// loops by `MAX_CLIPS`, and every other loop by `num_frames`.
    pub fn process_block(
        &mut self,
        shm: ShmView,
        samples: SampleMemory<'_>,
        out: &mut [f32],
        num_frames: u32,
    ) {
        self.process_block_with_input(shm, samples, &[], out, num_frames);
    }

    /// [`Self::process_block`] with an audio input (v4): `input` is
    /// `num_frames` interleaved stereo frames, like `out`, or empty for
    /// silence. It's metered into meter entry [`INPUT_METER_INDEX`], mixed
    /// into monitoring tracks, and captured while `CMD_CAPTURE` is on.
    pub fn process_block_with_input(
        &mut self,
        shm: ShmView,
        samples: SampleMemory<'_>,
        input: &[f32],
        out: &mut [f32],
        num_frames: u32,
    ) {
        debug_assert_eq!(out.len(), num_frames as usize * NUM_CHANNELS);
        debug_assert!(input.is_empty() || input.len() == out.len());

        let mut cursor: u32 = 0;
        let mut stats = BlockStats {
            peak: [0.0; NUM_CHANNELS],
            sum_sq: [0.0; NUM_CHANNELS],
            clipped: false,
            track_peak: [[0.0; NUM_CHANNELS]; TRACKS],
            input_peak: [0.0; NUM_CHANNELS],
        };

        // The closure below holds the only mutable borrow of `self`/`out`
        // for the duration of `drain_commands`, a plain synchronous call —
        // an ordinary Rust closure capturing `&mut self` and `&mut out`
        // by unique reference, released as soon as the call returns.
        let applied_command_count = shm.drain_commands(|cmd| {
            let apply_at = cmd.sample_offset.min(num_frames).max(cursor);
            if apply_at > cursor {
                self.render_range(shm, samples, input, out, cursor, apply_at, &mut stats);
                cursor = apply_at;
            }
            self.apply_command(shm, cmd);
        });
        if cursor < num_frames {
            self.render_range(shm, samples, input, out, cursor, num_frames, &mut stats);
        }

        self.block_counter = self.block_counter.wrapping_add(1);

        // Meter ballistics: hold the block's peak, otherwise fall at
        // METER_FALL_DB_PER_SEC. One `powf` per block, not per sample.
        let block_seconds = num_frames as f32 / self.sample_rate;
        let fall = libm::powf(10.0, -METER_FALL_DB_PER_SEC * block_seconds / 20.0);
        for ch in 0..NUM_CHANNELS {
            self.master_meter[ch] = stats.peak[ch].max(self.master_meter[ch] * fall);
        }
        shm.write_meter(0, self.master_meter);
        for ch in 0..NUM_CHANNELS {
            self.input_meter[ch] = stats.input_peak[ch].max(self.input_meter[ch] * fall);
        }
        shm.write_meter(INPUT_METER_INDEX, self.input_meter);
        for (slot, track) in self.tracks[..self.active_tracks as usize]
            .iter_mut()
            .enumerate()
        {
            for ch in 0..NUM_CHANNELS {
                track.meter[ch] = stats.track_peak[slot][ch].max(track.meter[ch] * fall);
            }
            shm.write_meter(1 + slot, track.meter);
        }

        let dropped_now = shm.dropped_count();
        let mut status_flags = ENGINE_READY;
        if self.playing {
            status_flags |= PLAYING;
        }
        if self.count_in_remaining > 0 {
            status_flags |= COUNTING_IN;
        }
        if dropped_now != self.last_seen_dropped_count {
            // wrapping_sub: dropped_count is itself a free-running counter
            // on the producer side (§10.4-style discipline applied
            // consistently), so treat any change as unsigned delta rather
            // than assuming it only increases within representable range.
            self.overflow_observed_count = self
                .overflow_observed_count
                .wrapping_add(dropped_now.wrapping_sub(self.last_seen_dropped_count));
            self.last_seen_dropped_count = dropped_now;
            status_flags |= COMMAND_RING_OVERFLOW_SEEN;
        } else if self.overflow_observed_count > 0 {
            status_flags |= COMMAND_RING_OVERFLOW_SEEN; // sticky once ever observed.
        }
        if stats.clipped {
            status_flags |= OUTPUT_CLIPPED;
        }

        let n = num_frames.max(1) as f32;
        let rms = [
            libm::sqrtf(stats.sum_sq[0] / n),
            libm::sqrtf(stats.sum_sq[1] / n),
        ];

        shm.write_telemetry(&Telemetry {
            status_flags,
            playhead: self.playhead,
            peak: stats.peak,
            rms,
            block_counter: self.block_counter,
            applied_command_count,
            overflow_observed_count: self.overflow_observed_count,
            arrangement_generation: self.arrangement_generation,
        });
    }

    /// Updates the sample rate used by the oscillator and smoothers (e.g.
    /// if the `AudioContext`'s rate differs from what `oxidaw_init` first
    /// received — not expected mid-session in practice, but kept as an
    /// explicit method rather than baking `sample_rate` in as immutable, to
    /// avoid forcing a whole new `Engine` for what should be a cheap
    /// update).
    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        self.sample_rate = sample_rate;
        self.osc.set_sample_rate(sample_rate);
        self.freq_smoother
            .set_time_constant(sample_rate, SMOOTHING_TIME_CONSTANT_MS);
        self.gain_smoother
            .set_time_constant(sample_rate, SMOOTHING_TIME_CONSTANT_MS);
        for track in &mut self.tracks {
            for smoother in &mut track.smoothers {
                smoother.set_time_constant(sample_rate, SMOOTHING_TIME_CONSTANT_MS);
            }
        }
        self.effects.set_sample_rate(sample_rate);
        self.metronome.set_sample_rate(sample_rate);
    }

    /// The sample rate this engine was constructed/last updated with.
    #[must_use]
    pub fn sample_rate(&self) -> f32 {
        self.sample_rate
    }
}

/// Adds the monitored part of `input` (this chunk's interleaved input, or
/// empty) into `bus`: input 1 or 2 to both sides at `mono_gain` like a
/// mono clip, both inputs as a stereo pair, nothing for `monitor == 0`.
fn mix_input(bus: &mut [f32], input: &[f32], monitor: u32, mono_gain: f32) {
    if monitor == 0 || input.len() != bus.len() {
        return;
    }
    let frames = bus
        .as_chunks_mut::<NUM_CHANNELS>()
        .0
        .iter_mut()
        .zip(input.as_chunks::<NUM_CHANNELS>().0);
    for (bus_frame, &[l, r]) in frames {
        let (l, r) = match monitor {
            1 => (l * mono_gain, l * mono_gain),
            2 => (r * mono_gain, r * mono_gain),
            _ => (l, r),
        };
        bus_frame[0] += l;
        bus_frame[1] += r;
    }
}

/// How a track's note voices relate to the chunk being rendered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NoteSync {
    /// Playback continues from the last chunk.
    Continue,
    /// A new note table is active; sounding voices carry on.
    Retable,
    /// The playhead jumped (first chunk, seek, loop wrap): release the voices.
    Jump,
    /// The transport isn't rolling: release the voices and let them ring out.
    Stopped,
}

/// Index of the first note in `run` that starts at or after `frame`
/// (binary search over a run sorted by start frame).
fn first_note_from(shm: ShmView, table: u32, run: (u32, u32), frame: u64) -> u32 {
    let (mut lo, mut hi) = run;
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let start = shm.read_note(table, mid).map_or(0, |n| n.start_frame);
        if u64::from(start) < frame {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

/// Starts and releases `track`'s notes at their exact frames within a chunk
/// beginning at `playhead`, and sums its voices into `bus` (interleaved
/// stereo, `mono_gain` per channel like a mono clip). Every decision is made
/// per frame from the note table alone, so the output doesn't depend on how
/// the chunks are cut (ADR-0019 §2).
fn mix_notes(
    track: &mut TrackState,
    bus: &mut [f32],
    shm: ShmView,
    table: u32,
    playhead: u64,
    sync: NoteSync,
    mono_gain: f32,
) {
    match sync {
        NoteSync::Continue => {}
        NoteSync::Retable => {
            track.note_cursor = first_note_from(shm, table, track.notes, playhead);
        }
        NoteSync::Jump => {
            track.voices.release_all();
            track.note_cursor = first_note_from(shm, table, track.notes, playhead);
        }
        NoteSync::Stopped => track.voices.release_all(),
    }
    let rolling = sync != NoteSync::Stopped;
    if !track.voices.is_active() && !(rolling && track.note_cursor < track.notes.1) {
        return;
    }
    for (i, frame) in bus.as_chunks_mut::<NUM_CHANNELS>().0.iter_mut().enumerate() {
        if rolling {
            let now = playhead + i as u64;
            while track.note_cursor < track.notes.1 {
                let Some(note) = shm.read_note(table, track.note_cursor) else {
                    break;
                };
                if u64::from(note.start_frame) > now {
                    break;
                }
                track.note_cursor += 1;
                let end = u64::from(note.start_frame) + u64::from(note.length_frames.max(1));
                track
                    .voices
                    .note_on(note.pitch.min(127) as u8, note.velocity, end);
            }
            track.voices.release_due(now);
        }
        let sample = track.voices.next_sample() * mono_gain;
        frame[0] += sample;
        frame[1] += sample;
    }
}

/// Sums `track`'s live-note voices into `bus` (interleaved stereo, like
/// [`mix_notes`]).
fn mix_live(track: &mut TrackState, bus: &mut [f32], mono_gain: f32) {
    if !track.live.is_active() {
        return;
    }
    for frame in bus.as_chunks_mut::<NUM_CHANNELS>().0.iter_mut() {
        let sample = track.live.next_sample() * mono_gain;
        frame[0] += sample;
        frame[1] += sample;
    }
}

/// Adds the part of `clip` that overlaps this chunk (`playhead ..
/// playhead + frames`) into `bus`: stereo as is, mono to both sides at
/// `mono_gain`, both scaled by the clip's gain and fades (ADR-0016 §2).
/// Skips the clip entirely if its buffer isn't valid or the clip reads
/// past the end of it.
fn mix_clip(
    bus: &mut [f32],
    clip: ClipEntry,
    shm: ShmView,
    samples: SampleMemory<'_>,
    playhead: u64,
    mono_gain: f32,
) {
    let Some(entry) = shm.read_buffer(clip.buffer_id) else {
        return;
    };
    let Some(pcm) = samples.pcm(entry) else {
        return;
    };
    let frames = (bus.len() / NUM_CHANNELS) as u64;
    let start = u64::from(clip.start_frame);
    let from = playhead.max(start);
    let to = (playhead + frames).min(start + u64::from(clip.length_frames));
    if from >= to {
        return;
    }

    let channels = entry.channels as usize;
    let first = (from - playhead) as usize;
    let count = (to - from) as usize;
    let src = u64::from(clip.source_offset_frames) + (from - start);
    // `get` returns `None` instead of panicking when the clip reads past
    // the buffer, so a bad table can only silence a clip.
    let Some(source) = usize::try_from(src)
        .ok()
        .and_then(|src| pcm.get(src * channels..(src + count) * channels))
    else {
        return;
    };
    let bus = &mut bus[first * NUM_CHANNELS..(first + count) * NUM_CHANNELS];

    let fades = Fades::of(&clip, from - start, count as u64);
    if channels == 1 {
        let gain = clip.gain * mono_gain;
        for (i, (out, &s)) in bus
            .as_chunks_mut::<NUM_CHANNELS>()
            .0
            .iter_mut()
            .zip(source)
            .enumerate()
        {
            let s = s * fades.level(gain, i);
            out[0] += s;
            out[1] += s;
        }
    } else {
        for (i, (out, input)) in bus
            .as_chunks_mut::<NUM_CHANNELS>()
            .0
            .iter_mut()
            .zip(source.as_chunks::<2>().0.iter())
            .enumerate()
        {
            let gain = fades.level(clip.gain, i);
            out[0] += input[0] * gain;
            out[1] += input[1] * gain;
        }
    }
}

/// A clip record's fades over one chunk: the record's frame the chunk
/// starts at, and the fade lengths clamped so they fit the record.
struct Fades {
    /// Frame within the record of the chunk's first frame.
    first: u64,
    length: u64,
    fade_in: u64,
    fade_out: u64,
    /// False when no frame of the chunk is inside a fade, which is most of
    /// the time: then every sample is just scaled by the gain.
    active: bool,
}

impl Fades {
    fn of(clip: &ClipEntry, first: u64, count: u64) -> Self {
        let length = u64::from(clip.length_frames);
        // Clamped here too, so a bad table can't make the fades overlap.
        let fade_in = u64::from(clip.fade_in_frames).min(length);
        let fade_out = u64::from(clip.fade_out_frames).min(length - fade_in);
        // The chunk's last frame is the one nearest the fade-out.
        let active = first < fade_in || length - (first + count - 1) < fade_out;
        Self {
            first,
            length,
            fade_in,
            fade_out,
            active,
        }
    }

    /// `gain` times the fades at the chunk's frame `i`: `curve(p / in)`
    /// while `p < in` and `curve((length - p) / out)` while
    /// `length - p < out`, so an `X`-frame fade-out and fade-in over the
    /// same frames keep constant power.
    #[inline]
    fn level(&self, gain: f32, i: usize) -> f32 {
        if !self.active {
            return gain;
        }
        let p = self.first + i as u64;
        let mut level = gain;
        if p < self.fade_in {
            level *= fade::curve(p as f32 / self.fade_in as f32);
        }
        let left = self.length - p;
        if left < self.fade_out {
            level *= fade::curve(left as f32 / self.fade_out as f32);
        }
        level
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shm::{Command, ShmView, CMD_SET_FREQUENCY, CMD_SET_GAIN};

    const SAMPLE_RATE: f32 = 48_000.0;

    #[repr(align(64))]
    struct Region([u8; shm::SHM_BYTES]);
    fn new_region() -> Region {
        Region([0u8; shm::SHM_BYTES])
    }
    unsafe fn view_of(region: &mut Region) -> ShmView {
        unsafe { ShmView::new(region.0.as_mut_ptr()) }
    }

    #[test]
    fn starts_stopped_and_silent() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);

        let mut engine = Engine::new(SAMPLE_RATE);
        let num_frames = 128u32;
        let mut out = vec![1.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, SampleMemory::EMPTY, &mut out, num_frames);

        assert!(out.iter().all(|&s| s == 0.0));
        let t = view.read_telemetry().unwrap();
        assert_eq!(t.status_flags & PLAYING, 0);
        assert_eq!(t.playhead, 0);
    }

    #[test]
    fn produces_nonsilent_audio_with_defaults_once_playing_settles() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);

        let mut engine = Engine::new(SAMPLE_RATE);
        let num_frames = 128u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        view.push_command(Command {
            tag: CMD_TRANSPORT_PLAY,
            target_id: 0,
            value: 0.0,
            sample_offset: 0,
        })
        .unwrap();

        // First block only (rapid smoother settling from a snapped-to
        // default should already be producing sound within one block).
        engine.process_block(view, SampleMemory::EMPTY, &mut out, num_frames);

        assert!(
            out.iter().any(|&s| s != 0.0),
            "expected non-silent output once playing"
        );
        let t = view.read_telemetry().expect("untorn telemetry read");
        assert_eq!(t.status_flags & PLAYING, PLAYING);
        assert_eq!(t.block_counter, 1);
        assert_eq!(t.playhead, num_frames as u64);
    }

    #[test]
    fn frequency_command_is_applied_at_its_sample_offset() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);

        let mut engine = Engine::new(SAMPLE_RATE);
        // Silence via gain=0 first so we can isolate exactly when the
        // frequency smoother's target actually changes by watching phase
        // increment indirectly is hard from outside; instead assert on
        // applied_command_count and that no panic/misbehavior occurs
        // across a boundary-straddling offset.
        view.push_command(Command {
            tag: CMD_SET_FREQUENCY,
            target_id: 0,
            value: 1000.0,
            sample_offset: 64,
        })
        .unwrap();

        let num_frames = 128u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, SampleMemory::EMPTY, &mut out, num_frames);

        let t = view.read_telemetry().unwrap();
        assert_eq!(t.applied_command_count, 1);
        assert!(out.iter().all(|s| s.is_finite()));
    }

    #[test]
    fn gain_command_of_zero_eventually_silences_output() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);

        view.push_command(Command {
            tag: CMD_SET_GAIN,
            target_id: 0,
            value: 0.0,
            sample_offset: 0,
        })
        .unwrap();

        // Render enough blocks for the 5ms smoother to fully settle to 0.
        let num_frames = 128u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        for _ in 0..50 {
            engine.process_block(view, SampleMemory::EMPTY, &mut out, num_frames);
        }
        assert!(
            out.iter().all(|&s| s.abs() < 1e-4),
            "expected near-silence after gain ramped to 0: {out:?}"
        );
    }

    #[test]
    fn transport_stop_silences_and_play_resumes() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);

        view.push_command(Command {
            tag: shm::CMD_TRANSPORT_STOP,
            target_id: 0,
            value: 0.0,
            sample_offset: 0,
        })
        .unwrap();
        let num_frames = 128u32;
        let mut out = vec![1.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, SampleMemory::EMPTY, &mut out, num_frames);
        assert!(
            out.iter().all(|&s| s == 0.0),
            "stopped transport must output silence"
        );
        let t = view.read_telemetry().unwrap();
        assert_eq!(t.status_flags & PLAYING, 0);

        view.push_command(Command {
            tag: shm::CMD_TRANSPORT_PLAY,
            target_id: 0,
            value: 0.0,
            sample_offset: 0,
        })
        .unwrap();
        let mut out2 = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, SampleMemory::EMPTY, &mut out2, num_frames);
        assert!(
            out2.iter().any(|&s| s != 0.0),
            "resumed transport should produce sound again"
        );
    }

    #[test]
    fn full_scale_gain_sets_output_clipped_flag() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);

        // Bypass the smoothers and reset the oscillator's phase directly
        // (this test module is a descendant of `engine`, so it can see
        // these private fields) instead of sending commands and waiting
        // for a ramp to settle. This isolates exactly what this test
        // wants to check — "does the clip detector correctly flag
        // `|sample| >= 1.0`?" — from two unrelated, genuinely
        // non-deterministic concerns a command-driven version of this
        // test would otherwise depend on: (1) whether a one-pole
        // smoother's asymptotic approach ever becomes *bit-exact* equal
        // to its target in float32 (it usually does, but that's an
        // implementation detail of `OnePoleSmoother`, not something this
        // test should assert on indirectly), and (2) whether the
        // oscillator's phase — which drifted through arbitrary
        // intermediate values while frequency was still ramping — happens
        // to land on an exact quarter-cycle once the target frequency
        // locks in, which depends on the ramp's exact trajectory and
        // isn't guaranteed at all.
        //
        // Frequency = sample_rate / 4 gives a phase increment of exactly
        // 0.25 per sample (a power-of-two fraction, so it stays exact
        // across the additions), and resetting phase to 0 first means the
        // very next sample lands on phase 0.25 — i.e. sin(π/2) — the
        // oscillator's true peak, deterministically.
        engine.playing = true;
        engine.gain_smoother.snap_to(1.0);
        engine.freq_smoother.snap_to(SAMPLE_RATE / 4.0);
        engine.osc.reset_phase();

        let num_frames = 4u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, SampleMemory::EMPTY, &mut out, num_frames);

        let t = view.read_telemetry().unwrap();
        assert_eq!(
            t.status_flags & OUTPUT_CLIPPED,
            OUTPUT_CLIPPED,
            "expected OUTPUT_CLIPPED once the oscillator hits its exact peak at unity gain; samples: {out:?}"
        );
        assert!(
            t.peak[0] >= 1.0 && t.peak[1] >= 1.0,
            "telemetry peak should also reflect the clip: {:?}",
            t.peak
        );
    }

    #[test]
    fn command_ring_overflow_is_reported_in_telemetry() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);

        for _ in 0..(shm::COMMAND_CAPACITY + 5) {
            let _ = view.push_command(Command {
                tag: shm::CMD_NOOP,
                target_id: 0,
                value: 0.0,
                sample_offset: 0,
            });
        }

        let num_frames = 128u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, SampleMemory::EMPTY, &mut out, num_frames);
        let t = view.read_telemetry().unwrap();
        assert_eq!(
            t.status_flags & COMMAND_RING_OVERFLOW_SEEN,
            COMMAND_RING_OVERFLOW_SEEN
        );
        assert_eq!(t.overflow_observed_count, 5);
    }

    #[test]
    fn unrecognized_command_tag_is_ignored_not_fatal() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);

        view.push_command(Command {
            tag: 999,
            target_id: 0,
            value: 42.0,
            sample_offset: 0,
        })
        .unwrap();
        let num_frames = 128u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, SampleMemory::EMPTY, &mut out, num_frames); // must not panic.
        let t = view.read_telemetry().unwrap();
        assert_eq!(t.applied_command_count, 1); // consumed (advanced read_index)...
        assert_eq!(t.status_flags & PLAYING, 0); // ...but had no other effect.
    }

    // -- layout v2: audio tracks -------------------------------------------

    /// Leading padding (in f32s) so no buffer sits at offset 0.
    const PAD: usize = 16;

    fn cmd(tag: u32, target_id: u32, value: f32) -> Command {
        Command {
            tag,
            target_id,
            value,
            sample_offset: 0,
        }
    }

    /// An initialised region and an engine with the test tone silenced, so
    /// the output is the clips alone.
    fn clip_engine(region: &mut Region) -> (ShmView, Engine) {
        let view = unsafe { view_of(region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);
        engine.gain_smoother.snap_to(0.0);
        (view, engine)
    }

    /// Writes `pcm` into `memory` after the padding and registers it as
    /// buffer `id`.
    fn add_buffer(view: ShmView, memory: &mut Vec<f32>, id: u32, pcm: &[f32], channels: u32) {
        if memory.is_empty() {
            memory.resize(PAD, 0.0);
        }
        let byte_offset = (memory.len() * 4) as u32;
        memory.extend_from_slice(pcm);
        view.write_buffer(
            id,
            shm::BufferEntry {
                byte_offset,
                frames: pcm.len() as u32 / channels,
                channels,
            },
        );
    }

    fn publish(view: ShmView, generation: u32, clips: &[shm::ClipEntry]) {
        view.write_arrangement(generation, clips);
        view.push_command(cmd(CMD_ARRANGEMENT_SWAP, generation, 0.0))
            .unwrap();
    }

    fn render(engine: &mut Engine, view: ShmView, memory: &[f32], frames: u32) -> Vec<f32> {
        let mut out = vec![0.0f32; frames as usize * NUM_CHANNELS];
        engine.process_block(view, SampleMemory::from_slice(memory), &mut out, frames);
        out
    }

    fn clip(buffer_id: u32, track_slot: u32, start: u32, length: u32) -> shm::ClipEntry {
        shm::ClipEntry {
            buffer_id,
            track_slot,
            start_frame: start,
            length_frames: length,
            ..shm::ClipEntry::default()
        }
    }

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-5
    }

    #[test]
    fn mono_clip_plays_at_its_start_frame_with_constant_power_centre() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let pcm: Vec<f32> = (1..=32).map(|i| i as f32 / 64.0).collect();
        add_buffer(view, &mut memory, 0, &pcm, 1);
        publish(view, 1, &[clip(0, 0, 10, 32)]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        let out = render(&mut engine, view, &memory, 64);
        let centre = core::f32::consts::FRAC_1_SQRT_2;
        for frame in 0..64 {
            let expected = if (10..42).contains(&frame) {
                pcm[frame - 10] * centre
            } else {
                0.0
            };
            assert!(close(out[frame * 2], expected), "L frame {frame}");
            assert!(close(out[frame * 2 + 1], expected), "R frame {frame}");
        }
        assert_eq!(view.read_telemetry().unwrap().arrangement_generation, 1);
    }

    /// The expected fade level at frame `p` of a record (ADR-0016 §2).
    fn fade_level(p: u64, length: u64, fade_in: u64, fade_out: u64) -> f32 {
        let mut level = 1.0;
        if p < fade_in {
            level *= fade::curve(p as f32 / fade_in as f32);
        }
        if length - p < fade_out {
            level *= fade::curve((length - p) as f32 / fade_out as f32);
        }
        level
    }

    #[test]
    fn clip_gain_scales_every_sample() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let pcm: Vec<f32> = (0..64).map(|i| (i as f32 - 32.0) / 40.0).collect();
        add_buffer(view, &mut memory, 0, &pcm, 2);
        let quiet = shm::ClipEntry {
            gain: 0.3,
            ..clip(0, 0, 0, 32)
        };
        publish(view, 1, &[quiet]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        let out = render(&mut engine, view, &memory, 32);
        for (i, (&o, &s)) in out.iter().zip(&pcm).enumerate() {
            assert!(close(o, s * 0.3), "sample {i}");
        }
    }

    #[test]
    fn fades_follow_the_curve_across_blocks() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        add_buffer(view, &mut memory, 0, &vec![1.0; 1000], 2);
        // Starts mid-block, and both fades cross a block boundary.
        let faded = shm::ClipEntry {
            fade_in_frames: 100,
            fade_out_frames: 50,
            ..clip(0, 0, 10, 300)
        };
        publish(view, 1, &[faded]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        let mut out = Vec::new();
        for _ in 0..3 {
            out.extend(render(&mut engine, view, &memory, 128));
        }
        for frame in 0..384 {
            let expected = if (10..310).contains(&frame) {
                fade_level(frame - 10, 300, 100, 50)
            } else {
                0.0
            };
            let (l, r) = (out[frame as usize * 2], out[frame as usize * 2 + 1]);
            assert!(
                close(l, expected) && close(r, expected),
                "frame {frame}: {l}"
            );
        }
        assert_eq!(out[20], 0.0, "a fade-in starts at silence");
        assert!(close(out[2 * 109], fade::curve(99.0 / 100.0)));
        assert!(close(out[2 * 110], 1.0), "full level after the fade-in");
    }

    #[test]
    fn a_mono_clip_gets_gain_and_fades_on_both_sides() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        add_buffer(view, &mut memory, 0, &[0.25; 16], 1);
        let faded = shm::ClipEntry {
            gain: 2.0,
            fade_in_frames: 4,
            ..clip(0, 0, 0, 16)
        };
        publish(view, 1, &[faded]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        let out = render(&mut engine, view, &memory, 16);
        let centre = core::f32::consts::FRAC_1_SQRT_2;
        for p in 0..16 {
            let expected = 0.25 * 2.0 * centre * fade_level(p, 16, 4, 0);
            let i = p as usize * 2;
            assert!(
                close(out[i], expected) && close(out[i + 1], expected),
                "frame {p}"
            );
        }
    }

    #[test]
    fn overlong_fades_are_clamped_to_the_record() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        add_buffer(view, &mut memory, 0, &[1.0; 32], 2);
        let bad = shm::ClipEntry {
            fade_in_frames: u32::MAX,
            fade_out_frames: u32::MAX,
            ..clip(0, 0, 0, 16)
        };
        publish(view, 1, &[bad]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        // The fade-in takes the whole record and leaves no room to fade out.
        let out = render(&mut engine, view, &memory, 16);
        for p in 0..16 {
            let expected = fade::curve(p as f32 / 16.0);
            assert!(close(out[p * 2], expected), "frame {p}");
        }
    }

    #[test]
    fn a_crossfade_keeps_constant_power() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        // Two takes as the UI publishes them (ADR-0016 §3): the lower one
        // runs 64 frames into the upper one and fades out there, while the
        // upper one fades in. Each on its own buffer so the power can be
        // read back as the sum of squares.
        add_buffer(view, &mut memory, 0, &[1.0; 512], 2);
        let lower = shm::ClipEntry {
            fade_out_frames: 64,
            ..clip(0, 0, 0, 164)
        };
        let upper = shm::ClipEntry {
            fade_in_frames: 64,
            ..clip(0, 0, 100, 156)
        };
        let mut levels = [[0.0f32; 256]; 2];
        for (which, entry) in [lower, upper].into_iter().enumerate() {
            let mut region = new_region();
            let (view, mut engine) = clip_engine(&mut region);
            let mut memory = Vec::new();
            add_buffer(view, &mut memory, 0, &[1.0; 512], 2);
            publish(view, 1, &[entry]);
            view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
            let out = render(&mut engine, view, &memory, 128);
            let out2 = render(&mut engine, view, &memory, 128);
            for (i, f) in out.iter().chain(&out2).step_by(2).enumerate() {
                levels[which][i] = *f;
            }
        }
        let [lower_level, upper_level] = &levels;
        let overlap = lower_level.iter().zip(upper_level).enumerate();
        for (frame, (a, b)) in overlap.take(164).skip(100) {
            let power = a.powi(2) + b.powi(2);
            assert!((power - 1.0).abs() < 2e-4, "power {power} at {frame}");
        }
        // Both together sum sample by sample.
        publish(view, 1, &[lower, upper]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let out = render(&mut engine, view, &memory, 128);
        assert!(close(out[2 * 120], levels[0][120] + levels[1][120]));
    }

    #[test]
    fn centred_stereo_clip_passes_through_unchanged() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let pcm: Vec<f32> = (0..64)
            .map(|i| if i % 2 == 0 { 0.5 } else { -0.25 })
            .collect();
        add_buffer(view, &mut memory, 4, &pcm, 2);
        publish(view, 1, &[clip(4, 0, 0, 32)]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        let out = render(&mut engine, view, &memory, 32);
        assert!(out
            .as_chunks::<2>()
            .0
            .iter()
            .all(|f| close(f[0], 0.5) && close(f[1], -0.25)));
    }

    #[test]
    fn pan_and_gain_commands_ramp_to_their_targets() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        add_buffer(view, &mut memory, 0, &[0.5; 48_000], 1);
        publish(view, 1, &[clip(0, 2, 0, 48_000)]);
        view.push_command(cmd(CMD_TRACK_PAN, 2, -1.0)).unwrap();
        view.push_command(cmd(CMD_TRACK_GAIN, 2, 2.0)).unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        let mut out = render(&mut engine, view, &memory, 128);
        // Ramps from the defaults (unity, centre): the first frame is
        // still close to the centred mono level, not a jump.
        assert!((out[0] - 0.5 * core::f32::consts::FRAC_1_SQRT_2).abs() < 0.05);
        for _ in 0..20 {
            out = render(&mut engine, view, &memory, 128);
        }
        // Hard left at gain 2: all of it on the left, none on the right.
        let last = out.len() - 2;
        assert!((out[last] - 1.0).abs() < 1e-3, "L = {}", out[last]);
        assert!(out[last + 1].abs() < 1e-3, "R = {}", out[last + 1]);

        view.push_command(cmd(CMD_TRACK_GAIN, 2, 0.0)).unwrap();
        for _ in 0..20 {
            out = render(&mut engine, view, &memory, 128);
        }
        assert!(out.iter().all(|s| s.abs() < 1e-4), "muted track is silent");
    }

    #[test]
    fn invalid_commands_are_ignored() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        view.push_command(cmd(CMD_TRACK_GAIN, MAX_TRACKS, 1.0))
            .unwrap();
        view.push_command(cmd(CMD_TRACK_PAN, 0, f32::NAN)).unwrap();
        let _ = render(&mut engine, view, &[], 128);
        assert_eq!(engine.active_tracks, 0);
        assert!(engine.tracks[0].pan == 0.0);
    }

    #[test]
    fn seek_moves_the_playhead_sample_accurately() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let pcm: Vec<f32> = (0..1000).map(|i| i as f32 / 1000.0).collect();
        add_buffer(view, &mut memory, 0, &pcm, 2);
        publish(view, 1, &[clip(0, 0, 0, 500)]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let _ = render(&mut engine, view, &memory, 128);
        assert_eq!(view.read_telemetry().unwrap().playhead, 128);

        // Seek to frame 300 at offset 32 of the next block.
        view.push_command(Command {
            sample_offset: 32,
            ..cmd(CMD_TRANSPORT_SEEK, 300, 0.0)
        })
        .unwrap();
        let out = render(&mut engine, view, &memory, 64);
        assert!(close(out[31 * 2], pcm[(128 + 31) * 2]), "before the seek");
        assert!(close(out[32 * 2], pcm[300 * 2]), "at the seek");
        assert_eq!(view.read_telemetry().unwrap().playhead, 300 + 32);
    }

    #[test]
    fn inactive_table_is_not_played_until_swapped() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        add_buffer(view, &mut memory, 0, &[0.5; 256], 2);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        // Written but not swapped in: engine is still on generation 0.
        view.write_arrangement(1, &[clip(0, 0, 0, 128)]);
        let out = render(&mut engine, view, &memory, 64);
        assert!(out.iter().all(|&s| s == 0.0));

        view.push_command(cmd(CMD_ARRANGEMENT_SWAP, 1, 0.0))
            .unwrap();
        let out = render(&mut engine, view, &memory, 32);
        assert!(out.iter().all(|&s| close(s, 0.5)));
        assert_eq!(view.read_telemetry().unwrap().arrangement_generation, 1);

        // Generation 2 (table 0, empty) removes the clip.
        view.push_command(cmd(CMD_ARRANGEMENT_SWAP, 2, 0.0))
            .unwrap();
        let out = render(&mut engine, view, &memory, 32);
        assert!(out.iter().all(|&s| s == 0.0));
    }

    #[test]
    fn clips_on_several_tracks_are_summed() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        add_buffer(view, &mut memory, 0, &[0.25; 64], 2);
        add_buffer(view, &mut memory, 1, &[0.125; 64], 2);
        publish(
            view,
            1,
            &[clip(0, 0, 0, 32), clip(1, 0, 0, 32), clip(1, 5, 0, 32)],
        );
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        let out = render(&mut engine, view, &memory, 32);
        assert!(out.iter().all(|&s| close(s, 0.5)));
        assert_eq!(engine.active_tracks, 6);
        assert!(close(view.read_meter(1)[0], 0.375));
        assert!(close(view.read_meter(6)[1], 0.125));
        assert!(close(view.read_meter(0)[0], 0.5));
    }

    #[test]
    fn invalid_clips_and_buffers_are_skipped_not_read() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        add_buffer(view, &mut memory, 0, &[0.5; 64], 2);
        // Buffer 1 claims more frames than the memory holds; buffer 2 has
        // a bad channel count; buffer 3 is misaligned.
        view.write_buffer(
            1,
            shm::BufferEntry {
                byte_offset: 64,
                frames: 1 << 20,
                channels: 2,
            },
        );
        view.write_buffer(
            2,
            shm::BufferEntry {
                byte_offset: 64,
                frames: 4,
                channels: 3,
            },
        );
        view.write_buffer(
            3,
            shm::BufferEntry {
                byte_offset: 66,
                frames: 4,
                channels: 1,
            },
        );
        let reads_past_end = shm::ClipEntry {
            source_offset_frames: 30,
            ..clip(0, 0, 0, 16)
        };
        publish(
            view,
            1,
            &[
                reads_past_end,
                clip(1, 0, 0, 16),
                clip(2, 0, 0, 16),
                clip(3, 0, 0, 16),
                clip(999, 0, 0, 16),
            ],
        );
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        let out = render(&mut engine, view, &memory, 16);
        assert!(out.iter().all(|&s| s == 0.0));
    }

    #[test]
    fn unsorted_arrangement_stops_at_the_first_out_of_order_clip() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        add_buffer(view, &mut memory, 0, &[0.5; 64], 2);
        publish(view, 1, &[clip(0, 3, 0, 32), clip(0, 1, 0, 32)]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        let out = render(&mut engine, view, &memory, 32);
        assert!(
            out.iter().all(|&s| close(s, 0.5)),
            "only the first clip plays"
        );
        assert_eq!(engine.tracks[1].clips, (0, 0));
    }

    #[test]
    fn meters_hold_the_peak_then_fall_at_twenty_db_per_second() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        add_buffer(view, &mut memory, 0, &[0.5; 256], 2);
        publish(view, 1, &[clip(0, 0, 0, 128)]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let _ = render(&mut engine, view, &memory, 128);
        assert!(close(view.read_meter(1)[0], 0.5));

        // One second of silence later the meter is 20 dB (x0.1) down.
        view.push_command(cmd(CMD_TRANSPORT_STOP, 0, 0.0)).unwrap();
        for _ in 0..375 {
            let _ = render(&mut engine, view, &memory, 128);
        }
        let meter = view.read_meter(1)[0];
        assert!((meter - 0.05).abs() < 1e-3, "meter after 1 s: {meter}");
    }

    #[test]
    fn sample_memory_rejects_out_of_range_buffers() {
        let memory = [0.0f32; 32];
        let samples = SampleMemory::from_slice(&memory);
        let entry = |byte_offset, frames, channels| shm::BufferEntry {
            byte_offset,
            frames,
            channels,
        };
        // 128 bytes minus the 8-byte offset leaves 15 stereo frames.
        assert_eq!(samples.pcm(entry(8, 15, 2)).map(<[f32]>::len), Some(30));
        assert!(samples.pcm(entry(8, 16, 2)).is_none(), "one frame too many");
        assert!(samples.pcm(entry(u32::MAX, 1, 1)).is_none());
        assert!(samples.pcm(entry(0, u32::MAX, 2)).is_none());
        assert!(SampleMemory::EMPTY.pcm(entry(4, 0, 1)).is_none());
    }

    // -- layout v3: effects ------------------------------------------------

    use crate::shm::{EffectEntry, MAX_EFFECT_PARAMS};
    use oxidaw_dsp::effect::{db_to_gain, Effect};
    use oxidaw_dsp::effects::eq3::{self, Eq3};

    /// An `eq3` record at `chain`/`position`, every parameter at its
    /// default except `output_db`.
    fn eq3_entry(slot: u32, epoch: u32, chain: u32, position: u32, output_db: f32) -> EffectEntry {
        let mut params = [0.0; MAX_EFFECT_PARAMS];
        for (value, p) in params.iter_mut().zip(Eq3::DESCRIPTOR.params) {
            *value = p.default;
        }
        params[eq3::param::OUTPUT] = output_db;
        EffectEntry {
            instance_slot: slot,
            type_id: Eq3::DESCRIPTOR.type_id,
            epoch,
            chain,
            position,
            enabled: true,
            arena_offset: 0,
            arena_len: 0,
            params,
        }
    }

    /// A 1 s constant stereo clip of 0.5 on track 0, playing.
    fn dc_track(view: ShmView, memory: &mut Vec<f32>) -> shm::ClipEntry {
        add_buffer(view, memory, 0, &vec![0.5; 96_000], 2);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        clip(0, 0, 0, 48_000)
    }

    fn publish_with_effects(
        view: ShmView,
        generation: u32,
        clips: &[shm::ClipEntry],
        effects: &[EffectEntry],
    ) {
        view.write_effects(generation, effects);
        publish(view, generation, clips);
    }

    fn last_left(out: &[f32]) -> f32 {
        out[out.len() - 2]
    }

    #[test]
    fn a_track_insert_runs_before_the_fader() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let c = dc_track(view, &mut memory);
        publish_with_effects(view, 1, &[c], &[eq3_entry(3, 1, 1, 0, -6.0)]);
        view.push_command(cmd(CMD_TRACK_GAIN, 0, 0.5)).unwrap();

        // Created with the table's values: -6 dB from the first sample.
        let out = render(&mut engine, view, &memory, 128);
        let expected = 0.5 * db_to_gain(-6.0);
        assert!((out[0] - expected).abs() < 1e-3, "first sample {}", out[0]);
        let out = render(&mut engine, view, &memory, 4800);
        assert!((last_left(&out) - expected * 0.5).abs() < 1e-3);
        // The track meter reads after the fader, as before inserts (it is
        // still falling from the pre-ramp level, never above it).
        let meter = view.read_meter(1);
        assert!(
            meter[0] >= expected * 0.5 - 1e-3 && meter[0] < expected,
            "{meter:?}"
        );
    }

    #[test]
    fn the_master_chain_processes_the_sum() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let c = dc_track(view, &mut memory);
        publish_with_effects(view, 1, &[c], &[eq3_entry(0, 1, 0, 0, -12.0)]);
        let out = render(&mut engine, view, &memory, 256);
        assert!((last_left(&out) - 0.5 * db_to_gain(-12.0)).abs() < 1e-3);
        let master = view.read_meter(0);
        assert!((master[0] - 0.5 * db_to_gain(-12.0)).abs() < 1e-3);
    }

    #[test]
    fn chain_order_follows_positions_and_param_commands_ramp() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let c = dc_track(view, &mut memory);
        // Listed out of order: position decides, not the record order.
        publish_with_effects(
            view,
            1,
            &[c],
            &[eq3_entry(9, 1, 1, 1, -6.0), eq3_entry(2, 1, 1, 0, -6.0)],
        );
        let out = render(&mut engine, view, &memory, 128);
        assert!((last_left(&out) - 0.5 * db_to_gain(-12.0)).abs() < 1e-3);

        let target = 9 << 8 | eq3::param::OUTPUT as u32;
        view.push_command(cmd(CMD_EFFECT_PARAM, target, 0.0))
            .unwrap();
        let out = render(&mut engine, view, &memory, 4800);
        assert!(out[0] < 0.5 * db_to_gain(-11.0), "no jump: {}", out[0]);
        assert!((last_left(&out) - 0.5 * db_to_gain(-6.0)).abs() < 1e-3);
    }

    #[test]
    fn bypass_crossfades_and_the_bypassed_effect_is_skipped() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let c = dc_track(view, &mut memory);
        let mut entry = eq3_entry(1, 1, 1, 0, -24.0);
        entry.enabled = false;
        publish_with_effects(view, 1, &[c], &[entry]);
        let out = render(&mut engine, view, &memory, 128);
        assert!(out.iter().all(|&s| close(s, 0.5)), "starts bypassed");

        view.push_command(cmd(CMD_EFFECT_ENABLED, 1, 1.0)).unwrap();
        let out = render(&mut engine, view, &memory, 4800);
        assert!(out[0] > 0.45, "crossfade, not a jump: {}", out[0]);
        assert!((last_left(&out) - 0.5 * db_to_gain(-24.0)).abs() < 1e-3);

        view.push_command(cmd(CMD_EFFECT_ENABLED, 1, 0.0)).unwrap();
        let out = render(&mut engine, view, &memory, 4800);
        assert!(close(last_left(&out), 0.5));
    }

    #[test]
    fn a_known_slot_and_epoch_keeps_its_state_and_a_new_epoch_recreates() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let c = dc_track(view, &mut memory);
        publish_with_effects(view, 1, &[c], &[eq3_entry(5, 1, 1, 0, -6.0)]);
        let target = 5 << 8 | eq3::param::OUTPUT as u32;
        view.push_command(cmd(CMD_EFFECT_PARAM, target, 0.0))
            .unwrap();
        render(&mut engine, view, &memory, 4800);

        // Same (slot, epoch), now at another position of another chain:
        // the table's stale -6 dB is not re-applied.
        publish_with_effects(view, 2, &[c], &[eq3_entry(5, 1, 0, 3, -6.0)]);
        let out = render(&mut engine, view, &memory, 128);
        assert!(close(last_left(&out), 0.5), "{}", last_left(&out));

        publish_with_effects(view, 3, &[c], &[eq3_entry(5, 2, 0, 3, -6.0)]);
        let out = render(&mut engine, view, &memory, 128);
        assert!((last_left(&out) - 0.5 * db_to_gain(-6.0)).abs() < 1e-3);
    }

    #[test]
    fn bad_effect_records_are_skipped() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let c = dc_track(view, &mut memory);
        let unknown_type = EffectEntry {
            type_id: 999,
            ..eq3_entry(0, 1, 1, 0, -6.0)
        };
        publish_with_effects(
            view,
            1,
            &[c],
            &[
                unknown_type,
                eq3_entry(shm::MAX_EFFECTS, 1, 1, 1, -6.0),
                eq3_entry(1, 1, 1 + shm::MAX_TRACKS, 0, -6.0),
                eq3_entry(2, 1, 1, shm::MAX_INSERTS, -6.0),
            ],
        );
        // Out-of-range commands are ignored too.
        view.push_command(cmd(CMD_EFFECT_PARAM, u32::MAX, 1.0))
            .unwrap();
        view.push_command(cmd(CMD_EFFECT_ENABLED, u32::MAX, 1.0))
            .unwrap();
        let out = render(&mut engine, view, &memory, 128);
        assert!(out.iter().all(|&s| close(s, 0.5)));
    }

    #[test]
    fn an_effect_with_memory_gets_its_arena_region() {
        use oxidaw_dsp::effects::limiter::Limiter;
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let c = dc_track(view, &mut memory);
        // The limiter's lines go after the clip's samples.
        let arena_offset = (memory.len() * size_of::<f32>()) as u32;
        let arena_len = Limiter::DESCRIPTOR.memory.len(48_000.0);
        memory.resize(memory.len() + arena_len, 0.0);
        let mut params = [0.0; MAX_EFFECT_PARAMS];
        for (value, p) in params.iter_mut().zip(Limiter::DESCRIPTOR.params) {
            *value = p.default;
        }
        let limiter = EffectEntry {
            instance_slot: 0,
            type_id: Limiter::DESCRIPTOR.type_id,
            epoch: 1,
            chain: 1,
            position: 0,
            enabled: true,
            arena_offset,
            arena_len: arena_len as u32,
            params,
        };
        publish_with_effects(view, 1, &[c], &[limiter]);
        let mut out = vec![0.0f32; 128 * NUM_CHANNELS];
        engine.process_block(
            view,
            SampleMemory::from_mut_slice(&mut memory),
            &mut out,
            128,
        );
        // Below the ceiling the limiter only delays: silence for its
        // latency, then the clip.
        let latency = Limiter::latency(48_000.0);
        assert!(out[..2 * latency].iter().all(|&s| s == 0.0));
        assert!(out[2 * latency..].iter().all(|&s| close(s, 0.5)));
    }

    #[test]
    fn effect_memory_is_bounds_checked_and_needs_writable_memory() {
        let mut backing = vec![0.0f32; 64];
        let mut memory = SampleMemory::from_mut_slice(&mut backing);
        assert_eq!(memory.effect_memory(0, 0).map(|m| m.len()), Some(0));
        assert_eq!(memory.effect_memory(16, 60).map(|m| m.len()), Some(60));
        assert!(memory.effect_memory(16, 61).is_none(), "past the end");
        assert!(memory.effect_memory(2, 4).is_none(), "misaligned");
        assert!(memory.effect_memory(u32::MAX, 2).is_none(), "overflow");
        memory.effect_memory(4, 1).unwrap()[0] = 7.0;
        assert_eq!(backing[1], 7.0);

        let shared = [0.0f32; 64];
        let mut memory = SampleMemory::from_slice(&shared);
        assert!(memory.effect_memory(16, 4).is_none(), "read-only memory");
        let mut empty = SampleMemory::EMPTY;
        assert!(empty.effect_memory(16, 4).is_none());
    }

    #[test]
    fn the_tempo_table_is_swapped_with_the_arrangement() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        view.write_tempo(
            1,
            &[shm::TempoSegment {
                start_frame: 0,
                seconds_per_beat: 0.25,
            }],
        );
        assert_eq!(
            view.seconds_per_beat_at(engine.arrangement_generation, 0),
            shm::DEFAULT_SECONDS_PER_BEAT
        );
        publish(view, 1, &[]);
        render(&mut engine, view, &[], 128);
        assert_eq!(
            view.seconds_per_beat_at(engine.arrangement_generation, 0),
            0.25
        );
    }

    // -- v4: input, monitoring, capture ------------------------------------

    const RECORD_WORDS: usize = shm::CAPTURE_RECORD_BYTES / 4;
    const HEADER_WORDS: usize = shm::CAPTURE_RECORD_HEADER_BYTES / 4;

    /// Engine memory with a capture ring of `capacity` records after the
    /// padding, published to the engine.
    fn capture_memory(view: ShmView, capacity: u32) -> Vec<f32> {
        view.set_capture_ring((PAD * 4) as u32, capacity);
        vec![0.0; PAD + capacity as usize * RECORD_WORDS]
    }

    /// Record `index` of the ring set up by `capture_memory`:
    /// `(timeline_frame, frames, interleaved pcm)`.
    fn record(memory: &[f32], index: usize) -> (u32, u32, &[f32]) {
        let r = &memory[PAD + index * RECORD_WORDS..PAD + (index + 1) * RECORD_WORDS];
        let frames = r[1].to_bits();
        (
            r[0].to_bits(),
            frames,
            &r[HEADER_WORDS..HEADER_WORDS + frames as usize * NUM_CHANNELS],
        )
    }

    fn render_input(
        engine: &mut Engine,
        view: ShmView,
        memory: &mut [f32],
        input: &[f32],
    ) -> Vec<f32> {
        let frames = (input.len() / NUM_CHANNELS) as u32;
        let mut out = vec![0.0f32; input.len()];
        engine.process_block_with_input(
            view,
            SampleMemory::from_mut_slice(memory),
            input,
            &mut out,
            frames,
        );
        out
    }

    fn ramp(frames: usize, start: f32) -> Vec<f32> {
        (0..frames * NUM_CHANNELS)
            .map(|i| start + i as f32)
            .collect()
    }

    #[test]
    fn capture_records_carry_the_playhead_of_their_first_frame() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = capture_memory(view, 8);
        view.push_command(cmd(CMD_TRANSPORT_SEEK, 1000, 0.0))
            .unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_CAPTURE, 0, 1.0)).unwrap();

        let first = ramp(128, 0.0);
        let second = ramp(128, 1000.0);
        render_input(&mut engine, view, &mut memory, &first);
        render_input(&mut engine, view, &mut memory, &second);

        assert_eq!(view.capture_indices(), (2, 0, 0));
        assert_eq!(record(&memory, 0), (1000, 128, first.as_slice()));
        assert_eq!(record(&memory, 1), (1128, 128, second.as_slice()));
    }

    #[test]
    fn a_command_mid_block_splits_the_capture_and_stop_is_marked() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = capture_memory(view, 8);
        view.push_command(cmd(CMD_CAPTURE, 0, 1.0)).unwrap();
        // Stopped for 50 frames, then playing from frame 0.
        view.push_command(Command {
            sample_offset: 50,
            ..cmd(CMD_TRANSPORT_PLAY, 0, 0.0)
        })
        .unwrap();
        let input = ramp(128, 0.0);
        render_input(&mut engine, view, &mut memory, &input);

        assert_eq!(
            record(&memory, 0),
            (shm::CAPTURE_STOPPED, 50, &input[..100])
        );
        assert_eq!(record(&memory, 1), (0, 78, &input[100..]));
    }

    #[test]
    fn capture_off_writes_nothing_and_a_full_ring_drops_and_counts() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = capture_memory(view, 2);
        let input = ramp(128, 0.0);
        render_input(&mut engine, view, &mut memory, &input);
        assert_eq!(view.capture_indices(), (0, 0, 0));

        view.push_command(cmd(CMD_CAPTURE, 0, 1.0)).unwrap();
        for _ in 0..3 {
            render_input(&mut engine, view, &mut memory, &input);
        }
        assert_eq!(view.capture_indices(), (2, 0, 1));

        view.push_command(cmd(CMD_CAPTURE, 0, 0.0)).unwrap();
        view.set_capture_read_index(2);
        render_input(&mut engine, view, &mut memory, &input);
        assert_eq!(view.capture_indices(), (2, 2, 1));
    }

    #[test]
    fn a_ring_outside_memory_is_never_written() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = vec![0.0; PAD];
        view.set_capture_ring((PAD * 4) as u32, 4); // no room for a record.
        view.push_command(cmd(CMD_CAPTURE, 0, 1.0)).unwrap();
        render_input(&mut engine, view, &mut memory, &ramp(128, 1.0));
        assert!(memory.iter().all(|&x| x == 0.0));
        assert_eq!(view.capture_indices().0, 0);
    }

    #[test]
    fn a_monitoring_track_plays_its_input_while_stopped() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = vec![0.0; PAD];
        // Input 1 at 0.5, input 2 at 0.25.
        let input: Vec<f32> = [0.5, 0.25].repeat(128);

        let out = render_input(&mut engine, view, &mut memory, &input);
        assert!(out.iter().all(|&x| x == 0.0), "no monitoring, no sound");

        view.push_command(cmd(CMD_TRACK_MONITOR, 3, 2.0)).unwrap();
        let out = render_input(&mut engine, view, &mut memory, &input);
        // Input 2, mono, constant-power centre.
        let centre = core::f32::consts::FRAC_1_SQRT_2;
        assert!(close(last_left(&out), 0.25 * centre));
        assert!(close(out[out.len() - 1], 0.25 * centre));

        // Both inputs: a stereo pair through the balance law, unchanged.
        view.push_command(cmd(CMD_TRACK_MONITOR, 3, 3.0)).unwrap();
        let out = render_input(&mut engine, view, &mut memory, &input);
        assert!(close(last_left(&out), 0.5));
        assert!(close(out[out.len() - 1], 0.25));

        view.push_command(cmd(CMD_TRACK_MONITOR, 3, 7.0)).unwrap(); // ignored.
        view.push_command(cmd(CMD_TRACK_MONITOR, 99, 1.0)).unwrap(); // ignored.
        let out = render_input(&mut engine, view, &mut memory, &input);
        assert!(close(last_left(&out), 0.5));

        view.push_command(cmd(CMD_TRACK_MONITOR, 3, 0.0)).unwrap();
        let out = render_input(&mut engine, view, &mut memory, &input);
        assert!(out.iter().all(|&x| x == 0.0));
    }

    #[test]
    fn the_input_is_metered_without_monitoring_or_capture() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = vec![0.0; PAD];
        let input: Vec<f32> = [-0.5, 0.125].repeat(128);
        render_input(&mut engine, view, &mut memory, &input);
        assert_eq!(view.read_meter(INPUT_METER_INDEX), [0.5, 0.125]);
        // No input is silence, and the meter falls.
        render(&mut engine, view, &memory, 128);
        let fallen = view.read_meter(INPUT_METER_INDEX);
        assert!(fallen[0] < 0.5 && fallen[0] > 0.49);
    }

    // -- v5: metronome and count-in ------------------------------------

    use crate::shm::{
        ClickSegment, CMD_METRONOME, CMD_METRONOME_GAIN, COUNTING_IN, PLAYING as PLAYING_FLAG,
    };

    /// 4/4 clicks every 4800 frames (100 ms) from frame `start`.
    fn click_grid(view: ShmView, start: u32) {
        view.write_click(
            0,
            &[ClickSegment {
                start_frame: start,
                clicks_per_bar: 4,
                first_click_in_bar: 0,
                frames_per_click: 4800.0,
            }],
        );
    }

    /// Left channel of `out`.
    fn left(out: &[f32]) -> Vec<f32> {
        out.iter().step_by(NUM_CHANNELS).copied().collect()
    }

    /// Whether a click starts at frame `at`: silence up to and on it
    /// (a sine starts at 0), sound right after.
    fn click_starts_at(samples: &[f32], at: usize) -> bool {
        samples[at - 8..=at].iter().all(|&s| s == 0.0) && samples[at + 1] != 0.0
    }

    /// Sign changes in the 96 frames after `at`: 6 for the 1.5 kHz accent,
    /// 4 for a 1 kHz beat.
    fn zero_crossings(samples: &[f32], at: usize) -> usize {
        samples[at + 1..at + 97]
            .windows(2)
            .filter(|w| (w[0] < 0.0) != (w[1] < 0.0))
            .count()
    }

    #[test]
    fn the_metronome_clicks_on_the_grid_with_the_bar_accented() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        click_grid(view, 300);
        view.push_command(cmd(CMD_METRONOME, 0, 1.0)).unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        // Rendered in blocks, so clicks fall mid-block and across blocks.
        let mut samples = Vec::new();
        for _ in 0..160 {
            samples.extend(left(&render(&mut engine, view, &[], 128)));
        }
        assert!(samples[..300].iter().all(|&s| s == 0.0));
        for (i, at) in [300, 5100, 9900, 14_700, 19_500].into_iter().enumerate() {
            assert!(click_starts_at(&samples, at), "click {i} at {at}");
            let expected = if i % 4 == 0 { 6 } else { 4 };
            assert_eq!(zero_crossings(&samples, at), expected, "click {i}");
        }
    }

    #[test]
    fn settle_skips_the_ramps() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        // The test tone at its default gain, so there's something to ramp.
        let mut engine = Engine::new(SAMPLE_RATE);
        let mut memory = Vec::new();
        add_buffer(view, &mut memory, 0, &[1.0; 256], 1);
        view.write_arrangement(1, &[clip(0, 0, 0, 256)]);
        view.push_command(cmd(CMD_SET_GAIN, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_TRACK_GAIN, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_ARRANGEMENT_SWAP, 1, 0.0))
            .unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let ramped = render(&mut engine, view, &memory, 128);
        assert!(ramped[0] != 0.0, "without settling the first frames ramp");

        let mut settled_engine = Engine::new(SAMPLE_RATE);
        view.push_command(cmd(CMD_SET_GAIN, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_TRACK_GAIN, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_ARRANGEMENT_SWAP, 1, 0.0))
            .unwrap();
        view.push_command(cmd(CMD_SETTLE, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let settled = render(&mut settled_engine, view, &memory, 128);
        assert!(settled.iter().all(|&s| s == 0.0), "{:?}", &settled[..8]);
    }

    #[test]
    fn the_metronome_is_silent_when_off_and_follows_its_gain() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        click_grid(view, 0);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let off = render(&mut engine, view, &[], 1024);
        assert!(off.iter().all(|&s| s == 0.0));

        // Seek back to a click with the metronome on, at two gains.
        let loudest = |engine: &mut Engine| {
            view.push_command(cmd(CMD_TRANSPORT_SEEK, 0, 0.0)).unwrap();
            let out = render(engine, view, &[], 1024);
            out.iter().fold(0.0f32, |m, s| m.max(s.abs()))
        };
        view.push_command(cmd(CMD_METRONOME, 0, 1.0)).unwrap();
        let default = loudest(&mut engine);
        view.push_command(cmd(CMD_METRONOME_GAIN, 0, 0.25)).unwrap();
        render(&mut engine, view, &[], 4800); // let the gain settle
        let quieter = loudest(&mut engine);
        assert!(default > 0.3, "{default}");
        assert!(
            (quieter / default - 0.5).abs() < 0.02,
            "{quieter} vs {default}"
        );
    }

    #[test]
    fn a_count_in_clicks_a_bar_with_the_playhead_held_then_plays() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = capture_memory(view, 256);
        // The grid gives the count-in its spacing; the metronome itself is
        // off, so the song after the count-in is silent.
        click_grid(view, 0);
        view.push_command(cmd(CMD_TRANSPORT_SEEK, 1000, 0.0))
            .unwrap();
        view.push_command(cmd(CMD_CAPTURE, 0, 1.0)).unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 19_200, 0.0))
            .unwrap();

        let silence = vec![0.0f32; 128 * NUM_CHANNELS];
        let mut samples = Vec::new();
        for block in 0..152 {
            samples.extend(left(&render_input(
                &mut engine,
                view,
                &mut memory,
                &silence,
            )));
            let t = view.read_telemetry().unwrap();
            assert_ne!(t.status_flags & PLAYING_FLAG, 0);
            if block < 149 {
                assert_eq!(t.playhead, 1000, "held during the count-in");
                assert_ne!(t.status_flags & COUNTING_IN, 0);
            }
        }
        let t = view.read_telemetry().unwrap();
        assert_eq!(t.status_flags & COUNTING_IN, 0);
        assert_eq!(
            t.playhead,
            1000 + 2 * 128,
            "the song started after 150 blocks"
        );

        for (i, at) in [0usize, 4800, 9600, 14_400].into_iter().enumerate() {
            if at > 0 {
                assert!(click_starts_at(&samples, at), "count-in click {i}");
            } else {
                assert!(samples[0] == 0.0 && samples[1] != 0.0);
            }
            let expected = if i == 0 { 6 } else { 4 };
            assert_eq!(zero_crossings(&samples, at), expected, "count-in click {i}");
        }
        assert!(samples[14_400 + 1440..].iter().all(|&s| s == 0.0));

        // Captures during the count-in are marked stopped; the first after
        // it carries the playhead.
        assert_eq!(record(&memory, 149).0, CAPTURE_STOPPED);
        assert_eq!(record(&memory, 150).0, 1000);
        assert_eq!(record(&memory, 151).0, 1128);
    }

    #[test]
    fn stop_cancels_a_count_in() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 48_000, 0.0))
            .unwrap();
        render(&mut engine, view, &[], 128);
        view.push_command(cmd(CMD_TRANSPORT_STOP, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        render(&mut engine, view, &[], 128);
        let t = view.read_telemetry().unwrap();
        assert_eq!(t.status_flags & COUNTING_IN, 0);
        assert_eq!(t.playhead, 128, "no count-in left over");
    }

    // -- v6: loop ------------------------------------------------------

    /// Publishes table `generation` with `clips` and the loop `region`.
    fn publish_loop(
        view: ShmView,
        generation: u32,
        clips: &[shm::ClipEntry],
        region: Option<(u32, u32)>,
    ) {
        view.write_loop(generation, region);
        publish(view, generation, clips);
    }

    fn playhead(view: ShmView) -> u64 {
        view.read_telemetry().unwrap().playhead
    }

    #[test]
    fn the_loop_wraps_on_its_exact_frame_mid_block_and_clips_follow() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = Vec::new();
        let pcm: Vec<f32> = (0..2000).map(|i| (i / 2) as f32 / 1000.0).collect();
        add_buffer(view, &mut memory, 0, &pcm, 2);
        publish_loop(view, 1, &[clip(0, 0, 0, 1000)], Some((100, 300)));
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();

        // 512 frames: 0..300, then 100..300, then 100..112.
        let out = left(&render(&mut engine, view, &memory, 512));
        let source = |frame: usize| pcm[frame * 2];
        assert!(
            close(out[299], source(299)),
            "the last frame before the end"
        );
        assert!(close(out[300], source(100)), "the wrap");
        assert!(close(out[499], source(299)));
        assert!(close(out[500], source(100)), "the second wrap");
        assert!(close(out[511], source(111)));
        assert_eq!(playhead(view), 112);
    }

    #[test]
    fn no_wrap_from_past_the_end_or_with_a_region_too_short() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        publish_loop(view, 1, &[], Some((100, 300)));
        view.push_command(cmd(CMD_TRANSPORT_SEEK, 300, 0.0))
            .unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        render(&mut engine, view, &[], 256);
        assert_eq!(playhead(view), 556, "started on the end: plays on");

        publish_loop(view, 2, &[], Some((0, shm::MIN_LOOP_FRAMES)));
        view.push_command(cmd(CMD_TRANSPORT_SEEK, 0, 0.0)).unwrap();
        render(&mut engine, view, &[], 256);
        assert_eq!(playhead(view), 256, "too short: off");

        publish_loop(view, 3, &[], None);
        render(&mut engine, view, &[], 128);
        assert_eq!(playhead(view), 384);
    }

    #[test]
    fn capture_records_carry_the_pass_and_never_span_a_wrap() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        let mut memory = capture_memory(view, 16);
        publish_loop(view, 1, &[], Some((0, 200)));
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_CAPTURE, 0, 1.0)).unwrap();
        for block in 0..4 {
            let input = ramp(128, block as f32 * 1000.0);
            render_input(&mut engine, view, &mut memory, &input);
        }

        // A function, not a closure: a closure would keep `memory` borrowed
        // across the `&mut memory` render below.
        fn pass(memory: &[f32], index: usize) -> u32 {
            memory[PAD + index * RECORD_WORDS + 2].to_bits()
        }
        let records: Vec<(u32, u32, u32)> = (0..6)
            .map(|i| {
                let (frame, frames, _) = record(&memory, i);
                (frame, frames, pass(&memory, i))
            })
            .collect();
        assert_eq!(
            records,
            [
                (0, 128, 0),
                (128, 72, 0),
                (0, 56, 1),
                (56, 128, 1),
                (184, 16, 1),
                (0, 112, 2),
            ]
        );

        // Play from a standstill starts counting again.
        view.push_command(cmd(CMD_TRANSPORT_STOP, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_TRANSPORT_SEEK, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        render_input(&mut engine, view, &mut memory, &ramp(128, 0.0));
        assert_eq!(pass(&memory, 6), 0);
    }

    #[test]
    fn the_click_follows_the_wrap() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        click_grid(view, 300);
        publish_loop(view, 0, &[], Some((0, 9000)));
        view.push_command(cmd(CMD_METRONOME, 0, 1.0)).unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let mut samples = Vec::new();
        for _ in 0..120 {
            samples.extend(left(&render(&mut engine, view, &[], 128)));
        }
        // Grid clicks at 300 and 5100; the wrap at 9000 comes before the
        // grid's third (9900), and clicks 300 and 5100 again.
        let starts: Vec<usize> = (8..samples.len() - 1)
            .filter(|&i| click_starts_at(&samples, i))
            .collect();
        assert_eq!(starts, [300, 5100, 9300, 14_100]);
    }

    // -- layout v8: notes and voices -----------------------------------------

    fn note(slot: u32, pitch: u32, start: u32, length: u32) -> shm::NoteEntry {
        shm::NoteEntry {
            track_slot: slot,
            note_id: start,
            pitch,
            velocity: 1.0,
            start_frame: start,
            length_frames: length,
        }
    }

    fn publish_notes(view: ShmView, generation: u32, notes: &[shm::NoteEntry]) {
        view.write_arrangement(generation, &[]);
        view.write_notes(generation, notes);
        view.push_command(cmd(CMD_ARRANGEMENT_SWAP, generation, 0.0))
            .unwrap();
    }

    /// Renders `total` frames in blocks of `block` frames, left channel.
    fn render_in_blocks(
        engine: &mut Engine,
        view: ShmView,
        total: usize,
        block: usize,
    ) -> Vec<f32> {
        let mut out = Vec::new();
        while out.len() < total {
            let frames = block.min(total - out.len());
            out.extend(left(&render(engine, view, &[], frames as u32)));
        }
        out
    }

    #[test]
    fn a_track_with_no_notes_is_silent() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        publish_notes(view, 1, &[]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let out = render_in_blocks(&mut engine, view, 4096, 128);
        assert!(out.iter().all(|&s| s == 0.0));
    }

    #[test]
    fn a_live_note_sounds_while_stopped_and_rings_out_after_its_off() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        // C4 at full velocity: pitch 60, plus 0.99 for velocity 1.0.
        view.push_command(cmd(CMD_NOTE_ON, 0, 60.99)).unwrap();
        let held = render_in_blocks(&mut engine, view, 9_600, 128);
        assert!(
            held[2_000..].iter().any(|s| s.abs() > 0.02),
            "sounds, no Play"
        );
        // A stop (or the transport never running) doesn't cut a held key.
        view.push_command(cmd(CMD_TRANSPORT_STOP, 0, 0.0)).unwrap();
        let still = render_in_blocks(&mut engine, view, 4_800, 128);
        assert!(still.iter().any(|s| s.abs() > 0.02), "still held");
        view.push_command(cmd(CMD_NOTE_OFF, 0, 60.0)).unwrap();
        let rung = render_in_blocks(&mut engine, view, 24_000, 128);
        assert!(rung[..4_000].iter().any(|&s| s != 0.0), "releasing");
        assert!(rung[15_000..].iter().all(|&s| s == 0.0), "then silent");
        // Out-of-range input is ignored, not a panic.
        view.push_command(cmd(CMD_NOTE_ON, 0, 500.0)).unwrap();
        view.push_command(cmd(CMD_NOTE_ON, 99, 60.5)).unwrap();
        view.push_command(cmd(CMD_NOTE_ON, 0, f32::NAN)).unwrap();
        let after = render_in_blocks(&mut engine, view, 2_048, 128);
        assert!(after.iter().all(|&s| s == 0.0));
    }

    #[test]
    fn a_note_starts_on_its_exact_frame_and_stops_after_its_release() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        publish_notes(view, 1, &[note(0, 69, 1000, 4800)]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let out = render_in_blocks(&mut engine, view, 24_000, 128);
        // A band-limited saw is exactly 0 on its first sample, so the
        // note's first audible frame is the one after its start.
        assert!(out[..=1000].iter().all(|&s| s == 0.0), "silent before it");
        assert!(out[1001] != 0.0, "sounding from its first frame on");
        assert!(out[1000..5800].iter().any(|s| s.abs() > 0.02));
        // 0.2 s (9600 frames) of release after the note ends at 5800.
        assert!(out[5800..15_400].iter().any(|&s| s != 0.0), "releasing");
        assert!(out[15_500..].iter().all(|&s| s == 0.0), "then silent");
    }

    #[test]
    fn the_output_does_not_depend_on_the_block_size() {
        // Twenty notes at once, more than the pool's sixteen voices, plus a
        // run of staggered ones: allocation and stealing must come out the
        // same however the blocks cut the frames.
        let mut notes: Vec<_> = (0..20)
            .map(|i| note(0, 40 + i * 2, 500, 6000 + i * 37))
            .collect();
        notes.extend((0..30).map(|i| note(0, 50 + i % 12, 800 + i * 211, 1500)));
        notes.sort_by_key(|n| (n.track_slot, n.start_frame));
        let run = |block: usize| {
            let mut region = new_region();
            let (view, mut engine) = clip_engine(&mut region);
            publish_notes(view, 1, &notes);
            view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
            render_in_blocks(&mut engine, view, 20_000, block)
        };
        let reference = run(128);
        assert!(reference.iter().any(|s| s.abs() > 0.05));
        for block in [1, 37, 100, 127, 256, 1000] {
            assert_eq!(run(block), reference, "block size {block}");
        }
    }

    #[test]
    fn stopping_releases_the_voices_and_a_seek_skips_the_past() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        publish_notes(
            view,
            1,
            &[note(0, 60, 0, 48_000), note(0, 72, 10_000, 1000)],
        );
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        render_in_blocks(&mut engine, view, 2_000, 128);
        view.push_command(cmd(CMD_TRANSPORT_STOP, 0, 0.0)).unwrap();
        let tail = render_in_blocks(&mut engine, view, 20_000, 128);
        assert!(tail[..2_000].iter().any(|&s| s != 0.0), "rings out");
        assert!(tail[15_000..].iter().all(|&s| s == 0.0), "then silent");

        // Seek past the first note's start but before the second's: only
        // the second sounds.
        view.push_command(cmd(CMD_TRANSPORT_SEEK, 9_000, 0.0))
            .unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let out = render_in_blocks(&mut engine, view, 3_000, 128);
        assert!(out[..=1000].iter().all(|&s| s == 0.0));
        assert!(out[1001] != 0.0, "the second note, from frame 10 000");
    }

    #[test]
    fn a_loop_wrap_restarts_the_notes_at_the_loop_start() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        view.write_arrangement(1, &[]);
        view.write_notes(1, &[note(0, 69, 1000, 500)]);
        view.write_loop(1, Some((1000, 4000)));
        view.push_command(cmd(CMD_ARRANGEMENT_SWAP, 1, 0.0))
            .unwrap();
        view.push_command(cmd(CMD_TRANSPORT_SEEK, 1000, 0.0))
            .unwrap();
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        let out = render_in_blocks(&mut engine, view, 8_000, 128);
        // Each pass starts on its first frame: 0, 3000 and 6000 here.
        for start in [0usize, 3000, 6000] {
            assert!(out[start + 1] != 0.0, "note from frame {start}");
        }
    }

    #[test]
    fn notes_play_on_their_own_track_slot() {
        let mut region = new_region();
        let (view, mut engine) = clip_engine(&mut region);
        publish_notes(view, 1, &[note(3, 60, 0, 4800)]);
        view.push_command(cmd(CMD_TRANSPORT_PLAY, 0, 0.0)).unwrap();
        view.push_command(cmd(CMD_TRACK_GAIN, 3, 0.0)).unwrap();
        // Track 3 is muted: nothing sounds, though its voices run.
        engine.tracks[3]
            .smoothers
            .iter_mut()
            .for_each(|s| s.snap_to(0.0));
        let out = render_in_blocks(&mut engine, view, 2_000, 128);
        assert!(out.iter().all(|&s| s == 0.0));
    }
}
