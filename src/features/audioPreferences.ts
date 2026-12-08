// Only output choices belong here. Never store job identifiers, paths, URLs,
// timestamps or media metadata in the suggestion history.
export const AUDIO_BITRATES = [32, 48, 64, 96, 128, 160, 192, 256, 320] as const;
export const ENCODED_FORMATS = ["mp3", "mp4", "m4a", "opus"] as const;
const FORMATS = [...ENCODED_FORMATS, "original", "flac", "wav"] as const;
export interface AudioPreset {
  format: (typeof FORMATS)[number];
  bitrateKbps?: number;
}

const KEY = "media-toolkit-audio-suggestions-v1";
const LIMIT = 8;

export function presetOf(format: unknown, bitrateKbps: unknown): AudioPreset | undefined {
  const known = FORMATS.find((candidate) => candidate === format);
  if (!known) return undefined;
  if (bitrateKbps == null || bitrateKbps === 0) return { format: known };
  if (!ENCODED_FORMATS.some((value) => value === known)) return undefined;
  const rate = AUDIO_BITRATES.find((candidate) => candidate === bitrateKbps);
  return rate ? { format: known, bitrateKbps: rate } : undefined;
}

interface Preferences {
  enabled: boolean;
  recent: AudioPreset[];
}

export function preferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (saved?.enabled === false) return { enabled: false, recent: [] };
    if (Array.isArray(saved?.recent)) {
      const recent: AudioPreset[] = [];
      for (const item of saved.recent.slice(-LIMIT)) {
        const valid = presetOf(item?.format, item?.bitrateKbps);
        if (valid) recent.push(valid);
      }
      return { enabled: true, recent };
    }
  } catch {
    // Unavailable storage must never interrupt a job.
  }
  return { enabled: true, recent: [] };
}

export function resetPreferences(enabled: boolean): boolean {
  try {
    if (enabled) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify({ enabled: false }));
    return true;
  } catch {
    return false;
  }
}

export function rememberAudio(preset: AudioPreset) {
  const choice = presetOf(preset.format, preset.bitrateKbps);
  const { enabled, recent } = preferences();
  if (!enabled || !choice) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ recent: [...recent, choice].slice(-LIMIT) }));
  } catch {
    // A full store must not turn a successful job into a failure.
  }
}

// Rank each field independently. A format can be popular across several
// rates, and a rate can be popular across several formats.
export function frequentChoices<T extends string | number>(
  values: (T | undefined)[],
  available: readonly T[],
): T[] {
  const scores = new Map<T, { count: number; score: number; last: number }>();
  values.forEach((value, index) => {
    if (value === undefined || !available.includes(value)) return;
    const entry = scores.get(value) ?? { count: 0, score: 0, last: 0 };
    entry.count++;
    entry.score += index + 1;
    entry.last = index;
    scores.set(value, entry);
  });
  return [...scores].filter(([, entry]) => entry.count >= 2)
    .sort(([, a], [, b]) => b.score - a.score || b.last - a.last)
    .slice(0, 2).map(([value]) => value);
}

export function rateOptions(format: string, rate: number, ceiling: number | null) {
  if (!["mp3", "m4a", "opus"].includes(format) || !AUDIO_BITRATES.some((value) => value === rate) || (ceiling !== null && rate > ceiling)) {
    return undefined;
  }
  return { bitrateKbps: rate, channels: rate <= 64 ? "mono" : "auto" };
}
