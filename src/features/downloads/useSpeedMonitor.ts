import { useCallback, useEffect, useRef, useState } from "react";

import * as ipc from "../../lib/ipc";
import type { Job, SpeedTest } from "../jobs/types";

/** How often the figure on screen may change. The backend measures four times a
 *  second; digits that rewrite themselves at that rate cannot be read. */
const REFRESH_MS = 500;

/** Samples kept for the sparkline: 30 seconds at the refresh rate. */
const HISTORY = 60;

/** The last result, kept while the app runs: the status bar is mounted for the
 *  life of the window, but a measurement that took seven seconds should not be
 *  lost to anything that remounts it. */
let lastTest: SpeedTest | null = null;

/**
 * Shows active download speeds and measures the line when the user requests a test.
 */
export function useSpeedMonitor({
  jobs,
}: {
  /** The download tool's jobs. */
  jobs: Job[];
}) {
  const live = jobs.reduce(
    (sum, job) => (job.state === "running" ? sum + (job.speed ?? 0) : sum),
    0,
  );
  const downloading = jobs.some((job) => job.state === "running");
  const liveRef = useRef(live);
  liveRef.current = live;

  const [shown, setShown] = useState(0);
  const [peak, setPeak] = useState(0);
  const [result, setResult] = useState<SpeedTest | null>(lastTest);
  const [testing, setTesting] = useState(false);
  /** The rate so far, while a test runs. Sampled on the same clock as the
   *  download figure: the backend reports four times a second, and the bar
   *  used to rewrite itself at that rate during a test and at half of it
   *  during a download. */
  const [measuring, setMeasuring] = useState(0);
  const measuringRef = useRef(0);
  const testingRef = useRef(false);
  /** The figure the bar is showing, over the last half minute -- the
   *  downloads' total while they run, the test's rate while it runs. */
  const [history, setHistory] = useState<number[]>([]);

  useEffect(() => {
    const timer = setInterval(() => {
      const next = liveRef.current;
      setShown(next);
      // A peak belongs to the downloads that made it; the next ones start over.
      setPeak((current) => (next > 0 ? Math.max(current, next) : current));
      if (testingRef.current) setMeasuring(measuringRef.current);
      const sample = testingRef.current ? measuringRef.current : next;
      setHistory((current) =>
        sample > 0 || current.length > 0 ? [...current, sample].slice(-HISTORY) : current,
      );
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!downloading) setPeak(0);
  }, [downloading]);
  // A new run of downloads, or a new test, draws its own line.
  useEffect(() => {
    setHistory([]);
  }, [downloading, testing]);
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);

  const run = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setFailed(false);
    testingRef.current = true;
    measuringRef.current = 0;
    setTesting(true);
    setMeasuring(0);
    const stop = await ipc
      .onSpeedTestProgress((rate) => {
        measuringRef.current = rate;
      })
      .catch(() => undefined);
    try {
      const found = await ipc.testInternetSpeed();
      lastTest = found;
      setResult(found);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      stop?.();
      busy.current = false;
      testingRef.current = false;
      measuringRef.current = 0;
      setTesting(false);
      setMeasuring(0);
    }
  }, []);

  // A download moving bytes is proof enough that the connection is there.
  useEffect(() => {
    if (failed && live > 0) setFailed(false);
  }, [failed, live]);

  const active = jobs.filter((job) => job.state === "running").length;

  return {
    shown,
    peak,
    downloading,
    active,
    history,
    result,
    testing,
    measuring,
    failed,
    run,
  };
}
