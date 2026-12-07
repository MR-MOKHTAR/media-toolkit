//! Downloading a link that already points at the file.
//!
//! yt-dlp is an extractor. Given a *page* it works out where the media
//! actually lives, negotiates with the site, and stitches the streams back
//! together -- worth every one of the two seconds it spends unpacking itself
//! and booting CPython. Given a link that is already the file, none of that
//! applies: there is nothing to extract, and yt-dlp fetches it on a single
//! connection.
//!
//! This module is the other half. It takes the URL at its word, opens parallel
//! connections to it, writes them into their own ranges of one file, and
//! remembers which ranges landed -- so an interrupted download resumes instead
//! of starting again. It also downloads *anything*, not just media: an
//! installer, a PDF, a zip, a font. The old app could only take what yt-dlp
//! recognised, which meant most links did nothing at all.
//!
//! Which of the two runs is decided in `download::choose_engine`.

mod ranges;

use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use reqwest::header::{
    HeaderMap, HeaderValue, ACCEPT, ACCEPT_RANGES, CONTENT_DISPOSITION, CONTENT_LENGTH,
    CONTENT_RANGE, CONTENT_TYPE, ETAG, IF_RANGE, LAST_MODIFIED, RANGE,
};
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::Instant;

use crate::error::{AppError, AppResult};
use crate::filetype::{self, SNIFF_BYTES};
use crate::jobs::{CancelSignal, Emitters, JobKind, JobProgress, MediaClass, Stage};
use crate::{network, paths, ratelimit};

/// Resume granularity. Plain downloads can request multiple blocks at once.
///
/// 4 MiB is large enough that the per-request overhead disappears against the
/// transfer, and small enough that losing one to a cancelled job costs almost
/// nothing on the resume.
const CHUNK_SIZE: u64 = 4 * 1024 * 1024;

/// Initial maximum for direct links and fixed ceiling for muxed streams.
///
/// The same reasoning yt-dlp is given for fragments: this is network-bound
/// work, so the core count says nothing about the right figure. Eight is where
/// a single-stream server-side rate cap stops being the limit and the line
/// itself starts to be; sixteen is for the case where eight is still not enough
/// to fill a fast line -- see `connections_for`.
const CONNECTIONS: usize = 16;

/// Target socket budget shared across the files the app is
/// splitting at once. One download gets the most it can use; four share the
/// same budget instead of opening four times as many, which is where a host
/// starts answering 429 and a home router starts dropping connections.
const SOCKET_BUDGET: usize = 32;

/// Initial minimum for large queues. Busy origins can back off further.
const MIN_CONNECTIONS: usize = 4;

/// A file smaller than this is never given more than eight connections: with
/// 4 MiB chunks there is not enough of it to keep sixteen sockets busy, and
/// the extra handshakes would cost more than they return.
const WIDE_THRESHOLD: u64 = 256 * 1024 * 1024;

/// How long a socket may deliver nothing before the chunk is abandoned and
/// asked for again on a fresh connection.
///
/// The client-wide read timeout is a minute, which is right for a request that
/// is slow to begin and wrong for one that stalls in the middle: one stuck
/// socket held the *last* chunk of a file for a minute while the other seven
/// workers sat finished, and the download looked frozen at 99%. A new
/// connection usually lands on a healthy path straight away.
const STALL_TIMEOUT: Duration = Duration::from_secs(15);

/// How often the speed is measured and reported -- on a clock, not when bytes
/// happen to arrive. A reading that is only taken when data lands cannot say
/// "nothing is landing", so a stalled line kept showing the last good figure
/// and then jumped.
const SAMPLE_EVERY: Duration = Duration::from_millis(250);

/// Below this, one connection wins. Eight TLS handshakes to fetch six megabytes
/// costs more than it saves.
const SPLIT_THRESHOLD: u64 = 8 * 1024 * 1024;

/// How often the record of finished chunks is written down. A crash loses at
/// most this much *bookkeeping* -- the affected chunks are simply fetched
/// again, so the cost of the interval is a second of bandwidth, not
/// correctness.
const STATE_INTERVAL: Duration = Duration::from_secs(1);

/// Consecutive zero-progress attempts per chunk before the download gives up.
///
/// An attempt that actually landed bytes on disk resets this counter and
/// continues from the new offset, so a weak line that drops every few hundred
/// kilobytes still finishes; only a genuinely dead connection exhausts the
/// budget.
const CHUNK_ATTEMPTS: u32 = 6;

/// Hard ceiling on total resumes of a single 4 MiB chunk, guarding against a
/// pathological server that sends a handful of bytes and hangs up forever.
const MAX_CHUNK_RESUMES: u32 = 64;

/// How often a chunk's buffered writes are flushed and recorded in its progress
/// counter, in addition to flushing on every stall, error, cancel or finish.
const FLUSH_STEP: usize = 256 * 1024;

/// A partial file smaller than this is not worth keeping for a resume, and
/// leaving it behind is just litter in the user's folder.
const KEEP_PARTIAL_ABOVE: u64 = 64 * 1024;

/// How much a worker holds before it writes.
///
/// One `write` syscall per 1 MiB rather than one per network read. At eight
/// workers on a fast line the unbuffered version was several thousand syscalls
/// a second, all of them for a few tens of kilobytes -- work that competes with
/// the sockets for the same runtime threads.
const WRITE_BUFFER: usize = 1024 * 1024;

/// A browser's, not the app's.
///
/// `MediaToolkit/1.2.0` was honest and it was also the reason a good number of
/// perfectly ordinary links did nothing: a CDN or a WAF that does not recognise
/// a user agent answers 403, the probe reads that as "not a plain file", and
/// the link falls through to yt-dlp -- which has nothing to extract from a
/// direct link to a zip and fails. The same request with a browser's string is
/// served. yt-dlp reaches the same conclusion and sends a Chrome UA of its own;
/// this is the one that has to match, since these are requests for files a
/// browser would have downloaded.
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";

/// Content types that are a *description* of a stream rather than the stream.
/// These are yt-dlp's job -- it fetches every segment and muxes them; fetching
/// the manifest itself would save a few kilobytes of text.
const MANIFEST_TYPES: &[&str] = &[
    "application/vnd.apple.mpegurl",
    "application/x-mpegurl",
    "audio/mpegurl",
    "audio/x-mpegurl",
    "application/dash+xml",
];

/// Extensions that mean the same thing when the server declines to say.
const MANIFEST_EXTENSIONS: &[&str] = &["m3u8", "m3u", "mpd"];

/// The shared client.
///
/// One per proxy setting: connection pooling across parallel workers is most
/// of why this is fast, and a client built per download throws the pool away
/// with it. Rebuilt only when the proxy changes, so a new setting applies to
/// the next request -- the transfers already running keep the client they
/// started with. No overall timeout -- a download legitimately takes an hour --
/// but a short connect timeout, so an unreachable host fails in seconds rather
/// than hanging on the network lane.
fn client() -> Client {
    static CLIENT: OnceLock<RwLock<(Option<String>, Client)>> = OnceLock::new();
    let proxy = network::proxy();
    let cell = CLIENT.get_or_init(|| RwLock::new((proxy.clone(), build_client(proxy.as_deref()))));

    if let Ok(guard) = cell.read() {
        if guard.0 == proxy {
            return guard.1.clone();
        }
    }
    let mut guard = cell.write().unwrap_or_else(|poison| poison.into_inner());
    if guard.0 != proxy {
        *guard = (proxy.clone(), build_client(proxy.as_deref()));
    }
    guard.1.clone()
}

fn build_client(proxy: Option<&str>) -> Client {
    // `Accept: */*` on every request. A handful of servers answer a request
    // with no Accept at all with a 406, and a download is by definition
    // willing to take whatever bytes come back.
    let mut default_headers = HeaderMap::new();
    default_headers.insert(ACCEPT, HeaderValue::from_static("*/*"));

    let builder = Client::builder()
        .user_agent(USER_AGENT)
        .default_headers(default_headers)
        .connect_timeout(Duration::from_secs(20))
        // Applies to the wait for the *next* chunk of body, not to the
        // download as a whole: a stalled transfer is a failure, a long one
        // is not.
        .read_timeout(Duration::from_secs(60))
        // A socket that died silently -- a router that dropped the mapping, a
        // VPN that reconnected -- is found by the OS in half a minute rather
        // than whenever the next read times out.
        .tcp_keepalive(Duration::from_secs(30))
        .tcp_nodelay(true)
        .pool_max_idle_per_host(CONNECTIONS);
    network::proxied(builder, proxy)
        .build()
        .expect("a client with no TLS backend configured cannot be built")
}

/// A small file -- a cover picture -- fetched whole into `path`, through the
/// same client (and so the same proxy) as every other download.
///
/// Refuses anything over `limit` bytes, declared or delivered: a "thumbnail"
/// URL that turns out to be something else is not worth a disk's worth of it.
pub async fn fetch_small(url: &str, path: &Path, limit: u64) -> AppResult<()> {
    let response = client()
        .get(url)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(AppError::network)?;
    if !response.status().is_success() {
        return Err(AppError::network(format!("HTTP {}", response.status())));
    }
    if response.content_length().is_some_and(|length| length > limit) {
        return Err(AppError::network("larger than a picture should be"));
    }
    let bytes = response.bytes().await.map_err(AppError::network)?;
    if bytes.len() as u64 > limit {
        return Err(AppError::network("larger than a picture should be"));
    }
    tokio::fs::write(path, &bytes)
        .await
        .map_err(|error| AppError::io(path, error))
}

/// A GET with this module's client, carrying whatever headers the caller was
/// given.
///
/// Headers exist for the muxed path: a media URL resolved out of a page is
/// signed for a particular client, and googlevideo answers a request that does
/// not carry the `User-Agent` yt-dlp negotiated with either a 403 or a
/// deliberately slow stream. A pasted link needs none of that and passes
/// `None`.
fn get(url: &str, headers: Option<&HeaderMap>) -> reqwest::RequestBuilder {
    let request = client().get(url);
    match headers {
        Some(headers) => request.headers(headers.clone()),
        None => request,
    }
}

/// What a probe learned about a link that turned out to be a file.
#[derive(Debug, Clone)]
pub struct FileInfo {
    /// Name including the extension, already sanitized.
    pub filename: String,
    pub size_bytes: Option<u64>,
    /// Whether the server will serve byte ranges, which is what makes both the
    /// eight connections and the resume possible.
    pub resumable: bool,
    pub content_type: Option<String>,
    /// ETag or Last-Modified. On a resume this is the only thing that can say
    /// the bytes already on disk still belong to the file being asked for --
    /// appending to a stale part file produces a corrupt one, silently.
    tag: Option<String>,
    /// The first bytes of the body, when the probe read any. `None` for a
    /// stream the muxed path fetches blind, which nothing has looked at.
    head: Option<Vec<u8>>,
}

impl FileInfo {
    /// Video or audio, when this file is either -- see `filetype::classify`.
    /// `None` is an answer too: an installer or an archive, which belongs on
    /// the Files shelf whatever the Video/Audio toggle said.
    pub fn media_class(&self) -> Option<MediaClass> {
        let (_, extension) = filetype::split_name(&self.filename);
        filetype::classify(
            extension.as_deref(),
            self.content_type.as_deref(),
            self.head.as_deref(),
        )
    }
}

/// What one request says a link is.
#[derive(Debug)]
pub enum Probe {
    /// The link is the file.
    File(FileInfo),
    /// A web page, or the manifest of a stream: yt-dlp's to extract.
    Page,
    /// The server answered, and nothing in the answer says which -- no type,
    /// no extension, nothing recognisable in the first bytes. Not a page (it
    /// would have looked like one), so the bytes are fetchable if nothing
    /// better turns up.
    Unclear(FileInfo),
    /// The server would not serve a plain GET: an error status with and
    /// without a range, or a request that failed for a reason other than the
    /// network. Sites that want a session do this all the time, and yt-dlp
    /// may still know how to get past it.
    Refused,
}

/// Asks a URL what it is, in one request and without reading more than a
/// few hundred bytes of body.
///
/// A ranged GET rather than a HEAD. Plenty of CDNs answer HEAD with 405 or
/// with headers that differ from the real response, while `Range: bytes=0-511`
/// is served by anything that serves ranges at all -- and a 206 coming back is
/// itself the proof that ranges work, which no header can promise as reliably.
pub async fn probe(url: &str) -> AppResult<Probe> {
    probe_with(url, None, &[]).await
}

/// `probe`, carrying `headers`, with `names` as fallbacks for the file's name.
///
/// The headers are for a URL yt-dlp resolved, which may only be served to the
/// client it was resolved for. The names are for a redirect: a pasted
/// `.../7z2409-x64.exe` that lands on a CDN path named after a hash still
/// deserves its own name when the server does not send one.
pub async fn probe_with(
    url: &str,
    headers: Option<&HeaderMap>,
    names: &[&str],
) -> AppResult<Probe> {
    let range = format!("bytes=0-{}", SNIFF_BYTES - 1);
    let response = match get(url, headers).header(RANGE, range).send().await {
        Ok(response) => response,
        // Offline, DNS, TLS. Reported rather than swallowed: the caller's
        // fallback would be to spawn yt-dlp, which is about to fail the same
        // way after two seconds of unpacking itself.
        Err(error) if error.is_connect() || error.is_timeout() => {
            return Err(AppError::network(error))
        }
        Err(_) => return Ok(Probe::Refused),
    };

    // A refusal of the *range* is not a refusal of the file. Some servers
    // answer any ranged request with 403 or 416 and serve the same URL
    // happily without one -- and every one of those used to fall through to
    // yt-dlp, which fetched the installer as a "video". One plain GET decides.
    let response = if response.status().is_success() {
        response
    } else {
        drop(response);
        match get(url, headers).send().await {
            Ok(retry) if retry.status().is_success() => retry,
            Ok(_) => return Ok(Probe::Refused),
            Err(error) if error.is_connect() || error.is_timeout() => {
                return Err(AppError::network(error))
            }
            Err(_) => return Ok(Probe::Refused),
        }
    };

    let status = response.status();
    let response_headers = response.headers().clone();
    let final_url = response.url().clone();
    // Half a kilobyte, then the connection is dropped. Capped rather than
    // trusted: a server that ignores the range answers 200 with the whole file,
    // and reading that to the end would download a 4 GB installer to find out
    // what it is.
    let head = read_head(response).await;

    let content_type = header_string(&response_headers, CONTENT_TYPE)
        .map(|value| value.split(';').next().unwrap_or("").trim().to_lowercase())
        .filter(|value| !value.is_empty());

    let mut fallbacks: Vec<String> = Url::parse(url)
        .ok()
        .and_then(|original| last_segment(&original))
        .into_iter()
        .collect();
    fallbacks.extend(names.iter().map(|name| name.to_string()));
    let filename = file_name_for(
        &response_headers,
        &final_url,
        &fallbacks,
        content_type.as_deref(),
        &head,
    );

    let (size_bytes, resumable) = if status == StatusCode::PARTIAL_CONTENT {
        (total_from_content_range(&response_headers), true)
    } else {
        // The server ignored the range, so Content-Length is the whole file and
        // the only claim about ranges is the header's.
        (
            header_string(&response_headers, CONTENT_LENGTH).and_then(|v| v.trim().parse().ok()),
            accepts_ranges(&response_headers),
        )
    };

    let verdict = verdict(content_type.as_deref(), &filename, &head);
    let info = FileInfo {
        filename,
        size_bytes,
        resumable,
        content_type,
        tag: header_string(&response_headers, ETAG)
            .or_else(|| header_string(&response_headers, LAST_MODIFIED)),
        head: Some(head),
    };

    Ok(match verdict {
        Verdict::File => Probe::File(info),
        Verdict::Page => Probe::Page,
        Verdict::Unclear => Probe::Unclear(info),
    })
}

// Only direct jobs keep the main window alive. Muxed media uses fetch_to.
static ACTIVE_DIRECT: AtomicUsize = AtomicUsize::new(0);

pub(crate) fn active() -> bool {
    ACTIVE_DIRECT.load(Ordering::Acquire) != 0
}

struct DirectGuard;

impl Drop for DirectGuard {
    fn drop(&mut self) {
        ACTIVE_DIRECT.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Runs the download and returns where the finished file landed.
///
/// `output_name` renames the file and keeps whatever extension the server said
/// it had; without one the server's name is used.
///
/// `headers` is for a URL yt-dlp resolved on the app's behalf, which may only
/// be served to the client it was resolved for; a pasted link passes `None`.
#[allow(clippy::too_many_arguments)]
pub async fn run(
    id: &str,
    emitters: &mut Emitters,
    cancel: &CancelSignal,
    url: &str,
    headers: Option<&HeaderMap>,
    dir: &Path,
    output_name: Option<&str>,
    info: &FileInfo,
) -> AppResult<PathBuf> {
    ACTIVE_DIRECT.fetch_add(1, Ordering::AcqRel);
    let _active = DirectGuard;
    let (server_stem, ext) = filetype::split_name(&info.filename);
    let stem = output_name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(paths::sanitize_stem)
        .unwrap_or(server_stem);

    // Deterministic, unlike the final path: a resume has to be able to find the
    // bytes a previous attempt left, and `unique_output` would hand out
    // "name (2).zip.part" the moment the first attempt's leftovers exist.
    let part = dir.join(match ext.as_deref() {
        Some(ext) => format!("{stem}.{ext}.part"),
        None => format!("{stem}.part"),
    });

    // Being found again by name is the point of the part file, and it is also
    // why two jobs can land on the same one -- the same link started twice, or
    // two links whose files share a name. They take turns rather than writing
    // into one file together; see `paths::PathLock`.
    let _lock = cancel
        .guard(paths::lock_path_reporting(part.clone(), || {
            emitters.progress_now(JobProgress::new(id, JobKind::Download, Stage::Queued));
        }))
        .await?;

    let transfer = {
        // Scoped, because the closure holds `emitters` for as long as it lives
        // and the completion event below needs it back.
        let mut report = |downloaded: u64, total: Option<u64>, speed: Option<f64>| {
            // The native transfer and its checkpoints never wait for a hidden
            // webview. The next sample refreshes the UI when it returns.
            if !crate::tray::hidden() {
                emit(emitters, id, downloaded, total, speed);
            }
        };

        transfer(cancel, url, headers, &part, info, &mut report).await
    };

    let downloaded = match transfer {
        Ok(downloaded) => downloaded,
        Err(error) => {
            // What did arrive stays exactly where a retry looks for it -- that
            // is the whole point of writing to a `.part`. Only a stub too small
            // to be worth continuing is swept up, because leaving one behind is
            // litter in the user's folder rather than progress.
            prune_if_tiny(&part).await;
            return Err(error);
        }
    };

    emitters.progress_now(JobProgress {
        percent: Some(100.0),
        bytes: Some(downloaded),
        total_bytes: info.size_bytes.or(Some(downloaded)),
        ..JobProgress::new(id, JobKind::Download, Stage::Finalizing)
    });

    // Claimed rather than merely checked, so a second download of a file with
    // the same name finishing in the same instant cannot be handed the same
    // path -- `rename` would replace the first one's file without a word.
    let output = paths::claim_output(dir, &stem, ext.as_deref().unwrap_or("bin"));
    tokio::fs::rename(&part, output.path())
        .await
        .map_err(|error| AppError::io(&part, error))?;
    let _ = tokio::fs::remove_file(state_path(&part)).await;

    Ok(output.path().to_path_buf())
}

/// Fetches one already-resolved media URL to an exact path.
///
/// The entry point the muxed download path uses. It differs from `run` in the
/// three ways that path needs: the caller names the file (it is one of two
/// streams about to be merged, not the user's output), the URL carries the
/// headers it was signed for, and progress is reported through the caller's own
/// closure so two streams can add up to one bar.
///
/// The `.part` and its sidecar work exactly as they do for a pasted link, so a
/// cancelled or failed muxed download resumes from whatever it already fetched.
pub async fn fetch_to(
    cancel: &CancelSignal,
    url: &str,
    headers: &HeaderMap,
    part: &Path,
    size_bytes: u64,
    tag: Option<&str>,
    report: &mut (dyn FnMut(u64, Option<u64>, Option<f64>) + Send),
) -> AppResult<u64> {
    let info = FileInfo {
        filename: String::new(),
        size_bytes: Some(size_bytes),
        // Assumed, and verified by the first range request: googlevideo and
        // every other CDN yt-dlp resolves to serve ranges. A host that turns out
        // not to answers with something other than 206, `copy_range` reports it,
        // and the caller falls back to yt-dlp.
        resumable: true,
        content_type: None,
        tag: tag.map(str::to_string),
        head: None,
    };

    let outcome = if size_bytes >= SPLIT_THRESHOLD {
        segmented_inner(cancel, url, Some(headers), part, size_bytes, &info, report, false).await
    } else {
        single(cancel, url, Some(headers), part, &info, report).await
    };
    if outcome.is_err() {
        prune_if_tiny(part).await;
    }
    outcome
}

// ----------------------------------------------------------------- transfer

/// Splitting is worth it, or it is not. The one place that decides.
async fn transfer(
    cancel: &CancelSignal,
    url: &str,
    headers: Option<&HeaderMap>,
    part: &Path,
    info: &FileInfo,
    report: &mut (dyn FnMut(u64, Option<u64>, Option<f64>) + Send),
) -> AppResult<u64> {
    match (info.size_bytes, info.resumable) {
        // Both known and worth splitting: the fast path.
        (Some(total), true) if total >= SPLIT_THRESHOLD => {
            segmented(cancel, url, headers, part, total, info, report).await
        }
        _ => single(cancel, url, headers, part, info, report).await,
    }
}

/// How many connections one file gets, given how big it is and how many other
/// files are being split at the same moment.
///
/// More connections is the oldest trick for filling a fast line, and it stops
/// working the moment it becomes rude: a host that sees thirty-two sockets from
/// one address answers 429 or starts resetting them. So the number is a share
/// of `SOCKET_BUDGET` -- all of it for a lone download, a fraction when several
/// run -- and the widest setting is kept for files big enough to use it.
fn connections_for(total: u64, active: usize) -> usize {
    let ceiling = if total >= WIDE_THRESHOLD { CONNECTIONS } else { 8 };
    (SOCKET_BUDGET / active.max(1)).clamp(MIN_CONNECTIONS, ceiling)
}

/// Counts the files currently being split, for `connections_for`. Held for the
/// length of a `segmented` call and released however it ends.
fn splitting() -> &'static AtomicUsize {
    static ACTIVE: AtomicUsize = AtomicUsize::new(0);
    &ACTIVE
}

struct SplitGuard;

impl SplitGuard {
    /// Registers one more file and returns how many are now being split,
    /// itself included.
    fn enter() -> (Self, usize) {
        let now = splitting().fetch_add(1, Ordering::AcqRel) + 1;
        (Self, now)
    }
}

impl Drop for SplitGuard {
    fn drop(&mut self) {
        splitting().fetch_sub(1, Ordering::AcqRel);
    }
}

/// What is known to be on disk already, so a retry does not refetch it.
///
/// Stored beside the part file rather than inferred from its length, because
/// eight workers write to eight *different* offsets: the file is full-length
/// from the first byte written and its size says nothing about how much of it
/// is real.
#[derive(Debug, Default, Serialize, Deserialize)]
struct PartState {
    total: u64,
    chunk: u64,
    /// Indices written in full.
    done: Vec<u32>,
    /// Bytes already flushed from the start of an unfinished chunk, so a
    /// dropped or stalled connection continues from where it stopped rather
    /// than throwing away up to 4 MiB per worker and walking backwards.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    partial: BTreeMap<u32, u64>,
    /// The server's version marker at the time. A mismatch means the file
    /// changed under us and every byte on disk is suspect.
    tag: Option<String>,
}

fn state_path(part: &Path) -> PathBuf {
    let mut name = part.as_os_str().to_os_string();
    name.push(".state");
    PathBuf::from(name)
}

async fn load_state(part: &Path, total: u64, tag: Option<&str>) -> PartState {
    let fresh = PartState {
        total,
        chunk: CHUNK_SIZE,
        done: Vec::new(),
        partial: BTreeMap::new(),
        tag: tag.map(str::to_string),
    };

    // No part file means nothing to resume, whatever the sidecar claims.
    if !part.is_file() {
        return fresh;
    }

    let Ok(raw) = tokio::fs::read(state_path(part)).await else {
        return fresh;
    };
    let Ok(state) = serde_json::from_slice::<PartState>(&raw) else {
        return fresh;
    };

    // Any of these means the leftovers describe a different file, or were
    // written by a build that chunked differently. Starting over is the only
    // safe answer: appending to the wrong bytes produces a file that is the
    // right size and does not open.
    if state.total != total || state.chunk != CHUNK_SIZE || state.tag.as_deref() != tag {
        return fresh;
    }
    state
}

async fn save_state(part: &Path, state: &PartState) {
    if let Ok(raw) = serde_json::to_vec(state) {
        let _ = tokio::fs::write(state_path(part), raw).await;
    }
}

fn sync_partial_state(
    state: &mut PartState,
    pending: &[u32],
    flushed: &[AtomicU64],
    chunks: u32,
    total: u64,
) {
    state.done.sort_unstable();
    state.done.dedup();
    state.partial.clear();
    for (&index, counter) in pending.iter().zip(flushed.iter()) {
        if state.done.binary_search(&index).is_ok() {
            continue;
        }
        let full = chunk_len(index, chunks, total);
        let written = counter.load(Ordering::Acquire).min(full);
        if written >= full {
            state.done.push(index);
            state.done.sort_unstable();
        } else if written > 0 {
            state.partial.insert(index, written);
        }
    }
}

fn retry_backoff(attempt: u32) -> Duration {
    match attempt {
        0 | 1 => Duration::from_millis(250),
        2 => Duration::from_millis(750),
        3 => Duration::from_millis(1500),
        4 => Duration::from_millis(3000),
        _ => Duration::from_millis(5000),
    }
}

/// Many connections, each fetching whole chunks into its own offsets.
///
/// `report` rather than the emitter itself: this is the part worth testing
/// end to end -- eight sockets writing into one file and a resume picking up
/// exactly the chunks that are missing -- and a Tauri `AppHandle` cannot be
/// built in a unit test. A closure costs nothing and makes the whole transfer
/// exercisable against a real socket.
async fn segmented(
    cancel: &CancelSignal,
    url: &str,
    headers: Option<&HeaderMap>,
    part: &Path,
    total: u64,
    info: &FileInfo,
    report: &mut (dyn FnMut(u64, Option<u64>, Option<f64>) + Send),
) -> AppResult<u64> {
    segmented_inner(cancel, url, headers, part, total, info, report, true).await
}

#[allow(clippy::too_many_arguments)]
async fn segmented_inner(
    cancel: &CancelSignal,
    url: &str,
    headers: Option<&HeaderMap>,
    part: &Path,
    total: u64,
    info: &FileInfo,
    report: &mut (dyn FnMut(u64, Option<u64>, Option<f64>) + Send),
    direct: bool,
) -> AppResult<u64> {
    let mut state = load_state(part, total, info.tag.as_deref()).await;
    let chunks = total.div_ceil(CHUNK_SIZE) as u32;

    // Preallocated at full length so every worker can seek straight to its own
    // range. On every filesystem this app runs on that is a metadata update,
    // not a write of `total` zeroes.
    let file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(part)
        .await
        .map_err(|error| AppError::io(part, error))?;
    file.set_len(total)
        .await
        .map_err(|error| AppError::io(part, error))?;
    drop(file);

    state.done.retain(|index| *index < chunks);
    state.done.sort_unstable();
    state.done.dedup();
    state.partial.retain(|&index, &mut written| {
        index < chunks
            && state.done.binary_search(&index).is_err()
            && written > 0
            && written < chunk_len(index, chunks, total)
    });

    let pending: Arc<Vec<u32>> = Arc::new(
        (0..chunks)
            .filter(|index| state.done.binary_search(index).is_err())
            .collect(),
    );

    let flushed: Arc<Vec<AtomicU64>> = Arc::new(
        pending
            .iter()
            .map(|index| AtomicU64::new(state.partial.get(index).copied().unwrap_or(0)))
            .collect(),
    );

    let checkpoint = |state: &mut PartState| {
        if !direct {
            sync_partial_state(state, &pending, &flushed, chunks, total);
            return;
        }
        // Pending is the sorted complement of the blocks present on entry.
        // Rebuild in order without a binary search or a sort per completion.
        state.done.clear();
        state.partial.clear();
        let mut next = 0;
        for (&index, counter) in pending.iter().zip(flushed.iter()) {
            state.done.extend(next..index);
            next = index + 1;
            let written = counter.load(Ordering::Acquire);
            if written == chunk_len(index, chunks, total) {
                state.done.push(index);
            } else if written > 0 {
                state.partial.insert(index, written);
            }
        }
        state.done.extend(next..chunks);
    };

    let mut downloaded =
        bytes_of(&state.done, chunks, total) + state.partial.values().copied().sum::<u64>();
    report(downloaded, Some(total), None);

    if pending.is_empty() {
        return Ok(total);
    }

    // Bytes newly written by this attempt, bumped by every worker as data lands
    // on disk and never wound back on network drops (since flushed bytes stay
    // on disk and retries resume past them).
    let received = Arc::new(AtomicU64::new(0));
    let (tx, mut rx) = mpsc::channel::<u32>(256);
    let mut workers = JoinSet::new();

    let (_split, active) = SplitGuard::enter();
    if direct {
        let url = url.to_owned();
        let headers = headers.cloned();
        let part = part.to_owned();
        let queue = Arc::clone(&pending);
        let progress = Arc::clone(&flushed);
        let counter = Arc::clone(&received);
        let signal = cancel.clone();
        let sender = tx.clone();
        workers.spawn(async move {
            // Only channel closure matters here. No per-block messages or
            // progress callbacks can hold up scheduling the next request.
            let _alive = sender;
            ranges::run(url, headers, part, total, queue, progress, counter, signal).await
        });
    } else {
        let next = Arc::new(AtomicUsize::new(0));
        for _ in 0..connections_for(total, active).min(pending.len()) {
            let queue = Arc::clone(&pending);
            let progress = Arc::clone(&flushed);
            let cursor = Arc::clone(&next);
            let sender = tx.clone();
            let counter = Arc::clone(&received);
            let worker_cancel = cancel.clone();
            let url = url.to_string();
            let headers = headers.cloned();
            let part = part.to_path_buf();

            workers.spawn(async move {
                loop {
                    let slot = cursor.fetch_add(1, Ordering::Relaxed);
                    let Some(&index) = queue.get(slot) else {
                        return Ok(());
                    };
                    let start = u64::from(index) * CHUNK_SIZE;
                    let end = (start + CHUNK_SIZE).min(total) - 1;
                    fetch_chunk(
                        &worker_cancel,
                        &url,
                        headers.as_ref(),
                        &part,
                        start,
                        end,
                        &progress[slot],
                        &counter,
                    )
                    .await?;
                    // A full chunk is on disk. Losing this message would only cost
                    // a refetch after a crash, so the send is not worth failing on.
                    let _ = sender.send(index).await;
                }
            });
        }
    }
    // The loop below ends when every sender is gone, so this one must not be
    // held: with it alive, `recv` waits forever on a finished download.
    drop(tx);

    // Seeded with what the previous attempt already put on disk, so the first
    // sample measures this attempt rather than the resume.
    let baseline = downloaded;
    let mut meter = Meter::new(baseline);
    let mut last_saved = Instant::now();
    let mut last_checkpoint = baseline;
    let mut clock = tokio::time::interval(SAMPLE_EVERY);
    clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            biased;
            () = cancel.cancelled() => {
                // Workers watch the same signal and flush their buffers before
                // exiting; give them a brief moment so those bytes are on disk
                // and recorded before shutting down any stragglers.
                let _ = tokio::time::timeout(Duration::from_millis(500), async {
                    while workers.join_next().await.is_some() {}
                })
                .await;
                workers.shutdown().await;
                checkpoint(&mut state);
                save_state(part, &state).await;
                return Err(AppError::Cancelled);
            }
            // The measurement, on its own clock. Reported even when nothing
            // arrived in between -- that is exactly when the speed has to fall.
            _ = clock.tick() => {
                // Capped at the total as a last line of defence: whatever the
                // arithmetic, "120 MB of 100 MB" is never true.
                downloaded = (baseline + received.load(Ordering::Relaxed)).min(total);
                if last_saved.elapsed() >= STATE_INTERVAL && (!direct || downloaded != last_checkpoint) {
                    last_checkpoint = downloaded;
                    checkpoint(&mut state);
                    save_state(part, &state).await;
                    last_saved = Instant::now();
                }
                // The last report is the finished one, made once below; a tick
                // that lands as the final bytes do would be a second.
                if downloaded < total {
                    report(downloaded, Some(total), meter.sample(downloaded));
                }
            }
            index = rx.recv() => match index {
                None => break,
                Some(index) => {
                    state.done.push(index);
                    state.partial.remove(&index);
                    if last_saved.elapsed() >= STATE_INTERVAL {
                        checkpoint(&mut state);
                        save_state(part, &state).await;
                        last_saved = Instant::now();
                    }
                }
            },
        }
    }

    // Every worker has finished or failed. The first error is the one reported;
    // the rest are the same outage seen from seven other sockets.
    let mut failure = None;
    while let Some(joined) = workers.join_next().await {
        match joined {
            Ok(Ok(())) => {}
            Ok(Err(error)) => failure = failure.or(Some(error)),
            Err(error) => failure = failure.or(Some(AppError::spawn("download", error))),
        }
    }

    checkpoint(&mut state);
    save_state(part, &state).await;

    if let Some(error) = failure {
        return Err(error);
    }
    if direct && state.done.len() != chunks as usize {
        return Err(AppError::network("incomplete range download"));
    }

    // Said once, from the counter itself, so the last report is the true end of
    // the file whichever way the clock and the workers happened to interleave.
    downloaded = (baseline + received.load(Ordering::Relaxed)).min(total);
    report(downloaded, Some(total), meter.sample(downloaded));

    Ok(total)
}

/// Fetches one chunk `[chunk_start, chunk_end]` into its place in the file,
/// resuming from `chunk_start + chunk_flushed` whenever a socket drops or
/// stalls partway through so arrived bytes are never thrown away or subtracted.
#[allow(clippy::too_many_arguments)]
async fn fetch_chunk(
    cancel: &CancelSignal,
    url: &str,
    headers: Option<&HeaderMap>,
    part: &Path,
    chunk_start: u64,
    chunk_end: u64,
    chunk_flushed: &AtomicU64,
    received: &AtomicU64,
) -> AppResult<()> {
    let chunk_total = chunk_end - chunk_start + 1;
    let mut attempt = 0u32;
    let mut resumes = 0u32;

    loop {
        if cancel.is_cancelled() {
            return Err(AppError::Cancelled);
        }
        let already = chunk_flushed.load(Ordering::Acquire).min(chunk_total);
        if already >= chunk_total {
            return Ok(());
        }
        let start = chunk_start + already;
        let outcome = copy_range(
            cancel,
            url,
            headers,
            part,
            chunk_start,
            start,
            chunk_end,
            chunk_flushed,
            received,
        )
        .await;

        match outcome {
            Ok(()) => return Ok(()),
            Err(AppError::Cancelled) => return Err(AppError::Cancelled),
            Err(_) => {
                let now_flushed = chunk_flushed.load(Ordering::Acquire).min(chunk_total);
                if now_flushed > already && resumes < MAX_CHUNK_RESUMES {
                    resumes += 1;
                    attempt = 0;
                }
                attempt += 1;
                if attempt >= CHUNK_ATTEMPTS {
                    return outcome;
                }
                if cancel
                    .guard(tokio::time::sleep(retry_backoff(attempt)))
                    .await
                    .is_err()
                {
                    return Err(AppError::Cancelled);
                }
            }
        }
    }
}

/// Copies `bytes={start}-{end}` into `part`, flushing on every exit path so
/// what arrived on the wire stays on disk and `chunk_flushed` reflects the
/// exact resume point inside `[chunk_start, end]`.
#[allow(clippy::too_many_arguments)]
async fn copy_range(
    cancel: &CancelSignal,
    url: &str,
    headers: Option<&HeaderMap>,
    part: &Path,
    chunk_start: u64,
    start: u64,
    end: u64,
    chunk_flushed: &AtomicU64,
    received: &AtomicU64,
) -> AppResult<()> {
    let request = get(url, headers).header(RANGE, format!("bytes={start}-{end}"));
    let mut response = cancel
        .guard(request.send())
        .await?
        .map_err(AppError::network)?;

    // Anything but 206 means the server is no longer serving ranges -- it would
    // be sending the whole file into a 4 MiB hole in the middle of ours.
    if response.status() != StatusCode::PARTIAL_CONTENT {
        return Err(AppError::network(format!(
            "server stopped serving ranges (HTTP {})",
            response.status().as_u16()
        )));
    }
    if let Some(actual_start) = range_start_from_content_range(response.headers()) {
        if actual_start != start {
            return Err(AppError::network("server answered with a different byte range"));
        }
    }

    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .open(part)
        .await
        .map_err(|error| AppError::io(part, error))?;
    file.seek(std::io::SeekFrom::Start(start))
        .await
        .map_err(|error| AppError::io(part, error))?;

    let mut file = tokio::io::BufWriter::with_capacity(FLUSH_STEP, file);

    let mut written = 0u64;
    let mut unflushed = 0usize;
    let limit = end - start + 1;

    let result: AppResult<()> = async {
        loop {
            let next = tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(AppError::Cancelled),
                chunk = tokio::time::timeout(STALL_TIMEOUT, response.chunk()) => {
                    chunk
                        .map_err(|_| AppError::network("the connection stalled"))?
                        .map_err(AppError::network)?
                }
            };
            let Some(bytes) = next else { break };

            // A server that ignores the end of the range would otherwise overwrite
            // the chunk after this one.
            let take = bytes.len().min((limit - written) as usize);
            if take == 0 {
                break;
            }

            if cancel.guard(ratelimit::take(take)).await.is_err() {
                return Err(AppError::Cancelled);
            }

            file.write_all(&bytes[..take])
                .await
                .map_err(|error| AppError::io(part, error))?;

            written += take as u64;
            unflushed += take;
            received.fetch_add(take as u64, Ordering::Relaxed);

            if unflushed >= FLUSH_STEP {
                file.flush()
                    .await
                    .map_err(|error| AppError::io(part, error))?;
                unflushed = 0;
                chunk_flushed.store((start - chunk_start) + written, Ordering::Release);
            }

            if written == limit {
                break;
            }
        }
        Ok(())
    }
    .await;

    if unflushed > 0 {
        match file.flush().await {
            Ok(()) => {
                chunk_flushed.store((start - chunk_start) + written, Ordering::Release);
            }
            Err(io_error) => {
                received.fetch_sub(unflushed as u64, Ordering::Relaxed);
                return Err(AppError::io(part, io_error));
            }
        }
    } else {
        chunk_flushed.store((start - chunk_start) + written, Ordering::Release);
    }

    result?;

    if written < limit {
        return Err(AppError::network("connection closed before the range ended"));
    }

    Ok(())
}

/// One connection, appending. For servers that will not serve ranges, and for
/// files small enough that splitting them costs more than it saves.
async fn single(
    cancel: &CancelSignal,
    url: &str,
    headers: Option<&HeaderMap>,
    part: &Path,
    info: &FileInfo,
    report: &mut (dyn FnMut(u64, Option<u64>, Option<f64>) + Send),
) -> AppResult<u64> {
    let can_resume = info.resumable && (info.tag.is_some() || info.size_bytes.is_some());
    let mut attempt = 0u32;
    let mut resumes = 0u32;

    loop {
        let before = resumable_bytes(part, info).await;
        match single_once(cancel, url, headers, part, info, report).await {
            Ok(downloaded) => return Ok(downloaded),
            Err(AppError::Cancelled) => return Err(AppError::Cancelled),
            Err(error) if !can_resume => return Err(error),
            Err(error) => {
                let after = resumable_bytes(part, info).await;
                if after > before && resumes < MAX_CHUNK_RESUMES {
                    resumes += 1;
                    attempt = 0;
                }
                attempt += 1;
                if attempt >= CHUNK_ATTEMPTS {
                    return Err(error);
                }
                if cancel
                    .guard(tokio::time::sleep(retry_backoff(attempt)))
                    .await
                    .is_err()
                {
                    return Err(AppError::Cancelled);
                }
            }
        }
    }
}

async fn single_once(
    cancel: &CancelSignal,
    url: &str,
    headers: Option<&HeaderMap>,
    part: &Path,
    info: &FileInfo,
    report: &mut (dyn FnMut(u64, Option<u64>, Option<f64>) + Send),
) -> AppResult<u64> {
    let resume_from = resumable_bytes(part, info).await;

    // Written before a byte arrives, so the next attempt can tell these bytes
    // from those of a different file that happens to share the name.
    save_state(
        part,
        &PartState {
            total: info.size_bytes.unwrap_or(0),
            chunk: 0,
            done: Vec::new(),
            partial: BTreeMap::new(),
            tag: info.tag.clone(),
        },
    )
    .await;

    let mut request = get(url, headers);
    if resume_from > 0 {
        request = request.header(RANGE, format!("bytes={resume_from}-"));
        // The server's own check that the file is still the one those bytes
        // came from: a changed file answers with all of itself, 200 rather
        // than 206, and the transfer starts over below instead of appending.
        if let Some(tag) = info.tag.as_deref() {
            request = request.header(IF_RANGE, tag);
        }
    }
    // Cancellable from the first byte. A host that accepts the connection and
    // then sits on the headers would otherwise hold a cancelled job until the
    // read timeout, a full minute of a card saying "cancelling".
    let mut response = cancel
        .guard(request.send())
        .await?
        .map_err(AppError::network)?;

    if !response.status().is_success() {
        return Err(AppError::network(format!(
            "server answered HTTP {}",
            response.status().as_u16()
        )));
    }

    // The server may have declined the range and started from zero, in which
    // case so must we -- otherwise the first byte of the file lands halfway in.
    let appending = resume_from > 0 && response.status() == StatusCode::PARTIAL_CONTENT;
    let mut downloaded = if appending { resume_from } else { 0 };
    let total = info.size_bytes;

    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(!appending)
        .open(part)
        .await
        .map_err(|error| AppError::io(part, error))?;
    if appending {
        file.seek(std::io::SeekFrom::Start(resume_from))
            .await
            .map_err(|error| AppError::io(part, error))?;
    }
    // See `WRITE_BUFFER`. Wrapped after the seek, so the buffer starts empty at
    // the offset the writes belong at.
    let mut file = tokio::io::BufWriter::with_capacity(WRITE_BUFFER, file);

    let mut meter = Meter::new(downloaded);
    report(downloaded, total, None);
    let mut clock = tokio::time::interval(SAMPLE_EVERY);
    clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    let mut idle_since = Instant::now();
    let mut unflushed = 0usize;

    loop {
        let next = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                let _ = file.flush().await;
                return Err(AppError::Cancelled);
            }
            // Reported on a clock as well as on arrival, so a connection that
            // goes quiet shows its speed falling rather than freezing on the
            // last good figure.
            _ = clock.tick() => {
                if idle_since.elapsed() >= STALL_TIMEOUT * 2 {
                    let _ = file.flush().await;
                    return Err(AppError::network("the connection stalled"));
                }
                let shown_total = total.map(|total| total.max(downloaded));
                report(downloaded, shown_total, meter.sample(downloaded));
                continue;
            }
            chunk = response.chunk() => match chunk {
                Ok(next) => next,
                Err(error) => {
                    let _ = file.flush().await;
                    return Err(AppError::network(error));
                }
            },
        };

        let Some(bytes) = next else { break };
        idle_since = Instant::now();

        file.write_all(&bytes)
            .await
            .map_err(|error| AppError::io(part, error))?;
        downloaded += bytes.len() as u64;
        unflushed += bytes.len();
        let flush_step = if headers.is_none() { WRITE_BUFFER } else { FLUSH_STEP };
        if unflushed >= flush_step {
            file.flush()
                .await
                .map_err(|error| AppError::io(part, error))?;
            unflushed = 0;
        }

        // The speed limit, given up the moment cancel is pressed.
        if (headers.is_some() || ratelimit::limit().is_some())
            && cancel.guard(ratelimit::take(bytes.len())).await.is_err()
        {
            let _ = file.flush().await;
            return Err(AppError::Cancelled);
        }
    }

    file.flush()
        .await
        .map_err(|error| AppError::io(part, error))?;

    // The end of the stream, said from the counter: the loop above reports on
    // its clock, so the last bytes may not have been.
    report(downloaded, total.map(|total| total.max(downloaded)), meter.sample(downloaded));

    if let Some(total) = total {
        if downloaded < total {
            return Err(AppError::network("connection closed before the file ended"));
        }
    }
    Ok(downloaded)
}

/// How much of `part` a single-connection transfer may continue from.
///
/// Only when the server will serve a range *and* the bytes on disk are known to
/// be this file's. The name alone used to be enough: `siteA/download.zip` cut
/// off at 3 MB left a `.part` that `siteB/download.zip` then appended its own
/// bytes to, and a corrupt zip was reported as finished. The sidecar
/// `single` writes records the size and version the bytes belong to, and both
/// have to match -- a file with neither has nothing to match on, and starts
/// over.
async fn resumable_bytes(part: &Path, info: &FileInfo) -> u64 {
    if !info.resumable || (info.tag.is_none() && info.size_bytes.is_none()) {
        return 0;
    }
    let Ok(meta) = tokio::fs::metadata(part).await else {
        return 0;
    };
    let Ok(raw) = tokio::fs::read(state_path(part)).await else {
        return 0;
    };
    let Ok(state) = serde_json::from_slice::<PartState>(&raw) else {
        return 0;
    };
    // `chunk: 0` is this transfer's own record; a segmented one's describes a
    // file with holes in it, which cannot be appended to.
    let same_file = state.chunk == 0
        && state.total == info.size_bytes.unwrap_or(0)
        && state.tag == info.tag;
    match (same_file, info.size_bytes) {
        (false, _) => 0,
        // A part file at or past the full length is finished or wrong; either
        // way there is nothing useful to continue from.
        (true, Some(total)) if meta.len() >= total => 0,
        (true, _) => meta.len(),
    }
}

// -------------------------------------------------------------- progress

fn emit(
    emitters: &mut Emitters,
    id: &str,
    downloaded: u64,
    total: Option<u64>,
    speed: Option<f64>,
) {
    let percent = total
        .filter(|total| *total > 0)
        .map(|total| (downloaded as f64 / total as f64 * 100.0).clamp(0.0, 100.0));

    emitters.progress(JobProgress {
        percent,
        // Bytes per second, unformatted: `formatSpeed` in lib/format.ts writes
        // it, so this engine and yt-dlp cannot disagree about units on two rows
        // of the same list.
        speed,
        eta_secs: match (total, speed) {
            (Some(total), Some(rate)) if rate > 1.0 && total > downloaded => {
                Some(((total - downloaded) as f64 / rate) as u64)
            }
            _ => None,
        },
        bytes: Some(downloaded),
        total_bytes: total,
        ..JobProgress::new(id, JobKind::Download, Stage::Downloading)
    });
}

/// Turns a running byte count into a rate worth showing.
///
/// The rate is bytes gained over the last few seconds divided by those seconds
/// -- a sliding window, not a smoothed instant. The two things it replaces each
/// failed in its own way: the raw gap between two 250 ms samples swings by a
/// factor of three on a healthy line, and an exponential average updated only
/// when data happened to arrive weighted a one-second silence the same as a
/// tenth of a second, so the figure lurched whenever the line hiccupped.
///
/// A window is also honest about a stall. When nothing arrives the oldest
/// samples age out and the rate falls to zero over a few ticks, instead of
/// freezing on the last good number and then jumping. The ETA is computed from
/// this, so the same property is what keeps "4 minutes left" from becoming
/// "40 seconds left" and back twice a second.
pub(crate) struct Meter {
    /// `(when, bytes so far)`, oldest first. Never empty.
    window: VecDeque<(Instant, u64)>,
    rate: Option<f64>,
}

impl Meter {
    /// How far back the rate looks. Long enough to ride out a burst, short
    /// enough that a change of pace shows up within a couple of seconds.
    const WINDOW: Duration = Duration::from_secs(3);
    /// Less than this and the division is mostly noise.
    const MIN_SPAN: Duration = Duration::from_millis(400);

    /// `start` is what the transfer has *already* got -- the resume offset, or
    /// zero for a fresh download.
    ///
    /// It used to be hard-coded to zero, which was right exactly once. A resumed
    /// download begins with `downloaded` already at, say, 50 MiB, so the first
    /// sample divided all 50 MiB by the first window and reported 125 MB/s --
    /// with an ETA to match. The number the user watches was wrong for the
    /// first few seconds of every retry, which is precisely when they are
    /// looking at it.
    pub(crate) fn new(start: u64) -> Self {
        Self {
            window: VecDeque::from([(Instant::now(), start)]),
            rate: None,
        }
    }

    /// Bytes per second, or `None` until there is enough of a window to divide
    /// by.
    pub(crate) fn sample(&mut self, downloaded: u64) -> Option<f64> {
        let now = Instant::now();

        // A count that went backwards -- a retried chunk giving back what it
        // had counted -- lowers the whole window with it, so the gap is not
        // read as negative speed and the bytes about to be fetched again are
        // not read as a burst.
        if let Some(&(_, oldest)) = self.window.front() {
            if downloaded < oldest {
                for entry in &mut self.window {
                    entry.1 = entry.1.min(downloaded);
                }
            }
        }
        self.window.push_back((now, downloaded));

        // Keep one sample at or beyond the edge of the window, so the span
        // always reaches back as far as the window does.
        while self.window.len() > 2 && now.duration_since(self.window[1].0) >= Self::WINDOW {
            self.window.pop_front();
        }

        let &(then, bytes) = self.window.front()?;
        let span = now.duration_since(then);
        if span < Self::MIN_SPAN {
            return self.rate;
        }
        self.rate = Some(downloaded.saturating_sub(bytes) as f64 / span.as_secs_f64());
        self.rate
    }
}

fn chunk_len(index: u32, chunks: u32, total: u64) -> u64 {
    if index + 1 == chunks {
        total - u64::from(index) * CHUNK_SIZE
    } else {
        CHUNK_SIZE
    }
}

/// How much of the file the finished chunks account for. The last chunk is
/// short whenever the total is not a multiple of the chunk size, and counting
/// it as full made a resumed download report more bytes than the file has.
fn bytes_of(done: &[u32], chunks: u32, total: u64) -> u64 {
    done.iter()
        .map(|index| chunk_len(*index, chunks, total))
        .sum()
}

// --------------------------------------------------------------- headers

fn header_string(headers: &HeaderMap, name: reqwest::header::HeaderName) -> Option<String> {
    headers
        .get(name)?
        .to_str()
        .ok()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn accepts_ranges(headers: &HeaderMap) -> bool {
    header_string(headers, ACCEPT_RANGES)
        .map(|value| !value.eq_ignore_ascii_case("none"))
        .unwrap_or(false)
}

/// The start byte from `Content-Range: bytes 2097152-4194303/12345`.
fn range_start_from_content_range(headers: &HeaderMap) -> Option<u64> {
    let value = header_string(headers, CONTENT_RANGE)?;
    let rest = value
        .strip_prefix("bytes ")
        .or_else(|| value.strip_prefix("BYTES "))
        .unwrap_or(&value);
    rest.split(['-', '/']).next()?.trim().parse().ok()
}

/// The total from `Content-Range: bytes 0-0/12345`. `*` in place of the length
/// is legal and means the server does not know, which is not a parse failure.
fn total_from_content_range(headers: &HeaderMap) -> Option<u64> {
    header_string(headers, CONTENT_RANGE)?
        .rsplit('/')
        .next()?
        .trim()
        .parse()
        .ok()
}

/// Reads at most `SNIFF_BYTES` of the body, then lets the connection go.
///
/// Time-boxed, because this is the one place the probe waits on a *body*
/// rather than on headers. A host that answers and then goes quiet would
/// otherwise hold the preview for the client's full 60-second read timeout,
/// and the sniff is an improvement on the answer, never the answer itself --
/// so giving up on it early costs an extension at worst.
async fn read_head(mut response: reqwest::Response) -> Vec<u8> {
    const BUDGET: Duration = Duration::from_secs(3);

    let read = async {
        let mut head = Vec::with_capacity(SNIFF_BYTES);
        // `chunk()` yields whatever has arrived, which for a range this small
        // is the whole of it in one go. The loop is for the server that splits
        // it, and the cap is for the one that ignored the range and is sending
        // the whole file.
        while head.len() < SNIFF_BYTES {
            match response.chunk().await {
                Ok(Some(bytes)) => head.extend_from_slice(&bytes),
                // A body that ends early, or a read error: whatever arrived is
                // still worth sniffing, and the headers are what mattered.
                _ => break,
            }
        }
        head
    };

    let mut head = tokio::time::timeout(BUDGET, read).await.unwrap_or_default();
    head.truncate(SNIFF_BYTES);
    head
}

/// Which of the three answers a response is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    File,
    Page,
    Unclear,
}

/// Whether this is a page to be extracted or a file to be fetched -- the
/// bytes first, then the name, then what the server called it.
///
/// The bytes come first because they are the one thing a server cannot
/// mislabel. A page is a page whatever the server calls it: sites that hand
/// out `application/octet-stream` for their own HTML are not rare. And a binary
/// is a file whatever the server calls it: an installer served as `text/html`
/// used to be declared a page and handed to yt-dlp, which fetched it as a
/// "video" named `<uuid>.unknown_video`.
fn verdict(content_type: Option<&str>, filename: &str, head: &[u8]) -> Verdict {
    let (_, extension) = filetype::split_name(filename);
    if extension
        .as_deref()
        .is_some_and(|ext| MANIFEST_EXTENSIONS.contains(&ext))
    {
        return Verdict::Page;
    }

    if filetype::looks_like_html(head) {
        return Verdict::Page;
    }
    if filetype::sniff(head).is_some() || filetype::looks_binary(head) {
        return Verdict::File;
    }

    match content_type {
        Some(value)
            if value.starts_with("text/html")
                || value.starts_with("application/xhtml")
                || MANIFEST_TYPES.contains(&value) =>
        {
            Verdict::Page
        }
        Some(_) => Verdict::File,
        // No type at all, and a body that is neither markup nor data. A link
        // that names a file is one; `https://site.com/watch/abc` answering
        // with an empty body is not something to save under its own URL
        // without asking the extractor first.
        None if extension.is_some() => Verdict::File,
        None => Verdict::Unclear,
    }
}

/// The name to save under, and an extension that says what the file is.
///
/// What the server says (Content-Disposition) wins outright: it is the name
/// the server chose deliberately. Failing that, a name from a URL -- the one
/// the bytes came from, then `fallbacks`, the link as it was pasted before any
/// redirect -- and the first of those with a real extension, so a pasted
/// `.../7z2409-x64.exe` is not saved under the hash of the CDN path it
/// redirected to, nor as the `download.php` that served it.
///
/// The extension is then settled by `filetype::best_extension`: kept when it is
/// a real one, replaced when it is a placeholder or the name of the script that
/// served the file, and inferred from the content type or the bytes when there
/// is none.
fn file_name_for(
    headers: &HeaderMap,
    url: &Url,
    fallbacks: &[String],
    content_type: Option<&str>,
    head: &[u8],
) -> String {
    let raw = match disposition_name(headers) {
        Some(name) => name,
        None => {
            let names: Vec<String> = last_segment(url)
                .into_iter()
                .chain(fallbacks.iter().cloned())
                .filter(|name| !name.trim().is_empty())
                .collect();
            names
                .iter()
                .find(|name| {
                    filetype::split_name(name)
                        .1
                        .is_some_and(|ext| filetype::is_real_extension(&ext))
                })
                .or_else(|| names.first())
                .cloned()
                .unwrap_or_default()
        }
    };

    let (stem, ext) = filetype::split_name(&raw);
    match filetype::best_extension(ext.as_deref(), content_type, Some(head)) {
        Some(ext) => format!("{stem}.{ext}"),
        None => stem,
    }
}

/// The last path segment that is not empty, percent-decoded. A trailing slash
/// would otherwise name the file "".
fn last_segment(url: &Url) -> Option<String> {
    url.path_segments()?
        .rfind(|segment| !segment.is_empty())
        .map(percent_decode)
}

/// `filename*=UTF-8''name.zip` first, then `filename="name.zip"`. The starred
/// form is the one that can carry a non-ASCII name, so it wins when both are
/// present -- which is exactly when the plain one is a mangled transliteration.
fn disposition_name(headers: &HeaderMap) -> Option<String> {
    let value = header_string(headers, CONTENT_DISPOSITION)?;

    if let Some(at) = value.to_ascii_lowercase().find("filename*=") {
        let raw = value[at + "filename*=".len()..]
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches('"');
        // charset'language'value -- only the value is wanted, and it is
        // percent-encoded.
        let encoded = raw.rsplit('\'').next().unwrap_or(raw);
        let decoded = percent_decode(encoded);
        if !decoded.trim().is_empty() {
            return Some(decoded);
        }
    }

    let at = value.to_ascii_lowercase().find("filename=")?;
    let raw = value[at + "filename=".len()..]
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .trim_matches('"')
        .to_string();
    (!raw.trim().is_empty()).then_some(raw)
}

/// `%D8%A2` back to the bytes it stands for.
///
/// Hand-rolled rather than a dependency: this is the only place the app needs
/// it, and a malformed sequence has to be passed through rather than rejected,
/// which is not what a strict decoder does.
pub(crate) fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;

    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                out.push(high << 4 | low);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Drops a part file that is too small to be worth resuming from.
///
/// A few kilobytes is not progress, and a folder of stubs from links that
/// turned out to be dead is worse than no trace at all. Anything larger is
/// left exactly where a retry goes looking for it.
async fn prune_if_tiny(part: &Path) {
    let tiny = tokio::fs::metadata(part)
        .await
        .map(|meta| meta.len() < KEEP_PARTIAL_ABOVE)
        .unwrap_or(false);
    if tiny {
        let _ = tokio::fs::remove_file(part).await;
        let _ = tokio::fs::remove_file(state_path(part)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // ------------------------------------------------------ a real server
    //
    // Sixty lines of TCP rather than a mock, because what is worth proving
    // here cannot be proved against a fake: that eight sockets writing into
    // eight offsets of one file produce the bytes the server has, and that a
    // resume asks for exactly the chunks that are missing. Both of those are
    // about real range requests arriving in an unpredictable order.

    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::atomic::AtomicU32;

    /// Deterministic bytes, so a mismatch says *where* the file went wrong.
    fn body(len: usize) -> Vec<u8> {
        (0..len).map(|index| (index % 251) as u8).collect()
    }

    struct Server {
        url: String,
        /// Range requests served, for asserting that a resume refetches only
        /// what it has to.
        ranges: Arc<AtomicU32>,
    }

    /// Serves `body` at `/file.bin`, with or without range support.
    fn serve(body: Vec<u8>, ranges_supported: bool) -> Server {
        serve_with(body, ranges_supported, 0)
    }

    /// As `serve`, but the first `cut_short` range responses promise the whole
    /// range and hang up halfway through it -- a dropped connection, which is
    /// what a busy line does to some of the sockets of several downloads.
    fn serve_with(body: Vec<u8>, ranges_supported: bool, cut_short: u32) -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a loopback port");
        let addr = listener.local_addr().expect("a bound address");
        let ranges = Arc::new(AtomicU32::new(0));
        let counter = Arc::clone(&ranges);
        let body = Arc::new(body);

        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let Ok(peer) = stream.try_clone() else { continue };
                let mut reader = BufReader::new(peer);

                let mut requested: Option<(u64, u64)> = None;
                loop {
                    let mut line = String::new();
                    match reader.read_line(&mut line) {
                        Ok(0) => break,
                        Ok(_) => {}
                        Err(_) => break,
                    }
                    if line == "\r\n" || line == "\n" {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(spec) = lower.strip_prefix("range: bytes=") {
                        let spec = spec.trim();
                        let (start, end) = spec.split_once('-').unwrap_or((spec, ""));
                        let start: u64 = start.trim().parse().unwrap_or(0);
                        let end: u64 = end
                            .trim()
                            .parse()
                            .unwrap_or(body.len() as u64 - 1)
                            .min(body.len() as u64 - 1);
                        requested = Some((start, end));
                    }
                }

                let total = body.len() as u64;
                let response = match requested {
                    Some((start, end)) if ranges_supported && start < total => {
                        let served = counter.fetch_add(1, Ordering::Relaxed);
                        let slice = &body[start as usize..=end as usize];
                        // The header still promises every byte of the range.
                        let promised = slice.len();
                        let slice = if served < cut_short {
                            &slice[..slice.len() / 2]
                        } else {
                            slice
                        };
                        let mut head = format!(
                            "HTTP/1.1 206 Partial Content\r\n\
                             Content-Type: application/octet-stream\r\n\
                             Accept-Ranges: bytes\r\n\
                             ETag: \"v1\"\r\n\
                             Content-Range: bytes {start}-{end}/{total}\r\n\
                             Content-Length: {promised}\r\n\
                             Connection: close\r\n\r\n"
                        )
                        .into_bytes();
                        head.extend_from_slice(slice);
                        head
                    }
                    _ => {
                        let mut head = format!(
                            "HTTP/1.1 200 OK\r\n\
                             Content-Type: application/octet-stream\r\n\
                             {}\
                             ETag: \"v1\"\r\n\
                             Content-Length: {total}\r\n\
                             Connection: close\r\n\r\n",
                            if ranges_supported {
                                "Accept-Ranges: bytes\r\n"
                            } else {
                                "Accept-Ranges: none\r\n"
                            }
                        )
                        .into_bytes();
                        head.extend_from_slice(&body);
                        head
                    }
                };

                let _ = stream.write_all(&response);
                let _ = stream.flush();
            }
        });

        Server {
            url: format!("http://{addr}/file.bin"),
            ranges,
        }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mt-direct-{}-{name}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&dir).expect("a scratch directory");
        dir
    }

    fn info(total: u64, resumable: bool) -> FileInfo {
        FileInfo {
            filename: "file.bin".into(),
            size_bytes: Some(total),
            resumable,
            content_type: Some("application/octet-stream".into()),
            tag: Some("\"v1\"".into()),
            head: None,
        }
    }

    /// Eight connections, one file, and every byte where it belongs.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn segments_reassemble_into_the_original_file() {
        // Over the split threshold and not a multiple of the chunk size, so
        // the short last chunk is exercised too.
        let total = (CHUNK_SIZE * 3 + 1_234_567) as usize;
        let expected = body(total);
        let server = serve(expected.clone(), true);

        let dir = scratch("whole");
        let part = dir.join("file.bin.part");
        let mut seen = 0u64;

        let downloaded = segmented(
            &CancelSignal::default(),
            &server.url,
            None,
            &part,
            total as u64,
            &info(total as u64, true),
            &mut |done, _, _| seen = seen.max(done),
        )
        .await
        .expect("the transfer should finish");

        assert_eq!(downloaded, total as u64);
        assert_eq!(std::fs::read(&part).unwrap(), expected, "bytes differ");
        // Progress arrived, and never claimed more than the file holds.
        assert!(seen > 0 && seen <= total as u64, "reported {seen}");

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The bug: a range that failed partway had already reported its bytes,
    /// and its retry reported them again, so every retried chunk was counted
    /// twice. With several downloads sharing a line, retries are routine and
    /// the "downloaded" figure climbed past the size of the file.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_retried_range_is_not_counted_twice() {
        let total = (CHUNK_SIZE * 3 + 777_777) as usize;
        let expected = body(total);
        // The first four ranges are cut off halfway, so every first attempt
        // reports about 2 MiB and then fails.
        let server = serve_with(expected.clone(), true, 4);

        let dir = scratch("retry");
        let part = dir.join("file.bin.part");
        let mut peak = 0u64;
        let mut last = 0u64;
        // The count only reaches the total when the last byte lands. Without
        // the rewind it got there early -- capped, but still claiming a finished
        // file while ranges were in flight -- and sat there.
        let mut at_total = 0u32;

        let downloaded = segmented(
            &CancelSignal::default(),
            &server.url,
            None,
            &part,
            total as u64,
            &info(total as u64, true),
            &mut |done, reported_total, _| {
                assert_eq!(reported_total, Some(total as u64));
                assert!(done >= last, "progress walked backwards: {done} after {last}");
                peak = peak.max(done);
                last = done;
                at_total += u32::from(done == total as u64);
            },
        )
        .await
        .expect("every range succeeds on its second attempt");

        assert_eq!(downloaded, total as u64);
        assert_eq!(std::fs::read(&part).unwrap(), expected, "bytes differ");
        assert!(peak <= total as u64, "reported {peak} of {total}");
        assert_eq!(last, total as u64, "the last report is the whole file");
        assert_eq!(at_total, 1, "claimed the whole file before it had arrived");
        assert!(server.ranges.load(Ordering::Relaxed) > 4, "the cut ranges were retried");

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The point of the whole `.part` + sidecar arrangement: a second attempt
    /// fetches the missing chunks and no others.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_resume_refetches_only_what_is_missing() {
        let total = CHUNK_SIZE * 4;
        let expected = body(total as usize);
        let server = serve(expected.clone(), true);

        let dir = scratch("resume");
        let part = dir.join("file.bin.part");

        // Stand in for an attempt that got three of the four chunks down
        // before the connection died.
        std::fs::write(&part, vec![0u8; total as usize]).unwrap();
        let mut file = std::fs::OpenOptions::new().write(true).open(&part).unwrap();
        use std::io::{Seek, SeekFrom};
        for index in 0..3u64 {
            file.seek(SeekFrom::Start(index * CHUNK_SIZE)).unwrap();
            let start = (index * CHUNK_SIZE) as usize;
            file.write_all(&expected[start..start + CHUNK_SIZE as usize])
                .unwrap();
        }
        drop(file);
        save_state(
            &part,
            &PartState {
                total,
                chunk: CHUNK_SIZE,
                done: vec![0, 1, 2],
                partial: BTreeMap::new(),
                tag: Some("\"v1\"".into()),
            },
        )
        .await;

        let mut first_report = None;
        segmented(
            &CancelSignal::default(),
            &server.url,
            None,
            &part,
            total,
            &info(total, true),
            &mut |done, _, _| {
                first_report.get_or_insert(done);
            },
        )
        .await
        .expect("the resume should finish");

        assert_eq!(std::fs::read(&part).unwrap(), expected, "bytes differ");
        assert_eq!(
            server.ranges.load(Ordering::Relaxed),
            1,
            "only the missing chunk should have been requested"
        );
        // The bar starts where the previous attempt stopped rather than at zero.
        assert_eq!(first_report, Some(CHUNK_SIZE * 3));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A server that will not serve ranges still has to work, on one
    /// connection, from the beginning.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_server_without_ranges_downloads_whole() {
        let expected = body(300_000);
        let server = serve(expected.clone(), false);

        let dir = scratch("single");
        let part = dir.join("file.bin.part");

        let downloaded = single(
            &CancelSignal::default(),
            &server.url,
            None,
            &part,
            &info(expected.len() as u64, false),
            &mut |_, _, _| {},
        )
        .await
        .expect("the transfer should finish");

        assert_eq!(downloaded, expected.len() as u64);
        assert_eq!(std::fs::read(&part).unwrap(), expected);

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Leftovers from an attempt against a server that has since stopped
    /// serving ranges must be thrown away, not appended to.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_non_resumable_retry_starts_over_rather_than_appending() {
        let expected = body(120_000);
        let server = serve(expected.clone(), false);

        let dir = scratch("noappend");
        let part = dir.join("file.bin.part");
        std::fs::write(&part, b"leftovers from a previous attempt").unwrap();

        single(
            &CancelSignal::default(),
            &server.url,
            None,
            &part,
            &info(expected.len() as u64, false),
            &mut |_, _, _| {},
        )
        .await
        .expect("the transfer should finish");

        // Appending would have produced a file 33 bytes too long that opens as
        // garbage -- the exact failure the `resumable` flag exists to prevent.
        assert_eq!(std::fs::read(&part).unwrap(), expected);

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The bug: a `.part` left by one file was continued by any other file
    /// that happened to share its name, and the result was reported finished.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_part_file_of_another_file_is_not_continued() {
        let expected = body(300_000);
        let server = serve(expected.clone(), true);

        let dir = scratch("stranger");
        let part = dir.join("file.bin.part");
        // Leftovers with no record of whose they are.
        std::fs::write(&part, vec![0xAB; 100_000]).unwrap();

        single(
            &CancelSignal::default(),
            &server.url,
            None,
            &part,
            &info(expected.len() as u64, true),
            &mut |_, _, _| {},
        )
        .await
        .expect("the transfer should finish");

        assert_eq!(std::fs::read(&part).unwrap(), expected, "appended to a stranger's bytes");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// And a `.part` this file left behind is continued, not refetched.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_single_connection_transfer_resumes_its_own_part() {
        let expected = body(300_000);
        let server = serve(expected.clone(), true);

        let dir = scratch("own");
        let part = dir.join("file.bin.part");
        let whole = info(expected.len() as u64, true);
        std::fs::write(&part, &expected[..100_000]).unwrap();
        save_state(
            &part,
            &PartState {
                total: expected.len() as u64,
                chunk: 0,
                done: Vec::new(),
                partial: BTreeMap::new(),
                tag: whole.tag.clone(),
            },
        )
        .await;

        let mut first = None;
        single(
            &CancelSignal::default(),
            &server.url,
            None,
            &part,
            &whole,
            &mut |done, _, _| {
                first.get_or_insert(done);
            },
        )
        .await
        .expect("the resume should finish");

        assert_eq!(std::fs::read(&part).unwrap(), expected);
        assert_eq!(first, Some(100_000), "it started where the last attempt stopped");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A probe against something that is unmistakably a file.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn probing_a_file_reports_its_size_and_that_it_can_resume() {
        let server = serve(body(4096), true);
        let Probe::File(found) = probe(&server.url)
            .await
            .expect("the probe should reach the server")
        else {
            panic!("a file, not a page");
        };

        assert_eq!(found.filename, "file.bin");
        assert_eq!(found.size_bytes, Some(4096));
        assert!(found.resumable);
        assert_eq!(found.tag.as_deref(), Some("\"v1\""));
    }

    /// Serves whatever `respond` writes, told whether the request carried a
    /// Range header. For the servers `serve` is too well-behaved to imitate.
    fn serve_raw(respond: impl Fn(bool) -> Vec<u8> + Send + 'static) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a loopback port");
        let addr = listener.local_addr().expect("a bound address");
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let Ok(peer) = stream.try_clone() else { continue };
                let mut reader = BufReader::new(peer);
                let mut ranged = false;
                loop {
                    let mut line = String::new();
                    match reader.read_line(&mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    if line == "\r\n" || line == "\n" {
                        break;
                    }
                    ranged |= line.to_ascii_lowercase().starts_with("range:");
                }
                let _ = stream.write_all(&respond(ranged));
                let _ = stream.flush();
            }
        });
        format!("http://{addr}/download")
    }

    fn response(status: &str, content_type: &str, body: &[u8]) -> Vec<u8> {
        let mut out = format!(
            "HTTP/1.1 {status}\r\n\
             Content-Type: {content_type}\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        out.extend_from_slice(body);
        out
    }

    fn installer() -> Vec<u8> {
        let mut exe = b"MZ\x90\0\x03\0\0\0\x04\0\0\0".to_vec();
        exe.resize(2048, 0);
        exe
    }

    /// A server that refuses any ranged request and serves the same URL
    /// without one. It used to be handed to yt-dlp, which fetched the installer
    /// as a "video" and filed it under Video.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_range_is_asked_again_without_one() {
        let exe = installer();
        let url = serve_raw(move |ranged| {
            if ranged {
                response("403 Forbidden", "text/html", b"<html>no ranges</html>")
            } else {
                response("200 OK", "application/octet-stream", &exe)
            }
        });

        let Probe::File(found) = probe(&url).await.expect("the server is reachable") else {
            panic!("a file the server serves without a range is still a file");
        };
        assert_eq!(found.filename, "download.exe");
        assert!(!found.resumable, "the server refused ranges");
        assert_eq!(found.media_class(), None, "an installer is not media");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_installer_served_as_html_is_a_file() {
        let exe = installer();
        let url = serve_raw(move |_| response("200 OK", "text/html; charset=utf-8", &exe));

        let Probe::File(found) = probe(&url).await.expect("the server is reachable") else {
            panic!("the bytes are an executable, whatever the header says");
        };
        assert_eq!(found.filename, "download.exe");
        assert_eq!(found.media_class(), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_page_is_still_a_page() {
        let url = serve_raw(|_| {
            response("200 OK", "text/html", b"<!DOCTYPE html><html><body>watch</body></html>")
        });
        assert!(matches!(probe(&url).await, Ok(Probe::Page)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_server_that_refuses_everything_is_refused() {
        let url = serve_raw(|_| response("403 Forbidden", "text/plain", b"denied"));
        assert!(matches!(probe(&url).await, Ok(Probe::Refused)));
    }

    /// Cancel has to be felt while bytes are moving, not at the end of the
    /// transfer -- and whatever arrived stays on disk for the retry.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn cancelling_stops_the_transfer_and_keeps_what_arrived() {
        let total = CHUNK_SIZE * 4;
        let server = serve(body(total as usize), true);

        let dir = scratch("cancel");
        let part = dir.join("file.bin.part");
        let cancel = CancelSignal::default();

        // Fired as soon as the first bytes land, so the transfer is genuinely
        // in flight rather than cancelled before it starts.
        let trigger = cancel.clone();
        let outcome = segmented(
            &cancel,
            &server.url,
            None,
            &part,
            total,
            &info(total, true),
            &mut move |_, _, _| trigger.cancel(),
        )
        .await;

        assert!(matches!(outcome, Err(AppError::Cancelled)), "{outcome:?}");
        assert!(part.is_file(), "the partial file must survive for the retry");

        std::fs::remove_dir_all(&dir).unwrap();
    }


    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.insert(
                reqwest::header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                value.parse().unwrap(),
            );
        }
        map
    }

    #[test]
    fn a_page_is_left_to_ytdlp() {
        assert_eq!(verdict(Some("text/html"), "watch", b""), Verdict::Page);
        assert_eq!(verdict(Some("application/xhtml+xml"), "watch", b""), Verdict::Page);
        assert_eq!(
            verdict(Some("text/html; charset=utf-8"), "watch", b"\n\n  <!doctype html>"),
            Verdict::Page
        );
    }

    /// No type, no extension and nothing in the body to go on: not a page and
    /// not a file yet -- the caller asks yt-dlp before deciding.
    #[test]
    fn nothing_to_go_on_is_unclear() {
        assert_eq!(verdict(None, "abc123", b""), Verdict::Unclear);
        assert_eq!(verdict(None, "abc123", b"{\"ok\":true}"), Verdict::Unclear);
    }

    /// A site that serves its own watch page as a binary blob. Before the body
    /// was looked at, this was "downloaded" as a few kilobytes of markup saved
    /// under the name of its own URL.
    #[test]
    fn a_page_mislabelled_as_a_file_is_still_a_page() {
        let html = b"<!DOCTYPE html>\n<html lang=\"en\"><head><title>Watch</title>";
        assert_eq!(verdict(Some("application/octet-stream"), "video", html), Verdict::Page);
        assert_eq!(verdict(None, "clip.mp4", html), Verdict::Page);
        // Leading whitespace and a BOM are not content.
        assert_eq!(
            verdict(Some("application/octet-stream"), "x", b"\xef\xbb\xbf  <html>"),
            Verdict::Page
        );
    }

    /// The other half of the bug the user reported: an installer served as a
    /// web page was handed to yt-dlp, which saved it as a "video".
    #[test]
    fn a_file_mislabelled_as_a_page_is_still_a_file() {
        assert_eq!(verdict(Some("text/html"), "download", b"MZ\x90\0\x03\0"), Verdict::File);
        assert_eq!(verdict(Some("text/html"), "get", b"\x7fELF\x02\x01\x01\0"), Verdict::File);
        // And a binary that names nothing and declares nothing is still a file.
        assert_eq!(verdict(None, "abc123", b"\x7fELF\x02\x01\x01\0"), Verdict::File);
    }

    #[test]
    fn a_stream_manifest_is_left_to_ytdlp() {
        // Fetching this would save the playlist, not the video.
        assert_eq!(verdict(Some("application/x-mpegurl"), "master.m3u8", b""), Verdict::Page);
        assert_eq!(verdict(Some("application/dash+xml"), "manifest.mpd", b""), Verdict::Page);
        // Even when the server sends the wrong type for it.
        assert_eq!(verdict(Some("application/octet-stream"), "master.m3u8", b""), Verdict::Page);
    }

    #[test]
    fn a_file_is_ours() {
        assert_eq!(verdict(Some("video/mp4"), "clip.mp4", b"\0\0\0\x18ftypisom"), Verdict::File);
        assert_eq!(verdict(Some("application/zip"), "pack.zip", b"PK\x03\x04"), Verdict::File);
        assert_eq!(verdict(Some("application/octet-stream"), "setup.exe", b"MZ"), Verdict::File);
        // Server said nothing, but the link names a file.
        assert_eq!(verdict(None, "notes.pdf", b"%PDF-1.7"), Verdict::File);
        // A subtitle file opens with a tag-shaped line and is not a page.
        assert_eq!(verdict(Some("text/plain"), "subs.srt", b"1\n00:00:01,000 --> "), Verdict::File);
    }

    #[test]
    fn names_a_file_after_its_own_bytes_when_nothing_else_will() {
        let url = Url::parse("https://cdn.example.com/asset/9f8a7b").unwrap();
        assert_eq!(
            file_name_for(&headers(&[]), &url, &[], Some("application/octet-stream"), b"%PDF-1.7"),
            "9f8a7b.pdf"
        );
        // The server's own extension still wins: it is the name the user is
        // about to see on disk, and it was chosen deliberately.
        let url = Url::parse("https://cdn.example.com/setup.msi").unwrap();
        assert_eq!(file_name_for(&headers(&[]), &url, &[], None, b"MZ\x90\0"), "setup.msi");
    }

    /// `download.php?id=5` is the program that served the file, not its name.
    #[test]
    fn a_script_is_not_the_name_of_what_it_served() {
        let url = Url::parse("https://files.example.com/download.php?id=5").unwrap();
        assert_eq!(
            file_name_for(&headers(&[]), &url, &[], Some("application/zip"), b"PK\x03\x04"),
            "download.zip"
        );
        assert_eq!(
            file_name_for(&headers(&[]), &url, &[], Some("application/octet-stream"), b"MZ\x90\0"),
            "download.exe"
        );
    }

    /// A pasted link that redirects to a CDN path named after a hash keeps the
    /// name it was pasted with -- unless the server names the file itself.
    #[test]
    fn a_redirect_keeps_the_pasted_name() {
        let url = Url::parse("https://cdn.example.com/1645817e-3677-4207").unwrap();
        let pasted = vec!["7z2409-x64.exe".to_string()];
        assert_eq!(
            file_name_for(&headers(&[]), &url, &pasted, Some("application/octet-stream"), b"MZ\x90\0"),
            "7z2409-x64.exe"
        );
        let named = headers(&[("content-disposition", "attachment; filename=\"7-Zip Setup.exe\"")]);
        assert_eq!(
            file_name_for(&named, &url, &pasted, Some("application/octet-stream"), b"MZ\x90\0"),
            "7-Zip Setup.exe"
        );
    }

    #[test]
    fn reads_the_total_out_of_a_range_response() {
        let map = headers(&[("content-range", "bytes 0-0/1048576")]);
        assert_eq!(total_from_content_range(&map), Some(1_048_576));

        // A server that will not commit to a length.
        let map = headers(&[("content-range", "bytes 0-0/*")]);
        assert_eq!(total_from_content_range(&map), None);
    }

    #[test]
    fn accept_ranges_none_means_no() {
        assert!(accepts_ranges(&headers(&[("accept-ranges", "bytes")])));
        assert!(!accepts_ranges(&headers(&[("accept-ranges", "none")])));
        assert!(!accepts_ranges(&headers(&[])));
    }

    #[test]
    fn prefers_the_encoded_disposition_name() {
        // Both forms present, which is the normal way to serve a non-ASCII
        // name: the plain one is a lossy transliteration for old clients.
        let map = headers(&[(
            "content-disposition",
            "attachment; filename=\"video.mp4\"; filename*=UTF-8''%D9%88%DB%8C%D8%AF%DB%8C%D9%88.mp4",
        )]);
        assert_eq!(disposition_name(&map).as_deref(), Some("ویدیو.mp4"));
    }

    #[test]
    fn falls_back_to_the_plain_disposition_name() {
        let map = headers(&[("content-disposition", "attachment; filename=\"report.pdf\"")]);
        assert_eq!(disposition_name(&map).as_deref(), Some("report.pdf"));
    }

    #[test]
    fn names_a_file_after_the_url_when_the_server_does_not() {
        let url = Url::parse("https://example.com/files/my%20setup.exe?token=1").unwrap();
        assert_eq!(file_name_for(&headers(&[]), &url, &[], None, b""), "my setup.exe");
    }

    #[test]
    fn infers_a_missing_extension_from_the_content_type() {
        let url = Url::parse("https://cdn.example.com/asset/9f8a7b").unwrap();
        assert_eq!(
            file_name_for(&headers(&[]), &url, &[], Some("video/mp4"), b""),
            "9f8a7b.mp4"
        );
    }



    #[test]
    fn counts_a_short_last_chunk_as_short() {
        // Two full chunks and a 1 MiB tail. Counting the tail as full reported
        // more bytes than the file has, and a resumed download that started at
        // 103% of itself.
        let total = CHUNK_SIZE * 2 + 1024 * 1024;
        assert_eq!(bytes_of(&[0, 1, 2], 3, total), total);
        assert_eq!(bytes_of(&[2], 3, total), 1024 * 1024);
        assert_eq!(bytes_of(&[0], 3, total), CHUNK_SIZE);
    }

    /// The bug: `Meter` counted from zero while a resumed transfer starts at
    /// its resume offset, so the first reading was the whole resume divided by
    /// one 400 ms window -- hundreds of megabytes a second, and an ETA to match.
    #[test]
    fn a_resumed_transfer_does_not_report_the_resume_as_speed() {
        const RESUMED_AT: u64 = 50 * 1024 * 1024;

        let mut meter = Meter::new(RESUMED_AT);
        std::thread::sleep(Duration::from_millis(450));
        // A megabyte has genuinely arrived since the resume.
        let rate = meter
            .sample(RESUMED_AT + 1024 * 1024)
            .expect("a full window has passed");

        // Seeded from zero this reported ~120 MB/s. The real figure is around
        // 2 MB/s; the bound is loose because the sleep is only approximate.
        assert!(rate < 10.0 * 1024.0 * 1024.0, "reported {rate} B/s");
        assert!(rate > 0.0, "reported {rate} B/s");
    }

    /// The bug: the figure was only recomputed when data arrived, so a line
    /// that went quiet kept showing its last good speed, then jumped. On a clock
    /// and over a window, silence has to read as silence.
    #[tokio::test(start_paused = true)]
    async fn a_stalled_line_shows_its_speed_falling_to_nothing() {
        let mut meter = Meter::new(0);
        let mut bytes = 0u64;
        // Two seconds at 1 MiB/s.
        for _ in 0..8 {
            tokio::time::advance(Duration::from_millis(250)).await;
            bytes += 256 * 1024;
            meter.sample(bytes);
        }
        let steady = meter.sample(bytes).expect("a window has passed");
        assert!((steady - 1_048_576.0).abs() < 150_000.0, "steady at {steady}");

        // Then nothing for four seconds -- longer than the window.
        let mut last = steady;
        for _ in 0..16 {
            tokio::time::advance(Duration::from_millis(250)).await;
            let rate = meter.sample(bytes).expect("still measuring");
            assert!(rate <= last + 1.0, "the rate rose during a stall: {rate} after {last}");
            last = rate;
        }
        assert!(last < 1.0, "still showing {last} B/s after four silent seconds");
    }

    /// Bytes given back by a retried chunk must not read as negative speed, or
    /// as a burst when they are fetched again.
    #[tokio::test(start_paused = true)]
    async fn a_rewind_does_not_read_as_a_burst() {
        let mut meter = Meter::new(0);
        tokio::time::advance(Duration::from_secs(1)).await;
        meter.sample(1_000_000);
        // A failed attempt gives back 800 KB...
        tokio::time::advance(Duration::from_millis(250)).await;
        let after_rewind = meter.sample(200_000).expect("measuring");
        assert!((0.0..1_500_000.0).contains(&after_rewind), "{after_rewind}");
        // ...which are then fetched again over the next second.
        tokio::time::advance(Duration::from_secs(1)).await;
        let refetched = meter.sample(1_000_000).expect("measuring");
        assert!(refetched < 1_500_000.0, "re-fetching read as {refetched} B/s");
    }

    #[test]
    fn a_lone_big_download_gets_the_most_connections_and_a_crowd_shares() {
        let big = WIDE_THRESHOLD;
        assert_eq!(connections_for(big, 1), CONNECTIONS);
        assert_eq!(connections_for(big, 2), CONNECTIONS);
        assert_eq!(connections_for(big, 4), 8);
        assert_eq!(connections_for(big, 8), MIN_CONNECTIONS);
        // Never fewer than the floor, however many are running.
        assert_eq!(connections_for(big, 100), MIN_CONNECTIONS);
        // A smaller file is not given more than eight, even alone.
        assert_eq!(connections_for(64 * 1024 * 1024, 1), 8);
    }

    #[test]
    fn decodes_percent_escapes_and_leaves_broken_ones_alone() {
        assert_eq!(percent_decode("my%20file.zip"), "my file.zip");
        assert_eq!(percent_decode("%D8%B3%D9%84%D8%A7%D9%85"), "سلام");
        // Not a valid escape: passed through rather than dropped.
        assert_eq!(percent_decode("100%off.txt"), "100%off.txt");
        assert_eq!(percent_decode("trailing%"), "trailing%");
    }

    #[tokio::test]
    async fn a_state_file_for_a_different_version_is_ignored() {
        let dir = std::env::temp_dir().join(format!("mt-direct-{}", std::process::id()));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let part = dir.join("thing.zip.part");
        tokio::fs::write(&part, b"partial").await.unwrap();

        save_state(
            &part,
            &PartState {
                total: 1000,
                chunk: CHUNK_SIZE,
                done: vec![0, 1],
                partial: BTreeMap::new(),
                tag: Some("\"v1\"".into()),
            },
        )
        .await;

        // Same file, same size: the record stands.
        let kept = load_state(&part, 1000, Some("\"v1\"")).await;
        assert_eq!(kept.done, vec![0, 1]);

        // The file changed on the server. Every byte on disk is now suspect.
        let dropped = load_state(&part, 1000, Some("\"v2\"")).await;
        assert!(dropped.done.is_empty());

        // So is a different length under the same tag.
        let dropped = load_state(&part, 2000, Some("\"v1\"")).await;
        assert!(dropped.done.is_empty());

        tokio::fs::remove_dir_all(&dir).await.unwrap();
    }

    #[tokio::test]
    async fn nothing_to_resume_without_a_part_file() {
        let dir = std::env::temp_dir().join(format!("mt-direct-none-{}", std::process::id()));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let part = dir.join("gone.zip.part");

        save_state(
            &part,
            &PartState {
                total: 1000,
                chunk: CHUNK_SIZE,
                done: vec![0],
                partial: BTreeMap::new(),
                tag: None,
            },
        )
        .await;

        // The record survived the data. Trusting it would leave a hole.
        let state = load_state(&part, 1000, None).await;
        assert!(state.done.is_empty());

        tokio::fs::remove_dir_all(&dir).await.unwrap();
    }

    /// Partially written chunks recorded in `.part.state` start the resume at
    /// their exact flushed byte offset rather than throwing away unfinished
    /// 4 MiB blocks.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_resume_continues_partially_written_chunks() {
        let total = CHUNK_SIZE * 2;
        let expected = body(total as usize);
        let server = serve(expected.clone(), true);

        let dir = scratch("partial-resume");
        let part = dir.join("file.bin.part");
        let half = (CHUNK_SIZE / 2) as usize;

        std::fs::write(&part, vec![0u8; total as usize]).unwrap();
        let mut file = std::fs::OpenOptions::new().write(true).open(&part).unwrap();
        use std::io::{Seek, SeekFrom};
        file.seek(SeekFrom::Start(0)).unwrap();
        file.write_all(&expected[..half]).unwrap();
        file.seek(SeekFrom::Start(CHUNK_SIZE)).unwrap();
        file.write_all(&expected[CHUNK_SIZE as usize..CHUNK_SIZE as usize + half])
            .unwrap();
        drop(file);

        let mut partial = BTreeMap::new();
        partial.insert(0, half as u64);
        partial.insert(1, half as u64);
        save_state(
            &part,
            &PartState {
                total,
                chunk: CHUNK_SIZE,
                done: Vec::new(),
                partial,
                tag: Some("\"v1\"".into()),
            },
        )
        .await;

        let mut first_report = None;
        let mut last_report = 0u64;
        segmented(
            &CancelSignal::default(),
            &server.url,
            None,
            &part,
            total,
            &info(total, true),
            &mut |done, _, _| {
                first_report.get_or_insert(done);
                assert!(done >= last_report, "walked backwards: {done} < {last_report}");
                last_report = done;
            },
        )
        .await
        .expect("partial chunks should finish");

        assert_eq!(first_report, Some(CHUNK_SIZE), "started from both half-chunks");
        assert_eq!(std::fs::read(&part).unwrap(), expected);

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
