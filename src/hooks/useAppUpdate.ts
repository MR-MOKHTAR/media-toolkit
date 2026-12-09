/**
 * Whole-app auto-updater state and background scheduler.
 *
 * Kept as a small module-level store driven by `useSyncExternalStore` rather
 * than a per-component hook so the scheduler mounted in `App.tsx`, the
 * Settings panel and the update dialog all read and mutate the same cached
 * `Update` handle.
 */
import { useEffect, useSyncExternalStore } from "react";

import i18n from "../i18n";
import { APP_VERSION } from "../lib/appVersion";
import * as ipc from "../lib/ipc";
import type { AppUpdate, AppUpdateDownloadEvent } from "../lib/ipc";
import type { ToastAction, ToastType } from "../types/feedback";

const AUTO_CHECK_STORAGE_KEY = "downloader-update-autocheck";
const SKIPPED_VERSION_STORAGE_KEY = "downloader-update-skipped";
const LAST_NOTICE_STORAGE_KEY = "downloader-update-last-notice";

/**
 * Shortest gap between two automatic "new version" notices. Releases can land
 * several times a day; without this cap every one of them would interrupt the
 * user. A manual "Check for updates" in Settings ignores it and always shows
 * an available update. Change this one constant to widen or narrow the cap
 * (e.g. `48 * 60 * 60 * 1000` for every two days).
 */
export const AUTO_NOTICE_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Delay the first background check until the window has settled and startup
 *  IPC (tool status, job reconciliation) is out of the way. */
const INITIAL_CHECK_DELAY_MS = 15_000;
const PERIODIC_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type UpdateNotifier = (
  type: ToastType,
  message: string,
  options?: { action?: ToastAction },
) => void;

export interface AppUpdateState {
  currentVersion: string | null;
  checking: boolean;
  update: AppUpdate | null;
  availableVersion: string | null;
  dialogOpen: boolean;
  installing: boolean;
  installed: boolean;
  downloaded: number;
  downloadTotal: number | null;
  error: string | null;
  autoCheck: boolean;
  skippedVersion: string | null;
  /** The non-modal "new version" card raised by a background check. */
  noticeOpen: boolean;
}

function readAutoCheck(): boolean {
  try {
    const stored = localStorage.getItem(AUTO_CHECK_STORAGE_KEY);
    if (stored === "false" || stored === "0") return false;
  } catch {
    // Fall back to enabled when storage is unavailable.
  }
  return true;
}

function writeAutoCheck(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_CHECK_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Preference still applies for the current session.
  }
}

function readSkippedVersion(): string | null {
  try {
    const stored = localStorage.getItem(SKIPPED_VERSION_STORAGE_KEY);
    return stored && stored.trim() ? stored.trim() : null;
  } catch {
    return null;
  }
}

function writeSkippedVersion(version: string | null): void {
  try {
    if (version) {
      localStorage.setItem(SKIPPED_VERSION_STORAGE_KEY, version);
    } else {
      localStorage.removeItem(SKIPPED_VERSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage failures; the session still remembers the skipped version.
  }
}

function readLastNoticeAt(): number | null {
  try {
    const stored = Number(localStorage.getItem(LAST_NOTICE_STORAGE_KEY));
    return Number.isFinite(stored) && stored > 0 ? stored : null;
  } catch {
    return null;
  }
}

function writeLastNoticeAt(at: number): void {
  try {
    localStorage.setItem(LAST_NOTICE_STORAGE_KEY, String(at));
  } catch {
    // Without storage the cap only holds for this session.
  }
}

/** Whether the automatic notice may show now. A timestamp in the future
 *  (the clock was moved back) counts as elapsed so it cannot block for days. */
function autoNoticeAllowed(now = Date.now()): boolean {
  const last = readLastNoticeAt();
  if (last === null || last > now) return true;
  return now - last >= AUTO_NOTICE_MIN_INTERVAL_MS;
}

let state: AppUpdateState = {
  currentVersion: APP_VERSION || null,
  checking: false,
  update: null,
  availableVersion: null,
  dialogOpen: false,
  installing: false,
  installed: false,
  downloaded: 0,
  downloadTotal: null,
  error: null,
  autoCheck: readAutoCheck(),
  skippedVersion: readSkippedVersion(),
  noticeOpen: false,
};

const listeners = new Set<() => void>();
let notifier: UpdateNotifier | null = null;
let inflightCheck: Promise<void> | null = null;
/** Upgraded to true if a manual click lands while a background check is in
 *  flight, so the user still gets the dialog or status toast when it ends. */
let inflightManual = false;
/** Ensures an automatic check toasts at most once per version per session. */
let notifiedVersion: string | null = null;

function setState(
  patch:
    | Partial<AppUpdateState>
    | ((current: AppUpdateState) => Partial<AppUpdateState>),
): void {
  const next = typeof patch === "function" ? patch(state) : patch;
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): AppUpdateState {
  return state;
}

async function loadCurrentVersion(): Promise<void> {
  if (!ipc.isTauriEnv()) return;
  try {
    const version = await ipc.getAppVersion();
    if (version) {
      setState({ currentVersion: version });
    }
  } catch {
    // Keep the build-time APP_VERSION fallback.
  }
}

export function openDialog(): void {
  if (!state.update) return;
  setState({ dialogOpen: true, noticeOpen: false, error: null });
}

export function dismissNotice(): void {
  setState({ noticeOpen: false });
}

export function closeDialog(): void {
  // Keep the modal open while a download or install is running so progress
  // and any failure cannot vanish behind the user's back.
  if (state.installing) return;
  setState({ dialogOpen: false });
}

export function skipVersion(): void {
  const version = state.update?.version ?? state.availableVersion;
  if (version) {
    writeSkippedVersion(version);
  }
  setState({
    skippedVersion: version ?? state.skippedVersion,
    dialogOpen: false,
    noticeOpen: false,
  });
}

export function setAutoCheck(enabled: boolean): void {
  writeAutoCheck(enabled);
  setState({ autoCheck: enabled });
}

export function checkForUpdate(opts?: { manual?: boolean }): Promise<void> {
  if (!ipc.isTauriEnv()) return Promise.resolve();
  const manual = Boolean(opts?.manual);

  if (!manual) {
    if (!state.autoCheck) return Promise.resolve();
    // Once an update is cached, stop periodic re-checks for the rest of the session.
    if (state.update) return Promise.resolve();
  }

  if (inflightCheck) {
    if (manual) inflightManual = true;
    return inflightCheck;
  }

  inflightManual = manual;

  const request = (async () => {
    setState(manual ? { checking: true, error: null } : { checking: true });
    try {
      const result = await ipc.checkAppUpdate();
      const isManual = inflightManual;

      if (result) {
        const previous = state.update;
        if (previous && previous !== result) {
          void previous.close().catch(() => undefined);
        }

        setState({
          update: result,
          availableVersion: result.version,
          currentVersion: state.currentVersion ?? result.currentVersion,
          installed: false,
          error: null,
        });

        if (isManual) {
          // A manual check always shows what it found, whatever the cap says.
          setState({ dialogOpen: true, noticeOpen: false });
        } else if (
          state.skippedVersion !== result.version &&
          notifiedVersion !== result.version &&
          !state.dialogOpen &&
          autoNoticeAllowed()
        ) {
          notifiedVersion = result.version;
          writeLastNoticeAt(Date.now());
          setState({ noticeOpen: true });
        }
      } else {
        const previous = state.update;
        if (previous) {
          void previous.close().catch(() => undefined);
        }

        setState({
          update: null,
          availableVersion: null,
          noticeOpen: false,
        });

        if (isManual) {
          notifier?.("success", i18n.t("update_up_to_date"));
        }
      }
    } catch {
      if (inflightManual) {
        notifier?.("error", i18n.t("update_check_failed"));
      }
    } finally {
      inflightCheck = null;
      inflightManual = false;
      setState({ checking: false });
    }
  })();

  inflightCheck = request;
  return request;
}

export async function installUpdate(): Promise<void> {
  const update = state.update;
  if (!ipc.isTauriEnv() || !update || state.installing) return;

  setState({
    installing: true,
    installed: false,
    downloaded: 0,
    downloadTotal: null,
    error: null,
  });

  try {
    await update.downloadAndInstall((event: AppUpdateDownloadEvent) => {
      if (event.event === "Started") {
        setState({
          downloadTotal: event.data.contentLength ?? null,
          downloaded: 0,
        });
      } else if (event.event === "Progress") {
        setState((current) => ({
          downloaded: current.downloaded + event.data.chunkLength,
        }));
      } else if (event.event === "Finished") {
        setState((current) => ({
          downloaded: current.downloadTotal ?? current.downloaded,
        }));
      }
    });

    // On Windows the passive installer exits the app on its own.
    // On Linux and macOS the app stays running until the user restarts it.
    setState({ installing: false, installed: true });
  } catch (err) {
    setState({
      installing: false,
      installed: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function restartApp(): Promise<void> {
  if (!ipc.isTauriEnv()) return;
  try {
    await ipc.relaunchApp();
  } catch (err) {
    setState({
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const ACTIONS = {
  checkForUpdate,
  openDialog,
  closeDialog,
  dismissNotice,
  skipVersion,
  installUpdate,
  restartApp,
  setAutoCheck,
} as const;

export function useAppUpdate() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...snapshot, ...ACTIONS };
}

/**
 * Mounts the background update schedule once at the app shell: checks 15 s
 * after launch and every 6 hours afterwards while auto-check is enabled and
 * no update has been cached yet. Does nothing outside Tauri.
 */
export function useAppUpdateScheduler(notify: UpdateNotifier): void {
  const { autoCheck, update } = useAppUpdate();
  const hasUpdate = Boolean(update);

  useEffect(() => {
    notifier = notify;
    return () => {
      if (notifier === notify) notifier = null;
    };
  }, [notify]);

  useEffect(() => {
    if (!ipc.isTauriEnv()) return;
    void loadCurrentVersion();
  }, []);

  useEffect(() => {
    if (!ipc.isTauriEnv() || !autoCheck || hasUpdate) return;

    const initialTimer = window.setTimeout(() => {
      void checkForUpdate({ manual: false });
    }, INITIAL_CHECK_DELAY_MS);
    const interval = window.setInterval(() => {
      void checkForUpdate({ manual: false });
    }, PERIODIC_CHECK_INTERVAL_MS);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [autoCheck, hasUpdate]);
}
