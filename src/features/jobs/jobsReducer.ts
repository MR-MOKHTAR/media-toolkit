import { fileKindOf } from "../../lib/fileKind";
import { fileNameOf } from "../../lib/format";
import type {
  Job,
  JobFileKind,
  JobMetaEvent,
  JobProgress,
  JobStatusEvent,
  JobSummary,
} from "./types";

/**
 * Jobs are keyed rather than kept in an array.
 *
 * The old reducer mapped over the whole list on every progress tick. With four
 * concurrent jobs emitting at 10 Hz against a hundred items of history that is
 * four thousand array walks a second, all of them allocating a new array, to
 * update one field on one item.
 */
export interface JobsState {
  byId: Record<string, Job>;
  /** Newest first. Holds ordering so `byId` does not have to be sorted. */
  order: string[];
  selectedId: string | null;
  /** Ids whose cancellation has been requested but not yet confirmed, so the
   *  button can go quiet immediately without lying about the outcome. */
  cancelling: string[];
  /** Ids whose "Download again" is on its way to the backend. The button is
   *  disabled for that moment: a double click used to start the same
   *  download twice. */
  retrying: string[];
}

export type JobsAction =
  | { type: "output"; id: string; previous: string; path: string | null; identity: string | null; bytes: number }
  | { type: "added"; job: Job }
  /** The real job, in the place its pending row was holding. */
  | { type: "started"; placeholderId: string; job: Job }
  /** Drops a row unconditionally. `remove` refuses to touch anything queued or
   *  running -- rightly, it would orphan a process -- and a pending row is
   *  queued by every test the reducer can make while having no process at all
   *  behind it. This is the one thing that can take one back off the list. */
  | { type: "discard"; id: string }
  | { type: "progress"; payload: JobProgress }
  | { type: "status"; payload: JobStatusEvent }
  | { type: "meta"; payload: JobMetaEvent }
  | { type: "cancelRequested"; id: string }
  | { type: "retryRequested"; id: string }
  | { type: "retrySettled"; id: string }
  | { type: "select"; id: string | null }
  | { type: "remove"; id: string }
  | { type: "clearFinished" }
  | { type: "reconcile"; live: JobSummary[] }
  | { type: "hydrate"; state: JobsState };

export const emptyJobsState: JobsState = {
  byId: {},
  order: [],
  selectedId: null,
  cancelling: [],
  retrying: [],
};

const isTerminalState = (state: Job["state"]) =>
  state === "completed" || state === "failed" || state === "cancelled";

/** Replaces one job without touching the others' identities, so memoized rows
 *  that did not change do not re-render. */
function patch(state: JobsState, id: string, next: Partial<Job>): JobsState {
  const current = state.byId[id];
  if (!current) return state;
  return { ...state, byId: { ...state.byId, [id]: { ...current, ...next } } };
}

const isBareUrl = (title: string) => /^https?:\/\//i.test(title);

/** Keeps the job's own title unless it is a bare URL, which is never what
 *  anyone recognises a finished file by. */
function titleFor(job: Job, outputPath: string): string {
  return isBareUrl(job.title) ? fileNameOf(outputPath) : job.title;
}

/**
 * The kind a meta event establishes.
 *
 * A media download is whichever of the two the backend says. A file fetched
 * verbatim is classified the same way the form classifies a probed one -- by
 * its name, then its content type -- and comes out as whatever it is: an
 * archive stays an archive. `other` is a real answer here, not a failure: it is
 * a file that was looked at and is none of the named kinds.
 */
function kindFromMeta(meta: JobMetaEvent): JobFileKind | undefined {
  if (meta.media) return meta.media;
  if (meta.fileName) return fileKindOf(meta.fileName, meta.contentType);
  return undefined;
}

export function jobsReducer(state: JobsState, action: JobsAction): JobsState {
  switch (action.type) {
    case "hydrate":
      return action.state;

    case "added":
      return {
        ...state,
        byId: { ...state.byId, [action.job.id]: action.job },
        order: [action.job.id, ...state.order.filter((id) => id !== action.job.id)],
        selectedId: action.job.id,
      };

    /**
     * The placeholder becomes the job it was standing in for.
     *
     * In place, rather than "remove the old row, add a new one": the pending
     * row is already on screen and already animated in, and re-adding it at the
     * top would slide the list under the pointer for a change the user cannot
     * see. The id is the only thing that really changes -- which is exactly why
     * this cannot be a `patch`.
     *
     * Falls back to `added` when the placeholder is gone (cleared history, or a
     * caller that never made one), so nothing depends on it having survived.
     */
    case "started": {
      const { placeholderId, job } = action;
      const byId = { ...state.byId };
      const previous = byId[placeholderId];
      delete byId[placeholderId];
      // Keyed on the row it is taking over, so the list sees the same element
      // gaining an id rather than one row leaving and another arriving -- and
      // on *that* row's key when it had taken one over itself: pending, then
      // scheduled, then running is one row the whole way.
      byId[job.id] = previous ? { ...job, rowKey: previous.rowKey ?? placeholderId } : job;

      // The real id cannot already be in `order` -- the backend has just minted
      // it -- but filtering is what keeps that from being an assumption.
      const order = state.order.filter((id) => id !== job.id);
      const at = previous ? order.indexOf(placeholderId) : -1;
      if (at === -1) order.unshift(job.id);
      else order[at] = job.id;

      // The same selection `added` makes: the newest job is the one a screen
      // would point at, and the placeholder it replaces was already it.
      return { ...state, byId, order, selectedId: job.id };
    }

    case "discard": {
      if (!state.byId[action.id]) return state;
      const byId = { ...state.byId };
      delete byId[action.id];
      return {
        ...state,
        byId,
        order: state.order.filter((id) => id !== action.id),
        selectedId: state.selectedId === action.id ? null : state.selectedId,
      };
    }

    case "progress": {
      const { id, percent, stage, speed, encodeRate, etaSecs, bytes, totalBytes } =
        action.payload;
      const current = state.byId[id];
      if (!current) return state;
      // A late progress event must not resurrect a job that already ended.
      if (current.state !== "running" && current.state !== "queued") return state;

      const monotonicDownload =
        current.kind === "download" &&
        current.stage === "downloading" &&
        stage === "downloading";

      const nextBytes =
        bytes !== null
          ? monotonicDownload && current.bytes !== undefined
            ? Math.max(current.bytes, bytes)
            : bytes
          : current.bytes;

      const nextTotal = totalBytes ?? current.totalBytes;

      const nextPercent =
        percent !== null
          ? monotonicDownload &&
            current.percent !== null &&
            nextTotal === current.totalBytes
            ? Math.max(current.percent, percent)
            : percent
          : // Preserve a known download percentage across transient stage
            // changes rather than wiping the bar back to an indeterminate state.
            current.kind === "download"
              ? current.percent
              : null;

      return patch(state, id, {
        state: "running",
        stage,
        percent: nextPercent,
        speed: speed ?? undefined,
        encodeRate: encodeRate ?? undefined,
        etaSecs: etaSecs ?? undefined,
        // Sticky, unlike speed and ETA. A byte count is a fact about the file;
        // an event that omits it is saying "no news", not "zero". yt-dlp's
        // merge and extract-audio phases each emit one of those, and clearing
        // on them left the card with no size to show at the end.
        bytes: nextBytes,
        totalBytes: nextTotal,
      });
    }

    case "status": {
      const { id, state: next } = action.payload;
      const current = state.byId[id];
      if (!current) return state;
      const cancelling = state.cancelling.filter((other) => other !== id);

      // A finished job stays finished. The backend sends one terminal status
      // per job, so a second one was made up on this side -- a cancel that
      // raced the job's own completion, answered "no such job" and settled the
      // row as cancelled. Arriving after the real "completed", it flipped a
      // finished download to cancelled, took its folder button away and gave it
      // a retry. Only the backend's "completed" may still correct a failure.
      if (isTerminalState(current.state) && !(next === "completed" && current.state !== "completed")) {
        return cancelling.length === state.cancelling.length ? state : { ...state, cancelling };
      }

      switch (next) {
        case "queued":
          return {
            ...patch(state, id, { state: "queued", stage: "queued", interrupted: undefined }),
            cancelling,
          };
        case "running":
          return { ...patch(state, id, { state: "running", interrupted: undefined }), cancelling };
        case "completed": {
          const { outputPath } = action.payload;
          return {
            ...patch(state, id, {
              state: "completed",
              stage: "finalizing",
              percent: 100,
              outputPath,
              interrupted: undefined,
              // A direct download whose probe had not landed -- or failed -- is
              // titled with its own URL, because that is all the form knew. The
              // file now exists and has a name, which is both shorter and what
              // the user will look for in the folder. This also repairs rows
              // saved by older versions, which titled every file download that
              // way.
              title: titleFor(state.byId[id], outputPath),
              speed: undefined,
              encodeRate: undefined,
              etaSecs: undefined,
              endedAt: Date.now(),
            }),
            cancelling,
          };
        }
        case "failed":
          return {
            ...patch(state, id, {
              state: "failed",
              error: action.payload.error,
              interrupted: undefined,
              speed: undefined,
              encodeRate: undefined,
              etaSecs: undefined,
              endedAt: Date.now(),
            }),
            cancelling,
          };
        case "cancelled":
          return {
            ...patch(state, id, {
              state: "cancelled",
              interrupted: undefined,
              speed: undefined,
              encodeRate: undefined,
              etaSecs: undefined,
              endedAt: Date.now(),
            }),
            cancelling,
          };
      }
    }

    /**
     * What the backend found the download to be, once it looked.
     *
     * This is where a job that started as "unknown" gets its type: the form's
     * probe failed or had not landed, so nothing was guessed, and the engine
     * that is now fetching the link says for certain. A job the form did know
     * about is corrected too -- a page asked for as video that turns out to be
     * sound alone is drawn as audio, because that is what is being saved.
     *
     * The title changes only when all it had was the link itself.
     */
    case "meta": {
      const { id } = action.payload;
      const current = state.byId[id];
      if (!current) return state;

      const next: Partial<Job> = {};
      const kind = kindFromMeta(action.payload);
      if (kind && kind !== current.fileKind) next.fileKind = kind;

      const name = action.payload.title?.trim() || action.payload.fileName?.trim();
      if (name && isBareUrl(current.title)) next.title = name;

      // The resolution actually fetched replaces the one asked for: on a video
      // that tops out at 720p, "1080p" on the card was a promise not kept.
      if (action.payload.resolution && action.payload.media === "video") {
        const actual = String(action.payload.resolution);
        if (current.detail !== actual) next.detail = actual;
      }

      return Object.keys(next).length ? patch(state, id, next) : state;
    }

    case "cancelRequested":
      return state.cancelling.includes(action.id)
        ? state
        : { ...state, cancelling: [...state.cancelling, action.id] };

    case "retryRequested":
      return state.retrying.includes(action.id)
        ? state
        : { ...state, retrying: [...state.retrying, action.id] };

    case "retrySettled":
      return state.retrying.includes(action.id)
        ? { ...state, retrying: state.retrying.filter((id) => id !== action.id) }
        : state;

    case "select":
      return { ...state, selectedId: action.id };

    case "output": {
      const job = state.byId[action.id];
      if (job?.state !== "completed" || job.outputPath !== action.previous) return state;
      if (!action.path) return jobsReducer(state, { type: "remove", id: job.id });
      const identity = action.identity ?? undefined;
      if (job.outputPath === action.path && job.outputIdentity === identity &&
          job.bytes === action.bytes && job.totalBytes === action.bytes) return state;
      return patch(state, job.id, {
        outputPath: action.path,
        outputIdentity: identity,
        bytes: action.bytes,
        totalBytes: action.bytes,
        ...(action.path !== action.previous
          ? { title: fileNameOf(action.path), fileKind: fileKindOf(action.path) }
          : {}),
      });
    }

    case "remove": {
      const job = state.byId[action.id];
      // Removing a running job would orphan its process and leave a partial
      // file behind. Cancel it first; the row disappears when that lands.
      if (!job || job.state === "running" || job.state === "queued") return state;

      const byId = { ...state.byId };
      delete byId[action.id];
      return {
        ...state,
        byId,
        order: state.order.filter((id) => id !== action.id),
        selectedId: state.selectedId === action.id ? null : state.selectedId,
      };
    }

    /**
     * Puts back the jobs the backend is still running.
     *
     * `storage.ts` marks everything that was in flight as failed on load,
     * because nothing is running when the app has just started -- which is true
     * of a cold start and false of a webview reload, and the webview reloads on
     * every save in dev and whenever the user hits refresh. The rows then said
     * "failed" while yt-dlp was very much still writing the file, and the retry
     * button they grew would have started a *second* download into the same
     * folder, both engines writing the same `.part`.
     *
     * The backend has always been able to answer this -- `list_jobs` has been a
     * registered command with no caller since it was written.
     */
    case "reconcile": {
      if (action.live.length === 0) return state;

      const byId = { ...state.byId };
      const order = [...state.order];
      let changed = false;

      for (const live of action.live) {
        const known = byId[live.id];
        if (known) {
          // Already running as far as this state is concerned: the reload
          // happened before the revive, or the event beat this call.
          if (known.state === "running" || known.state === "queued") continue;
          // Only a row the load marked as cut off is revived. One that ended
          // in this session did so by the backend's own event -- which can
          // overtake this answer, since the two travel separately -- and
          // reviving it would leave it "running" with nothing left to say
          // otherwise.
          if (!known.interrupted) continue;
          byId[live.id] = {
            ...known,
            state: "running",
            // Whatever it was doing is unknown until the next tick lands, which
            // is at most 100ms away. Claiming a stage would be a guess.
            stage: "preparing",
            percent: null,
            error: undefined,
            endedAt: undefined,
            interrupted: undefined,
          };
        } else {
          // History was cleared, or this is a different profile's storage. The
          // job is real and running, so it gets a row.
          byId[live.id] = {
            id: live.id,
            kind: live.kind,
            title: live.title,
            source: live.title,
            state: "running",
            stage: "preparing",
            percent: null,
            createdAt: Date.now(),
          };
          order.unshift(live.id);
        }
        changed = true;
      }

      return changed ? { ...state, byId, order } : state;
    }

    case "clearFinished": {
      const byId: Record<string, Job> = {};
      const order: string[] = [];
      for (const id of state.order) {
        const job = state.byId[id];
        // Scheduled rows are not finished; they have not started.
        if (job.state === "running" || job.state === "queued" || job.state === "scheduled") {
          byId[id] = job;
          order.push(id);
        }
      }
      return {
        ...state,
        byId,
        order,
        selectedId: state.selectedId && byId[state.selectedId] ? state.selectedId : null,
      };
    }
  }
}
