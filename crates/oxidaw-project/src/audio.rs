//! Audio import: decode a file with symphonia, keep at most two channels,
//! resample to the project rate, and compute waveform peaks
//! (`docs/adr/0005-audio-decoding.md`, `docs/adr/0009-audio-tracks.md`).
//!
//! The same [`decode`] runs natively (`oxidaw-render`, `oxidaw-server`) and
//! in the browser's decode Worker (through [`crate::decoder_abi`]), so an
//! imported file becomes the same samples everywhere.

use std::io::Cursor;

use audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, Resampler};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

/// Frames summarised by each waveform peak pair.
pub const PEAK_FRAMES: usize = 256;

/// Largest decode accepted, in samples (1 GiB of `f32`) — the engine's
/// whole sample memory. Bigger files could never be played anyway.
pub const MAX_DECODED_SAMPLES: usize = 1 << 28;

/// Chunk size handed to the FFT resampler; `process_all` feeds it the
/// whole file in chunks of this many frames.
const RESAMPLER_CHUNK_FRAMES: usize = 1024;

/// A decoded, resampled file.
#[derive(Debug, Clone, PartialEq)]
pub struct DecodedAudio {
    /// Interleaved samples, `frames * channels` long.
    pub samples: Vec<f32>,
    /// 1 or 2.
    pub channels: u16,
    /// Frames at [`DecodedAudio::sample_rate`].
    pub frames: usize,
    /// The rate the samples are at (the project rate asked for).
    pub sample_rate: u32,
    /// The file's own rate, before resampling.
    pub source_sample_rate: u32,
}

/// Why a file couldn't be imported.
#[derive(Debug, thiserror::Error)]
pub enum DecodeError {
    /// Not a format/codec this build can read.
    #[error("unsupported audio format: {0}")]
    Unsupported(String),
    /// A supported format, but the data is broken.
    #[error("could not decode audio: {0}")]
    Corrupt(String),
    /// Decoded to zero frames.
    #[error("the file contains no audio")]
    Empty,
    /// Longer than [`MAX_DECODED_SAMPLES`].
    #[error("the file is too long to import")]
    TooLong,
    /// The target rate is outside what the resampler accepts.
    #[error("cannot resample to {0} Hz")]
    BadTargetRate(u32),
}

/// Decodes `bytes` (a whole file) to at most two interleaved channels at
/// `target_rate`. `extension` (e.g. `"mp3"`) is only a hint for the format
/// probe; the probe reads the file's own headers either way.
pub fn decode(
    bytes: Vec<u8>,
    extension: Option<&str>,
    target_rate: u32,
) -> Result<DecodedAudio, DecodeError> {
    if !(8_000..=384_000).contains(&target_rate) {
        return Err(DecodeError::BadTargetRate(target_rate));
    }
    let (samples, channels, source_rate) = decode_native_rate(bytes, extension)?;
    let samples = resample(samples, channels, source_rate, target_rate)?;
    let frames = samples.len() / channels;
    if frames == 0 {
        return Err(DecodeError::Empty);
    }
    Ok(DecodedAudio {
        samples,
        channels: channels as u16,
        frames,
        sample_rate: target_rate,
        source_sample_rate: source_rate,
    })
}

/// Decodes the first audio track at its own rate, keeping at most its first
/// two channels. Returns `(interleaved samples, channels, sample rate)`.
fn decode_native_rate(
    bytes: Vec<u8>,
    extension: Option<&str>,
) -> Result<(Vec<f32>, usize, u32), DecodeError> {
    // `Cursor<Vec<u8>>` implements symphonia's `MediaSource` (seekable,
    // known length), so the whole in-memory file can be probed directly.
    let stream = MediaSourceStream::new(Box::new(Cursor::new(bytes)), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = extension {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            stream,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| DecodeError::Unsupported(e.to_string()))?;
    let mut format = probed.format;

    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| DecodeError::Unsupported("no audio track".into()))?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| DecodeError::Unsupported(e.to_string()))?;

    let mut out: Vec<f32> = Vec::new();
    let mut channels = 0usize;
    let mut rate = track.codec_params.sample_rate.unwrap_or(0);
    // Reused across packets; reallocated only if a packet is bigger.
    let mut scratch: Option<SampleBuffer<f32>> = None;

    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            // End of stream is reported as an I/O "unexpected EOF".
            Err(SymphoniaError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                break
            }
            Err(e) => return Err(DecodeError::Corrupt(e.to_string())),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            // A damaged packet is skipped, like every player does; the
            // rest of the file still imports.
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(e) => return Err(DecodeError::Corrupt(e.to_string())),
        };
        let spec = *decoded.spec();
        let source_channels = spec.channels.count();
        if source_channels == 0 {
            continue;
        }
        rate = spec.rate;
        let keep = source_channels.min(2);
        if channels == 0 {
            channels = keep;
        } else if channels != keep {
            return Err(DecodeError::Corrupt(
                "channel count changed mid-file".into(),
            ));
        }

        let needed = decoded.capacity() as u64;
        let buffer = match &mut scratch {
            Some(buffer) if buffer.capacity() as u64 >= needed => buffer,
            _ => scratch.insert(SampleBuffer::new(needed, spec)),
        };
        buffer.copy_interleaved_ref(decoded);
        let frames = buffer.samples().len() / source_channels;
        if out.len() + frames * keep > MAX_DECODED_SAMPLES {
            return Err(DecodeError::TooLong);
        }
        if source_channels == keep {
            out.extend_from_slice(buffer.samples());
        } else {
            // More than two channels: keep the first two, which are front
            // left/right in every standard channel order (ADR-0009).
            for frame in buffer.samples().chunks_exact(source_channels) {
                out.extend_from_slice(&frame[..keep]);
            }
        }
    }

    if out.is_empty() || channels == 0 {
        return Err(DecodeError::Empty);
    }
    if rate == 0 {
        return Err(DecodeError::Corrupt("unknown sample rate".into()));
    }
    Ok((out, channels, rate))
}

/// Resamples interleaved `samples` from `from` Hz to `to` Hz. The FFT
/// resampler's `process_all` trims its own start-up delay, so the output
/// lines up with the input; it's then cut to exactly
/// `ceil(frames * to / from)` frames.
fn resample(
    samples: Vec<f32>,
    channels: usize,
    from: u32,
    to: u32,
) -> Result<Vec<f32>, DecodeError> {
    if from == to {
        return Ok(samples);
    }
    let frames = samples.len() / channels;
    let resample_error = |e: &dyn std::fmt::Display| DecodeError::Corrupt(e.to_string());

    let mut resampler = Fft::<f32>::new(
        from as usize,
        to as usize,
        RESAMPLER_CHUNK_FRAMES,
        channels,
        FixedSync::Input,
    )
    .map_err(|e| resample_error(&e))?;
    let input =
        InterleavedSlice::new(&samples, channels, frames).map_err(|e| resample_error(&e))?;
    let output = resampler
        .process_all(&input, frames, None)
        .map_err(|e| resample_error(&e))?;
    let mut out = output.take_data();
    // rubato sizes the output with a floating-point ratio, which can round
    // one frame long; the exact length is `ceil(frames * to / from)`.
    let exact = (frames as u64 * u64::from(to)).div_ceil(u64::from(from)) as usize;
    out.truncate(exact * channels);
    if out.len() > MAX_DECODED_SAMPLES {
        return Err(DecodeError::TooLong);
    }
    Ok(out)
}

/// Waveform peaks: for each run of [`PEAK_FRAMES`] frames, the minimum
/// and maximum sample across all channels, as `[min, max, min, max, …]`.
/// A stereo file draws as one waveform, which is what fits a lane.
#[must_use]
pub fn peaks(samples: &[f32], channels: usize) -> Vec<f32> {
    let channels = channels.max(1);
    samples
        .chunks(PEAK_FRAMES * channels)
        .flat_map(|block| {
            let (lo, hi) = block
                .iter()
                .fold((0.0f32, 0.0f32), |(lo, hi), &s| (lo.min(s), hi.max(s)));
            [lo, hi]
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A minimal PCM WAV file: 16-bit or 32-bit float, interleaved.
    fn wav(rate: u32, channels: u16, samples: &[f32], float: bool) -> Vec<u8> {
        let bits: u16 = if float { 32 } else { 16 };
        let block_align = channels * bits / 8;
        let data_len = (samples.len() * usize::from(bits / 8)) as u32;
        let mut out = Vec::new();
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data_len).to_le_bytes());
        out.extend_from_slice(b"WAVEfmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&(if float { 3u16 } else { 1u16 }).to_le_bytes());
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&rate.to_le_bytes());
        out.extend_from_slice(&(rate * u32::from(block_align)).to_le_bytes());
        out.extend_from_slice(&block_align.to_le_bytes());
        out.extend_from_slice(&bits.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        for &s in samples {
            if float {
                out.extend_from_slice(&s.to_le_bytes());
            } else {
                out.extend_from_slice(&((s * 32767.0) as i16).to_le_bytes());
            }
        }
        out
    }

    fn sine(rate: u32, hz: f32, frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|i| 0.5 * (std::f32::consts::TAU * hz * i as f32 / rate as f32).sin())
            .collect()
    }

    #[test]
    fn decodes_float_wav_at_the_same_rate_bit_exactly() {
        let samples: Vec<f32> = (0..2000).map(|i| (i as f32 / 2000.0) - 0.5).collect();
        let audio = decode(wav(48_000, 2, &samples, true), Some("wav"), 48_000).unwrap();
        assert_eq!(audio.channels, 2);
        assert_eq!(audio.frames, 1000);
        assert_eq!(audio.source_sample_rate, 48_000);
        assert_eq!(audio.samples, samples);
    }

    #[test]
    fn decodes_16_bit_wav_without_an_extension_hint() {
        let samples = sine(44_100, 440.0, 4410);
        let audio = decode(wav(44_100, 1, &samples, false), None, 44_100).unwrap();
        assert_eq!(audio.channels, 1);
        assert_eq!(audio.frames, 4410);
        let worst = audio
            .samples
            .iter()
            .zip(&samples)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0f32, f32::max);
        assert!(worst < 1e-3, "16-bit quantisation error {worst}");
    }

    #[test]
    fn resamples_to_the_project_rate_keeping_length_and_pitch() {
        let rate_in = 44_100;
        let samples = sine(rate_in, 1000.0, 44_100);
        let audio = decode(wav(rate_in, 1, &samples, true), Some("wav"), 48_000).unwrap();
        assert_eq!(audio.sample_rate, 48_000);
        assert_eq!(audio.source_sample_rate, 44_100);
        assert_eq!(audio.frames, 48_000, "one second in, one second out");

        // Still a 1 kHz sine: compare against the ideal one away from the
        // edges (the resampler's filter rings for a few frames there).
        let ideal = sine(48_000, 1000.0, 48_000);
        let worst = audio.samples[1000..47_000]
            .iter()
            .zip(&ideal[1000..47_000])
            .map(|(a, b)| (a - b).abs())
            .fold(0.0f32, f32::max);
        assert!(worst < 1e-2, "resampled sine differs by {worst}");
    }

    #[test]
    fn keeps_only_the_first_two_of_many_channels() {
        let frames = 100;
        let mut samples = Vec::new();
        for i in 0..frames {
            let v = i as f32 / 1000.0;
            samples.extend_from_slice(&[v, -v, 0.9, 0.9]);
        }
        let audio = decode(wav(48_000, 4, &samples, true), Some("wav"), 48_000).unwrap();
        assert_eq!(audio.channels, 2);
        assert_eq!(audio.frames, frames);
        assert_eq!(audio.samples[20], 10.0 / 1000.0);
        assert_eq!(audio.samples[21], -10.0 / 1000.0);
    }

    #[test]
    fn rejects_garbage_empty_files_and_bad_rates() {
        assert!(matches!(
            decode(b"definitely not audio".to_vec(), Some("mp3"), 48_000),
            Err(DecodeError::Unsupported(_))
        ));
        assert!(matches!(
            decode(wav(48_000, 1, &[], true), Some("wav"), 48_000),
            Err(DecodeError::Empty)
        ));
        assert!(matches!(
            decode(wav(48_000, 1, &[0.0; 8], true), Some("wav"), 1_000_000),
            Err(DecodeError::BadTargetRate(1_000_000))
        ));
    }

    #[test]
    fn peaks_are_min_max_per_block_across_channels() {
        let mut samples = vec![0.0f32; PEAK_FRAMES * 2 * 2 + 2];
        samples[1] = 0.75; // block 0, right channel
        samples[PEAK_FRAMES * 2 + 4] = -0.5; // block 1, left channel
        samples[PEAK_FRAMES * 4] = 0.25; // partial last block
        assert_eq!(peaks(&samples, 2), vec![0.0, 0.75, -0.5, 0.0, 0.0, 0.25]);
        assert!(peaks(&[], 1).is_empty());
    }
}
