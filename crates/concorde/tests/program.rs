//! The program as a user starts it.

use std::fs;
use std::io::{BufRead as _, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};

use testkit::folder::TempFolder;
use testkit::http::send;

const TOKEN: &str = "wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww";

fn concorde(folder: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_concorde"));
    command.args(args).current_dir(folder);
    for name in [
        "CACHE_TOKEN",
        "CACHE_READ_TOKEN",
        "GITHUB_TOKEN",
        "SANDBOX_TOKEN",
    ] {
        command.env_remove(format!("FFCI_{name}"));
    }
    command
}

fn failure(mut command: Command) -> String {
    let output = command.output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    String::from_utf8(output.stderr).unwrap()
}

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn the_cache_prints_its_address_and_answers_there() {
    let folder = TempFolder::new();
    let mut command = concorde(
        &folder,
        &["cache", "files", "--port", "0", "--max-gb", "0.5"],
    );
    command
        .env("FFCI_CACHE_TOKEN", TOKEN)
        .stdout(Stdio::piped());
    let mut cache = Running(command.spawn().unwrap());
    let mut line = String::new();
    BufReader::new(cache.0.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let address = line
        .trim()
        .strip_prefix("The cache is at http://")
        .expect("the address");
    let token = format!("Bearer {TOKEN}");
    let header = [("authorization", token.as_str())];
    let answer = send(
        address.parse().unwrap(),
        "PUT",
        "/v1/cache/1",
        &header,
        b"kept",
    );
    assert_eq!(answer.status, 200);
    assert_eq!(fs::read(folder.join("files/nx/1/1")).unwrap(), b"kept");
}

#[test]
fn a_wrong_start_says_what_to_change() {
    let folder = TempFolder::new();
    fs::write(
        folder.join("runners.json"),
        r#"{"repositories":[{"repository":"octo/a"}]}"#,
    )
    .unwrap();
    fs::write(folder.join("wrong.json"), r#"{"repository":"octo/a"}"#).unwrap();
    let with_token = |args: &[&str]| {
        let mut command = concorde(&folder, args);
        command.env("FFCI_CACHE_TOKEN", TOKEN);
        failure(command)
    };
    for args in [
        &[][..],
        &["other"],
        &["cache"],
        &["runners"],
        &["cache", "a", "b"],
    ] {
        assert!(with_token(args).starts_with("usage:"), "{args:?}");
    }
    assert!(failure(concorde(&folder, &["cache", "x"])).contains("set FFCI_CACHE_TOKEN"));
    assert!(with_token(&["cache", "x", "--port", "many"]).contains("--port"));
    assert!(with_token(&["cache", "x", "--max-gb", "0"]).contains("--max-gb"));
    assert!(with_token(&["cache", "x", "--size", "1"]).contains("--size"));
    assert!(with_token(&["cache", "."]).contains("has other files"));
    let missing = failure(concorde(&folder, &["runners", "runners.json"]));
    assert!(missing.contains("set FFCI_SANDBOX_TOKEN"), "{missing}");
    let wrong = failure(concorde(&folder, &["runners", "wrong.json"]));
    assert!(
        wrong.contains("wrong.json: unknown setting: repository"),
        "{wrong}"
    );
}
