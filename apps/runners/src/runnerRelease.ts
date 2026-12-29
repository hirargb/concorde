export interface RunnerArchive {
  readonly url: string;
  readonly sha256: string;
}

/** By the name that `uname -m` gives in the machine. */
export type RunnerRelease = Readonly<Record<string, RunnerArchive>>;

const VERSION = "2.339.1";
const archive = (platform: string, sha256: string): RunnerArchive => ({
  url: `https://github.com/actions/runner/releases/download/v${VERSION}/actions-runner-${platform}-${VERSION}.tar.gz`,
  sha256,
});

/** GitHub's own runner. The checksums are from its release page. */
export const RUNNER_RELEASE: RunnerRelease = {
  x86_64: archive("linux-x64", "54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f"),
  aarch64: archive(
    "linux-arm64",
    "e281e58381a03c67a5f4387b0323ac57c879e24872a46e14570b1ef0690f49d0",
  ),
};
