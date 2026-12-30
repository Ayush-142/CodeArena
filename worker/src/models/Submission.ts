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
    // Absent = practice submission. Present = judged under contest rules; see scoring.ts.
    contestId: { type: Schema.Types.ObjectId, ref: 'Contest' },
    // No longer used: scoring now recalculates a user's total (scoring.ts). Kept because existing
    // documents have it; nothing reads or sets it.
    contestScored: { type: Boolean, required: true, default: false },
  },
  { timestamps: true },
);

export type SubmissionDoc = InferSchemaType<typeof submissionSchema>;
export const Submission = model('Submission', submissionSchema);
