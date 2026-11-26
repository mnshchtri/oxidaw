//! Native offline renderer (ADR-0018): takes an `oxidaw-project` project
//! and its source audio and renders it with the *same* `oxidaw-engine`
//! code that runs in the browser's AudioWorklet, driven through the same
//! tables and commands.
//!
//! This is the native half of the "one engine, two targets" principle
//! (`docs/ARCHITECTURE.md` §1). The parity test renders a fixture here and
//! in the browser and checks both against one committed hash.

#![warn(missing_docs)]

pub mod encode;
pub mod layout;
pub mod spans;

use std::collections::HashMap;
use std::path::Path;

use oxidaw_engine::engine::{Engine, SampleMemory};
use oxidaw_engine::shm::{
    BufferEntry, Command, ShmView, CMD_ARRANGEMENT_SWAP, CMD_SETTLE, CMD_SET_GAIN, CMD_TRACK_GAIN,
    CMD_TRACK_PAN, CMD_TRANSPORT_PLAY, RENDER_QUANTUM, SHM_ALIGN, SHM_BYTES,
};
use oxidaw_project::Project;
use uuid::Uuid;

pub use encode::{encode, Format};
pub use layout::Layout;

/// The default tail after the last clip, for reverb and delay to ring out.
pub const DEFAULT_TAIL_SECONDS: f64 = 2.0;
/// The longest tail allowed.
pub const MAX_TAIL_SECONDS: f64 = 30.0;
/// The longest export: 60 minutes.
pub const MAX_SECONDS: u64 = 60 * 60;
/// Output channels: the engine always renders stereo.
pub const CHANNELS: u16 = 2;

/// The source files of a project's assets, by asset id. Each is decoded
/// with the extension of the asset's `fileName` as the hint, as in the
/// browser.
#[derive(Debug, Default, Clone)]
pub struct Assets {
    files: HashMap<Uuid, Vec<u8>>,
}

impl Assets {
    /// No files.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds (or replaces) the file for `id`.
    pub fn insert(&mut self, id: Uuid, bytes: Vec<u8>) {
        self.files.insert(id, bytes);
    }

    /// Reads the files of the assets `project`'s clips use from `dir`, each
    /// named `<asset-id>` or `<asset-id>.<ext>` (ADR-0018 §4).
    ///
    /// # Errors
    /// [`RenderError::MissingAsset`] if an asset has no file there, and
    /// [`RenderError::Io`] if one can't be read.
    pub fn from_dir(project: &Project, dir: &Path) -> Result<Self, RenderError> {
        let mut assets = Self::new();
        for id in Layout::of(project).assets {
            let file = find_asset(dir, id)?.ok_or(RenderError::MissingAsset(id))?;
            let bytes =
                std::fs::read(&file).map_err(|e| RenderError::Io(file.display().to_string(), e))?;
            assets.insert(id, bytes);
        }
        Ok(assets)
    }
}

/// `<dir>/<id>`, or else the first `<dir>/<id>.<ext>`, in name order so
/// the choice doesn't depend on the directory's order.
fn find_asset(dir: &Path, id: Uuid) -> Result<Option<std::path::PathBuf>, RenderError> {
    let io = |e| RenderError::Io(dir.display().to_string(), e);
    let bare = dir.join(id.to_string());
    if bare.is_file() {
        return Ok(Some(bare));
    }
    let prefix = format!("{id}.");
    let mut found: Vec<_> = std::fs::read_dir(dir)
        .map_err(io)?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with(&prefix))
        })
        .collect();
    found.sort();
    Ok(found.into_iter().next())
}

/// How to render.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RenderOptions {
    /// Seconds after the last clip ends, `0..=MAX_TAIL_SECONDS`.
    pub tail_seconds: f64,
}

impl Default for RenderOptions {
    fn default() -> Self {
        Self {
            tail_seconds: DEFAULT_TAIL_SECONDS,
        }
    }
}

/// A finished render.
#[derive(Debug, Clone, PartialEq)]
pub struct Rendered {
    /// Interleaved stereo samples, straight from the engine.
    pub samples: Vec<f32>,
    /// The project's sample rate.
    pub sample_rate: u32,
}

impl Rendered {
    /// Frames (samples per channel).
    #[must_use]
    pub fn frames(&self) -> usize {
        self.samples.len() / usize::from(CHANNELS)
    }

    /// The render in `format`.
    ///
    /// # Errors
    /// See [`encode::EncodeError`].
    pub fn encode(&self, format: Format) -> Result<Vec<u8>, encode::EncodeError> {
        encode(format, &self.samples, CHANNELS, self.sample_rate)
    }
}

/// Why a render couldn't be made.
#[derive(Debug, thiserror::Error)]
pub enum RenderError {
    /// The document isn't a valid project.
    #[error("invalid project: {0}")]
    InvalidProject(String),
    /// A clip plays an asset with no file.
    #[error("no file for asset {0}")]
    MissingAsset(Uuid),
    /// An asset's file doesn't decode.
    #[error("asset {0} doesn't decode: {1}")]
    Decode(Uuid, String),
    /// No clip or note plays anything.
    #[error("nothing to render: no clip or note plays")]
    Empty,
    /// Over [`MAX_SECONDS`].
    #[error("the render would be {0} s long; the limit is {MAX_SECONDS} s")]
    TooLong(u64),
    /// The tail is outside `0..=MAX_TAIL_SECONDS`.
    #[error("the tail must be 0 to {MAX_TAIL_SECONDS} seconds")]
    BadTail,
    /// The audio doesn't fit the engine's 32-bit sample memory.
    #[error("the project's audio is too large to render")]
    TooLarge,
    /// A file couldn't be read.
    #[error("{0}: {1}")]
    Io(String, #[source] std::io::Error),
}

/// Frames in a render of `layout` with `tail_seconds` of tail: the last
/// clip's end plus the tail, rounded to whole frames.
///
/// # Errors
/// [`RenderError::Empty`], [`RenderError::BadTail`] or
/// [`RenderError::TooLong`].
pub fn render_length(
    layout: &Layout,
    sample_rate: u32,
    tail_seconds: f64,
) -> Result<u64, RenderError> {
    if !(0.0..=MAX_TAIL_SECONDS).contains(&tail_seconds) {
        return Err(RenderError::BadTail);
    }
    if layout.end_frame == 0 {
        return Err(RenderError::Empty);
    }
    let tail = (tail_seconds * f64::from(sample_rate)).round() as u64;
    let frames = layout.end_frame + tail;
    if frames > MAX_SECONDS * u64::from(sample_rate) {
        return Err(RenderError::TooLong(frames / u64::from(sample_rate)));
    }
    Ok(frames)
}

/// One cache line; a `Vec` of these is a heap allocation aligned for the
/// shared-memory block without any `unsafe` allocation code.
#[derive(Clone, Copy)]
#[repr(C, align(64))]
struct Line([u8; SHM_ALIGN]);

const _: () = assert!(SHM_BYTES.is_multiple_of(SHM_ALIGN));

/// A region's start, in `f32`s: offsets are rounded up to 16 bytes, as in
/// the browser's sample bank and effect arena.
fn align4(len: usize) -> usize {
    len.div_ceil(4) * 4
}

/// Renders `project` following ADR-0018 §1.
///
/// # Errors
/// See [`RenderError`].
pub fn render(
    project: &Project,
    assets: &Assets,
    options: &RenderOptions,
) -> Result<Rendered, RenderError> {
    project
        .validate()
        .map_err(|e| RenderError::InvalidProject(e.to_string()))?;
    let sample_rate = project.sample_rate;
    let mut layout = Layout::of(project);
    let frames = render_length(&layout, sample_rate, options.tail_seconds)?;

    // 1. Sample memory: every used asset's PCM, then the effect memory.
    let mut memory: Vec<f32> = Vec::new();
    let mut buffers = Vec::with_capacity(layout.assets.len());
    for &id in &layout.assets {
        let bytes = assets.files.get(&id).ok_or(RenderError::MissingAsset(id))?;
        let hint = project
            .assets
            .iter()
            .find(|a| a.id == id)
            .and_then(|a| Path::new(&a.file_name).extension())
            .and_then(|e| e.to_str());
        let decoded = oxidaw_project::audio::decode(bytes.clone(), hint, sample_rate)
            .map_err(|e| RenderError::Decode(id, e.to_string()))?;
        let offset = memory.len();
        memory.extend_from_slice(&decoded.samples);
        memory.resize(align4(memory.len()), 0.0);
        buffers.push(BufferEntry {
            byte_offset: byte_offset(offset)?,
            frames: u32::try_from(decoded.frames).map_err(|_| RenderError::TooLarge)?,
            channels: u32::from(decoded.channels),
        });
    }
    for need in &layout.effect_memory {
        let offset = memory.len();
        memory.resize(align4(offset + need.len), 0.0);
        layout.effects[need.entry].arena_offset = byte_offset(offset)?;
    }
    byte_offset(memory.len())?;

    // 2. The engine and its control block.
    let mut control = vec![Line([0; SHM_ALIGN]); SHM_BYTES / SHM_ALIGN];
    // SAFETY: `control` is SHM_BYTES long, 64-byte aligned (`Line`'s
    // alignment) and outlives every use of `shm`, which stays in this
    // function; nothing else touches it.
    let shm = unsafe { ShmView::new(control.as_mut_ptr().cast::<u8>()) };
    shm.init(sample_rate);
    let mut engine = Engine::new(sample_rate as f32);

    // 3. Table 1.
    for (id, &entry) in (0u32..).zip(&buffers) {
        shm.write_buffer(id, entry);
    }
    shm.write_arrangement(1, &layout.clips);
    shm.write_notes(1, &layout.notes);
    shm.write_loop(1, None);
    shm.write_effects(1, &layout.effects);
    shm.write_tempo(1, &layout.tempo);

    // 4. Commands, all at offset 0. The ring holds 1024; this is at most
    //    4 + 2 × 64.
    let command = |tag, target_id, value| Command {
        tag,
        target_id,
        value,
        sample_offset: 0,
    };
    let mut commands = vec![command(CMD_SET_GAIN, 0, 0.0)];
    for slot in &layout.slots {
        commands.push(command(CMD_TRACK_GAIN, slot.slot, slot.gain));
        commands.push(command(CMD_TRACK_PAN, slot.slot, slot.pan));
    }
    commands.push(command(CMD_ARRANGEMENT_SWAP, 1, 0.0));
    commands.push(command(CMD_SETTLE, 0, 0.0));
    commands.push(command(CMD_TRANSPORT_PLAY, 0, 0.0));
    for c in commands {
        shm.push_command(c).expect("the command ring has room");
    }

    // 5. Whole blocks, cut to length.
    let frames = usize::try_from(frames).map_err(|_| RenderError::TooLarge)?;
    let quantum = RENDER_QUANTUM as usize;
    let mut samples = vec![0.0f32; frames.div_ceil(quantum) * quantum * usize::from(CHANNELS)];
    for block in samples.chunks_exact_mut(quantum * usize::from(CHANNELS)) {
        engine.process_block(
            shm,
            SampleMemory::from_mut_slice(&mut memory),
            block,
            RENDER_QUANTUM,
        );
    }
    samples.truncate(frames * usize::from(CHANNELS));
    Ok(Rendered {
        samples,
        sample_rate,
    })
}

/// An offset in `f32`s as the engine's `u32` byte offset.
fn byte_offset(floats: usize) -> Result<u32, RenderError> {
    floats
        .checked_mul(4)
        .and_then(|bytes| u32::try_from(bytes).ok())
        .ok_or(RenderError::TooLarge)
}
