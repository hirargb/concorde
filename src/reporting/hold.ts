import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const POLL_MS = 1_000;

/** Keeps the job and its files for a while, so that a person can look at them over SSH. */
export async function holdJob(
  root: string,
  cache: string,
  minutes: number,
  pollMs = POLL_MS,
): Promise<void> {
  const release = path.join(cache, "release");
  fs.rmSync(release, { force: true });
  const { username } = os.userInfo();
  console.log(`The job waits ${minutes} minutes, with all files in place. To look at it:`);
  console.log(`  ssh ${username}@${os.hostname()}`);
  console.log(`  cd ${root}`);
  console.log(`To end the wait: touch ${release}`);
  const end = Date.now() + minutes * 60_000;
  while (Date.now() < end && !fs.existsSync(release)) await sleep(pollMs);
  fs.rmSync(release, { force: true });
}
