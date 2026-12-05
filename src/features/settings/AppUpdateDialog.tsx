import { useMemo } from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  Loader2,
  RotateCw,
  XCircle,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { ProgressBar } from "../../components/ui/ProgressBar";
import { useAppUpdate } from "../../hooks/useAppUpdate";
import { APP_VERSION } from "../../lib/appVersion";
import { formatBytes, formatPercent } from "../../lib/format";
import { isActiveJob } from "../jobs/types";
import { useJobs } from "../jobs/useJobs";

function formatReleaseDate(raw: string | undefined, language: string): string | null {
  if (!raw?.trim()) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(language, {
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(parsed);
  } catch {
    return null;
  }
}

export function AppUpdateDialog() {
  const { t, i18n } = useTranslation();
  const { jobs } = useJobs();
  const {
    currentVersion,
    update,
    dialogOpen,
    installing,
    installed,
    downloaded,
    downloadTotal,
    error,
    closeDialog,
    skipVersion,
    installUpdate,
    restartApp,
  } = useAppUpdate();

  const hasRunningJobs = useMemo(() => jobs.some(isActiveJob), [jobs]);
  const releaseDate = useMemo(
    () => formatReleaseDate(update?.date, i18n.language),
    [update?.date, i18n.language],
  );

  if (!dialogOpen || !update) return null;

  const fromVersion = currentVersion || APP_VERSION || update.currentVersion;
  const toVersion = update.version;
  const percent =
    downloadTotal && downloadTotal > 0
      ? Math.min(100, Math.floor((downloaded / downloadTotal) * 100))
      : null;

  const progressBytes = downloadTotal
    ? `${formatBytes(downloaded, i18n.language)} / ${formatBytes(downloadTotal, i18n.language)}`
    : downloaded > 0
      ? formatBytes(downloaded, i18n.language)
      : "";

  const footer = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {installed ? (
        <>
          <Button variant="secondary" size="sm" onClick={closeDialog}>
            {t("update_later")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={<RotateCw size={14} />}
            onClick={() => void restartApp()}
          >
            {t("update_restart_now")}
          </Button>
        </>
      ) : error && !installing ? (
        <>
          <Button
            variant="ghost"
            size="sm"
            className="me-auto"
            onClick={skipVersion}
          >
            {t("update_skip_version")}
          </Button>
          <Button variant="secondary" size="sm" onClick={closeDialog}>
            {t("update_later")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={<RotateCw size={14} />}
            onClick={() => void installUpdate()}
          >
            {t("try_again")}
          </Button>
        </>
      ) : (
        <>
          {!installing && (
            <Button
              variant="ghost"
              size="sm"
              className="me-auto"
              onClick={skipVersion}
            >
              {t("update_skip_version")}
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            disabled={installing}
            onClick={closeDialog}
          >
            {t("update_later")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={installing}
            icon={
              installing ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Download size={14} />
              )
            }
            onClick={() => void installUpdate()}
          >
            {t("update_install_and_restart")}
          </Button>
        </>
      )}
    </div>
  );

  return (
    <Modal
      open={dialogOpen}
      onOpenChange={(next) => {
        if (!next) closeDialog();
      }}
      keepOnOutsideClick={installing}
      title={t("update_dialog_title")}
      description={releaseDate ?? undefined}
      icon={<ArrowUpCircle size={18} className="shrink-0 text-accent" />}
      footer={footer}
    >
      {/* Keep the version arrow LTR in every locale so "1.9.0 -> 1.10.0" never reverses. */}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span
          dir="ltr"
          className="inline-flex items-center gap-2 rounded-md border border-line bg-surface-soft px-2.5 py-1 text-xs tnum"
        >
          <span className="text-fg-muted">v{fromVersion}</span>
          <span aria-hidden="true" className="text-fg-muted">
            →
          </span>
          <span className="font-semibold text-accent">v{toVersion}</span>
        </span>
      </div>

      {hasRunningJobs && !installing && !installed && (
        <div className="flex items-start gap-2.5 rounded-lg border border-warning/35 bg-warning/10 px-3.5 py-2.5 text-xs leading-relaxed text-fg">
          <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning-text" />
          <span>{t("update_active_jobs_warning")}</span>
        </div>
      )}

      {update.body?.trim() ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-fg-muted">
            {t("update_release_notes")}
          </span>
          <div
            dir="auto"
            className="max-h-60 overflow-y-auto whitespace-pre-wrap rounded-lg border border-line bg-surface-soft p-3.5 text-sm leading-relaxed text-fg-soft"
          >
            {update.body.trim()}
          </div>
        </div>
      ) : null}

      {installing && (
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface-soft p-3.5">
          <div className="flex items-center gap-2 text-sm font-medium text-fg">
            <Loader2 size={15} className="shrink-0 animate-spin text-accent" />
            <span>
              {percent === 100 ? t("update_installing") : t("update_downloading")}
            </span>
          </div>
          <ProgressBar percent={percent} label={t("update_downloading")} />
          {(progressBytes || percent !== null) && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-fg-muted tnum">
              <span>{progressBytes}</span>
              {percent !== null && (
                <span>{formatPercent(percent, i18n.language)}</span>
              )}
            </div>
          )}
        </div>
      )}

      {installed && (
        <div className="flex items-center gap-2.5 rounded-lg border border-success/35 bg-success/10 px-3.5 py-2.5 text-sm text-success-text">
          <CheckCircle2 size={16} className="shrink-0" />
          <span>{t("update_ready_to_restart")}</span>
        </div>
      )}

      {error && !installing && (
        <div className="flex items-start gap-2.5 rounded-lg border border-danger/35 bg-danger/10 px-3.5 py-3 text-sm text-danger-text">
          <XCircle size={16} className="mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="font-medium">{t("update_install_failed")}</p>
            <pre
              dir="ltr"
              className="max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-surface/60 px-2.5 py-1.5 font-mono text-xs text-fg-soft"
            >
              {error}
            </pre>
          </div>
        </div>
      )}
    </Modal>
  );
}
