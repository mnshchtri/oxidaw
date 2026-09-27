//! Output formats (ADR-0018 §3): WAV at 16 or 24-bit PCM or 32-bit float,
//! FLAC at 16 or 24-bit. Integer formats round to nearest and clamp, with
//! no dither, so the same render always gives the same bytes.

use std::str::FromStr;

use flacenc::component::BitRepr;
use flacenc::error::Verify;

/// What to write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    /// 16-bit PCM WAV.
    Wav16,
    /// 24-bit PCM WAV.
    Wav24,
    /// 32-bit float WAV: the engine's own samples, unchanged.
    Wav32f,
    /// 16-bit FLAC.
    Flac16,
    /// 24-bit FLAC.
    Flac24,
}

impl Format {
    /// The file extension, without the dot.
    #[must_use]
    pub fn extension(self) -> &'static str {
        match self {
            Self::Wav16 | Self::Wav24 | Self::Wav32f => "wav",
            Self::Flac16 | Self::Flac24 => "flac",
        }
    }

    /// The default format for a file extension: 24-bit.
    #[must_use]
    pub fn for_extension(extension: &str) -> Option<Self> {
        match extension.to_ascii_lowercase().as_str() {
            "wav" => Some(Self::Wav24),
            "flac" => Some(Self::Flac24),
            _ => None,
        }
    }
}

/// `"wav16"`, `"wav24"`, `"wav32f"`, `"flac16"` or `"flac24"`, as in the
/// CLI and the server's API.
impl FromStr for Format {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "wav16" => Ok(Self::Wav16),
            "wav24" => Ok(Self::Wav24),
            "wav32f" => Ok(Self::Wav32f),
            "flac16" => Ok(Self::Flac16),
            "flac24" => Ok(Self::Flac24),
            _ => Err(format!(
                "unknown format {s:?}: expected wav16, wav24, wav32f, flac16 or flac24"
            )),
        }
    }
}

/// Encoding failed. Only FLAC can fail, and only on input the renderer
/// never produces (no channels, a zero rate).
#[derive(Debug, thiserror::Error)]
#[error("FLAC encoding failed: {0}")]
pub struct EncodeError(String);

/// Encodes interleaved `samples` with `channels` channels.
///
/// # Errors
/// See [`EncodeError`].
pub fn encode(
    format: Format,
    samples: &[f32],
    channels: u16,
    sample_rate: u32,
) -> Result<Vec<u8>, EncodeError> {
    match format {
        Format::Wav16 => Ok(wav_pcm(samples, channels, sample_rate, 16)),
        Format::Wav24 => Ok(wav_pcm(samples, channels, sample_rate, 24)),
        Format::Wav32f => Ok(wav_float(samples, channels, sample_rate)),
        Format::Flac16 => flac(samples, channels, sample_rate, 16),
        Format::Flac24 => flac(samples, channels, sample_rate, 24),
    }
}

/// `x` as a `bits`-bit integer: `round(x × 2^(bits-1))`, clamped. NaN is 0
/// (the engine never outputs one, but a cast would make it 0 anyway).
#[must_use]
pub fn quantize(x: f32, bits: u32) -> i32 {
    let scale = f64::from(1u32 << (bits - 1));
    let max = scale - 1.0;
    // `as i32` saturates and maps NaN to 0; the clamp keeps the top value
    // at `2^(bits-1) - 1`.
    (f64::from(x) * scale).round().clamp(-scale, max) as i32
}

const WAVE_FORMAT_PCM: u16 = 1;
const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;

/// The 44-byte header of a canonical WAV file with `data_len` bytes of
/// samples. A `data` chunk over 4 GiB can't be described; the length
/// saturates, which the 60-minute export limit keeps from happening.
fn wav_header(
    format_tag: u16,
    channels: u16,
    sample_rate: u32,
    bits: u16,
    data_len: usize,
) -> Vec<u8> {
    let data_len = u32::try_from(data_len).unwrap_or(u32::MAX);
    let block_align = channels * (bits / 8);
    let mut h = Vec::with_capacity(44);
    h.extend_from_slice(b"RIFF");
    h.extend_from_slice(&data_len.saturating_add(36).to_le_bytes());
    h.extend_from_slice(b"WAVEfmt ");
    h.extend_from_slice(&16u32.to_le_bytes());
    h.extend_from_slice(&format_tag.to_le_bytes());
    h.extend_from_slice(&channels.to_le_bytes());
    h.extend_from_slice(&sample_rate.to_le_bytes());
    h.extend_from_slice(&(sample_rate * u32::from(block_align)).to_le_bytes());
    h.extend_from_slice(&block_align.to_le_bytes());
    h.extend_from_slice(&bits.to_le_bytes());
    h.extend_from_slice(b"data");
    h.extend_from_slice(&data_len.to_le_bytes());
    h
}

fn wav_pcm(samples: &[f32], channels: u16, sample_rate: u32, bits: u16) -> Vec<u8> {
    let bytes = usize::from(bits / 8);
    let mut out = wav_header(
        WAVE_FORMAT_PCM,
        channels,
        sample_rate,
        bits,
        samples.len() * bytes,
    );
    out.reserve(samples.len() * bytes);
    for &x in samples {
        // Little-endian two's complement: the low `bytes` bytes of the i32.
        out.extend_from_slice(&quantize(x, u32::from(bits)).to_le_bytes()[..bytes]);
    }
    out
}

fn wav_float(samples: &[f32], channels: u16, sample_rate: u32) -> Vec<u8> {
    let mut out = wav_header(
        WAVE_FORMAT_IEEE_FLOAT,
        channels,
        sample_rate,
        32,
        samples.len() * 4,
    );
    out.reserve(samples.len() * 4);
    for &x in samples {
        out.extend_from_slice(&x.to_le_bytes());
    }
    out
}

fn flac(
    samples: &[f32],
    channels: u16,
    sample_rate: u32,
    bits: u32,
) -> Result<Vec<u8>, EncodeError> {
    let ints: Vec<i32> = samples.iter().map(|&x| quantize(x, bits)).collect();
    let config = flacenc::config::Encoder::default()
        .into_verified()
        .map_err(|(_, e)| EncodeError(e.to_string()))?;
    let source = flacenc::source::MemSource::from_samples(
        &ints,
        usize::from(channels),
        bits as usize,
        sample_rate as usize,
    );
    let mut stream = flacenc::encode_with_fixed_block_size(&config, source, config.block_size)
        .map_err(|e| EncodeError(e.to_string()))?;
    // flacenc counts the short last frame in the minimum block size, but
    // the FLAC spec leaves it out: a fixed-blocksize stream has min = max.
    // Decoders place frames by `number × min`, so without this every frame
    // after the first is misplaced (libFLAC warns, symphonia gives up).
    stream
        .stream_info_mut()
        .set_block_sizes(config.block_size, config.block_size)
        .map_err(|e| EncodeError(e.to_string()))?;
    let mut sink = flacenc::bitsink::ByteSink::new();
    stream
        .write(&mut sink)
        .map_err(|e| EncodeError(e.to_string()))?;
    Ok(sink.as_slice().to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quantize_rounds_and_clamps() {
        assert_eq!(quantize(0.0, 16), 0);
        assert_eq!(quantize(1.0, 16), 32_767);
        assert_eq!(quantize(-1.0, 16), -32_768);
        assert_eq!(quantize(2.0, 24), 8_388_607);
        assert_eq!(quantize(-2.0, 24), -8_388_608);
        assert_eq!(quantize(0.5, 16), 16_384);
        assert_eq!(quantize(f32::NAN, 16), 0);
        // 0.3 × 32 768 = 9830.4 → 9830.
        assert_eq!(quantize(0.3, 16), 9_830);
    }

    #[test]
    fn formats_parse_and_default_from_the_extension() {
        assert_eq!("wav32f".parse::<Format>(), Ok(Format::Wav32f));
        assert!("mp3".parse::<Format>().is_err());
        assert_eq!(Format::for_extension("FLAC"), Some(Format::Flac24));
        assert_eq!(Format::for_extension("wav"), Some(Format::Wav24));
        assert_eq!(Format::for_extension("ogg"), None);
    }

    fn ramp() -> Vec<f32> {
        // A second of stereo: a slow sine on the left, its negation right.
        (0..48_000)
            .flat_map(|i| {
                let x = (i as f32 * 0.01).sin() * 0.5;
                [x, -x]
            })
            .collect()
    }

    fn decode(bytes: Vec<u8>, extension: &str) -> Vec<f32> {
        let decoded = oxidaw_project::audio::decode(bytes, Some(extension), 48_000)
            .unwrap_or_else(|e| panic!("{extension}: {e}"));
        assert_eq!(decoded.channels, 2);
        assert_eq!(decoded.frames, 48_000);
        decoded.samples
    }

    #[test]
    fn every_format_decodes_back() {
        let samples = ramp();
        for (format, tolerance) in [
            (Format::Wav16, 1.0 / 32_768.0),
            (Format::Wav24, 1.0 / 8_388_608.0),
            (Format::Wav32f, 0.0),
            (Format::Flac16, 1.0 / 32_768.0),
            (Format::Flac24, 1.0 / 8_388_608.0),
        ] {
            let bytes = encode(format, &samples, 2, 48_000).unwrap();
            let back = decode(bytes, format.extension());
            let worst = samples
                .iter()
                .zip(&back)
                .map(|(a, b)| (a - b).abs())
                .fold(0.0f32, f32::max);
            assert!(worst <= tolerance, "{format:?}: off by {worst}");
        }
    }

    #[test]
    fn float_wav_is_the_samples_verbatim() {
        let bytes = encode(Format::Wav32f, &[0.25, -1.5], 2, 44_100).unwrap();
        assert_eq!(bytes.len(), 44 + 8);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 44);
        assert_eq!(u16::from_le_bytes([bytes[20], bytes[21]]), 3);
        assert_eq!(
            u32::from_le_bytes(bytes[24..28].try_into().unwrap()),
            44_100
        );
        assert_eq!(&bytes[44..48], &0.25f32.to_le_bytes());
    }
}
