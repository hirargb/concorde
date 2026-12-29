//! What the runners need from any sandbox host. Set FFCI_SANDBOX_URL and FFCI_SANDBOX_TOKEN and
//! add `-- --include-ignored` to run these tests against a real one.

use std::env;
use std::time::{Duration, Instant};

use runners::sandbox::{CommandResult, SandboxHost};
use shared::random;
use testkit::sandbox::{HOST_TOKEN, StandInHost};

struct World {
    url: String,
    host: SandboxHost,
    _stand_in: Option<StandInHost>,
}

impl World {
    fn connect() -> Self {
        let real = (env::var("FFCI_SANDBOX_URL"), env::var("FFCI_SANDBOX_TOKEN"));
        if let (Ok(url), Ok(token)) = real {
            return World {
                host: SandboxHost::new(&url, &token),
                url,
                _stand_in: None,
            };
        }
        let stand_in = StandInHost::start();
        let url = stand_in.url.clone();
        World {
            host: SandboxHost::new(&url, HOST_TOKEN),
            url,
            _stand_in: Some(stand_in),
        }
    }

    fn machine(&self) -> Machine<'_> {
        let machine = Machine {
            host: &self.host,
            id: new_id(),
        };
        self.host.create(&machine.id).unwrap();
        machine
    }
}

struct Machine<'a> {
    host: &'a SandboxHost,
    id: String,
}

impl Machine<'_> {
    fn run(&self, command: &str) -> CommandResult {
        self.host.run(&self.id, command, 60).unwrap()
    }
}

impl Drop for Machine<'_> {
    fn drop(&mut self) {
        let _ = self.host.delete(&self.id);
    }
}

fn new_id() -> String {
    format!("sbx_{}", random::hex(8))
}

#[test]
fn a_command_gives_its_output_and_its_exit_code() {
    let world = World::connect();
    let result = world
        .machine()
        .run(r#"echo out; echo "it's an error" >&2; exit 3"#);
    let expected = CommandResult {
        exit_code: 3,
        stdout: "out\n".into(),
        stderr: "it's an error\n".into(),
    };
    assert_eq!(result, expected);
}

#[test]
fn a_machine_has_what_githubs_runner_needs_and_its_commands_are_not_root() {
    let world = World::connect();
    let tools = world
        .machine()
        .run("command -v bash curl tar >/dev/null && uname -m && id -u");
    let (machine, user) = tools.stdout.trim().split_once('\n').expect("two lines");
    assert!(
        ["x86_64", "aarch64", "arm64"].contains(&machine),
        "{machine}"
    );
    assert_ne!(user, "0");
}

#[test]
fn a_process_in_the_background_outlives_its_command() {
    let world = World::connect();
    let machine = world.machine();
    machine
        .run(r#"nohup sh -c 'sleep 1; echo done > "$HOME/late"' > /dev/null 2>&1 < /dev/null &"#);
    let late = machine.run(r#"for _ in 1 2 3 4 5; do sleep 0.5; done; cat "$HOME/late""#);
    assert_eq!(late.stdout, "done\n");
}

#[test]
fn a_command_that_takes_too_long_ends() {
    let world = World::connect();
    let machine = world.machine();
    let start = Instant::now();
    assert_ne!(
        world
            .host
            .run(&machine.id, "sleep 20", 1)
            .unwrap()
            .exit_code,
        0
    );
    assert!(start.elapsed() < Duration::from_secs(10));
}

#[test]
fn a_file_comes_back_as_it_was_written_and_a_missing_one_is_an_error() {
    let world = World::connect();
    let machine = world.machine();
    let home = machine.run(r#"printf %s "$HOME""#).stdout;
    let text = format!("first 'line'\n$HOME \\n \"é\"\r\n\t{}", "x".repeat(20_000));
    world
        .host
        .write(&machine.id, &format!("{home}/a file"), &text)
        .unwrap();
    assert_eq!(
        world
            .host
            .read(&machine.id, &format!("{home}/a file"))
            .unwrap(),
        text
    );
    let error = world
        .host
        .read(&machine.id, &format!("{home}/missing"))
        .unwrap_err();
    assert_eq!(error.status, Some(404));
}

#[test]
fn an_id_is_used_once_and_a_deleted_machine_is_gone() {
    let world = World::connect();
    let machine = world.machine();
    assert_eq!(
        world.host.create(&machine.id).unwrap_err().status,
        Some(409)
    );
    world.host.delete(&machine.id).unwrap();
    world.host.delete(&machine.id).unwrap();
    assert_eq!(
        world.host.run(&machine.id, "true", 5).unwrap_err().status,
        Some(404)
    );
}

#[test]
fn a_wrong_token_opens_nothing() {
    let world = World::connect();
    let error = SandboxHost::new(&world.url, "wrong")
        .create(&new_id())
        .unwrap_err();
    assert_eq!(error.status, Some(401));
}

#[test]
fn a_host_that_is_not_there_is_an_error_without_a_status() {
    let error = SandboxHost::new("http://127.0.0.1:1", "t0ken")
        .create(&new_id())
        .unwrap_err();
    assert_eq!(error.status, None);
    assert!(!error.to_string().contains("t0ken"), "{error}");
}

#[test]
#[ignore = "needs a real sandbox host"]
fn a_machine_starts_without_the_files_of_an_earlier_one() {
    let world = World::connect();
    world.machine().run("touch ~/left /tmp/left");
    assert_ne!(world.machine().run("ls ~/left /tmp/left").exit_code, 0);
}

#[test]
#[ignore = "needs a real sandbox host"]
fn a_machine_reaches_the_internet_but_no_private_network() {
    let world = World::connect();
    let machine = world.machine();
    let open = |address: &str| {
        machine
            .run(&format!("curl -s -m 5 -o /dev/null {address}"))
            .exit_code
    };
    assert_eq!(open("https://api.github.com"), 0);
    let gateway = machine
        .run("ip route show default | awk '{print $3}'")
        .stdout;
    let gateway = gateway.trim();
    assert!(gateway.parse::<std::net::Ipv4Addr>().is_ok(), "{gateway}");
    let private = [
        "169.254.169.254",
        "10.128.0.1",
        &format!("{gateway}:22"),
        &format!("{gateway}:7070"),
    ];
    for address in private {
        assert_ne!(open(&format!("http://{address}")), 0, "{address}");
    }
}

#[test]
#[ignore = "needs a real sandbox host"]
fn a_machine_runs_docker_containers() {
    let world = World::connect();
    let machine = world.machine();
    let result = world
        .host
        .run(&machine.id, "docker run --rm hello-world", 120)
        .unwrap();
    assert!(
        result.stdout.contains("Hello from Docker"),
        "{}",
        result.stderr
    );
}
