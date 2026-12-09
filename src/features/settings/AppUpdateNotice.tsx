import { useMemo } from "react";
import { ArrowUpCircle, Download, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button, IconButton } from "../../components/ui/Button";
import { useAppUpdate } from "../../hooks/useAppUpdate";
import { APP_VERSION } from "../../lib/appVersion";
import { cn } from "../../lib/cn";
import { releaseNoteItems } from "../../lib/releaseNotes";
import { isActiveJob } from "../jobs/types";
import { useJobs } from "../jobs/useJobs";
import { formatReleaseDate, VersionCompare } from "./updateParts";

/** Changes listed on the card; the rest wait behind "See all details". */
const NOTICE_NOTE_LIMIT = 3;

/**
 * The card a background check raises when a new version is out. Non-modal and
 * pinned to the bottom corner so it never blocks work in progress; it stays
 * until the user acts on it. How often it may appear is capped in
 * `useAppUpdate` (AUTO_NOTICE_MIN_INTERVAL_MS).
 */
export function AppUpdateNotice() {
  const { t, i18n } = useTranslation();
  const { jobs } = useJobs();
  const {
    noticeOpen,
    dialogOpen,
    update,
    currentVersion,
    dismissNotice,
    openDialog,
    installUpdate,
  } = useAppUpdate();

  const notes = useMemo(() => releaseNoteItems(update?.body), [update?.body]);
  const releaseDate = useMemo(
    () => formatReleaseDate(update?.date, i18n.language),
    [update?.date, i18n.language],
  );

  if (!noticeOpen || dialogOpen || !update) return null;

  const fromVersion = currentVersion || APP_VERSION || update.currentVersion;
  const shown = notes.slice(0, NOTICE_NOTE_LIMIT);
  const hasMore = notes.length > shown.length;

  const startUpdate = () => {
    openDialog();
    // With downloads running, leave the choice to the dialog, which warns
    // that installing will stop them.
    if (!jobs.some(isActiveJob)) void installUpdate();
  };

  return (
    <section
      role="status"
      aria-labelledby="app-update-notice-title"
      className={cn(
        "pointer-events-auto flex w-[min(24rem,calc(100vw-2rem))] flex-col overflow-hidden",
        "rounded-xl border border-line bg-surface shadow-(--shadow-panel)",
        "animate-[scale-in_var(--duration-base)_var(--ease-out-quart)]",
      )}
    >
      <header className="flex items-start gap-3 px-4 pt-4">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
          <ArrowUpCircle size={19} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 pt-0.5">
          <h2 id="app-update-notice-title" className="text-sm font-semibold text-fg">
            {t("update_notice_title")}
          </h2>
          <p className="truncate text-xs text-fg-muted">
            {releaseDate
              ? t("update_notice_released", { date: releaseDate })
              : t("update_notice_ready")}
          </p>
        </div>
        <IconButton label={t("close")} onClick={dismissNotice} className="-me-1.5 -mt-1.5">
          <X size={15} />
        </IconButton>
      </header>

      <div className="flex flex-col gap-3 px-4 pt-3.5">
        <VersionCompare from={fromVersion} to={update.version} />

        {shown.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-fg-muted">
              {t("update_release_notes")}
            </span>
            <ul className="flex flex-col gap-1 text-[0.8125rem] leading-relaxed text-fg-soft">
              {shown.map((item) => (
                <li key={item} className="flex items-start gap-2">
                  <span
                    aria-hidden="true"
                    className="mt-[0.55em] size-1 shrink-0 rounded-full bg-accent"
                  />
                  <span dir="auto" className="line-clamp-1 min-w-0">
                    {item}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <footer className="flex items-center gap-2 px-4 pb-4 pt-4">
        <button
          type="button"
          onClick={openDialog}
          className="me-auto rounded-sm text-xs font-medium text-accent transition-opacity hover:opacity-80"
        >
          {hasMore
            ? t("update_view_more", { count: notes.length - shown.length })
            : t("update_view_details")}
        </button>
        <Button variant="secondary" size="sm" onClick={dismissNotice}>
          {t("update_later")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          icon={<Download size={14} />}
          onClick={startUpdate}
        >
          {t("update_now")}
        </Button>
      </footer>
    </section>
  );
}
