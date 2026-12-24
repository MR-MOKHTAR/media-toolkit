import { useEffect, useState, type ReactNode } from "react";
import { Captions, Check, Clock3 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Field, SectionLabel } from "../../../components/ui/Card";
import { CheckRow } from "../../../components/ui/CheckRow";
import { Disclosure } from "../../../components/ui/Disclosure";
import { Select } from "../../../components/ui/Select";
import { TextInput } from "../../../components/ui/TextInput";
import { cn } from "../../../lib/cn";
import { formatBytes, formatCount } from "../../../lib/format";
import { AudioBitrate, AudioFormats } from "../../AudioChoices";
import type { MediaSummary } from "../../jobs/types";
import {
  audioSizeBytes,
  clockOf,
  rankLanguages,
  sectionOf,
  videoSize,
} from "../downloadChoices";
import {
  AUDIO_FORMATS,
  QUALITIES,
  qualityLabel,
  type DownloadSettings,
} from "../useDownloadSettings";

/** Caption languages shown before "more". */
const LANGUAGES_SHOWN = 6;

type Update = <K extends keyof DownloadSettings>(key: K, value: DownloadSettings[K]) => void;

export function VideoQualityPicker({
  summary,
  settings,
  update,
  language,
}: {
  summary: MediaSummary | null;
  settings: DownloadSettings;
  update: Update;
  language: string;
}) {
  const { t } = useTranslation();
  const size = videoSize(summary, settings.quality, settings.codec);

  return (
    <Field
      className="gap-1.5"
      label={t("video_quality")}
      htmlFor="download-video-quality"
      hint={size ? <bdi>≈ {formatBytes(size, language)}</bdi> : undefined}
    >
      <Select
        className="h-11"
        id="download-video-quality"
        value={settings.quality}
        onChange={(quality) => update("quality", quality)}
        options={QUALITIES.map((value) => ({
          value,
          label: qualityLabel(value, t("quality_best_short")),
        }))}
      />
    </Field>
  );
}

export function AudioFormatPicker({
  summary,
  durationSecs,
  settings,
  update,
  language,
}: {
  summary: MediaSummary | null;
  durationSecs: number | null;
  settings: DownloadSettings;
  update: Update;
  language: string;
}) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <SectionLabel>{t("audio_format")}</SectionLabel>
        <AudioFormats
          label={t("audio_format")}
          value={settings.audioFormat}
          onChange={(format) => update("audioFormat", format)}
          options={AUDIO_FORMATS.map((format) => {
            const bytes = audioSizeBytes(summary, durationSecs, format, settings.audioBitrate);
            return {
              value: format,
              label: t(`audio_choice_${format}`),
              hint: bytes ? `≈ ${formatBytes(bytes, language)}` : undefined,
            };
          })}
        />
      </div>
      {settings.audioFormat !== "original" && (
        <AudioBitrate
          className="@2xl:col-span-full"
          value={settings.audioBitrate}
          onChange={(rate) => update("audioBitrate", rate)}
        />
      )}
    </>
  );
}

export function MoreOptions({
  mediaType,
  summary,
  durationSecs,
  settings,
  update,
  section,
  onSectionChange,
  folderRow,
}: {
  mediaType: "video" | "audio";
  summary: MediaSummary | null;
  durationSecs: number | null;
  settings: DownloadSettings;
  update: Update;
  section: { start: string; end: string } | null;
  onSectionChange: (section: { start: string; end: string } | null) => void;
  folderRow?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const video = mediaType === "video";
  const [allLanguages, setAllLanguages] = useState(false);

  const available = [
    ...(summary?.subtitles.map((sub) => sub.lang) ?? []),
    ...(summary?.autoCaptions ?? []),
  ].filter((lang, index, all) => all.indexOf(lang) === index);
  // Ranked by what was chosen when the list appeared, not by each click in it:
  // a language must not jump to the front from under the pointer.
  const [chosenBefore] = useState(settings.subtitleLangs);
  const ranked = available.length > 0
    ? rankLanguages(available, chosenBefore, i18n.language)
    : ["fa", "en", "ar"];
  const subtitleChoices = allLanguages ? ranked : ranked.slice(0, LANGUAGES_SHOWN);
  const hiddenLanguages = ranked.length - subtitleChoices.length;

  const summaryLine = [
    video && settings.subtitleLangs.length > 0
      ? `${t("subtitles")}: ${settings.subtitleLangs.join(", ")}`
      : null,
    section ? t("section_short") : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const toggleLang = (lang: string) =>
    update(
      "subtitleLangs",
      settings.subtitleLangs.includes(lang)
        ? settings.subtitleLangs.filter((other) => other !== lang)
        : [...settings.subtitleLangs, lang],
    );

  return (
    <Disclosure
      label={t("more_options")}
      summary={summaryLine || undefined}
      open={settings.advancedOpen}
      onOpenChange={(open) => update("advancedOpen", open)}
    >
      {folderRow}

      {video && (!summary || available.length > 0) && (
        <div className="flex flex-col gap-2">
          <p className="flex items-center gap-1.5 text-sm font-medium text-fg-soft">
            <Captions size={15} className="shrink-0" />
            {t("subtitles")}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {subtitleChoices.map((lang) => {
              const on = settings.subtitleLangs.includes(lang);
              return (
                <button
                  key={lang}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggleLang(lang)}
                  className={cn(
                    "flex items-center gap-1 rounded-sm border px-2.5 py-1 text-xs transition-colors duration-(--duration-fast)",
                    on
                      ? "border-accent bg-accent-soft font-medium text-accent"
                      : "border-line bg-surface text-fg-soft hover:border-line-strong",
                  )}
                >
                  {on && <Check size={12} strokeWidth={2.5} className="shrink-0" />}
                  <span dir="ltr">{languageName(lang)}</span>
                </button>
              );
            })}
            {hiddenLanguages > 0 && (
              <button
                type="button"
                onClick={() => setAllLanguages(true)}
                className="rounded-sm px-2 py-1 text-xs font-medium text-accent transition-colors duration-(--duration-fast) hover:bg-accent-soft"
              >
                {t("subtitles_more", { languages: formatCount(hiddenLanguages, i18n.language) })}
              </button>
            )}
          </div>
        </div>
      )}

      {video && durationSecs !== null && durationSecs > 0 && (
        <SectionRange durationSecs={durationSecs} section={section} onChange={onSectionChange} />
      )}
    </Disclosure>
  );
}

function SectionRange({
  durationSecs,
  section,
  onChange,
}: {
  durationSecs: number;
  section: { start: string; end: string } | null;
  onChange: (section: { start: string; end: string } | null) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(section ?? { start: "0:00", end: clockOf(durationSecs) });
  useEffect(() => {
    if (section) setDraft(section);
  }, [section]);

  const valid = sectionOf(draft, durationSecs) !== null;

  return (
    <div className="flex flex-col gap-2">
      <CheckRow
        label={t("section_label")}
        hint={t("section_hint")}
        checked={section !== null}
        onChange={(on) => onChange(on ? draft : null)}
      />
      {section && (
        <div className="flex flex-wrap items-center gap-2 ps-7">
          <Clock3 size={14} className="shrink-0 text-fg-muted" />
          {(["start", "end"] as const).map((key) => (
            <TextInput
              key={key}
              size="sm"
              dir="ltr"
              aria-label={t(key === "start" ? "section_from" : "section_to")}
              value={draft[key]}
              onChange={(event) => {
                const next = { ...draft, [key]: event.target.value };
                setDraft(next);
                onChange(next);
              }}
              className={cn("w-24 text-center tnum", !valid && "border-danger")}
            />
          ))}
          {!valid && <span className="text-xs text-danger-text">{t("section_invalid")}</span>}
        </div>
      )}
    </div>
  );
}

function languageName(code: string): string {
  try {
    const name = new Intl.DisplayNames([code], { type: "language" }).of(code);
    return name && name !== code ? name : code;
  } catch {
    return code;
  }
}
