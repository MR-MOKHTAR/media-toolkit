# Media Toolkit

A small desktop app for the two things people actually need to do with a video:
get it, and change it. Download from the web, then compress, trim, convert it,
or pull its audio out.

Built for people who do not want to think about codecs. Every tool is one file
picker, two or three choices, and a button. There is no bitrate field anywhere.

`yt-dlp` and `FFmpeg` ship inside the installer, so nothing else has to be
installed and everything except downloading works offline.

Deno used to ship with them, for the JavaScript runtime yt-dlp wants in order to
answer YouTube's player challenge. It was 95 MB unpacked — two thirds of the
installer — and measuring it against a 4K YouTube video showed `yt-dlp -J`
returning the same 53 formats and choosing the same 1080p H.264 + m4a pair with
it and without it. So it is not bundled. The app looks for `deno`, `node`, `bun`
or `quickjs` on the machine and points yt-dlp at whichever it finds, silently —
nothing is shown about it, because nothing depends on it and downloads work when
it finds none.

## Tools

| | |
|---|---|
| **Download** | Paste a link — any link, and the field takes it in whatever shape it arrived: with a sentence around it, or with no `https://` in front. The form fills itself from the clipboard when it opens. A page goes to yt-dlp, which handles the ~1000 sites it supports and shows the title, channel, duration and thumbnail first. A link that already points at a file — an installer, an archive, a PDF, a direct MP4 — is fetched by the app itself on eight connections, with its real name and exact size shown before you commit; a server that names neither the file nor its type is identified from the file's own first bytes. Video *and* audio pages are fetched the same way: yt-dlp resolves the streams, the app pulls them on eight ranged connections, and FFmpeg merges or encodes — measured at 1.5× a single connection on a healthy line and up to 10× against a throttled one. Audio downloads can keep the original stream or produce MP3, audio-only MP4, M4A or Opus at a chosen bitrate. A link that names a playlist — the whole page, or the `list=` on a single video — asks which you meant, and *Whole playlist* queues every video as its own download, capped at 100. Paste several links at once — one per line, or a message with links in it — and each becomes its own download, identified on its own. Settings can point yt-dlp at a browser's cookies, which is what gets a link behind a login, an age check, or a members-only wall; it is off until you pick one. Every running download shows its size, its speed and how much longer it has. Interrupted downloads resume rather than restart. |
| **File types** | A download is called video or audio only when something says so — a real codec from yt-dlp, a media extension, or the file's own first bytes. Everything else is identified from its magic number, its content type or its name, and lands on the `Files` shelf under its real extension; a file nothing can name is saved as `.bin`. The Video/Audio switch is a request about pages with media on them, never a label for an installer. A link the app's own client cannot place is asked about through yt-dlp first: when yt-dlp's answer is "a plain file" (its Generic extractor's `direct` link), the file is fetched as a file, under the name the link had — not as `<uuid>.unknown_video` in `Video/`, which is what used to happen. Every finished download is checked once more against its bytes. |
| **Compress** | Three things in one place, because they are the same question: quality (Small / Balanced / High), resolution (Original / 1080p / 720p / 480p, with anything at or above the source disabled), and an optional size to land under. The estimated output size updates as you change either of the first two, so the trade is visible before anything runs. |
| **Trim** | Drag two handles over a timeline. Cuts losslessly by default, which is instant; *Exact cut* re-encodes when you need the exact frame you asked for. |
| **Convert** | MP4, MKV, MOV, WebM, MP3, M4A, WAV — one grid, whichever the file needs. When the streams can be copied into the new container the app says so and finishes in about a second. |
| **Extract audio** | The soundtrack of a video, on its own. *Original* copies the track out untouched — instant, and lossless, because the audio inside an MP4 is already a finished AAC file; MP3, M4A and WAV are there for when something downstream insists. The app only offers the lossless option for files whose codec it has a container for. |

Jobs run concurrently and each reports its own progress. FFmpeg work is capped
by a semaphore, so four compressions cannot make the app itself unresponsive —
the MP3 encode at the end of an audio download included. Downloads of different
videos never share partial files, even when their titles match, and the same
link started twice takes turns rather than writing into one file. The app runs
as a single instance: launching it again brings the open window forward.

## Audio choices

Download, Compress, Convert and Extract audio show supported formats and
bitrates directly. Download remembers the last selection. Local tools limit
the rates to the source where possible. Original, WAV and FLAC keep their
own audio settings.

A star marks up to two frequently used options in each group. Format and
bitrate are ranked independently across the last eight successful choices.
An option must occur twice, and recent uses carry more weight. The suggestion
store holds only the format and optional bitrate on this device. In
**Settings › Downloads**, clear the suggestions or turn learning off to erase
them and stop learning. Download defaults and job history are separate.

## Network

Settings › Network holds what every connection agrees on:

- **Proxy** — HTTP or SOCKS5 (`127.0.0.1:10808` for v2rayN's SOCKS port, for
  example), used by yt-dlp and the app's own downloader alike, with a *Test*
  button that checks YouTube answers through it. They have to share it:
  YouTube signs stream URLs for the address that asked for them. Off uses the
  system's own proxy settings.
- **Simultaneous downloads** — 1 to 8, default 4. Lowering it never stops a
  running download; the new limit applies as they finish.
- **Speed limit** — for all downloads together, so the rest of the connection
  stays usable. yt-dlp's own transfers are held to the same figure.

These are stored in `settings.json` with the library settings.

A download that fails, is cancelled, or is cut off by the app closing keeps its
`.part` file and comes back with a **Download again** button beside it. Pressing
it continues from where the transfer stopped — both engines resume, so a
download that died at 95% costs seconds rather than starting over.

## Where files go

Everything the app produces lands in one folder it owns —
`~/Downloads/MediaToolkit` — sorted into `Video`, `Audio`, `Files`,
`Compressed`, `Trimmed`, and `Converted`. Extracted audio joins audio downloads
on the `Audio` shelf — both are audio files this app made, and which tool
produced one is not what anybody looks for it under.
Nothing is written loose into Downloads beside your own files.

Settings moves that folder, flattens it into a single directory, or switches the
editing tools back to writing next to the file they opened. The choice is stored
in `settings.json`, so it survives a restart; picking a folder on a tool screen
still overrides it for that one job.

## Languages

English, Persian, and Arabic, with full RTL. Inter and Vazirmatn are bundled as
variable fonts — no network request at runtime, and mixed strings like
`دانلود clip_final.mp4` render correctly per character from a single stack. Both
are SIL OFL.

Timecodes, sizes, and file paths stay in ASCII digits and LTR even in RTL
layouts, because Persian digits in an `mm:ss` field are unreadable.

## Development

```sh
bun install
bun run tauri dev
```

The first build downloads yt-dlp and FFmpeg into `src-tauri/binaries/`
(~215 MB unpacked). After that they are cached; `build.rs` re-fetches only when
the pinned URL in `src-tauri/tools.lock.json` changes.

```sh
bun run build          # typecheck + bundle the frontend
bun run check:i18n     # locale parity, placeholders, unused keys
cargo test             # from src-tauri/
bun run tauri build    # installers
```

Environment variables for the build:

- `DOWNLOADER_SKIP_TOOL_FETCH=1` — never touch the network (airgapped dev)
- `DOWNLOADER_FORCE_TOOL_FETCH=1` — re-download the tools, ignoring the cache

## Auto-update

Installed copies check `releases/latest/download/latest.json` via the Tauri
updater plugin and verify downloads against the public key embedded in
`src-tauri/tauri.conf.json`.

- **Signing key:** kept locally at `~/.tauri/mediatoolkit.key` — never commit
  the private key to the repository.
- **Repository secrets:** `.github/workflows/release.yml` expects
  `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` so CI
  can sign each bundle and merge `latest.json` across the matrix jobs.
- **Publishing:** tag builds create a *draft* release. Installed apps only see
  the update once that draft release is published, because GitHub only serves
  `releases/latest/download/latest.json` from a published release.

## Layout

```
src/
  app/            routing — a state machine, not a router (7 screens, no URLs)
  lib/            ipc.ts is the single Tauri boundary
  components/     ui primitives, layout, feedback
  features/
    downloads/    download screen
    media/        components/MediaToolForm.tsx is the form; tools/ is the
                  four tools as data — controls, readiness, request
    tools/        the shape every tool screen shares: a conversation
    chat/         the thread, the message bubbles, the composer at its foot
                  and the draft -- a tool's form as the app's reply
    jobs/         job queue, reducer, persistence
    settings/
  i18n/locales/   en, fa, ar
src-tauri/src/
  binaries.rs     tool resolution: app data dir -> bundled resources -> PATH,
                  plus the optional JS runtime lookup
  download.rs     URL normalisation, engine choice, and the yt-dlp engine
  direct.rs       the HTTP engine: parallel ranges, resume, any file type
  filetype.rs     what a file is: magic numbers, extensions, content types,
                  and the name it should be saved under
  network.rs      proxy, speed limit and download slots, live and persisted
  ratelimit.rs    the one token bucket every transfer shares
  muxed.rs        the fast path: yt-dlp resolves, direct.rs fetches, ffmpeg
                  merges or encodes -- and declines anything fragmented or live
  library.rs      the app's storage folder and its per-tool layout
  jobs.rs         job registry, cancellation, CPU/network semaphores
  process.rs      spawn + concurrent stdout/stderr drain
  media/          probe, ffmpeg runner, and the four operations
```

Every tool is a conversation. Its history is the thread, oldest first: what
was sent (a link, a file) and the job that came of it, with its progress,
result and next actions. A link pasted into the composer, or a file attached
or dropped anywhere on the window, opens the tool's form as the app's reply;
starting it turns that reply into the job's own message. The sidebar's
*Recent* list jumps to any of the latest jobs.

The background is a choice of five pictures — Aurora, Silk, Cosmos, Girih
and Mesh — in Settings › General. Each is a WebGL shader in *Full* (Girih is
CSS line art in every mode), animated CSS in *Light*, and the same CSS held
still with effects *Off*, so the window is never a flat colour.

The four ffmpeg tools share one form. `MediaToolScreen` draws the form — file,
preview, controls, output folder, run — and each tool in `features/media/tools/`
contributes only its own controls, its readiness rule, and the request it
builds. Adding a tool is a file there and a line in `tools/index.ts`.

## Licensing

The bundled FFmpeg is the **GPL** configuration, because that is the build that
includes libx264 and libx265 — without them, compress and convert have
nothing to encode with.

Distributing this app together with that FFmpeg makes the combined distribution
GPL-3.0-or-later, so **this project is licensed GPL-3.0-or-later** — see
[`LICENSE`](LICENSE). Relicensing would mean first swapping the bundled FFmpeg
for an LGPL build, which has no H.264/H.265 encoder.

See [`src-tauri/resources/THIRD-PARTY.md`](src-tauri/resources/THIRD-PARTY.md)
for the source offer and the exact builds shipped. The URL, SHA-256, and size of
every bundled binary is recorded in `src-tauri/binaries/.tools.json` at build
time.
