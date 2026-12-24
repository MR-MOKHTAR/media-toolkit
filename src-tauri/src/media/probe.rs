//! Reading media metadata with ffprobe.
//!
//! Every tool screen needs this: the duration bounds a trim range, the
//! resolution decides which resize options make sense, and the size and
//! duration together drive the output estimate.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::binaries::{self, Tool};
use crate::error::{AppError, AppResult};
use crate::process;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub path: String,
    pub container: String,
    pub duration_secs: f64,
    pub size_bytes: u64,
    pub bit_rate: Option<u64>,
    pub video: Option<VideoStream>,
    /// The first audio stream, kept for callers that only care about "the" track.
    pub audio: Option<AudioStream>,
    /// Every audio stream, in file order. Extract-audio lets the user pick one.
    pub audio_streams: Vec<AudioStream>,
    pub subtitles: Vec<SubtitleStream>,
}

impl MediaInfo {
    pub fn has_video(&self) -> bool {
        self.video.is_some()
    }

    pub fn has_audio(&self) -> bool {
        self.audio.is_some()
    }

    /// Source audio bitrate in kbps, when a lossy track reports one. Used to
    /// stop a "compress" from re-encoding upwards.
    pub fn audio_kbps(&self) -> Option<u32> {
        self.audio
            .as_ref()
            .filter(|a| {
                !a.codec.starts_with("pcm_")
                    && !matches!(
                        a.codec.as_str(),
                        "flac" | "alac" | "truehd" | "mlp" | "wavpack" | "ape" | "tta"
                    )
            })
            .and_then(|a| a.bit_rate)
            .map(|bps| (bps / 1000).max(1) as u32)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoStream {
    pub codec: String,
    /// As shown on screen, after any rotation the file asks for.
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub bit_rate: Option<u64>,
}

impl VideoStream {
    /// What "720p" counts: the smaller dimension, whichever way up the picture is.
    pub fn short_side(&self) -> u32 {
        self.width.min(self.height)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStream {
    /// 0-based among the audio streams, i.e. the `N` in `-map 0:a:N`.
    pub index: usize,
    pub language: Option<String>,
    pub title: Option<String>,
    pub codec: String,
    pub channels: u32,
    pub sample_rate: Option<u32>,
    pub bit_rate: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleStream {
    pub codec: String,
    pub language: Option<String>,
    /// Picture-based (PGS, VobSub...). These cannot be converted to text
    /// subtitles, so mp4/webm targets drop them instead of failing.
    pub bitmap: bool,
}

/// Subtitle codecs that are images rather than text.
pub fn is_bitmap_subtitle(codec: &str) -> bool {
    matches!(codec, "hdmv_pgs_subtitle" | "dvd_subtitle" | "dvb_subtitle" | "xsub")
}

// ---------------------------------------------------------- ffprobe's shape

#[derive(Deserialize)]
struct Probe {
    format: Option<Format>,
    #[serde(default)]
    streams: Vec<Stream>,
}

#[derive(Deserialize)]
struct Format {
    format_name: Option<String>,
    duration: Option<String>,
    size: Option<String>,
    bit_rate: Option<String>,
    #[serde(default)]
    tags: HashMap<String, String>,
}

#[derive(Deserialize)]
struct Stream {
    codec_type: Option<String>,
    #[serde(default)]
    disposition: HashMap<String, i32>,
    codec_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    r_frame_rate: Option<String>,
    avg_frame_rate: Option<String>,
    channels: Option<u32>,
    sample_rate: Option<String>,
    bit_rate: Option<String>,
    duration: Option<String>,
    #[serde(default)]
    tags: HashMap<String, String>,
    #[serde(default)]
    side_data_list: Vec<SideData>,
}

/// Only the one entry this app cares about: phones record sideways and note the
/// turn here.
#[derive(Deserialize)]
struct SideData {
    rotation: Option<f64>,
}

// ------------------------------------------------------------------- cache

type CacheKey = (PathBuf, Option<SystemTime>);

fn cache() -> &'static Mutex<HashMap<CacheKey, MediaInfo>> {
    static CACHE: OnceLock<Mutex<HashMap<CacheKey, MediaInfo>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Probes `path`, reusing a previous result while the file's mtime is
/// unchanged. Tool screens probe on every selection and re-probe when
/// switching between tools with the same file loaded.
pub async fn probe(app: &AppHandle, path: &Path) -> AppResult<MediaInfo> {
    let modified = std::fs::metadata(path).ok().and_then(|m| m.modified().ok());
    let key = (path.to_path_buf(), modified);

    if let Some(hit) = cache().lock().unwrap().get(&key).cloned() {
        return Ok(hit);
    }

    let info = probe_uncached(app, path).await?;
    cache().lock().unwrap().insert(key, info.clone());
    Ok(info)
}

async fn probe_uncached(app: &AppHandle, path: &Path) -> AppResult<MediaInfo> {
    let mut cmd = binaries::command(app, Tool::Ffprobe)?;
    cmd.args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "--"]);
    cmd.arg(path);

    let stdout = process::output(cmd, Tool::Ffprobe.name()).await?;
    let probe: Probe = serde_json::from_str(&stdout)
        .map_err(|error| AppError::invalid("file", format!("unreadable media: {error}")))?;

    let video = probe.streams.iter().find(|stream| is_video(stream));
    let (width, height) = video.map(display_size).unwrap_or_default();

    let mut audio_streams: Vec<AudioStream> = probe
        .streams
        .iter()
        .filter(|s| s.codec_type.as_deref() == Some("audio"))
        .enumerate()
        .map(|(index, s)| AudioStream {
            index,
            language: tag(&s.tags, "language"),
            title: tag(&s.tags, "title"),
            codec: s.codec_name.clone().unwrap_or_default(),
            channels: s.channels.unwrap_or(0),
            sample_rate: s.sample_rate.as_deref().and_then(|v| v.parse().ok()),
            bit_rate: s.bit_rate.as_deref().and_then(|v| v.parse().ok()),
        })
        .collect();
    let audio = probe
        .streams
        .iter()
        .find(|s| s.codec_type.as_deref() == Some("audio"));
    let subtitles: Vec<SubtitleStream> = probe
        .streams
        .iter()
        .filter(|s| s.codec_type.as_deref() == Some("subtitle"))
        .map(|s| {
            let codec = s.codec_name.clone().unwrap_or_default();
            SubtitleStream {
                bitmap: is_bitmap_subtitle(&codec),
                language: tag(&s.tags, "language"),
                codec,
            }
        })
        .collect();

    let size_bytes = probe
        .format
        .as_ref()
        .and_then(|f| f.size.as_deref())
        .and_then(|s| s.parse().ok())
        .or_else(|| std::fs::metadata(path).ok().map(|m| m.len()))
        .unwrap_or(0);
    let duration_secs = duration_of(&probe, video.or(audio));
    let format_bit_rate: Option<u64> = probe
        .format
        .as_ref()
        .and_then(|f| f.bit_rate.as_deref())
        .and_then(|s| s.parse().ok())
        .or_else(|| {
            (duration_secs > 0.0 && size_bytes > 0)
                .then(|| ((size_bytes as f64 * 8.0) / duration_secs).round() as u64)
        });

    // Ogg/Opus and Matroska/WebM audio-only files omit per-stream `bit_rate` in
    // ffprobe while reporting the true bitrate on the container. Inherit it for
    // single-track audio files so Compress knows the source bitrate ceiling.
    if video.is_none() && audio_streams.len() == 1 && audio_streams[0].bit_rate.is_none() {
        audio_streams[0].bit_rate = format_bit_rate;
    }

    Ok(MediaInfo {
        path: path.to_string_lossy().into_owned(),
        container: probe
            .format
            .as_ref()
            .and_then(|f| f.format_name.clone())
            .unwrap_or_default(),
        duration_secs,
        size_bytes,
        bit_rate: format_bit_rate,
        video: video.map(|s| VideoStream {
            codec: s.codec_name.clone().unwrap_or_default(),
            width,
            height,
            fps: frame_rate(s),
            bit_rate: s.bit_rate.as_deref().and_then(|v| v.parse().ok()),
        }),
        audio: audio_streams.first().cloned(),
        audio_streams,
        subtitles,
    })
}

/// Case-insensitive tag lookup; MKV tags are often upper-case.
fn tag(tags: &HashMap<String, String>, key: &str) -> Option<String> {
    tags.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// ffprobe reports frame rate as a rational string like "30000/1001", which is
/// 29.97 rather than anything you can parse as a float directly.
fn parse_rational(raw: &str) -> Option<f64> {
    let (num, den) = raw.split_once('/')?;
    let num: f64 = num.trim().parse().ok()?;
    let den: f64 = den.trim().parse().ok()?;
    (den != 0.0).then_some(num / den)
}

// FFprobe can report a nominal rate of 90000/1 for embedded album art.
fn is_video(stream: &Stream) -> bool {
    stream.codec_type.as_deref() == Some("video")
        && stream.disposition.get("attached_pic") != Some(&1)
        && stream.width.unwrap_or(0) > 0
        && frame_rate(stream) > 0.0
}

/// The picture's size the way it is shown.
///
/// A phone held upright stores a 1920x1080 frame and a note to turn it. ffmpeg
/// turns the picture before any filter sees it, so every size worked out from
/// the stored numbers would be for the wrong shape.
fn display_size(stream: &Stream) -> (u32, u32) {
    let (width, height) = (stream.width.unwrap_or(0), stream.height.unwrap_or(0));
    let turns = stream
        .side_data_list
        .iter()
        .find_map(|side| side.rotation)
        .map_or(0, |degrees| (degrees / 90.0).round() as i64);
    if turns % 2 == 0 {
        (width, height)
    } else {
        (height, width)
    }
}

fn frame_rate(stream: &Stream) -> f64 {
    stream
        .avg_frame_rate
        .as_deref()
        .and_then(parse_rational)
        .filter(|fps| *fps > 0.0)
        .or_else(|| {
            stream
                .r_frame_rate
                .as_deref()
                .and_then(parse_rational)
                .filter(|fps| *fps > 0.0)
        })
        .unwrap_or(0.0)
}

/// Duration is often missing from `format` on Matroska, and sometimes only
/// present as a `DURATION` tag in `HH:MM:SS.nnnnnnnnn` form.
fn duration_of(probe: &Probe, stream: Option<&Stream>) -> f64 {
    let from_format = probe
        .format
        .as_ref()
        .and_then(|f| f.duration.as_deref())
        .and_then(|d| d.parse::<f64>().ok())
        .filter(|d| *d > 0.0);
    if let Some(duration) = from_format {
        return duration;
    }

    if let Some(stream) = stream {
        if let Some(duration) = stream
            .duration
            .as_deref()
            .and_then(|d| d.parse::<f64>().ok())
            .filter(|d| *d > 0.0)
        {
            return duration;
        }
        if let Some(duration) = tag_duration(&stream.tags) {
            return duration;
        }
    }

    probe
        .format
        .as_ref()
        .and_then(|f| tag_duration(&f.tags))
        .unwrap_or(0.0)
}

fn tag_duration(tags: &HashMap<String, String>) -> Option<f64> {
    let raw = tags
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("DURATION"))
        .map(|(_, value)| value.as_str())?;

    let mut seconds = 0.0;
    for part in raw.split(':') {
        seconds = seconds * 60.0 + part.trim().parse::<f64>().ok()?;
    }
    (seconds > 0.0).then_some(seconds)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attached_art_does_not_make_an_audio_file_a_video() {
        let mut stream: Stream = serde_json::from_value(serde_json::json!({
            "codec_type": "video", "width": 320, "r_frame_rate": "90000/1",
            "avg_frame_rate": "0/0", "disposition": {"attached_pic": 1}
        })).unwrap();
        assert!(!is_video(&stream));
        stream.disposition.clear();
        assert!(is_video(&stream));
    }

    #[test]
    fn a_turned_phone_video_reports_the_shape_it_is_shown_in() {
        let size = |rotation: serde_json::Value| {
            let stream: Stream = serde_json::from_value(serde_json::json!({
                "codec_type": "video", "width": 1920, "height": 1080,
                "side_data_list": [{"side_data_type": "Other"}, rotation]
            }))
            .unwrap();
            display_size(&stream)
        };
        assert_eq!(size(serde_json::json!({"rotation": 90})), (1080, 1920));
        assert_eq!(size(serde_json::json!({"rotation": -90})), (1080, 1920));
        assert_eq!(size(serde_json::json!({"rotation": 180})), (1920, 1080));
        assert_eq!(size(serde_json::json!({})), (1920, 1080));
    }

    #[test]
    fn parses_ntsc_frame_rates() {
        // 30000/1001 is 29.97. Parsing it as a float would fail outright.
        let fps = parse_rational("30000/1001").unwrap();
        assert!((fps - 29.97).abs() < 0.01, "{fps}");
        assert_eq!(parse_rational("30/1"), Some(30.0));
    }

    #[test]
    fn rejects_the_zero_denominator_ffprobe_uses_for_no_rate() {
        assert_eq!(parse_rational("0/0"), None);
    }

    #[test]
    fn reads_matroska_duration_tags() {
        let mut tags = HashMap::new();
        tags.insert("DURATION".to_string(), "00:02:14.500000000".to_string());
        let seconds = tag_duration(&tags).unwrap();
        assert!((seconds - 134.5).abs() < 0.001, "{seconds}");
    }

    #[test]
    fn duration_tag_lookup_is_case_insensitive() {
        let mut tags = HashMap::new();
        tags.insert("duration".to_string(), "00:00:10".to_string());
        assert_eq!(tag_duration(&tags), Some(10.0));
    }
}
