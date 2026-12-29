//! The commands that run in a machine.

use crate::release::Archive;

/// Relative to the folder of the runner.
pub const SECRET_FILE: &str = "../jit-config";
pub const LOG_FILE: &str = "../runner.log";

/// A process id means nothing after a restart of the machine, so this is recorded with it.
const BOOT: &str = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)";

fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// Puts GitHub's runner into the machine, and prints its folder.
pub fn install(archives: &[Archive]) -> String {
    let cases: String = archives
        .iter()
        .map(
            |Archive {
                 machine,
                 url,
                 sha256,
             }| { format!("{machine}) url={} sum={} ;;\n", quote(url), quote(sha256)) },
        )
        .collect();
    format!(
        r#"set -eu
case "$(uname -m)" in
{cases}*) echo "no runner for $(uname -m)" >&2; exit 1 ;;
esac
folder="$HOME/.concorde/runner"
mkdir -p "$folder"
cd "$folder"
curl -fsSL --retry 3 -o ../runner.tar.gz "$url"
if command -v sha256sum >/dev/null; then found=$(sha256sum ../runner.tar.gz); else found=$(shasum -a 256 ../runner.tar.gz); fi
[ "${{found%% *}}" = "$sum" ] || {{ echo "the runner archive has a wrong checksum" >&2; exit 1; }}
tar -xzf ../runner.tar.gz
rm ../runner.tar.gz
pwd"#
    )
}

/// Starts the runner apart from this command, so that it lives on when the connection ends. A job
/// can read the secret of its own runner. GitHub accepts it for one job only.
pub fn start(folder: &str) -> String {
    let folder = quote(folder);
    format!(
        r#"set -eu
cd {folder}
$(command -v setsid || true) nohup sh -c '
echo "$$ {BOOT}" > ../process
config=$(cat {SECRET_FILE}); rm {SECRET_FILE}
./run.sh --jitconfig "$config"
echo $? > ../exit-code
' > {LOG_FILE} 2>&1 < /dev/null &"#
    )
}

/// Answers at once when the runner ended, and else after about 50 s with "running".
pub fn wait(folder: &str) -> String {
    let folder = quote(folder);
    format!(
        r#"cd {folder} || exit 1
for _ in $(seq 100); do
  if [ -f ../exit-code ]; then cat ../exit-code; exit; fi
  if [ -f ../process ]; then
    read -r pid boot < ../process
    if [ "$boot" != "{BOOT}" ] || ! kill -0 "$pid" 2>/dev/null; then
      sleep 1
      cat ../exit-code 2>/dev/null || echo lost
      exit
    fi
  fi
  sleep 0.5
done
echo running"#
    )
}
