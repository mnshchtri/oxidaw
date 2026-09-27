//! `oxidaw-render`: renders a project file to WAV or FLAC (ADR-0018 §4).
//!
//! ```text
//! oxidaw-render <project.json> --assets <dir> -o <out.wav|out.flac>
//!               [--format wav16|wav24|wav32f|flac16|flac24] [--tail <seconds>]
//! ```

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use oxidaw_render::{render, Assets, Format, RenderOptions};

const USAGE: &str = "usage: oxidaw-render <project.json> --assets <dir> -o <out.wav|out.flac>
                     [--format wav16|wav24|wav32f|flac16|flac24] [--tail <seconds>]";

struct Args {
    project: PathBuf,
    assets: PathBuf,
    output: PathBuf,
    format: Format,
    tail_seconds: f64,
}

/// Parses the command line. Hand-rolled: five options don't need a
/// dependency.
fn parse(mut args: impl Iterator<Item = String>) -> Result<Args, String> {
    let (mut project, mut assets, mut output, mut format) = (None, None, None, None);
    let mut tail_seconds = oxidaw_render::DEFAULT_TAIL_SECONDS;
    while let Some(arg) = args.next() {
        let mut value = |name: &str| args.next().ok_or(format!("{name} needs a value"));
        match arg.as_str() {
            "--assets" => assets = Some(PathBuf::from(value("--assets")?)),
            "-o" | "--output" => output = Some(PathBuf::from(value("-o")?)),
            "--format" => format = Some(value("--format")?.parse::<Format>()?),
            "--tail" => {
                tail_seconds = value("--tail")?
                    .parse()
                    .map_err(|_| "--tail needs a number of seconds".to_owned())?;
            }
            "-h" | "--help" => return Err(String::new()),
            other if other.starts_with('-') => return Err(format!("unknown option {other}")),
            other if project.is_none() => project = Some(PathBuf::from(other)),
            other => return Err(format!("unexpected argument {other}")),
        }
    }
    let project = project.ok_or("no project file given")?;
    let assets = assets.ok_or("--assets is required")?;
    let output = output.ok_or("-o is required")?;
    let format = match format {
        Some(format) => format,
        None => output
            .extension()
            .and_then(|e| e.to_str())
            .and_then(Format::for_extension)
            .ok_or("can't tell the format from the output name: use --format")?,
    };
    Ok(Args {
        project,
        assets,
        output,
        format,
        tail_seconds,
    })
}

fn run(args: &Args) -> Result<(), String> {
    let text = std::fs::read_to_string(&args.project)
        .map_err(|e| format!("{}: {e}", args.project.display()))?;
    let project = oxidaw_project::load(&text).map_err(|e| e.to_string())?;
    let assets = Assets::from_dir(&project, &args.assets).map_err(|e| e.to_string())?;
    let rendered = render(
        &project,
        &assets,
        &RenderOptions {
            tail_seconds: args.tail_seconds,
        },
    )
    .map_err(|e| e.to_string())?;
    let bytes = rendered.encode(args.format).map_err(|e| e.to_string())?;
    write(&args.output, &bytes)?;
    eprintln!(
        "{}: {:.2} s at {} Hz",
        args.output.display(),
        rendered.frames() as f64 / f64::from(rendered.sample_rate),
        rendered.sample_rate
    );
    Ok(())
}

fn write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::write(path, bytes).map_err(|e| format!("{}: {e}", path.display()))
}

fn main() -> ExitCode {
    let args = match parse(std::env::args().skip(1)) {
        Ok(args) => args,
        Err(message) => {
            if !message.is_empty() {
                eprintln!("oxidaw-render: {message}");
            }
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("oxidaw-render: {message}");
            ExitCode::FAILURE
        }
    }
}
