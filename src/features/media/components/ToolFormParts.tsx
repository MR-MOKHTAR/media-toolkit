import type { ReactNode } from "react";
import { Folder, Upload, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useNavigation, type SettingsSection } from "../../../app/navigation";
import { Badge } from "../../../components/ui/Badge";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../lib/cn";
import { fileNameOf, formatBytes, formatDuration } from "../../../lib/format";
import {
  MEDIA_KIND_ICON,
  MEDIA_KIND_TINT,
  mediaKindOfPath,
  type MediaKind,
} from "../../../lib/mediaKind";
import type { MediaInfo } from "../useMediaFile";

export function FileDropZone({
  path,
  info,
  loading,
  isDragging,
  onBrowse,
}: {
  path: string | null;
  info: MediaInfo | null;
  loading: boolean;
  isDragging: boolean;
  onBrowse: () => void;
}) {
  const { t } = useTranslation();

  if (!path) {
    return (
      <button
        type="button"
        onClick={onBrowse}
        data-autofocus
        className={cn(
          "flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-6 py-7",
          "transition-colors duration-(--duration-fast)",
          isDragging
            ? "border-accent bg-accent-soft"
            : "border-line bg-surface-soft hover:border-line-strong hover:bg-surface-hover",
        )}
      >
        <Upload
          size={19}
          className={cn("text-fg-muted", isDragging && "text-accent")}
        />
        <span className="text-sm font-medium text-fg">{t("drop_file")}</span>
        <span className="text-xs text-fg-muted">{t("or_browse")}</span>
      </button>
    );
  }

  const kind: MediaKind = info
    ? info.video
      ? "video"
      : "audio"
    : mediaKindOfPath(path);
  const Icon = MEDIA_KIND_ICON[kind];

  return (
    <div
      className={cn(
        "flex items-center gap-3 rounded-lg border bg-surface-soft p-3",
        isDragging ? "border-accent bg-accent-soft" : "border-line",
      )}
    >
      <span
        className={cn(
          "flex size-10 shrink-0 items-center justify-center rounded-md",
          MEDIA_KIND_TINT[kind],
        )}
      >
        <Icon size={17} />
      </span>
      <div className="min-w-0 flex-1">
        {/* Each line reads, and is cut, in its own direction, but starts on the
            card's side: a flex row places it, and its own `dir` lays it out. */}
        <div className="flex">
          <p dir="auto" className="min-w-0 truncate text-sm font-medium text-fg" title={path}>
            {fileNameOf(path)}
          </p>
        </div>
        <div className="flex">
          <p className="text-xs text-fg-muted tnum" dir={loading ? "auto" : "ltr"}>
            {loading
              ? t("reading_file")
              : info
                ? [
                    info.video
                      ? `${info.video.width}×${info.video.height}`
                      : null,
                    formatDuration(info.durationSecs),
                    formatBytes(info.sizeBytes, "en"),
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : "—"}
          </p>
        </div>
      </div>
      <Button variant="ghost" size="sm" onClick={onBrowse}>
        {t("change")}
      </Button>
    </div>
  );
}

const ROW =
  "flex items-center gap-3 rounded-md border border-line bg-surface ps-3.5 pe-1.5 py-1.5";

export function OutputFolderRow({
  folder,
  label,
  onChoose,
}: {
  folder: string;
  label?: string;
  onChoose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div dir="ltr" className={ROW}>
      <Folder size={16} className="shrink-0 text-fg-muted" />
      <span
        dir={label ? "auto" : undefined}
        className="min-w-0 flex-1 truncate text-sm text-fg-soft"
        title={folder}
      >
        {label ?? (folder || t("select_location"))}
      </span>
      <Button variant="ghost" size="sm" onClick={onChoose}>
        {t("change")}
      </Button>
    </div>
  );
}

export function PreferenceRow({
  icon,
  label,
  value,
  section,
  onBeforeLeave,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  section: SettingsSection;
  onBeforeLeave?: () => void;
}) {
  const { t } = useTranslation();
  const { go } = useNavigation();

  return (
    <div className={ROW}>
      <span className="shrink-0 text-fg-muted">{icon}</span>
      <span className="shrink-0 text-sm text-fg-soft">{label}</span>
      <span
        dir="ltr"
        className="min-w-0 truncate text-sm font-medium text-fg"
        title={value}
      >
        {value}
      </span>
      <Button
        variant="ghost"
        size="sm"
        className="ms-auto shrink-0"
        onClick={() => {
          onBeforeLeave?.();
          go({ name: "settings", section });
        }}
      >
        {t("settings")}
      </Button>
    </div>
  );
}

/**
 * The one action of a tool card: full width at the foot of the card, carrying
 * the tool's own mark so it reads as "do this tool" rather than a generic OK.
 */
export function RunButton({
  label,
  icon: Icon,
  disabled,
  onClick,
}: {
  label: string;
  icon?: LucideIcon;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant="primary"
      size="lg"
      disabled={disabled}
      onClick={onClick}
      icon={Icon ? <Icon size={18} strokeWidth={2} /> : undefined}
      className="w-full"
    >
      {label}
    </Button>
  );
}

export function InstantBadge({ text }: { text: string }) {
  return <Badge tone="success">{text}</Badge>;
}
