use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use runners::github::GitHub;
use runners::pool::Pool;
use runners::records::{Machine, Records};
use runners::release::Archive;
use runners::sandbox::SandboxHost;
use runners::settings::Repository;
use serde_json::{Value, json};
use shared::sha256;
use testkit::http::{self, Request, Response};
use testkit::sandbox::{HOST_TOKEN, StandInHost};
use testkit::until;

const GITHUB_TOKEN: &str = "github-token";
const REPOSITORY: &str = "octo/website";
/// Ends like GitHub's runner after a job, when the file `finish` appears or its folder is gone.
const FAKE_RUNNER: &str = r#"#!/bin/sh
echo "$@" > ../arguments
while [ ! -f ../finish ] && [ -f ../arguments ]; do sleep 0.05; done
cat ../finish
"#;
const SUCCESS: &str = "2026-01-01 00:00:00Z: Job build (22) completed with result: Succeeded\n";

#[derive(Default)]
struct GitHubState {
    runners: BTreeMap<u64, Value>,
    last: u64,
    refused_removals: u32,
}

fn github(state: &Mutex<GitHubState>, request: &Request) -> Response {
    let mut state = state.lock().unwrap();
    if request.header("authorization") != Some(&format!("Bearer {GITHUB_TOKEN}")) {
        return Response::new(401, "");
    }
    let base = format!("/repos/{REPOSITORY}/actions/runners/");
    let last = request.path.strip_prefix(&base).unwrap_or_default();
    match (request.method.as_str(), last) {
        ("POST", "generate-jitconfig") => {
            state.last += 1;
            let id = state.last;
            state
                .runners
                .insert(id, serde_json::from_slice(&request.body).unwrap());
            let secret = format!("secret-{id}");
            let answer = json!({ "runner": { "id": id }, "encoded_jit_config": secret });
            Response::new(201, answer.to_string())
        }
        ("DELETE", _) if state.refused_removals > 0 => {
            state.refused_removals -= 1;
            Response::new(422, "the runner is busy")
        }
        ("DELETE", id) => {
            let runner = id
                .parse()
                .ok()
                .and_then(|id: u64| state.runners.remove(&id));
            Response::new(if runner.is_some() { 204 } else { 404 }, "")
        }
        _ => Response::new(404, ""),
    }
}

struct World {
    host: StandInHost,
    github: Arc<Mutex<GitHubState>>,
    github_url: String,
    archive: PathBuf,
}

/// The pool in its own process, so that a test can kill it.
struct Process(Child);

impl Process {
    fn kill(mut self) {
        self.0.kill().unwrap();
        self.0.wait().unwrap();
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl World {
    fn new() -> Self {
        let host = StandInHost::start();
        let state = Arc::new(Mutex::new(GitHubState::default()));
        let shared = Arc::clone(&state);
        let address = http::serve(move |request| github(&shared, &request));
        let packed = host.root.join("packed");
        fs::create_dir(&packed).unwrap();
        let script = packed.join("run.sh");
        fs::write(&script, FAKE_RUNNER).unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let archive = host.root.join("runner.tar.gz");
        let mut tar = Command::new("tar");
        tar.arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(&packed)
            .arg("run.sh");
        assert!(tar.status().unwrap().success());
        World {
            host,
            github: state,
            github_url: format!("http://{address}"),
            archive,
        }
    }

    fn start(&self, machines: usize) -> Process {
        let sha = sha256::to_hex(&sha256::digest(&fs::read(&self.archive).unwrap()));
        self.start_with(&machines.to_string(), &sha)
    }

    /// Starts `pool_process` below. Its output is the log of the pool.
    fn start_with(&self, machines: &str, sha: &str) -> Process {
        let log = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.host.root.join("log"));
        let child = Command::new(env::current_exe().unwrap())
            .args(["pool_process", "--exact", "--ignored", "--nocapture"])
            .env("TEST_HOST", &self.host.url)
            .env("TEST_GITHUB", &self.github_url)
            .env("TEST_ARCHIVE", &self.archive)
            .env("TEST_SHA", sha)
            .env("TEST_RECORDS", self.records())
            .env("TEST_MACHINES", machines)
            .stdout(log.unwrap())
            .stderr(Stdio::inherit())
            .spawn();
        Process(child.unwrap())
    }

    fn records(&self) -> PathBuf {
        self.host.root.join("records")
    }

    fn log(&self) -> String {
        fs::read_to_string(self.host.root.join("log")).unwrap_or_default()
    }

    fn ready(&self) -> usize {
        self.log().matches("waits for a job").count()
    }

    fn jobs(&self) -> Vec<Value> {
        let jobs = fs::read_to_string(self.records().join("jobs.jsonl")).unwrap_or_default();
        jobs.lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn known_machines(&self) -> Vec<Value> {
        let text = fs::read_to_string(self.records().join("machines.json")).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    fn runners(&self) -> Vec<u64> {
        self.github
            .lock()
            .unwrap()
            .runners
            .keys()
            .copied()
            .collect()
    }

    /// The folders that belong to the runner, one for each machine.
    fn homes(&self) -> Vec<PathBuf> {
        self.host
            .machines()
            .values()
            .map(|home| home.join(".concorde"))
            .collect()
    }

    fn finish_all(&self) {
        for home in self.homes() {
            fs::write(home.join("finish"), SUCCESS).unwrap();
        }
    }

    fn only_machine(&self) -> String {
        let machines: Vec<String> = self.host.machines().into_keys().collect();
        assert_eq!(machines.len(), 1);
        machines[0].clone()
    }
}

/// Not a test: the process that `World::start_with` starts.
#[test]
#[ignore = "a helper of the other tests"]
fn pool_process() {
    let Ok(host) = env::var("TEST_HOST") else {
        return;
    };
    let value = |name: &str| env::var(name).unwrap();
    let archive = |machine: &str| Archive {
        machine: machine.into(),
        url: format!("file://{}", value("TEST_ARCHIVE")),
        sha256: value("TEST_SHA"),
    };
    let pool = Pool {
        host: SandboxHost::new(&host, HOST_TOKEN),
        github: GitHub::new(&value("TEST_GITHUB"), GITHUB_TOKEN),
        records: Records::open(Path::new(&value("TEST_RECORDS"))).unwrap(),
        archives: ["x86_64", "aarch64", "arm64"].map(archive).into(),
        labels: vec!["concorde".into()],
        log: Box::new(|line| println!("{line}")),
        retry: Duration::from_millis(20),
        max_retry: Duration::from_millis(100),
        undeleted: Mutex::default(),
    };
    match value("TEST_MACHINES").as_str() {
        "remove" => assert!(pool.remove_all()),
        machines => {
            let machines = machines.parse().unwrap();
            pool.run(&[Repository {
                name: REPOSITORY.into(),
                machines,
            }]);
        }
    }
}

#[test]
fn a_machine_takes_one_job_and_a_new_one_replaces_it() {
    let world = World::new();
    let _pool = world.start(2);
    until("two machines", || world.ready() == 2);
    let first = world.host.machines();
    for runner in world.github.lock().unwrap().runners.values() {
        assert_eq!(
            (&runner["labels"], &runner["runner_group_id"]),
            (&json!(["concorde"]), &json!(1))
        );
    }
    let homes = world.homes();
    until("the runners start", || {
        homes.iter().all(|home| home.join("arguments").exists())
    });
    let mut given: Vec<_> = homes
        .iter()
        .map(|home| fs::read_to_string(home.join("arguments")).unwrap())
        .collect();
    given.sort();
    assert_eq!(given, ["--jitconfig secret-1\n", "--jitconfig secret-2\n"]);
    assert!(!homes.iter().any(|home| home.join("jit-config").exists()));

    world.finish_all();
    until("two new machines", || world.ready() == 4);
    let second = world.host.machines();
    assert_eq!(second.len(), 2);
    assert!(first.keys().all(|id| !second.contains_key(id)));
    assert_eq!(world.runners(), [3, 4]);
    let job = &world.jobs()[0];
    assert_eq!(
        (&job["repository"], &job["job"]),
        (&json!(REPOSITORY), &json!("build (22)"))
    );
    assert_eq!(job["result"], "Succeeded");
    let log = format!("logs/{}.log", job["machine"].as_str().unwrap());
    assert_eq!(
        fs::read_to_string(world.records().join(log)).unwrap(),
        SUCCESS
    );
}

#[test]
fn a_new_process_continues_with_the_job_that_runs() {
    let world = World::new();
    let before = world.start(1);
    until("a machine", || world.ready() == 1);
    let id = world.only_machine();
    before.kill();
    let _after = world.start(1);
    world.finish_all();
    until("the job", || world.jobs().len() == 1);
    assert_eq!(world.jobs()[0]["machine"], id.replace("sbx_", "concorde-"));
    until("a new machine", || world.ready() == 2);
    assert_ne!(world.only_machine(), id);
}

#[test]
fn a_new_process_deletes_machines_that_were_not_ready_or_are_too_many() {
    let world = World::new();
    let before = world.start(2);
    until("two machines", || world.ready() == 2);
    before.kill();
    let half = Machine {
        id: "sbx_00000000000000aa".into(),
        name: "concorde-00000000000000aa".into(),
        repository: REPOSITORY.into(),
        runner_id: None,
        folder: None,
    };
    SandboxHost::new(&world.host.url, HOST_TOKEN)
        .create(&half.id)
        .unwrap();
    Records::open(&world.records())
        .unwrap()
        .save(&half)
        .unwrap();
    assert_eq!(world.host.machines().len(), 3);
    let _after = world.start(1);
    until("one machine", || world.known_machines().len() == 1);
    assert_ne!(world.only_machine(), half.id);
    assert_eq!(world.runners().len(), 1);
}

#[test]
fn a_full_or_silent_host_costs_time_and_no_job() {
    let world = World::new();
    world.host.set_full(3);
    let _pool = world.start(1);
    until("a machine", || world.ready() == 1);
    assert_eq!(world.log().matches("the host is full").count(), 3);
    let id = world.only_machine();
    world.host.set_silent(10);
    world.finish_all();
    until("the job", || world.jobs().len() == 1);
    assert_eq!(world.jobs()[0]["machine"], id.replace("sbx_", "concorde-"));
}

#[test]
fn a_machine_that_vanishes_is_replaced() {
    let world = World::new();
    let _pool = world.start(1);
    until("a machine", || world.ready() == 1);
    world.host.destroy(&world.only_machine());
    until("a new machine", || world.ready() == 2);
    assert_eq!(world.runners(), [2]);
    assert!(world.jobs().is_empty());
}

#[test]
fn a_deletion_that_fails_is_tried_again() {
    let world = World::new();
    let _pool = world.start(1);
    until("a machine", || world.ready() == 1);
    world.github.lock().unwrap().refused_removals = 1;
    world.finish_all();
    until("a new machine", || world.ready() == 2);
    assert!(world.log().contains("cannot delete"));
    assert_eq!(
        (world.known_machines().len(), world.runners().len()),
        (1, 1)
    );
}

#[test]
fn a_runner_with_a_wrong_checksum_never_starts() {
    let world = World::new();
    let _pool = world.start_with("1", &"0".repeat(64));
    until("a failure", || world.log().contains("wrong checksum"));
    assert_eq!((world.runners().len(), world.ready()), (0, 0));
}

#[test]
fn a_removal_leaves_no_machine_and_no_runner() {
    let world = World::new();
    let pool = world.start(2);
    until("two machines", || world.ready() == 2);
    pool.kill();
    assert!(world.start_with("remove", "").0.wait().unwrap().success());
    assert!(world.host.machines().is_empty());
    assert!(world.runners().is_empty());
    assert!(world.known_machines().is_empty());
}

#[test]
fn two_processes_cannot_share_the_records() {
    let world = World::new();
    let records = Records::open(&world.records()).unwrap();
    assert!(
        Records::open(&world.records())
            .unwrap_err()
            .contains("in use")
    );
    drop(records);
    fs::write(world.records().join("machines.json"), "[{\"id\":1}]").unwrap();
    assert!(
        Records::open(&world.records())
            .unwrap_err()
            .contains("is damaged")
    );
}

#[test]
fn no_secret_gets_into_the_log_or_the_records() {
    let world = World::new();
    world.host.set_full(1);
    let _pool = world.start(1);
    until("a machine", || world.ready() == 1);
    world.finish_all();
    until("a second machine", || world.ready() == 2);
    let logs = fs::read_dir(world.records().join("logs"))
        .unwrap()
        .map(|log| log.unwrap().path());
    let files = [
        world.records().join("machines.json"),
        world.records().join("jobs.jsonl"),
    ];
    let mut text = world.log();
    for file in logs.chain(files) {
        text += &fs::read_to_string(file).unwrap();
    }
    assert!(text.contains("Succeeded") && text.contains("runnerId"));
    for (kind, secret) in [
        ("job config", "secret-"),
        ("host token", HOST_TOKEN),
        ("GitHub token", GITHUB_TOKEN),
    ] {
        assert!(!text.contains(secret), "the {kind} is in a file");
    }
}
