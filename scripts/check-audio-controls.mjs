// Run with bun scripts/check-audio-controls.mjs
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { convertTool } from "../src/features/media/tools/convert";
import { extractAudioTool } from "../src/features/media/tools/extractAudio";
import { compressTool } from "../src/features/media/tools/compress";
import { AudioFormatPicker } from "../src/features/downloads/components/MediaChoices";
import { rememberAudio } from "../src/features/audioPreferences";

let raw = null;
Object.defineProperty(globalThis, "localStorage", { value: {
  getItem: (key) => key === "downloader-language" ? "fa" : raw,
  setItem: (_, value) => { raw = value; },
} });
await import("../src/i18n");

const draw = () => renderToStaticMarkup(createElement(AudioFormatPicker, {
  settings: { audioFormat: "mp3", audioBitrate: 96 },
  summary: null, durationSecs: 3600, language: "fa", update: () => {},
}));
assert.equal(draw().includes("★"), false);
rememberAudio({ format: "mp3", bitrateKbps: 96 });
rememberAudio({ format: "mp3", bitrateKbps: 128 });
rememberAudio({ format: "opus", bitrateKbps: 96 });
assert.equal(draw().split("★").length - 1, 2);

const info = { audio: { codec: "opus", bitRate: 160000 }, durationSecs: 300, sizeBytes: 6000000, video: null };
for (const tool of [convertTool, extractAudioTool, compressTool]) {
  const state = {
    ...tool.initialState, format: "mp3", bitrate: 96, audioMp4: false, audioLevel: "custom",
    audio: { codec: "mp3", bitrateKbps: 96, channels: "auto", sampleRate: null },
  };
  const ctx = { state, path: "sample.opus", info, language: "fa", setState: () => {}, folderRow: null };
  const html = renderToStaticMarkup(createElement(tool.Controls, ctx));
  assert.equal(html.split("★").length - 1, 2);
  assert(!html.includes("320k"));
  const req = tool.toRequest(ctx);
  assert.equal(req.args.audio.bitrateKbps, 96);
  assert.deepEqual(req.audioPreset, { format: "mp3", bitrateKbps: 96 });
}
console.log("Audio controls passed in all four tools");
