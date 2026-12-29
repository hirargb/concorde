import type { RunnerRelease } from "./runnerRelease.ts";

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Puts GitHub's runner into the machine, and prints its folder. */
export function installScript(release: RunnerRelease): string {
  const cases = Object.entries(release).map(
    ([machine, { url, sha256 }]) => `${machine}) url=${quote(url)} sum=${sha256} ;;`,
  );
  return `set -eu
case "$(uname -m)" in
${cases.join("\n")}
*) echo "no runner for $(uname -m)" >&2; exit 1 ;;
esac
folder="$HOME/.concorde/runner"
mkdir -p "$folder"
cd "$folder"
curl -fsSL --retry 3 -o ../runner.tar.gz "$url"
if command -v sha256sum >/dev/null; then found=$(sha256sum ../runner.tar.gz); else found=$(shasum -a 256 ../runner.tar.gz); fi
[ "\${found%% *}" = "$sum" ] || { echo "the runner archive has a wrong checksum" >&2; exit 1; }
tar -xzf ../runner.tar.gz
rm ../runner.tar.gz
pwd`;
}

/** Relative to the folder of the runner. */
export const FILES = { secret: "../jit-config", log: "../runner.log" } as const;

/** A process id means nothing after a restart of the machine, so the start is recorded with it. */
const BOOT = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)";

/**
 * Starts the runner apart from this command, so that it lives on when the connection ends. A job
 * can read the secret of its own runner. GitHub accepts it for one job only.
 */
export const startScript = (folder: string) => `set -eu
cd ${quote(folder)}
$(command -v setsid || true) nohup sh -c '
echo "$$ ${BOOT}" > ../process
config=$(cat ${FILES.secret}); rm ${FILES.secret}
./run.sh --jitconfig "$config"
echo $? > ../exit-code
' > ${FILES.log} 2>&1 < /dev/null &`;

/** Answers at once when the runner ended, and else after about 50 s with "running". */
export const waitScript = (folder: string) => `cd ${quote(folder)} || exit 1
for _ in $(seq 100); do
  if [ -f ../exit-code ]; then cat ../exit-code; exit; fi
  if [ -f ../process ]; then
    read -r pid boot < ../process
    if [ "$boot" != "${BOOT}" ] || ! kill -0 "$pid" 2>/dev/null; then
      sleep 1
      cat ../exit-code 2>/dev/null || echo lost
      exit
    fi
  fi
  sleep 0.5
done
echo running`;
