import { Schema, model, InferSchemaType } from 'mongoose';

// JE: the judge failed again and again (worker/src/submissionJob.ts). Not the user's fault, so it never counts.
export const VERDICTS = ['queued', 'running', 'AC', 'WA', 'TLE', 'MLE', 'RE', 'CE', 'JE'] as const;
export type Verdict = (typeof VERDICTS)[number];

const submissionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    problemId: { type: Schema.Types.ObjectId, ref: 'Problem', required: true, index: true },
    code: { type: String, required: true },
    language: { type: String, required: true, enum: ['cpp'] },
    status: { type: String, required: true, enum: VERDICTS, default: 'queued' },
    // How often judging gave up on it, after all retries of a job. Used to decide on JE.
    failedRounds: { type: Number, default: 0 },
    failedTestIndex: { type: Number },
    execTimeMs: { type: Number },
    output: { type: String },
    compileError: { type: String },
    // Client-supplied via Idempotency-Key header, or server-generated if missing (see
    // routes/submissions.ts). Not `unique` at the field level: uniqueness is scoped to
    // (userId, idempotencyKey) via the compound index below, not global — the same key is
    // legitimately reusable by two different users.
    idempotencyKey: { type: String },
    // Absent = practice submission. Present = judged under contest rules; see
    // worker/src/scoring.ts and api/src/contests/rebuild.ts.
    contestId: { type: Schema.Types.ObjectId, ref: 'Contest' },
    // No longer used: scoring now recalculates a user's total (worker/src/scoring.ts). Kept because existing
    // documents have it; nothing reads or sets it.
    contestScored: { type: Boolean, required: true, default: false },
  },
  { timestamps: true },
);

submissionSchema.index({ userId: 1, problemId: 1, createdAt: -1 });
submissionSchema.index({ status: 1, createdAt: -1 });
submissionSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true, sparse: true });
// Serves two consumers: the worker's query for one user's contest submissions, and
// computeStandings' find({contestId, createdAt:{$lte:endAt}}).sort({userId:1,problemId:1,createdAt:1})
// — the sort matches this index's prefix exactly, so no in-memory sort is needed there.
submissionSchema.index({ contestId: 1, userId: 1, problemId: 1, createdAt: 1 });

export type SubmissionDoc = InferSchemaType<typeof submissionSchema>;
export const Submission = model('Submission', submissionSchema);
