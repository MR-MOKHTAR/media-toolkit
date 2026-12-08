import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  preferences, rememberAudio, resetPreferences, frequentChoices, presetOf, rateOptions, AUDIO_BITRATES,
} from "../src/features/audioPreferences.ts";
import { audioDetail, audioSizeBytes } from "../src/features/downloads/downloadChoices.ts";

let raw;
beforeEach(() => {
  raw = null;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: () => raw,
    setItem: (_, value) => { raw = value; },
    removeItem: () => { raw = null; },
  } });
});

const example = { format: "opus", bitrateKbps: 96 };

test("formats and rates qualify independently with no fixed starting suggestion", () => {
  assert.deepEqual(frequentChoices([], AUDIO_BITRATES), []);
  rememberAudio(example);
  rememberAudio({ format: "opus", bitrateKbps: 128 });
  rememberAudio({ format: "mp3", bitrateKbps: 96 });
  const { recent } = preferences();
  assert.deepEqual(frequentChoices(recent.map((p) => p.format), ["mp3", "opus"]), ["opus"]);
  assert.deepEqual(frequentChoices(recent.map((p) => p.bitrateKbps), AUDIO_BITRATES), [96]);
  assert.deepEqual(frequentChoices(recent.map((p) => p.bitrateKbps), [32, 48, 64]), []);
});

test("shows up to two repeated choices and gives recent choices more weight", () => {
  const values = [128, 128, 128, 64, 64, 320, 320, 48];
  assert.deepEqual(frequentChoices(values, AUDIO_BITRATES), [320, 64]);
  assert.deepEqual(frequentChoices(values, [48, 64, 128]), [64, 128]);
});

test("automatic quality counts toward the format only", () => {
  rememberAudio(presetOf("m4a", undefined));
  rememberAudio(presetOf("m4a", 0));
  assert.deepEqual(preferences().recent, [{ format: "m4a" }, { format: "m4a" }]);
  assert.equal(presetOf("wav", 128), undefined);
});

test("local audio rates respect the source and never affect video or lossless output", () => {
  for (const format of ["wav", "original", "flac", "mp4", "mkv"]) {
    assert.equal(rateOptions(format, 128, null), undefined);
  }
  assert.equal(rateOptions("mp3", 320, 128), undefined);
  assert.equal(rateOptions("opus", 0, 192), undefined);
  assert.deepEqual(rateOptions("m4a", 160, 192), { bitrateKbps: 160, channels: "auto" });
  assert.deepEqual(rateOptions("mp3", 48, 128), { bitrateKbps: 48, channels: "mono" });
});

test("stores only eight validated pairs, forgetting and opting out both erase them", () => {
  for (let i = 0; i < 12; i++) rememberAudio({ ...example, url: "private", path: "secret" });
  assert.deepEqual(JSON.parse(raw), { recent: Array(8).fill(example) });
  resetPreferences(false);
  rememberAudio(example);
  assert.deepEqual(JSON.parse(raw), { enabled: false });
  assert.deepEqual(preferences().recent, []);
  resetPreferences(true);
  assert.deepEqual(preferences(), { enabled: true, recent: [] });
  rememberAudio(example);
  resetPreferences(true);
  assert.equal(raw, null);
});

test("corrupt, unsupported and unavailable storage are safe", () => {
  raw = "{";
  assert.deepEqual(preferences().recent, []);
  raw = JSON.stringify({ recent: [null, { format: "mp3", bitrateKbps: 999 }, { format: "bad", bitrateKbps: 48 }] });
  assert.deepEqual(preferences().recent, []);
  delete globalThis.localStorage;
  rememberAudio(example);
  assert.deepEqual(preferences().recent, []);
  assert.equal(resetPreferences(false), false);
});

test("fixed rates estimate actual audio bytes and leave original streams alone", () => {
  for (const format of ["mp3", "mp4", "m4a", "opus"]) {
    assert.equal(audioSizeBytes(null, 3600, format, 48), 21600000);
    assert.match(audioDetail(format, 48), /48k$/);
  }
  assert.equal(audioSizeBytes({ audio: [{ sizeBytes: 123 }] }, 3600, "original", 48), 123);
});
