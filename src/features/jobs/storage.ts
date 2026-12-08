import { emptyJobsState, type JobsState } from "./jobsReducer";
import { isActiveJob, SLOT_FOR_KIND, type Job, type JobKind } from "./types";

/**
 * The kinds this version knows how to draw.
 *
 * History outlives the app that wrote it, and a tool can go away -- resize did,
 * once its two options moved inside compress. A stored row for a kind that no
 * longer exists has no icon, no shelf and no name to translate, so it is
 * dropped on load rather than rendered as a broken card.
 */
const KNOWN_KINDS = new Set<string>(["download", ...Object.keys(SLOT_FOR_KIND)]);

const KEY = "media-toolkit-jobs-v3";
/** The download-only history this replaces. Read once, then left alone. */
const LEGACY_KEY = "youtube-downloader-history-v2";

const MAX_ITEMS = 100;
/** A stderr tail can be long, and a hundred of them add up in a store that has
 *  a few megabytes total. Enough to keep the useful first lines. */
const MAX_ERROR_TAIL = 2000;

export function loadJobs(): JobsState {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored) return reviveState(JSON.parse(stored));

    const legacy = localStorage.getItem(LEGACY_KEY);
    if (legacy) return migrateLegacy(JSON.parse(legacy));
  } catch {
    // Corrupt or unreadable history must never stop the app from starting.
  }
  return emptyJobsState;
}

export function saveJobs(state: JobsState) {
  try {
    // Pending rows are not history. They stand for a request that is still on
    // its way to the backend, so one written here would come back after a
    // restart as a failed download that never existed -- with a retry button
    // and no request behind it.
    //
    // The cap is on finished rows only. It used to cut the newest hundred of
    // everything, so queueing a 100-video playlist pushed still-running
    // downloads out of the saved list -- and after a crash they had no row, no
    // retry button, and a partial file nobody would ever continue.
    const kept = state.order.filter((id) => !state.byId[id]?.pending);
    let finished = 0;
    const order = kept.filter((id) => {
      // A legacy schedule still holds an unstarted request. Preserve it
      // until the user retries it or removes it from the history.
      if (isUnfinished(state.byId[id]) || id.startsWith("scheduled:")) return true;
      finished += 1;
      return finished <= MAX_ITEMS;
    });
    const byId: Record<string, Job> = {};
    for (const id of order) byId[id] = trimForStorage(state.byId[id]);
    localStorage.setItem(KEY, JSON.stringify({ byId, order }));
  } catch {
    // Quota exceeded or storage disabled. History is a convenience.
  }
}

/** Work that is not over: running, waiting, or not started yet. */
function isUnfinished(job: Job | undefined): boolean {
  return Boolean(job && isActiveJob(job));
}

function trimForStorage(job: Job): Job {
  if (job.error?.kind !== "tool" || job.error.tail.length <= MAX_ERROR_TAIL) {
    return job;
  }
  return {
    ...job,
    error: { ...job.error, tail: job.error.tail.slice(-MAX_ERROR_TAIL) },
  };
}

type StoredJob = Omit<Job, "state"> & {
  state: Job["state"] | "scheduled";
  scheduledAt?: number;
  missed?: boolean;
};

/**
 * Anything still marked as in flight was interrupted by a crash or a quit,
 * because nothing is running when the app has just started. Downloads are
 * marked failed -- the file is incomplete. Media jobs are marked cancelled:
 * the source file is untouched, so there is nothing to recover from.
 *
 * A download revived this way keeps the request that started it, so the row it
 * comes back as carries a retry button -- and both engines continue from the
 * `.part` file rather than starting the transfer again. Closing the app on a
 * download that was nearly finished now costs seconds instead of the download.
 */
function reviveState(raw: unknown): JobsState {
  const parsed = raw as { byId?: Record<string, StoredJob>; order?: string[] };
  if (!parsed?.byId || !Array.isArray(parsed.order)) return emptyJobsState;

  const byId: Record<string, Job> = {};
  const order: string[] = [];
  const now = Date.now();
  for (const id of parsed.order) {
    const stored = parsed.byId[id];
    if (!stored || !KNOWN_KINDS.has(stored.kind)) continue;
    const { state, scheduledAt: _scheduledAt, missed: _missed, ...fields } = stored;
    // Retired schedules become cancelled downloads with their request intact,
    // so the existing retry action can still start them on demand.
    if (state === "scheduled") {
      byId[id] = { ...fields, state: "cancelled", endedAt: fields.endedAt ?? now };
      order.push(id);
      continue;
    }
    const job: Job = { ...fields, state };
    byId[id] =
      job.state === "running" || job.state === "queued"
        ? {
            ...job,
            state: job.kind === "download" ? "failed" : "cancelled",
            // Said as what it is. Nothing failed and nobody cancelled
            // anything: the app closed while this was running.
            interrupted: true,
            percent: job.kind === "download" ? job.percent : null,
            speed: undefined,
            etaSecs: undefined,
            endedAt: job.endedAt ?? now,
          }
        : job;
    order.push(id);
  }
  return { ...emptyJobsState, byId, order };
}

interface LegacyItem {
  id: string;
  name: string;
  url: string;
  filePath?: string;
  type: "audio" | "video";
  quality: string;
  status: "preparing" | "downloading" | "completed" | "failed" | "cancelled";
  createdAt: number;
}

/** Carries the old download history forward so upgrading does not look like
 *  the app forgot everything. */
function migrateLegacy(raw: unknown): JobsState {
  if (!Array.isArray(raw)) return emptyJobsState;

  const byId: Record<string, Job> = {};
  const order: string[] = [];
  for (const item of (raw as LegacyItem[]).slice(0, MAX_ITEMS)) {
    if (!item?.id) continue;
    const done = item.status === "completed";
    byId[item.id] = {
      id: item.id,
      kind: "download" as JobKind,
      title: item.name,
      source: item.url,
      outputPath: item.filePath,
      state: done ? "completed" : item.status === "cancelled" ? "cancelled" : "failed",
      stage: "finalizing",
      percent: done ? 100 : null,
      createdAt: item.createdAt,
      endedAt: item.createdAt,
      detail: item.type === "audio" ? "MP3" : item.quality,
    };
    order.push(item.id);
  }
  return { ...emptyJobsState, byId, order };
}
