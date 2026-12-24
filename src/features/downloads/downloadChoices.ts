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

/**
 * The stretch of the video the two clock fields name, or null while they do not
 * name one: unreadable, back to front, or past the end of the video.
 */
export function sectionOf(
  section: { start: string; end: string },
  durationSecs: number | null,
): { startSecs: number; endSecs: number } | null {
  const startSecs = secondsOf(section.start);
  const endSecs = secondsOf(section.end);
  if (startSecs === null || endSecs === null || endSecs <= startSecs) return null;
  // A second over is the rounding of the length itself.
  if (durationSecs && endSecs > durationSecs + 1) return null;
  return { startSecs, endSecs };
}

/** The language a caption code is in: `en` for `en-US` and `en-orig`. */
const baseLang = (code: string) => code.split("-")[0].toLowerCase();

/**
 * Caption languages, the likely ones first.
 *
 * The list arrives in alphabetical order and a popular video has dozens, so the
 * first few were Arabic, Bulgarian and Czech for everybody. What was picked last
 * time comes first, then the interface's language and the app's other two.
 */
export function rankLanguages(available: string[], chosen: string[], interfaceLang: string): string[] {
  const favourites = [baseLang(interfaceLang), "fa", "en", "ar"];
  const rank = (code: string) => {
    if (chosen.includes(code)) return -1;
    const index = favourites.indexOf(baseLang(code));
    return index < 0 ? favourites.length : index;
  };
  // `sort` is stable, so equals keep the order they came in.
  return [...available].sort((a, b) => rank(a) - rank(b));
}

export function secondsOf(text: string): number | null {
  const parts = text.trim().replace(/[٫,]/g, ".").split(":");
  if (parts.length === 0 || parts.length > 3 || parts.some((p) => p === "")) return null;
  const numbers = parts.map(Number);
  if (numbers.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return numbers.reduce((total, n) => total * 60 + n, 0);
}
