'use client';

import { useEffect, useState } from 'react';
import { useParams, usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/components/AuthProvider';
import { MarkdownStatement } from '@/components/MarkdownStatement';
import { MonacoEditorPanel } from '@/components/MonacoEditorPanel';
import { VerdictBadge } from '@/components/VerdictBadge';
import { HintPanel } from '@/components/HintPanel';
import { SubmissionHistory } from '@/components/SubmissionHistory';
import { ResizableSplit } from '@/components/ResizableSplit';
import { RunConsole } from '@/components/RunConsole';
import { getProblem } from '@/lib/api';
import type { ProblemDetail, SubmissionStatus } from '@/lib/types';
import { useDocumentTitle } from '@/lib/useDocumentTitle';
import { useRunOnSamples } from '@/lib/useRunOnSamples';
import { useSubmission } from '@/lib/useSubmission';
import { Skeleton } from '@/components/ui/Skeleton';
import { ErrorState } from '@/components/ui/ErrorState';

// Mirrors api/src/routes/hints.ts ELIGIBLE_VERDICTS exactly — hints unlock only for
// these; CE is a different failure class (nothing ran) and stays out of scope.
const HINT_ELIGIBLE_STATUSES: SubmissionStatus[] = ['WA', 'TLE', 'RE', 'MLE'];

type LeftTab = 'description' | 'submissions';

const DIFFICULTY_LABELS: Record<ProblemDetail['difficulty'], string> = {
  easy: '🟢',
  medium: '🏆',
  hard: '🔥',
};

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`rounded-md px-3 py-1 font-mono text-sm font-bold uppercase tracking-wide ${
        active ? 'bg-canvas text-ink shadow-emboss' : 'text-ink/50 hover:text-ink'
      }`}
    >
      {children}
    </button>
  );
}

export default function ProblemSolvingPage() {
  const { slug } = useParams<{ slug: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const { status: authStatus } = useAuth();

  const [problem, setProblem] = useState<ProblemDetail | null>(null);
  const [problemError, setProblemError] = useState<string | null>(null);
  const [code, setCode] = useState('');

  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const [leftTab, setLeftTab] = useState<LeftTab>('description');

  const {
    submission,
    submitting,
    error: submitError,
    submit,
    reset: resetSubmission,
  } = useSubmission((status) => {
    setHistoryRefreshKey((k) => k + 1);
    if (status === 'AC') setProblem((p) => (p ? { ...p, solved: true } : p));
  });
  const { run, submitting: running, error: runError, stalled: runStalled, startRun } = useRunOnSamples();

  useDocumentTitle(problem?.title ?? 'Problem');

  // Fetch the problem on mount/slug change, and reset per-page submission tracking — this
  // page never persists "current submission" across navigations; the history section (below)
  // is what recovers state on revisit/refresh.
  useEffect(() => {
    setProblem(null);
    setProblemError(null);
    resetSubmission();
    setLeftTab('description');

    getProblem(slug)
      .then(setProblem)
      .catch(() => setProblemError('Failed to load problem'));
  }, [slug, resetSubmission]);

  async function handleSubmit() {
    if (authStatus !== 'authenticated') {
      router.push(`/login?next=${encodeURIComponent(pathname)}`);
      return;
    }

    if (await submit(slug, code)) setLeftTab('submissions');
  }

  function handleRun() {
    if (authStatus !== 'authenticated') {
      router.push(`/login?next=${encodeURIComponent(pathname)}`);
      return;
    }
    void startRun(slug, code);
  }

  if (problemError) return <main className="p-4"><ErrorState message={problemError} /></main>;
  if (!problem) {
    return (
      <main className="flex flex-col gap-4 p-4">
        <Skeleton className="h-7 w-1/3" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-64 w-full" />
      </main>
    );
  }

  return (
    <main className="flex flex-1 flex-col gap-4 p-4">
      <div>
        <div className="flex items-center justify-between">
          <h1 className="font-display text-xl font-bold text-ink">{problem.title}</h1>
          {problem.solved ? (
            <span className="flex items-center gap-1.5 font-mono text-xs font-bold uppercase tracking-wide text-verdict-ac">
              <span className="flex h-5 w-5 items-center justify-center rounded-full border-2 border-verdict-ac">
                ✓
              </span>
              Solved
            </span>
          ) : null}
        </div>
        <div className="mt-2 flex flex-wrap gap-2 font-mono text-xs">
          <span className="chip">
            {DIFFICULTY_LABELS[problem.difficulty]} {problem.difficulty}
          </span>
          <span className="chip">⏱ time limit {problem.timeLimitMs}ms</span>
          <span className="chip">▤ memory limit {problem.memoryLimitMb}MB</span>
        </div>
      </div>

      <div className="flex justify-center gap-2">
        <button onClick={handleRun} disabled={running} className="btn-secondary">
          {running ? 'Running…' : 'Run'}
        </button>
        <button onClick={handleSubmit} disabled={submitting} className="btn-primary">
          {submitting ? 'Submitting…' : 'Submit'}
        </button>
      </div>

      <ResizableSplit
        storageKey="codearena:solving-split-ratio"
        defaultRatio={50}
        left={
          <div className="panel flex h-full flex-col overflow-hidden">
            <div className="flex items-center justify-between bg-surface2 border-b-2 border-line px-2 py-1.5">
              <div className="flex items-center gap-1">
                <TabButton active={leftTab === 'description'} onClick={() => setLeftTab('description')}>
                  Description
                </TabButton>
                <TabButton active={leftTab === 'submissions'} onClick={() => setLeftTab('submissions')}>
                  Submissions
                </TabButton>
              </div>
              {submission ? (
                <VerdictBadge
                  status={submission.status}
                  failedTestIndex={submission.failedTestIndex}
                  execTimeMs={submission.execTimeMs}
                />
              ) : null}
            </div>

            <div className="flex-1 overflow-auto p-4">
              {leftTab === 'description' ? (
                <div className="flex flex-col gap-4">
                  <MarkdownStatement statementMd={problem.statementMd} />
                  <div>
                    <h2 className="mb-2 font-display font-bold text-ink">Samples</h2>
                    {problem.samples.map((sample, i) => (
                      <div key={i} className="mb-4 flex flex-col gap-2">
                        <div>
                          <div className="mb-1 flex items-center gap-2">
                            <span className="font-display text-sm font-bold uppercase tracking-wide text-ink">Input</span>
                            <span className="flex h-5 w-5 items-center justify-center rounded border border-line text-[10px] font-bold">
                              {i + 1}
                            </span>
                          </div>
                          <pre className="whitespace-pre-wrap font-mono text-sm text-ink">{sample.input}</pre>
                        </div>
                        <div>
                          <span className="font-display text-sm font-bold uppercase tracking-wide text-ink">Output</span>
                          <pre className="whitespace-pre-wrap font-mono text-sm text-ink">{sample.output}</pre>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div>
                  <h2 className="mb-2 font-display font-bold text-ink">My Submissions</h2>
                  <SubmissionHistory slug={slug} refreshKey={historyRefreshKey} />
                </div>
              )}
            </div>
          </div>
        }
        right={
          <div className="flex h-full flex-col gap-4 pl-0 md:pl-4">
            <MonacoEditorPanel code={code} onChange={setCode} />

            <div className="flex flex-col gap-2">
              {runError ? <ErrorState message={runError} /> : null}
              {run ? <RunConsole run={run} stalled={runStalled} /> : null}
              {submitError ? <ErrorState message={submitError} /> : null}
            </div>

            {submission && HINT_ELIGIBLE_STATUSES.includes(submission.status) ? (
              <HintPanel submissionId={submission.id} problemSlug={slug} />
            ) : null}
          </div>
        }
      />
    </main>
  );
}
