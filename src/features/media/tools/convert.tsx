import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowRightLeft, Zap } from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  MediaToolConfig,
  MediaToolContext,
} from "../components/MediaToolForm";
import { AudioBitrate, AudioFormats } from "../../AudioChoices";
import { presetOf, rateOptions } from "../../audioPreferences";
import { sourceKbps } from "../components/AudioOptions";
import { SectionLabel } from "../../../components/ui/Card";
import { RangeSlider } from "../components/RangeSlider";
import { Segmented } from "../../../components/ui/Segmented";
import { cn } from "../../../lib/cn";
import { formatCount } from "../../../lib/format";
import { extensionOf } from "../../../lib/mediaKind";
import { defaultOutputName } from "../useMediaJob";

const VIDEO_FORMATS = ["mp4", "mkv", "mov", "webm"];
const AUDIO_FORMATS = ["mp3", "m4a", "opus", "flac", "wav"];
const ANIMATION_FORMATS = ["gif"];

interface ConvertState {
  bitrate: number;
  format: string;
  range: { start: number; end: number } | null;
}

interface ConvertPreview {
  video: "copy" | "encode" | "none";
  audio: "copy" | "encode" | "none";
  droppedSubtitles: number;
}

type Kind = "video" | "audio" | "animation";
const kindOf = (format: string): Kind =>
  VIDEO_FORMATS.includes(format)
    ? "video"
    : ANIMATION_FORMATS.includes(format)
      ? "animation"
      : "audio";

const ANIMATION_DEFAULT_SECS = 8;

function ConvertControls({ path, info, state, setState, language }: MediaToolContext<ConvertState>) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<ConvertPreview | null>(null);
  const set = (patch: Partial<ConvertState>) => setState((current) => ({ ...current, ...patch }));
  const kind = kindOf(state.format);
  const ceiling = sourceKbps(info?.audio);
  const rate = kind === "audio" ? rateOptions(state.format, state.bitrate, ceiling)?.bitrateKbps ?? 0 : 0;

  useEffect(() => {
    if (!path || !info) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    void invoke<ConvertPreview>("convert_preview", {
      path,
      format: state.format,
      audio: rateOptions(state.format, rate, ceiling),
      maxHeight: undefined,
      fps: kind === "animation" ? 12 : undefined,
    })
      .then((value) => !cancelled && setPreview(value))
      .catch(() => !cancelled && setPreview(null));
    return () => {
      cancelled = true;
    };
  }, [path, info, state.format, kind, rate, ceiling]);

  const noVideo = Boolean(info && !info.video);
  useEffect(() => {
    if (noVideo && kind !== "audio") set({ format: AUDIO_FORMATS[0] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noVideo, kind]);

  useEffect(() => {
    if (kind === "animation" && info && state.range === null) {
      set({ range: { start: 0, end: Math.min(info.durationSecs, ANIMATION_DEFAULT_SECS) } });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, info]);

  if (!info) return null;

  return (
    <div className="flex flex-col gap-3.5">
      {info.video && (
        // Four and one, so the five columns line up with the audio row below.
        <div className="grid grid-cols-5 gap-2">
          {(
            [
              ["format_video", VIDEO_FORMATS, "col-span-4"],
              ["format_animation", ANIMATION_FORMATS, ""],
            ] as const
          ).map(([label, formats, span]) => (
            <div key={label} className={cn("flex min-w-0 flex-col gap-2", span)}>
              <SectionLabel>{t(label)}</SectionLabel>
              <Segmented
                label={t(label)}
                value={state.format}
                onChange={(format) => set({ format })}
                options={formats.map((value) => ({ value, label: value.toUpperCase() }))}
              />
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-col gap-2">
        <SectionLabel>{t("format_audio")}</SectionLabel>
        <AudioFormats
          label={t("format_audio")}
          options={AUDIO_FORMATS.map((value) => ({ value, label: value.toUpperCase() }))}
          value={state.format}
          onChange={(format) => set({ format })}
        />
      </div>
      {kind === "audio" && state.format !== "wav" && state.format !== "flac" && (
        <AudioBitrate value={rate} ceiling={ceiling} onChange={(bitrate) => set({ bitrate })} />
      )}

      {kind === "animation" && state.range && info.durationSecs > 0 && (
        <RangeSlider
          durationSecs={info.durationSecs}
          start={state.range.start}
          end={state.range.end}
          onChange={(start, end) => set({ range: { start, end } })}
        />
      )}

      {preview && (
        <WhatHappens
          preview={preview}
          kind={kind}
          same={extensionOf(path ?? "") === state.format ? state.format.toUpperCase() : null}
          language={language}
        />
      )}
    </div>
  );
}

function WhatHappens({
  preview,
  kind,
  same,
  language,
}: {
  preview: ConvertPreview;
  kind: Kind;
  /** The format's name, when the file is already in it. */
  same: string | null;
  language: string;
}) {
  const { t } = useTranslation();
  const instant = preview.video !== "encode" && preview.audio !== "encode";
  const message =
    kind === "animation"
      ? t("convert_will_animation")
      : instant
        ? t("instant_copy")
        : preview.video === "encode" && preview.audio === "encode"
          ? t("convert_will_both")
          : preview.video === "encode"
            ? preview.audio === "copy"
              ? t("convert_will_video_only")
              : t("convert_will_both")
            : t("convert_will_audio_only");

  // "Instant" is true of turning an MP4 into an MP4 and says nothing useful.
  if (same && instant) {
    return <p className="text-xs text-warning-text">{t("convert_same_format", { format: same })}</p>;
  }

  return (
    <div className="flex flex-col gap-1">
      <p
        className={
          instant && kind !== "animation"
            ? "flex items-center gap-1.5 text-xs font-medium text-success-text"
            : "flex items-center gap-1.5 text-xs text-fg-muted"
        }
      >
        {instant && kind !== "animation" ? (
          <Zap size={13} className="shrink-0" />
        ) : (
          <ArrowRightLeft size={13} className="shrink-0" />
        )}
        {message}
      </p>
      {preview.droppedSubtitles > 0 && (
        <p className="text-xs text-warning-text">
          {t("convert_drops_subtitles", { subs: formatCount(preview.droppedSubtitles, language) })}
        </p>
      )}
    </div>
  );
}

export const convertTool: MediaToolConfig<ConvertState> = {
  kind: "convert",
  command: "start_convert",
  requires: "media",
  initialState: {
    bitrate: 0,
    format: "mp4",
    range: null,
  },
  perFile: { range: null },
  Controls: ConvertControls,
  isReady: ({ state }) =>
    kindOf(state.format) !== "animation" || state.range === null || state.range.end > state.range.start,
  toRequest: ({ path, state, info }) => {
    const stem = defaultOutputName(path);
    const kind = kindOf(state.format);
    const audio = rateOptions(state.format, state.bitrate, sourceKbps(info?.audio));
    const range = kind === "animation" ? state.range : null;
    return {
      args: {
        input: path,
        outputName: stem,
        format: state.format,
        audio,
        quality: kind === "video" ? "high" : undefined,
        maxHeight: undefined,
        width: kind === "animation" ? 480 : undefined,
        fps: kind === "animation" ? 12 : undefined,
        startSecs: range?.start,
        endSecs: range?.end,
      },
      title: `${stem}.${state.format}`,
      detail: audio ? `${state.format.toUpperCase()} ${audio.bitrateKbps}k` : state.format.toUpperCase(),
      audioPreset: kind === "audio" ? presetOf(state.format, audio?.bitrateKbps) : undefined,
    };
  },
};
