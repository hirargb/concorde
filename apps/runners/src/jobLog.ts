export interface FinishedJob {
  readonly job: string;
  readonly result: string;
}

/** GitHub's runner prints this line at the end of a job. */
const COMPLETED = /Job (.+) completed with result: (\w+)/;

/** The job in the log of a runner, or null when the runner ended without one. */
export function readFinishedJob(log: string): FinishedJob | null {
  const [, job, result] = COMPLETED.exec(log) ?? [];
  return job && result ? { job, result } : null;
}
