import type { FileKind } from "../../lib/fileKind";

/** One unit of background work. Downloads and media operations are the same
 *  shape, so the queue, the job list and the progress UI are written once. */
export type JobKind =
  | "download"
  | "compress"
  | "trim"
  | "convert"
  | "extractAudio";

export type JobState =
  /** Waiting for a time the user chose. No backend job exists yet: the row
   *  holds the request, and the store starts it when the time comes. */
  | "scheduled"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

/** What the job is doing. `merging` and `finalizing` exist because those phases
 *  sit at 100% for a while, and a stuck bar needs an explanation. */
export type JobStage =
  | "queued"
  | "preparing"
  | "downloading"
  | "merging"
  | "encoding"
  | "finalizing";

/** Mirrors the Rust `AppError` tagged union, so failures can be translated
 *  rather than dumping Rust text into a toast. Every `kind` here is asserted
 *  against its serialized spelling in `error.rs`'s tests: a variant that drifts
 *  falls through `describeAppError` to a generic "something went wrong". */
export type AppError =
  | { kind: "toolMissing"; tool: string }
  | { kind: "invalidInput"; field: string; reason: string }
  | { kind: "spawn"; tool: string; message: string }
  | { kind: "tool"; tool: string; code: number | null; tail: string }
  | { kind: "io"; path: string; message: string }
  | { kind: "cancelled" }
  | { kind: "unknownJob"; id: string }
  | { kind: "network"; message: string };

export interface JobProgress {
  id: string;
  kind: JobKind;
  /** null means indeterminate; show a spinner, not a number. */
  percent: number | null;
  stage: JobStage;
  /** Bytes per second. A number, not a formatted string: both download engines
   *  report one and `formatSpeed` writes it, so they cannot disagree about
   *  units on two rows of the same list. */
  speed: number | null;
  /** ffmpeg's realtime multiplier -- 2 means "twice as fast as playback". A
   *  different quantity from `speed` and written differently ("2.0×"), which is
   *  why it is a separate field rather than more overloading of one. */
  encodeRate: number | null;
  etaSecs: number | null;
  bytes: number | null;
  totalBytes: number | null;
}

/** A job the backend is still running. Mirrors Rust's `JobSummary`; it is all
 *  the registry knows about a job, which is enough to draw a row for one the
 *  webview lost track of. */
export interface JobSummary {
  id: string;
  kind: JobKind;
  title: string;
}

export type JobStatusEvent = { id: string; kind: JobKind } & (
  | { state: "queued" }
  | { state: "running" }
  | { state: "completed"; outputPath: string }
  | { state: "failed"; error: AppError }
  | { state: "cancelled" }
);

/**
 * What a download turned out to be, sent by the backend the moment its engine
 * knows -- which is after the job has started, and often before the form's own
 * probe would have. Mirrors `JobMetaEvent` in jobs.rs.
 */
export interface JobMetaEvent {
  id: string;
  kind: JobKind;
  /** Set for a media download: which of the two it is. */
  media: "video" | "audio" | null;
  /** Set for a file fetched verbatim: its name as saved, extension included. */
  fileName: string | null;
  contentType: string | null;
  /** What the source calls itself, for a job that started under its URL. */
  title: string | null;
  /** The short side of the picture actually fetched (1080 for 1080p). */
  resolution?: number | null;
}

/** What kind of file a job is producing, as far as anything knows yet.
 *
 *  `unknown` is a real answer rather than a missing one: it is what a download
 *  says while nothing has looked at the link successfully, and it is drawn as
 *  such instead of being rounded to "video". It lasts until the backend's
 *  `JobMetaEvent` -- or the finished file -- says otherwise. */
export type JobFileKind = FileKind | "unknown";

export interface Job {
  id: string;
  kind: JobKind;
  /** File name or media title -- what the user recognises it by. */
  title: string;
  /** Input path or source URL. */
  source: string;
  outputPath?: string;
  outputIdentity?: string;
  /** Everything needed to run this download again, kept so a failed or
   *  interrupted one has a button rather than a note telling the user to paste
   *  the link a second time. Downloads only: a media job's input is a file on
   *  disk that may not be there any more, and re-running one silently is a
   *  worse offer than re-opening the tool. */
  request?: DownloadRequest;
  state: JobState;
  stage: JobStage;
  percent: number | null;
  /** Bytes per second, for downloads. */
  speed?: number;
  /** ffmpeg's realtime multiplier, for the encoding tools. */
  encodeRate?: number;
  etaSecs?: number;
  bytes?: number;
  totalBytes?: number;
  error?: AppError;
  createdAt: number;
  endedAt?: number;
  /** Kind-specific detail for the metadata line: "1080p", "Balanced", "MP3". */
  detail?: string;
  /** What the file is, when that was known before it existed: from the form's
   *  probe when the job started, or from the backend once its engine looked.
   *  Absent on rows written by builds that did not record it, which fall back
   *  to reading the title and the detail line. */
  fileKind?: JobFileKind;
  /** When a scheduled row starts, as epoch milliseconds. */
  scheduledAt?: number;
  /** A scheduled row whose time passed while the app was closed. It is not
   *  started on its own at launch -- a download meant for a night-time
   *  internet package must not fire at nine in the morning -- and waits for
   *  "Start now" instead. */
  missed?: boolean;
  /** Set on a row that was still running when the app last closed, so it
   *  says "Interrupted" rather than a reasonless "Failed" -- and so a webview
   *  reload can tell it apart from a job that genuinely ended this session.
   *  Cleared by the next status the row receives. */
  interrupted?: boolean;
  /** A row that exists before the backend has handed back an id.
   *
   *  Pressing the button closes the form, and everything between that and a
   *  real job is a round trip: a probe that can spawn yt-dlp, the library
   *  folder, then the command itself. That is a second or two of an empty list
   *  where something was just started, which reads as the press not having
   *  landed -- so the row is drawn first and given its id afterwards.
   *
   *  Never persisted, never cancellable (there is nothing to cancel yet), and
   *  replaced in place -- same position in the list -- the moment the real job
   *  exists. If the request never gets that far the row is dropped and the
   *  failure is a toast, which is where it would have been reported anyway. */
  pending?: boolean;
  /** What the list keys this row on, when that is not the job's own id.
   *
   *  A job that replaced a pending row keeps the pending row's id here. The id
   *  is the one thing that really changes when a placeholder becomes a job, and
   *  a changed React key is a different element: the row would animate out
   *  while an identical one animated in, which is precisely the flicker the
   *  placeholder exists to avoid. Keyed on this, it is one element that fills
   *  itself in. Unique for the same reason job ids are -- it was one. */
  rowKey?: string;
}

export interface DownloadRequest {
  url: string;
  outputDir: string;
  outputName?: string;
  mediaType: "video" | "audio";
  quality?: string;
  /** What an audio download ends up as: `original` keeps the stream the site
   *  served, `mp3` re-encodes it. Absent means `mp3` -- which is what every
   *  build before this one did, and what the requests stored on the retry
   *  button of an older failed download still mean. */
  audioFormat?: "original" | "mp3";
  /** Which browser to borrow cookies from, in yt-dlp's own spelling. Absent
   *  means none, which is the default and what every earlier build did. The
   *  backend validates it against its own list before it reaches a command
   *  line -- see `BROWSERS` in download.rs. */
  cookiesFrom?: string;
  /** File the result on the library shelf that matches what it turns out to
   *  be, decided by the backend once it has looked at the link. Sent whenever
   *  the user has not picked a folder themselves; `outputDir` is then only the
   *  fallback. Absent means no, as it does on requests stored by older builds. */
  autoFolder?: boolean;
  /** Which engine to use. `auto` -- what every screen sends -- lets the backend
   *  decide from one HTTP request: a page goes to yt-dlp, a link that already
   *  points at the file goes to the direct downloader. */
  mode?: "auto" | "media" | "file";
  /** Whether a video page's streams may be fetched on many connections rather
   *  than by yt-dlp on one. Absent means yes. Stored with the download
   *  preferences and carried on the request so a retry runs the way the
   *  original did. */
  parallel?: boolean;
  /** The form's video choice. Supersedes `quality`, which older stored
   *  requests still carry and the backend still reads. */
  video?: VideoPrefs;
  /** The form's audio choice. Supersedes `audioFormat`. */
  audio?: AudioPrefs;
  subtitles?: { langs: string[]; embed: boolean };
  /** Title and artist tags (and chapters, on yt-dlp's path). Absent = yes. */
  embedMetadata?: boolean;
  /** The page's thumbnail as cover art. Absent = yes for audio, no for video. */
  embedThumbnail?: boolean;
  /** Cut SponsorBlock's sponsor segments out. YouTube only. */
  sponsorBlock?: boolean;
  /** Download only this stretch, in seconds. */
  section?: { startSecs: number; endSecs: number };
  /** A folder inside the destination, e.g. the playlist's name. */
  subfolder?: string;
}

/** How the codec is weighed against resolution. Mirrors `formats::CodecPref`. */
export type CodecPref = "auto" | "compatible" | "small";

export interface VideoPrefs {
  /** "best", or the short side: "2160", "1080", ... */
  quality: string;
  codec: CodecPref;
  container: "mp4" | "mkv";
}

/** What an audio download ends up as. Mirrors `formats::AudioFormat`. */
export type AudioFormatChoice = "original" | "m4a" | "opus" | "mp3";

export interface AudioPrefs {
  format: AudioFormatChoice;
  /** MP3 only; absent is LAME's best VBR. */
  bitrateKbps?: number;
}

/** What a media page offers. Mirrors `formats::MediaSummary`. */
export interface MediaSummary {
  heights: HeightOption[];
  audio: AudioOption[];
  subtitles: { lang: string; name: string | null }[];
  autoCaptions: string[];
  chapters: number;
  isLive: boolean;
  hasVideo: boolean;
  suggestsAudio: boolean;
}

export interface HeightOption {
  height: number;
  fps: number;
  hdr: boolean;
  sizeBytes: number | null;
  compatibleSizeBytes: number | null;
}

export interface AudioOption {
  codec: string;
  bitrate: number | null;
  sizeBytes: number | null;
  language: string | null;
  original: boolean;
}

/** One shelf in the app's library folder. Mirrors `library::Slot` in Rust; a
 *  download splits by what it produced, which is why "video" and "audio" are
 *  here rather than a single "download". */
export type LibrarySlot =
  | "video"
  /** Audio the app produced: a download asked for as audio, and a track lifted
   *  out of a video. Both are audio files, and which tool made one is not what
   *  anybody looks for it under. */
  | "audio"
  /** Anything fetched verbatim that is not video or audio. */
  | "files"
  | "compressed"
  | "trimmed"
  | "converted";

/** Which shelf each tool writes to. Kept beside the type so adding a tool has
 *  exactly one place to answer "where does its output go". */
export const SLOT_FOR_KIND: Record<Exclude<JobKind, "download">, LibrarySlot> = {
  compress: "compressed",
  trim: "trimmed",
  convert: "converted",
  extractAudio: "audio",
};

export interface LibraryInfo {
  /** Where files are being written now. */
  root: string;
  /** `<Downloads>/Media Toolkit`, for the "reset" affordance. */
  defaultRoot: string;
  isDefault: boolean;
  /** One subfolder per tool inside the root. */
  organizeByTool: boolean;
  /** Media tools default to the source file's folder instead of the library. */
  saveNextToInput: boolean;
}

/** What a pasted link turned out to be. `media` is a page yt-dlp extracts
 *  from; `file` is a link that already points at the bytes. */
export type UrlKind = "media" | "file";

export interface UrlInfo {
  kind: UrlKind;
  /** The video's title, or the file's name. */
  title: string;
  /** The channel, or -- for a file -- its content type. */
  uploader: string | null;
  durationSecs: number | null;
  thumbnail: string | null;
  /** The link is a playlist page in its own right. */
  isPlaylist: boolean;
  /** The link is a video that also names a playlist -- the `list=` on a
   *  `watch?v=…&list=…`. Read off the URL, so it costs nothing; the playlist
   *  itself is only walked if the user asks for it. */
  inPlaylist: boolean;
  /** How many videos the playlist holds, when the page said. Never known for
   *  `inPlaylist`, where nothing has looked yet. */
  entryCount: number | null;
  /** Known ahead of time only for a file. */
  sizeBytes: number | null;
  /** Whether an interrupted download of this link continues rather than
   *  restarts. */
  resumable: boolean;
  /** What a media page offers: resolutions with sizes, audio tracks,
   *  subtitles. Null for a file and for pages that list no formats. */
  media: MediaSummary | null;
}

/** One video in a playlist, ready to be queued as its own download. */
export interface PlaylistEntry {
  url: string;
  title: string;
  durationSecs: number | null;
  thumbnail: string | null;
}

export interface PlaylistListing {
  /** The playlist's own name, for the folder it can be saved into. */
  title: string | null;
  entries: PlaylistEntry[];
  /** How many the playlist holds, before the cap. */
  total: number;
  /** Whether `entries` is short of `total`, so the form can say so rather than
   *  quietly starting the first hundred of a thousand. */
  truncated: boolean;
}

/** Mirrors `tray::TraySettings`. */
export interface TraySettings {
  /** The close button hides the window into the tray instead of quitting. */
  closeToTray: boolean;
  /** False when the tray icon could not be created, so the switch does nothing. */
  available: boolean;
}

/** Mirrors `network::NetworkSettings`: what every connection agrees on. */
export interface NetworkSettings {
  /** `socks5h://127.0.0.1:10808`, `http://127.0.0.1:10809`, or null for the
   *  system's own proxy settings. */
  proxy: string | null;
  /** How many downloads run at once. */
  maxDownloads: number;
  /** Bytes per second for all downloads together, or null for no limit. */
  speedLimit: number | null;
}

export interface ProxyTest {
  latencyMs: number;
}

/** What measuring the connection found. Speeds are bytes per second. */
export interface SpeedTest {
  bytesPerSecond: number;
  /** The best second of the test. */
  peakBytesPerSecond: number;
  latencyMs: number;
}

export interface ToolStatus {
  ytdlp: boolean;
  ffmpeg: boolean;
  ffprobe: boolean;
  /** What yt-dlp reports, or null if it will not run. */
  ytdlpVersion: string | null;
}

export interface UpdateResult {
  previous: string | null;
  current: string;
  /** False when the download turned out to be the version already installed. */
  changed: boolean;
}


export const isActiveJob = (job: Job) =>
  job.state === "queued" || job.state === "running";

/** Work that is not over: running, waiting its turn, or waiting for its time. */
export const isOpenJob = (job: Job) => isActiveJob(job) || job.state === "scheduled";
