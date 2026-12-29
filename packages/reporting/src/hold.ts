import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const POLL_MS = 1_000;

/** Keeps the job and its files for a while, so that a person can look at them over SSH. */
export async function holdJob(
  root: string,
  cache: string,
  minutes: number,
  pollMs = POLL_MS,
): Promise<void> {
  const release = NodePath.join(cache, "release");
  NodeFS.rmSync(release, { force: true });
  const { username } = NodeOS.userInfo();
  console.log(`The job waits ${minutes} minutes, with all files in place. To look at it:`);
  console.log(`  ssh ${username}@${NodeOS.hostname()}`);
  console.log(`  cd ${root}`);
  console.log(`To end the wait: touch ${release}`);
  const end = Date.now() + minutes * 60_000;
  while (Date.now() < end && !NodeFS.existsSync(release))
    await NodeTimersPromises.setTimeout(pollMs);
  NodeFS.rmSync(release, { force: true });
}
