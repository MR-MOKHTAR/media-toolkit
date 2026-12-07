/**
 * The jobs store, mounted once.
 *
 * This is a provider rather than a hook each screen calls. A per-screen hook
 * would give every tool its own reducer and its own event listener, so progress
 * for a job started on one screen would land in a copy of the state that the
 * visible screen is not reading from.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";

import type { ToastAction, ToastType } from "../../types/feedback";
import * as ipc from "../../lib/ipc";
import { describeAppError } from "./errorText";
import {
  emptyJobsState,
  jobsReducer,
  type JobsAction,
  type JobsState,
} from "./jobsReducer";
import { listJobs as selectJobs } from "./selectors";
import { loadJobs, saveJobs } from "./storage";
import type {
  DownloadRequest,
  Job,
  JobFileKind,
  JobKind,
  JobMetaEvent,
  JobProgress,
  JobStatusEvent,
} from "./types";

/** Long enough to recognise the job, short enough that the toast stays one or
 *  two lines. Video titles routinely run past a hundred characters. */
const TITLE_LIMIT = 40;

const shorten = (title: string) =>
  title.length > TITLE_LIMIT ? `${title.slice(0, TITLE_LIMIT - 1)}…` : title;

/** Events that arrived for a job before its id did. See `earlyRef`. */
interface EarlyEvents {
  progress?: JobProgress;
  /** Every one, in order: each can say something the others did not -- the
   *  engine's verdict, then the page's real title -- and the reducer takes
   *  what each one adds. */
  metas?: JobMetaEvent[];
  status?: JobStatusEvent;
}

/** How many not-yet-known jobs to hold events for. Only ever a handful in
 *  practice -- a playlist queues a hundred at most, and each is claimed within
 *  a round trip -- so this is a bound on a leak, not a working limit. */
const EARLY_LIMIT = 200;

const isTerminal = (status: JobStatusEvent) =>
  status.state === "completed" ||
  status.state === "failed" ||
  status.state === "cancelled";

interface JobsContextValue {
  state: JobsState;
  jobs: Job[];
  /** Puts a row on the list for work that has been asked for but has no id
   *  yet, and hands back the id it is holding the place with.
   *
   *  For the gap between closing a form and the backend answering: a probe, a
   *  folder lookup and a process spawn, which is a second or two of a list with
   *  nothing on it. Pass the id back into `startDownload`, or into `discardJob`
   *  if the request never gets that far. */
  beginJob: (job: JobMeta & { kind: JobKind }) => string;
  /** Takes a pending row back off the list. Only for ids from `beginJob`:
   *  everything else ends through a status event. */
  discardJob: (id: string) => void;
  startDownload: (
    request: DownloadRequest,
    meta: JobMeta,
    /** The pending row this download is already being drawn as, from
     *  `beginJob`. One is made here when it is omitted, so a caller with
     *  nothing to do before the request does not have to think about it. */
    placeholderId?: string,
  ) => Promise<string>;
  /** Puts a download on the list to start at `at` (epoch ms), in place of
   *  `placeholderId` when given. Nothing reaches the backend until then. */
  scheduleDownload: (
    request: DownloadRequest,
    meta: JobMeta,
    at: number,
    placeholderId?: string,
  ) => void;
  /** Starts a scheduled row now, whatever its time says. */
  startScheduled: (id: string) => Promise<void>;
  /** For jobs whose command was invoked elsewhere -- the media tools each
   *  call their own command and hand the resulting id back here.
   *
   *  `done` is for work that is already over by the time it is reported: no
   *  status event is ever coming for it, and a row added as "queued" would sit
   *  there for good. */
  addExternalJob: (
    job: JobMeta & {
      id: string;
      kind: JobKind;
      /** The pending row this job was drawn as while its command was running,
       *  from `beginJob`. Replaced in place rather than added on top. */
      placeholderId?: string;
    } & (
        | { done?: false; outputPath?: undefined }
        | { done: true; outputPath: string }
      ),
  ) => void;
  cancel: (id: string) => Promise<void>;
  /** Stops every job that is running or waiting. What downloads fetched stays
   *  on disk, so "Download again" continues each of them later. */
  cancelAll: () => Promise<void>;
  /** Starts a finished-badly download over, continuing from whatever it
   *  already fetched. No-op for a job with no stored request. */
  retry: (id: string) => Promise<void>;
  /** `retry` for every download that failed, was cancelled or was cut off. */
  retryFailed: () => Promise<void>;
  remove: (id: string) => void;
  select: (id: string | null) => void;
  clearFinished: () => void;
  reveal: (path: string) => Promise<void>;
  open: (path: string) => Promise<void>;
}

/** What the UI needs to show about a job that the backend does not send back. */
export interface JobMeta {
  title: string;
  source: string;
  detail?: string;
  /** What the file is, if that was known before the job started. Leave it
   *  `unknown` rather than guessing: the backend says once it has looked. */
  fileKind?: JobFileKind;
  /** Progress carried forward when resuming a stopped download, so the bar
   *  stays where it stopped while the retry prepares. */
  resumeProgress?: {
    percent: number | null;
    bytes?: number;
    totalBytes?: number;
  };
}

const JobsContext = createContext<JobsContextValue | null>(null);

export function JobsProvider({
  notify,
  children,
}: {
  /** Job actions fired from a card have no screen to report into, so failures
   *  used to vanish: `void reveal(path)` swallowed the rejection and a dead
   *  button was indistinguishable from a missing one. */
  notify: (
    type: ToastType,
    message: string,
    options?: { action?: ToastAction },
  ) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  // Lazy initialiser: reading localStorage on every render would be wasteful,
  // and the migration inside it must run exactly once.
  const [state, dispatch] = useReducer(jobsReducer, emptyJobsState, loadJobs);

  // The current state, readable from callbacks that were created once: the
  // persistence interval below, and the status listener, which needs a job's
  // title but must not re-subscribe every time a percentage moves.
  const stateRef = useRef(state);
  stateRef.current = state;

  const completedCount = state.order.filter((id) => state.byId[id].state === "completed").length;
  useEffect(() => {
    if (!completedCount) return;
    let disposed = false;
    let busy = false;
    const refresh = async () => {
      if (busy) return;
      const jobs = selectJobs(stateRef.current).filter((job) => job.state === "completed" && job.outputPath);
      busy = true;
      try {
        const changes = await ipc.syncOutputs(jobs.map((job) => ({
          path: job.outputPath!, identity: job.outputIdentity,
        })));
        if (disposed) return;
        const byPath = new Map(changes.map((change) => [change.previous, change]));
        for (const job of jobs) {
          const change = byPath.get(job.outputPath!);
          if (change) dispatch({ type: "output", id: job.id, ...change });
        }
      } catch {
        // Keep history intact while the filesystem or bridge is unavailable.
      } finally {
        busy = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 3000);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [completedCount]);

  // Persist without making every progress tick write to localStorage.
  useEffect(() => {
    const timer = setInterval(() => saveJobs(stateRef.current), 2000);
    const flush = () => saveJobs(stateRef.current);
    window.addEventListener("beforeunload", flush);
    return () => {
      clearInterval(timer);
      window.removeEventListener("beforeunload", flush);
      flush();
    };
  }, []);

  // Rebuilt on every render and read through a ref, so the announcement always
  // uses the current language while the listener stays mounted once. Assigned
  // below `reveal`, which it needs; the listener only fires after a render, so
  // it can never see the placeholder.
  const announceRef = useRef<(payload: JobStatusEvent) => void>(() => {});
  /** Ids already reported, so a repeated terminal event cannot toast twice. */
  const announcedRef = useRef(new Set<string>());

  /**
   * Events for jobs this store has not been handed yet.
   *
   * A job's id comes back as the answer to the command that started it, and
   * its events arrive on a different channel -- and the backend starts sending
   * them the instant the job exists, before that answer has been written.
   * "Queued", "running" and the first progress tick routinely got here first,
   * found no row with their id, and were dropped. Mostly that was invisible;
   * a job that failed at once -- a bad link, an unwritable folder -- lost its
   * only status event and sat on "queued" for good, with no toast to say why.
   *
   * So they are kept here, by id, and replayed the moment the id is known.
   */
  const earlyRef = useRef(new Map<string, EarlyEvents>());
  /** Settles once the backend has said which jobs it is still running. */
  const reconciledRef = useRef(false);
  const settleReconciled = useRef<() => void>(() => {});
  const reconciled = useRef(
    new Promise<void>((resolve) => {
      settleReconciled.current = resolve;
    }),
  );
  /** Ids handed to the reducer, so an event landing in the gap before the
   *  next render -- when `stateRef` has not caught up -- is not held back. */
  const claimedRef = useRef(new Set<string>());

  /** Placeholders "Cancel all" caught before their job existed. Their start
   *  still lands, and is cancelled the moment it does (see `claim`). */
  const cancelOnClaimRef = useRef(new Set<string>());

  const isKnown = (id: string) =>
    Boolean(stateRef.current.byId[id]) || claimedRef.current.has(id);

  /** Holds an event for a job not known yet. Keeps the newest of each kind --
   *  except that a finished status is never replaced by an earlier-sounding
   *  one arriving late. */
  const holdEarly = (id: string, event: EarlyEvents) => {
    const early = earlyRef.current;
    const held = early.get(id) ?? {};
    early.delete(id);
    early.set(id, {
      progress: event.progress ?? held.progress,
      metas: [...(held.metas ?? []), ...(event.metas ?? [])].slice(-4),
      status:
        held.status && isTerminal(held.status) ? held.status : (event.status ?? held.status),
    });
    // Oldest first, so the ones dropped are the ones least likely to be claimed.
    while (early.size > EARLY_LIMIT) {
      const oldest = early.keys().next().value;
      if (oldest === undefined) break;
      early.delete(oldest);
    }
  };

  // One subscription for the whole app. Events carry their own job id, so
  // there is no need to track which job is "the active one" -- that assumption
  // is what limited the app to a single download.
  useEffect(() => {
    let disposed = false;
    const unlisteners: (() => void)[] = [];

    const attach = (promise: Promise<() => void>) =>
      promise.then((off) => {
        if (disposed) off();
        else unlisteners.push(off);
      });

    // Each listener dispatches either way -- the reducer ignores an id it has
    // never seen -- and holds a copy for a job not known yet.
    const attached = Promise.all([
      attach(
        ipc.onJobProgress((payload) => {
          if (!isKnown(payload.id)) holdEarly(payload.id, { progress: payload });
          dispatch({ type: "progress", payload });
        }),
      ),
      attach(
        ipc.onJobMeta((payload) => {
          if (!isKnown(payload.id)) holdEarly(payload.id, { metas: [payload] });
          dispatch({ type: "meta", payload });
        }),
      ),
      attach(
        ipc.onJobStatus((payload) => {
          if (!isKnown(payload.id)) holdEarly(payload.id, { status: payload });
          dispatch({ type: "status", payload });
          // Every job kind ends through this one event, so the whole app gets
          // completion feedback from here -- including for work whose screen
          // the user has long since left.
          announceRef.current(payload);
        }),
      ),
    ]);

    // What the backend is still running -- asked only once the listeners
    // above are attached, so nothing that finishes in between is missed. It
    // used to be asked in parallel with attaching them, which is exactly the
    // gap that promise was meant to close.
    //
    // `loadJobs` has just marked everything that was in flight as interrupted,
    // on the reasoning that nothing is running when the app has just started.
    // That is true of a cold start and false of a webview reload -- which
    // happens on every save in dev, and whenever anyone hits refresh. Without
    // this the rows read "failed" while yt-dlp was still writing the file, and
    // their retry button would have started a second download of the same
    // thing into the same folder.
    void attached
      .then(() => (disposed ? null : ipc.listJobs()))
      .then((live) => {
        if (disposed || !live) return;
        dispatch({ type: "reconcile", live });
        // A job started in the last moment before a reload is in no saved
        // history, so everything it said since was held for an id nobody had
        // claimed. It is claimed now.
        for (const job of live) replayEarly(job.id);
      })
      // Not in Tauri, or the command failed. The revived history is a
      // reasonable answer either way; it is only ever an improvement on it.
      .catch(() => undefined)
      .finally(() => {
        reconciledRef.current = true;
        settleReconciled.current();
      });

    return () => {
      disposed = true;
      for (const off of unlisteners) off();
    };
    // `replayEarly` reads only refs and `dispatch`, so the one it closes over
    // at mount is the one there will ever be.
  }, []);

  /**
   * Replays whatever arrived for a job before its id was known -- see
   * `earlyRef` -- once the reducer has a row for it. `row` is that row when
   * the reducer has not rendered it yet, for the announcement's title.
   */
  function replayEarly(id: string, row?: Job) {
    claimedRef.current.add(id);
    const early = earlyRef.current.get(id);
    if (!early) return;
    earlyRef.current.delete(id);
    // Progress before status, so a replayed "completed" is not undone by the
    // progress tick that came before it.
    if (early.progress) dispatch({ type: "progress", payload: early.progress });
    for (const meta of early.metas ?? []) dispatch({ type: "meta", payload: meta });
    if (early.status) {
      dispatch({ type: "status", payload: early.status });
      // The reducer has not re-rendered yet, so `stateRef` may not have this
      // row -- which the announcement needs for the title.
      if (row) {
        stateRef.current = {
          ...stateRef.current,
          byId: { ...stateRef.current.byId, [id]: row },
        };
      }
      announceRef.current(early.status);
    }
  }

  /**
   * Hands a real job to the reducer, then replays whatever arrived for it
   * before its id did. The announcement is replayed too: a job that finished
   * in that gap reached the listener while it had no row, so nothing was said
   * about it.
   */
  const claim = useCallback((placeholderId: string, job: Job) => {
    claimedRef.current.add(job.id);
    // Visible to the announcement at once. A job that ends before the next
    // render used to pass `isKnown`, skip `earlyRef`, and then find no row in
    // `stateRef` -- so its toast was never shown.
    stateRef.current = {
      ...stateRef.current,
      byId: { ...stateRef.current.byId, [job.id]: job },
    };
    dispatch({ type: "started", placeholderId, job });
    replayEarly(job.id, job);
    if (cancelOnClaimRef.current.delete(placeholderId)) {
      dispatch({ type: "cancelRequested", id: job.id });
      void ipc.cancelJob(job.id).catch(() => undefined);
    }
  }, []);

  const beginJob = useCallback((job: JobMeta & { kind: JobKind }) => {
    // Prefixed so it can never be mistaken for -- or collide with -- a backend
    // job id, which is what every other id in this store is.
    const id = `pending:${crypto.randomUUID()}`;
    dispatch({
      type: "added",
      job: {
        id,
        kind: job.kind,
        title: job.title,
        source: job.source,
        detail: job.detail,
        fileKind: job.fileKind,
        state: "queued",
        // Not "queued": nothing is in a queue yet. What is happening is the
        // work before the queue, which is the stage that word exists for.
        stage: "preparing",
        percent: job.resumeProgress?.percent ?? null,
        bytes: job.resumeProgress?.bytes,
        totalBytes: job.resumeProgress?.totalBytes,
        createdAt: Date.now(),
        pending: true,
      },
    });
    return id;
  }, []);

  const discardJob = useCallback((id: string) => {
    dispatch({ type: "discard", id });
  }, []);

  const startDownload = useCallback(
    async (
      request: DownloadRequest,
      meta: JobMeta,
      placeholderId?: string,
      /** What the row becomes if the backend refuses: gone (a pending row was
       *  only ever a promise) or kept (a scheduled row is the user's own). */
      onRefusal: "discard" | "keep" = "discard",
    ) => {
      const pendingId =
        placeholderId ?? beginJob({ kind: "download" as JobKind, ...meta });
      let id: string;
      try {
        id = await ipc.startDownload(request);
      } catch (error) {
        // The row was a promise that this download was starting. It is not, so
        // it goes -- the caller reports why.
        if (onRefusal === "discard") dispatch({ type: "discard", id: pendingId });
        throw error;
      }
      claim(pendingId, {
        id,
        kind: "download" as JobKind,
        title: meta.title,
        source: meta.source,
        state: "queued",
        stage: "queued",
        percent: meta.resumeProgress?.percent ?? null,
        bytes: meta.resumeProgress?.bytes,
        totalBytes: meta.resumeProgress?.totalBytes,
        detail: meta.detail,
        fileKind: meta.fileKind,
        createdAt: Date.now(),
        // Kept so the row can offer a button instead of asking the user to
        // find the link again. It survives a restart with the rest of the
        // history, which is exactly when it is most needed: everything that
        // was in flight when the app closed comes back as failed.
        request,
      });
      return id;
    },
    [beginJob, claim],
  );

  const scheduleDownload = useCallback(
    (request: DownloadRequest, meta: JobMeta, at: number, placeholderId?: string) => {
      // `started` is the reducer's "this row is now that job": it replaces the
      // pending row in place, or adds one when there is none.
      dispatch({
        type: "started",
        placeholderId: placeholderId ?? "",
        job: {
          id: `scheduled:${crypto.randomUUID()}`,
          kind: "download",
          title: meta.title,
          source: meta.source,
          detail: meta.detail,
          fileKind: meta.fileKind,
          state: "scheduled",
          stage: "queued",
          percent: null,
          scheduledAt: at,
          createdAt: Date.now(),
          request,
        },
      });
    },
    [],
  );

  /** Ids a scheduled start is in flight for, so the timer and a "Start now"
   *  click landing together start it once. */
  const startingRef = useRef(new Set<string>());
  /** Scheduled rows the user removed while their start was in flight. The
   *  start still lands -- the backend has the job by then -- so it is
   *  cancelled and its row dropped, instead of reappearing and running. */
  const removedWhileStartingRef = useRef(new Set<string>());

  const startScheduled = useCallback(
    async (id: string) => {
      const row = stateRef.current.byId[id];
      if (row?.state !== "scheduled" || !row.request || startingRef.current.has(id)) return;
      startingRef.current.add(id);
      try {
        // In place: the scheduled row becomes the running job.
        const started = await startDownload(
          row.request,
          { title: row.title, source: row.source, detail: row.detail, fileKind: row.fileKind },
          id,
          "keep",
        );
        if (removedWhileStartingRef.current.has(id)) {
          await ipc.cancelJob(started).catch(() => undefined);
          dispatch({ type: "discard", id: started });
        }
      } catch (error) {
        if (removedWhileStartingRef.current.has(id)) return;
        // Kept, as a failure with a retry button: it is the user's download,
        // and a schedule that silently vanished would be worse than one that
        // says it could not start.
        dispatch({
          type: "added",
          job: {
            ...row,
            state: "failed",
            error: ipc.toAppError(error),
            scheduledAt: undefined,
            missed: undefined,
            endedAt: Date.now(),
          },
        });
        notify("error", describeAppError(ipc.toAppError(error), t));
      } finally {
        startingRef.current.delete(id);
        removedWhileStartingRef.current.delete(id);
      }
    },
    [notify, startDownload, t],
  );

  // The clock. Every fifteen seconds, and whenever the window comes back into
  // focus -- a laptop that slept through 02:00 wakes up to a timer that has
  // not fired yet, and the focus is what catches it at once.
  useEffect(() => {
    const tick = () => {
      const now = Date.now();
      for (const job of selectJobs(stateRef.current)) {
        if (job.state === "scheduled" && !job.missed && (job.scheduledAt ?? 0) <= now) {
          void startScheduled(job.id);
        }
      }
    };
    const timer = window.setInterval(tick, 15_000);
    window.addEventListener("focus", tick);
    tick();
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, [startScheduled]);

  /**
   * Runs a failed, cancelled or interrupted download again.
   *
   * A new job rather than a revived one -- the backend has forgotten the old
   * id, and a row that jumps from "failed" back to "downloading" hides the
   * fact that a second attempt is being made. The old row is removed once the
   * new one exists, so the list does not grow a copy per attempt.
   *
   * Nothing is re-downloaded that does not have to be: both engines continue
   * from the `.part` file the previous attempt left.
   */
  /** Ids whose retry is in flight, readable synchronously: two clicks can land
   *  inside one render, before `state.retrying` has caught up. */
  const retryingRef = useRef(new Set<string>());

  const retry = useCallback(
    async (id: string) => {
      const job = stateRef.current.byId[id];
      if (!job?.request || retryingRef.current.has(id)) return;
      // Until `listJobs` answers, an "interrupted" row may still be running in
      // the backend (a webview reload), and retrying it would start a second
      // download into the same `.part` file.
      if (!reconciledRef.current) {
        await reconciled.current;
        if (stateRef.current.byId[id]?.state !== job.state) return;
      }
      retryingRef.current.add(id);
      dispatch({ type: "retryRequested", id });
      try {
        await startDownload(job.request, {
          title: job.title,
          source: job.source,
          detail: job.detail,
          // What the last attempt learned about the file still holds: it is
          // the same link, and the backend confirms it again either way.
          fileKind: job.fileKind,
          resumeProgress: {
            percent: job.percent,
            bytes: job.bytes,
            totalBytes: job.totalBytes,
          },
        });
        dispatch({ type: "remove", id });
      } catch (error) {
        notify("error", describeAppError(ipc.toAppError(error), t));
      } finally {
        retryingRef.current.delete(id);
        dispatch({ type: "retrySettled", id });
      }
    },
    [notify, startDownload, t],
  );

  const retryFailed = useCallback(async () => {
    const failed = selectJobs(stateRef.current).filter(
      (job) =>
        job.kind === "download" &&
        job.request &&
        (job.state === "failed" || job.state === "cancelled"),
    );
    // One after another rather than all at once: each is a round trip that
    // registers a job, and the backend queues them in this order.
    for (const job of failed.reverse()) await retry(job.id);
  }, [retry]);

  const cancelAll = useCallback(async () => {
    const all = selectJobs(stateRef.current);
    const active = all.filter(
      (job) => !job.pending && (job.state === "running" || job.state === "queued"),
    );
    for (const job of active) dispatch({ type: "cancelRequested", id: job.id });
    for (const job of all) {
      if (job.pending) {
        cancelOnClaimRef.current.add(job.id);
      }
      // A schedule is a download that has not started; cancelling everything
      // includes it. It stays in the list as cancelled, with its retry button.
      if (job.state === "scheduled" && !startingRef.current.has(job.id)) {
        dispatch({
          type: "status",
          payload: { id: job.id, kind: job.kind, state: "cancelled" },
        });
      }
    }
    try {
      await ipc.cancelAllJobs();
    } catch (error) {
      notify("error", describeAppError(ipc.toAppError(error), t));
    }
  }, [notify, t]);

  const addExternalJob = useCallback(
    (
      job: JobMeta & {
        id: string;
        kind: JobKind;
        placeholderId?: string;
        done?: boolean;
        outputPath?: string;
      },
    ) => {
      const done = job.done === true;
      const now = Date.now();
      // No placeholder means no row to replace, which `started` handles by
      // adding one at the top -- the same thing "added" did here before.
      claim(job.placeholderId ?? "", {
        id: job.id,
        kind: job.kind,
        title: job.title,
        source: job.source,
        state: done ? "completed" : "queued",
        stage: done ? "finalizing" : "queued",
        percent: done ? 100 : null,
        outputPath: job.outputPath,
        detail: job.detail,
        fileKind: job.fileKind,
        createdAt: now,
        endedAt: done ? now : undefined,
      });
    },
    [claim],
  );

  /**
   * Stops a job. The row goes quiet at once; the backend's "cancelled" event
   * is what settles it.
   *
   * Unless the backend has no such job. Then no event is ever coming -- the
   * job ended and its last event went missing, or it belonged to a run of the
   * app that is gone -- and the row used to sit on "cancelling" for good, with
   * its button disabled. It is settled here instead, as the cancel the user
   * asked for.
   */
  const cancel = useCallback(
    async (id: string) => {
      dispatch({ type: "cancelRequested", id });
      try {
        await ipc.cancelJob(id);
      } catch (error) {
        const appError = ipc.toAppError(error);
        const job = stateRef.current.byId[id];
        if (appError.kind === "unknownJob" && job) {
          dispatch({
            type: "status",
            payload: { id, kind: job.kind, state: "cancelled" },
          });
          return;
        }
        notify("error", describeAppError(appError, t));
      }
    },
    [notify, t],
  );

  // Reporting rather than rethrowing: the caller is a button on a card with
  // nowhere to put an error, and a rejected promise nobody awaits is silence.
  const reveal = useCallback(
    async (path: string) => {
      try {
        await ipc.revealInFolder(path);
      } catch {
        notify("error", t("open_folder_failed"));
      }
    },
    [notify, t],
  );

  const open = useCallback(
    async (path: string) => {
      try {
        await ipc.openPath(path);
      } catch {
        notify("error", t("open_file_failed"));
      }
    },
    [notify, t],
  );

  announceRef.current = (payload) => {
    if (
      payload.state !== "completed" &&
      payload.state !== "failed" &&
      payload.state !== "cancelled"
    ) {
      return;
    }
    if (announcedRef.current.has(payload.id)) return;

    // Read before the dispatch lands, which is fine -- a title never changes.
    // A job that is not here was cleared from history, and reporting on it
    // would name nothing.
    const job = stateRef.current.byId[payload.id];
    if (!job) return;
    announcedRef.current.add(payload.id);

    const title = shorten(job.title);

    if (payload.state === "completed") {
      const { outputPath } = payload;
      notify("success", t("toast_job_done", { title }), {
        // The result is a file somewhere, and the toast is the only moment the
        // user is told where. `reveal` reports its own failure.
        action: {
          label: t("open_folder"),
          onClick: () => void reveal(outputPath),
        },
      });
      return;
    }

    if (payload.state === "failed") {
      notify(
        "error",
        t("toast_job_failed", {
          title,
          reason: describeAppError(payload.error, t),
        }),
      );
      return;
    }

    notify("info", t("toast_job_cancelled", { title }));
  };

  const value = useMemo<JobsContextValue>(
    () => ({
      state,
      jobs: selectJobs(state),
      beginJob,
      discardJob,
      startDownload,
      scheduleDownload,
      startScheduled,
      addExternalJob,
      cancel,
      cancelAll,
      retry,
      retryFailed,
      remove: async (id) => {
        const job = stateRef.current.byId[id];
        if (job?.state === "completed" && job.outputPath) {
          try {
            const [file] = await ipc.syncOutputs([{ path: job.outputPath, identity: job.outputIdentity }]);
            if (file?.path && file.identity) {
              if (!(await ipc.confirmRemoval(t("trash_output_confirm", { path: file.path })))) return;
              await ipc.trashOutput(file.path, file.identity);
            } else if (!(await ipc.confirmRemoval(t("remove_history_only")))) {
              return;
            }
          } catch {
            notify("error", t("trash_output_failed"));
            return;
          }
        }
        if (startingRef.current.has(id)) removedWhileStartingRef.current.add(id);
        dispatch({ type: "remove", id });
      },
      select: (id) => dispatch({ type: "select", id }),
      clearFinished: () => dispatch({ type: "clearFinished" }),
      reveal,
      open,
    }),
    [
      state,
      notify,
      t,
      beginJob,
      discardJob,
      startDownload,
      scheduleDownload,
      startScheduled,
      addExternalJob,
      cancel,
      cancelAll,
      retry,
      retryFailed,
      reveal,
      open,
    ],
  );

  return <JobsContext.Provider value={value}>{children}</JobsContext.Provider>;
}

export function useJobs() {
  const context = useContext(JobsContext);
  if (!context) {
    throw new Error("useJobs must be used inside <JobsProvider>");
  }
  return context;
}

export type { JobsAction };
