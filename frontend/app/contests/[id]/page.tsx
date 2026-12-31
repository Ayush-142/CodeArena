'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/components/AuthProvider';
import { MarkdownStatement } from '@/components/MarkdownStatement';
import { MonacoEditorPanel } from '@/components/MonacoEditorPanel';
import { VerdictBadge } from '@/components/VerdictBadge';
import { CountdownTimer } from '@/components/CountdownTimer';
import { RunConsole } from '@/components/RunConsole';
import { ApiError, getContest, registerForContest } from '@/lib/api';
import type { ContestDetailResponse, ProblemDetail } from '@/lib/types';
import { useDocumentTitle } from '@/lib/useDocumentTitle';
import { useRunOnSamples } from '@/lib/useRunOnSamples';
import { useSubmission } from '@/lib/useSubmission';
import { Skeleton } from '@/components/ui/Skeleton';
import { ErrorState } from '@/components/ui/ErrorState';

export default function ContestDetailPage() {
  const { id } = useParams<{ id: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const { status: authStatus } = useAuth();

  const [data, setData] = useState<ContestDetailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [registering, setRegistering] = useState(false);
  const [registerError, setRegisterError] = useState<string | null>(null);

  const [selectedProblem, setSelectedProblem] = useState<ProblemDetail | null>(null);
  const [code, setCode] = useState('');
  const { submission, submitting, error: submitError, submit, reset: resetSubmission } = useSubmission();
  const { run, submitting: running, error: runError, stalled: runStalled, startRun, reset: resetRun } = useRunOnSamples();

  useDocumentTitle(data?.contest.title ?? 'Contest');

  const refetchContest = useCallback(() => {
    getContest(id)
      .then(setData)
      .catch(() => setError('Failed to load contest'));
  }, [id]);

  useEffect(() => {
    setData(null);
    setError(null);
    setSelectedProblem(null);
    refetchContest();
  }, [id, refetchContest]);

  function selectProblem(problem: ProblemDetail) {
    setSelectedProblem(problem);
    setCode('');
    resetSubmission();
    resetRun();
  }

  async function handleRegister() {
    if (authStatus !== 'authenticated') {
      router.push(`/login?next=${encodeURIComponent(pathname)}`);
      return;
    }
    setRegistering(true);
    setRegisterError(null);
    try {
      await registerForContest(id);
      refetchContest();
    } catch (err) {
      setRegisterError(err instanceof ApiError ? err.message : 'Registration failed');
    } finally {
      setRegistering(false);
    }
  }

  function handleSubmit() {
    if (!selectedProblem) return;
    if (authStatus !== 'authenticated') {
      router.push(`/login?next=${encodeURIComponent(pathname)}`);
      return;
    }

    void submit(selectedProblem.slug, code, id);
  }

  function handleRun() {
    if (!selectedProblem) return;
    if (authStatus !== 'authenticated') {
      router.push(`/login?next=${encodeURIComponent(pathname)}`);
      return;
    }
    void startRun(selectedProblem.slug, code, id);
  }

  if (error) return <main className="p-4"><ErrorState message={error} /></main>;
  if (!data) {
    return (
      <main className="flex flex-col gap-4 p-4">
        <Skeleton className="h-7 w-1/3" />
        <Skeleton className="h-4 w-1/2" />
      </main>
    );
  }

  const { contest, phase, isRegistered, problems } = data;

  return (
    <main className="flex flex-col gap-6 p-4">
      <div>
        <h1 className="font-display text-xl font-bold text-ink">{contest.title}</h1>
        {phase === 'upcoming' ? (
          <p className="font-mono text-sm text-ink/80">
            starts in <CountdownTimer targetTime={contest.startAt} serverTime={data.serverTime} />
          </p>
        ) : phase === 'running' ? (
          <p className="font-mono text-sm text-accent">
            running · ends in <CountdownTimer targetTime={contest.endAt} serverTime={data.serverTime} />
          </p>
        ) : (
          <p className="font-mono text-sm text-ink/50">ended</p>
        )}
      </div>

      {phase === 'upcoming' && !isRegistered ? (
        <div>
          <button onClick={handleRegister} disabled={registering} className="btn-primary">
            {registering ? 'Registering…' : 'Register'}
          </button>
          {registerError ? (
            <div className="mt-2">
              <ErrorState message={registerError} />
            </div>
          ) : null}
        </div>
      ) : phase === 'upcoming' && isRegistered ? (
        <p className="font-mono text-sm text-verdict-ac">You&apos;re registered.</p>
      ) : null}

      {phase !== 'upcoming' ? (
        <Link href={`/contests/${id}/leaderboard`} className="font-mono text-sm text-accent underline">
          View leaderboard
        </Link>
      ) : null}

      {phase === 'running' ? (
        <div className="flex flex-col gap-4">
          <div>
            <h2 className="mb-2 font-display font-bold text-ink">Problems</h2>
            <ul className="flex flex-wrap gap-2">
              {problems.map((p) => (
                <li key={p.slug}>
                  <button
                    onClick={() => selectProblem(p)}
                    className={`rounded-md border-2 px-3 py-2 font-mono text-sm font-bold ${
                      selectedProblem?.slug === p.slug
                        ? 'border-ink bg-surface2 text-ink'
                        : 'border-line bg-transparent text-ink/70 hover:border-ink hover:text-ink'
                    }`}
                  >
                    {p.title}
                  </button>
                </li>
              ))}
            </ul>
          </div>

          {selectedProblem ? (
            <div className="flex flex-col gap-4">
              <div className="flex justify-center gap-2">
                <button onClick={handleRun} disabled={running} className="btn-secondary">
                  {running ? 'Running…' : 'Run'}
                </button>
                <button onClick={handleSubmit} disabled={submitting} className="btn-primary">
                  {submitting ? 'Submitting…' : 'Submit'}
                </button>
              </div>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div className="panel flex flex-col gap-2 p-4">
                  <div className="flex items-center justify-end">
                    {submission ? (
                      <VerdictBadge
                        status={submission.status}
                        failedTestIndex={submission.failedTestIndex}
                        execTimeMs={submission.execTimeMs}
                      />
                    ) : null}
                  </div>
                  <MarkdownStatement statementMd={selectedProblem.statementMd} />
                </div>
                <div className="flex flex-col gap-4">
                  <MonacoEditorPanel code={code} onChange={setCode} />
                  <div className="flex flex-col gap-2">
                    {runError ? <ErrorState message={runError} /> : null}
                    {run ? <RunConsole run={run} stalled={runStalled} /> : null}
                    {submitError ? <ErrorState message={submitError} /> : null}
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {phase === 'ended' ? (
        <div>
          <h2 className="mb-2 font-display font-bold text-ink">Problems (now public practice)</h2>
          <ul className="flex flex-col gap-2">
            {problems.map((p) => (
              <li key={p.slug}>
                <Link href={`/problems/${p.slug}`} className="font-body text-accent underline">
                  {p.title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </main>
  );
}
