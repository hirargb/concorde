/// An archive of GitHub's own runner.
#[derive(Clone, Debug)]
pub struct Archive {
    /// What `uname -m` prints in the machine.
    pub machine: String,
    pub url: String,
    pub sha256: String,
}

const VERSION: &str = "2.339.1";
const RELEASES: &str = "https://github.com/actions/runner/releases/download";

/// The checksums are from GitHub's release page.
pub fn archives() -> Vec<Archive> {
    [
        (
            "x86_64",
            "x64",
            "54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f",
        ),
        (
            "aarch64",
            "arm64",
            "e281e58381a03c67a5f4387b0323ac57c879e24872a46e14570b1ef0690f49d0",
        ),
    ]
    .map(|(machine, platform, sha256)| Archive {
        machine: machine.into(),
        url: format!("{RELEASES}/v{VERSION}/actions-runner-linux-{platform}-{VERSION}.tar.gz"),
        sha256: sha256.into(),
    })
    .into()
}
