import type { AudioFormatChoice, CodecPref, MediaSummary } from "../jobs/types";
import type { DownloadQuality } from "./useDownloadSettings";

export function videoSize(
  summary: MediaSummary | null,
  quality: DownloadQuality,
  codec: CodecPref,
): number | null {
  if (!summary || summary.heights.length === 0) return null;
  const option =
    quality === "best"
      ? summary.heights[0]
      : summary.heights.find((h) => String(h.height) === quality);
  if (!option) return null;
  if (codec === "compatible") return option.compatibleSizeBytes ?? null;
  if (codec === "small") return option.sizeBytes ? Math.round(option.sizeBytes * 0.55) : null;
  return option.sizeBytes;
}

const MP3_VBR_KBPS = 245;

export function audioSizeBytes(
  summary: MediaSummary | null,
  durationSecs: number | null,
  format: AudioFormatChoice,
  bitrate = 0,
): number | null {
  const tracks = summary?.audio ?? [];
  const best = tracks[0];
  const aac = tracks.find((track) => track.codec === "aac");
  const bySeconds = (kbps: number) =>
    durationSecs && durationSecs > 0 ? Math.round((kbps * 1000 * durationSecs) / 8) : null;

  if (format !== "original" && bitrate) return bySeconds(bitrate);
  switch (format) {
    case "original":
      return best?.sizeBytes ?? null;
    case "mp4":
      return bySeconds(192);
    case "m4a":
      return aac?.sizeBytes ?? bySeconds(192);
    case "opus":
      return tracks.find((t) => t.codec === "opus")?.sizeBytes ?? bySeconds(160);
    case "mp3":
      return bySeconds(MP3_VBR_KBPS);
  }
}

export function audioDetail(format: AudioFormatChoice, kbps: number): string {
  if (format === "original") return "t:audio_format_original";
  const name = format === "opus" ? "Opus" : format.toUpperCase();
  return kbps ? `${name} ${kbps}k` : name;
}

export function clockOf(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function secondsOf(text: string): number | null {
  const parts = text.trim().replace(/[٫,]/g, ".").split(":");
  if (parts.length === 0 || parts.length > 3 || parts.some((p) => p === "")) return null;
  const numbers = parts.map(Number);
  if (numbers.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return numbers.reduce((total, n) => total * 60 + n, 0);
}
