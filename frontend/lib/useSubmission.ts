'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, createSubmission, getRetryAfterSeconds, getSubmission } from './api';
import type { SubmissionDetail, SubmissionStatus, VerdictClientEvent } from './types';
import { useResultTracker } from './useResultTracker';

const isFinal = ({ status }: Pick<SubmissionDetail, 'status'>) => status !== 'queued' && status !== 'running';

const subscribe: Parameters<typeof useResultTracker>[0]['subscribe'] = (socket, check) => {
  const handleVerdict = (payload: VerdictClientEvent) => check(payload.submissionId);
  socket.on('verdict', handleVerdict);
  return () => {
    socket.off('verdict', handleVerdict);
  };
};

export interface SubmissionView {
  id: string;
  status: SubmissionStatus;
  failedTestIndex?: number;
  execTimeMs?: number;
}

/**
 * Submits code and follows the submission until it has a verdict. Shared by the solving page and the
 * contest page. Never persisted: after a reload, the submission history is what shows earlier ones.
 */
export function useSubmission(onVerdict?: (status: SubmissionStatus) => void) {
  const [submission, setSubmission] = useState<SubmissionView | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string | null>(null);
  // Raised by reset() and on unmount: a submit() that is still waiting for the API then has no page
  // left to report to.
  const generationRef = useRef(0);

  const tracker = useResultTracker<SubmissionDetail>({
    fetchResult: getSubmission,
    isFinal,
    onResult: (data) => {
      setSubmission((s) => s && { ...s, status: data.status, failedTestIndex: data.failedTestIndex, execTimeMs: data.execTimeMs });
      if (isFinal(data)) onVerdict?.(data.status);
    },
    subscribe,
  });

  useEffect(() => () => void generationRef.current++, []);

  /** True once the submission is accepted; false if it wasn't, or if reset() was called meanwhile. */
  const submit = useCallback(
    async (problemSlug: string, code: string, contestId?: string): Promise<boolean> => {
      // Stable key across a rapid double-click: set synchronously before any await, so a second click
      // firing before this request settles reuses the same key rather than minting a fresh one.
      idempotencyKeyRef.current ??= crypto.randomUUID();
      const generation = generationRef.current;
      setSubmitting(true);
      setError(null);
      try {
        const res = await createSubmission(problemSlug, code, 'cpp', idempotencyKeyRef.current, contestId);
        if (generation !== generationRef.current) return false;
        setSubmission({ id: res.id, status: 'queued' });
        tracker.track(res.id);
        return true;
      } catch (err) {
        if (generation !== generationRef.current) return false;
        if (err instanceof ApiError && err.code === 'RATE_LIMITED') {
          setError(`rate limited, try again in ${getRetryAfterSeconds(err) ?? '?'}s`);
        } else {
          setError(err instanceof ApiError ? err.message : 'Submission failed');
        }
        return false;
      } finally {
        idempotencyKeyRef.current = null;
        setSubmitting(false);
      }
    },
    [tracker],
  );

  const reset = useCallback(() => {
    generationRef.current++;
    tracker.stop();
    setSubmission(null);
    setError(null);
  }, [tracker]);

  return { submission, submitting, error, submit, reset };
}
