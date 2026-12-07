//! Scheduling for plain links. Checkpoints stay at 4 MiB even when several
//! adjacent blocks travel in one HTTP response.
use super::*;
use tokio::fs::File;

struct Source {
    url: String,
    headers: Option<HeaderMap>,
    part: PathBuf,
    total: u64,
    pending: Arc<Vec<u32>>,
    flushed: Arc<Vec<AtomicU64>>,
    received: Arc<AtomicU64>,
    cancel: CancelSignal,
}

#[derive(Clone, Copy)]
struct Batch {
    first: usize,
    stop: usize,
    failures: u32,
    resumes: u32,
    retry_at: Option<Instant>,
}

impl Source {
    fn start(&self, batch: Batch) -> u64 {
        u64::from(self.pending[batch.first]) * CHUNK_SIZE
            + self.flushed[batch.first].load(Ordering::Acquire)
    }

    fn end(&self, batch: Batch) -> u64 {
        ((u64::from(self.pending[batch.stop - 1]) + 1) * CHUNK_SIZE).min(self.total)
    }

    // Never span a completed block or overwrite a resumed prefix.
    fn claim(&self, cursor: &mut usize, width: usize, max_blocks: usize) -> Batch {
        let first = *cursor;
        let count = ((self.pending.len() - first) / (2 * width)).clamp(1, max_blocks);
        *cursor += 1;
        while *cursor < first + count
            && self.pending[*cursor] == self.pending[*cursor - 1] + 1
            && self.flushed[*cursor].load(Ordering::Relaxed) == 0
        {
            *cursor += 1;
        }
        Batch {
            first,
            stop: *cursor,
            failures: 0,
            resumes: 0,
            retry_at: None,
        }
    }

    // Publish only bytes for which the async file write has completed.
    fn record(&self, batch: Batch, offset: u64) {
        for slot in batch.first..batch.stop {
            let base = u64::from(self.pending[slot]) * CHUNK_SIZE;
            if base >= offset {
                break;
            }
            self.flushed[slot].store((offset - base).min(CHUNK_SIZE), Ordering::Release);
        }
    }
}

enum Failure {
    Busy(Duration),
    Retry(AppError),
    Fatal(AppError),
}

impl From<AppError> for Failure {
    fn from(error: AppError) -> Self {
        match error {
            AppError::Network { .. } => Self::Retry(error),
            _ => Self::Fatal(error),
        }
    }
}

impl Source {
    async fn request(&self, batch: Batch, handle: &mut Option<File>) -> Result<(), Failure> {
        if let Some(at) = batch.retry_at {
            self.cancel.guard(tokio::time::sleep_until(at)).await?;
        }
        let start = self.start(batch);
        let end = self.end(batch) - 1;
        let request =
            get(&self.url, self.headers.as_ref()).header(RANGE, format!("bytes={start}-{end}"));
        let mut response = self
            .cancel
            .guard(request.send())
            .await?
            .map_err(AppError::network)?;
        let status = response.status();
        if matches!(
            status,
            StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
        ) {
            let delay = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse::<u64>().ok())
                .unwrap_or(1);
            return Err(Failure::Busy(Duration::from_secs(delay.clamp(1, 300))));
        }
        if status != StatusCode::PARTIAL_CONTENT {
            return Err(Failure::Retry(AppError::network(format!(
                "range request returned HTTP {status}"
            ))));
        }
        let headers = response.headers();
        let span = header_string(headers, CONTENT_RANGE).and_then(|v| {
            let (unit, rest) = v.split_once(' ')?;
            if !unit.eq_ignore_ascii_case("bytes") {
                return None;
            }
            let (range, size) = rest.split_once('/')?;
            let (from, to) = range.split_once('-')?;
            if size != "*" && size.parse::<u64>().ok()? != self.total {
                return None;
            }
            Some((from.parse::<u64>().ok()?, to.parse::<u64>().ok()?))
        });
        // A CDN may cap a large request. Continue at the returned end.
        let Some((from, to)) = span else {
            return Err(Failure::Retry(AppError::network("invalid Content-Range")));
        };
        if from != start || to < from || to > end {
            return Err(Failure::Retry(AppError::network("unexpected byte range")));
        }

        let io = |e: std::io::Error| AppError::io(&self.part, e);
        let file = match handle {
            Some(file) => file,
            None => handle.insert(
                tokio::fs::OpenOptions::new()
                    .write(true)
                    .open(&self.part)
                    .await
                    .map_err(io)?,
            ),
        };
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(io)?;
        let mut writer = tokio::io::BufWriter::with_capacity(WRITE_BUFFER, file);
        let mut offset = start;
        let mut saved = start;
        let result: AppResult<()> = async {
            while offset <= to {
                let bytes = self
                    .cancel
                    .guard(tokio::time::timeout(STALL_TIMEOUT, response.chunk()))
                    .await?
                    .map_err(|_| AppError::network("the connection stalled"))?
                    .map_err(AppError::network)?
                    .ok_or_else(|| AppError::network("short range response"))?;
                if bytes.len() as u64 > to + 1 - offset {
                    return Err(AppError::network("oversized range response"));
                }
                if ratelimit::limit().is_some() {
                    self.cancel.guard(ratelimit::take(bytes.len())).await?;
                }
                writer.write_all(&bytes).await.map_err(io)?;
                offset += bytes.len() as u64;
                self.received
                    .fetch_add(bytes.len() as u64, Ordering::Relaxed);
                if offset - saved >= WRITE_BUFFER as u64 {
                    writer.flush().await.map_err(io)?;
                    self.record(batch, offset);
                    saved = offset;
                }
            }
            Ok(())
        }
        .await;
        // A disk error leaves the last write uncertain. Never mark it complete.
        if matches!(result, Err(AppError::Io { .. })) {
            return result.map_err(Failure::Fatal);
        }
        writer.flush().await.map_err(io)?;
        self.record(batch, offset);
        result.map_err(Failure::from)
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn run(
    url: String,
    headers: Option<HeaderMap>,
    part: PathBuf,
    total: u64,
    pending: Arc<Vec<u32>>,
    flushed: Arc<Vec<AtomicU64>>,
    received: Arc<AtomicU64>,
    cancel: CancelSignal,
) -> AppResult<()> {
    let src = Arc::new(Source {
        url,
        headers,
        part,
        total,
        pending,
        flushed,
        received,
        cancel,
    });
    let mut tasks = JoinSet::new();
    let mut handles = Vec::new();
    let mut retries = VecDeque::<Batch>::new();
    // Start with short ranges so the first decisions about parallelism
    // don't have to wait for hundreds of MiB. Then amortize request latency.
    let mut max_blocks = 1;
    let mut small_requests = false;
    let mut cursor = 0;
    let mut width = connections_for(total, splitting().load(Ordering::Acquire));
    let mut healthy = 0;
    let mut resume_at = Instant::now();
    let mut grow_at = resume_at;
    let mut failure = None;

    loop {
        let active = splitting().load(Ordering::Acquire).max(1);
        let ceiling = if total >= WIDE_THRESHOLD {
            SOCKET_BUDGET
        } else {
            8
        };
        let share = (SOCKET_BUDGET / active).clamp(1, ceiling);
        let target = width.min(share);
        let pending = cursor < src.pending.len() || !retries.is_empty();
        let ready = Instant::now() >= resume_at;
        if src.cancel.is_cancelled() {
            failure = Some(AppError::Cancelled);
        }
        if failure.is_none() && pending && ready && tasks.len() < target {
            let mut batch = retries
                .pop_front()
                .unwrap_or_else(|| src.claim(&mut cursor, target, max_blocks));
            // Some origins reject long ranges despite accepting a small probe.
            if small_requests && batch.stop > batch.first + 1 {
                retries.push_front(Batch {
                    first: batch.first + 1,
                    stop: batch.stop,
                    failures: 0,
                    resumes: 0,
                    retry_at: None,
                });
                batch.stop = batch.first + 1;
            }
            let worker = Arc::clone(&src);
            let mut handle = handles.pop();
            tasks.spawn(async move {
                let before = worker.start(batch);
                let result = worker.request(batch, &mut handle).await;
                (batch, before, handle, result)
            });
            continue;
        }
        if tasks.is_empty() {
            if let Some(error) = failure {
                return Err(error);
            }
            if !pending {
                return Ok(());
            }
            src.cancel
                .guard(tokio::time::sleep_until(resume_at))
                .await?;
            continue;
        }
        let joined = tokio::select! {
            joined = tasks.join_next() => joined,
            _ = tokio::time::sleep_until(resume_at),
                if failure.is_none() && pending && !ready && tasks.len() < target => continue,
        };
        let (mut batch, before, handle, result) = match joined {
            Some(Ok(done)) => done,
            Some(Err(error)) => {
                failure.get_or_insert_with(|| AppError::spawn("download", error));
                continue;
            }
            None => return Err(AppError::network("range scheduler stopped unexpectedly")),
        };
        if let Some(file) = handle {
            handles.push(file);
        }
        if failure.is_some() {
            continue;
        }
        if let Err(Failure::Fatal(error)) = result {
            failure = Some(error);
            continue;
        }
        while batch.first < batch.stop
            && src.start(batch)
                == ((u64::from(src.pending[batch.first]) + 1) * CHUNK_SIZE).min(total)
        {
            batch.first += 1;
            batch.resumes = 0;
        }
        if batch.first == batch.stop {
            healthy += 1;
            if !small_requests {
                max_blocks = 8;
            }
            if healthy >= target && width < share && Instant::now() >= grow_at {
                width = (width + 4).min(share);
                healthy = 0;
            }
            continue;
        }
        if src.start(batch) > before {
            batch.failures = 0;
            batch.resumes += 1;
        }
        if batch.resumes > MAX_CHUNK_RESUMES {
            failure = Some(AppError::network("too many incomplete range responses"));
            continue;
        }
        batch.retry_at = None;
        if let Err(reason) = result {
            batch.failures += 1;
            healthy = 0;
            let now = Instant::now();
            let error = match reason {
                Failure::Busy(delay) => {
                    // A burst of rejections counts as one congestion event.
                    if now >= resume_at {
                        width = (target / 2).max(1);
                    }
                    grow_at = now + delay + Duration::from_secs(5);
                    resume_at = resume_at.max(now + delay.max(retry_backoff(batch.failures)));
                    AppError::network("server is busy")
                }
                Failure::Retry(error) => {
                    // A single broken connection must not idle all the others.
                    if batch.stop > batch.first + 1 && src.start(batch) == before {
                        small_requests = true;
                        max_blocks = 1;
                    }
                    batch.retry_at = Some(now + retry_backoff(batch.failures));
                    error
                }
                Failure::Fatal(error) => return Err(error),
            };
            if batch.failures >= CHUNK_ATTEMPTS {
                failure = Some(error);
                continue;
            }
        }
        retries.push_back(batch);
    }
}
