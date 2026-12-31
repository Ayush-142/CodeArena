'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, createRun, getRun, getRetryAfterSeconds } from '@/lib/api';
import type { RunClientEvent, RunResponse } from '@/lib/types';
import { useResultTracker } from '@/lib/useResultTracker';

// Quiet retry affordance only — never auto-retries. Matches the backend's fail-fast/
// no-BullMQ-retry choice (see ARCHITECTURE.md §5, "Run on samples").
const STALL_MS = 30_000;

const isFinal = ({ status }: RunResponse) => status === 'done' || status === 'failed';

const subscribe: Parameters<typeof useResultTracker>[0]['subscribe'] = (socket, check) => {
  const handleRunResult = (payload: RunClientEvent) => check(payload.runId);
  socket.on('run:result', handleRunResult);
  return () => {
    socket.off('run:result', handleRunResult);
  };
};

// Shared by the standalone solving page and the contest detail page's embedded editor. Follows a run
// the same way useSubmission() follows a submission, but is entirely independent of it, so a run can
// never leak into hint eligibility or the verdict stamp.
export function useRunOnSamples() {
  const [run, setRun] = useState<RunResponse | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stalled, setStalled] = useState(false);

  const stallTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Raised by reset() and on unmount, for a startRun() that is still waiting for the API.
  const generationRef = useRef(0);

  const tracker = useResultTracker<RunResponse>({
    fetchResult: getRun,
    isFinal,
    onResult: (data) => {
      setRun(data);
      if (!isFinal(data)) return;
      setStalled(false);
      clearTimeout(stallTimerRef.current);
    },
    subscribe,
  });

  useEffect(
    () => () => {
      generationRef.current++;
      clearTimeout(stallTimerRef.current);
    },
    [],
  );

  const startRun = useCallback(
    async (problemSlug: string, code: string, contestId?: string) => {
      const generation = generationRef.current;
      setSubmitting(true);
      setError(null);
      setStalled(false);
      try {
        const res = await createRun(problemSlug, code, 'cpp', contestId);
        if (generation !== generationRef.current) return;
        setRun({ runId: res.runId, status: 'queued', samples: [] });

        tracker.track(res.runId);
        clearTimeout(stallTimerRef.current);
        stallTimerRef.current = setTimeout(() => setStalled(true), STALL_MS);
      } catch (err) {
        if (generation !== generationRef.current) return;
        if (err instanceof ApiError && err.code === 'RATE_LIMITED') {
          const seconds = getRetryAfterSeconds(err);
          setError(`rate limited, try again in ${seconds ?? '?'}s`);
        } else if (err instanceof ApiError) {
          setError(err.message);
        } else {
          setError('Run failed');
        }
      } finally {
        setSubmitting(false);
      }
    },
    [tracker],
  );

  // Lets a host page clear Run state when switching problems (mirrors how the submission
  // state machine gets reset on the same trigger elsewhere in this app).
  const reset = useCallback(() => {
    generationRef.current++;
    tracker.stop();
    clearTimeout(stallTimerRef.current);
    setRun(null);
    setError(null);
    setStalled(false);
  }, [tracker]);

  return { run, submitting, error, stalled, startRun, reset };
}
