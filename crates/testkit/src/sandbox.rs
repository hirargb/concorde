//! A sandbox host whose machines are home folders. Their commands run in a real shell.

use std::collections::HashMap;
use std::fs::{self, File};
use std::os::unix::process::{CommandExt as _, ExitStatusExt as _};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use shared::random;

use crate::folder::TempFolder;
use crate::http::{self, Request, Response};

pub const HOST_TOKEN: &str = "host-token";

#[derive(Default)]
struct State {
    /// The home folder of each machine.
    machines: HashMap<String, PathBuf>,
    /// The process group of each command, with its machine.
    commands: Vec<(u32, String)>,
    full: u32,
    silent: u32,
}

pub struct StandInHost {
    pub url: String,
    pub root: TempFolder,
    state: Arc<Mutex<State>>,
}

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Kills only what the stand-in started. A group that ended by itself is no problem.
fn kill(group: u32) {
    let _ = Command::new("kill")
        .args(["-KILL", "--", &format!("-{group}")])
        .output();
}

/// The commands and the files of a machine end with it.
fn destroy(state: &Mutex<State>, id: &str) {
    let mut state = lock(state);
    let Some(home) = state.machines.remove(id) else {
        return;
    };
    let (own, others) = state
        .commands
        .drain(..)
        .partition(|(_, machine)| machine == id);
    state.commands = others;
    drop(state);
    let own: Vec<(u32, String)> = own;
    own.iter().for_each(|(group, _)| kill(*group));
    let _ = fs::remove_dir_all(home);
}

impl StandInHost {
    pub fn start() -> Self {
        let root = TempFolder::new();
        let state = Arc::new(Mutex::new(State::default()));
        let (shared, folder) = (Arc::clone(&state), root.to_path_buf());
        let address = http::serve(move |request| answer(&shared, &folder, &request));
        StandInHost {
            url: format!("http://{address}"),
            root,
            state,
        }
    }

    pub fn machines(&self) -> HashMap<String, PathBuf> {
        lock(&self.state).machines.clone()
    }

    pub fn destroy(&self, id: &str) {
        destroy(&self.state, id);
    }

    /// The next `count` machines cannot be created.
    pub fn set_full(&self, count: u32) {
        lock(&self.state).full = count;
    }

    /// The next `count` commands get an error.
    pub fn set_silent(&self, count: u32) {
        lock(&self.state).silent = count;
    }
}

impl Drop for StandInHost {
    fn drop(&mut self) {
        self.machines().keys().for_each(|id| self.destroy(id));
    }
}

fn error(status: u16, message: &str) -> Response {
    Response::new(status, json!({ "error": message }).to_string())
}

fn answer(state: &Mutex<State>, root: &Path, request: &Request) -> Response {
    if request.header("authorization") != Some(&format!("Bearer {HOST_TOKEN}")) {
        return error(401, "wrong token");
    }
    let (path, query) = request.path.split_once('?').unwrap_or((&request.path, ""));
    let mut parts = path
        .trim_start_matches("/v1/sandboxes")
        .trim_start_matches('/')
        .split('/');
    let (id, action) = (
        parts.next().unwrap_or_default(),
        parts.next().unwrap_or_default(),
    );
    let body: Value = serde_json::from_slice(&request.body).unwrap_or_default();
    if request.method == "POST" && id.is_empty() {
        return create(
            &mut lock(state),
            root,
            body["id"].as_str().unwrap_or_default(),
        );
    }
    let Some(home) = lock(state).machines.get(id).cloned() else {
        return error(404, "no such sandbox");
    };
    let file = decode(query.trim_start_matches("path="));
    match (request.method.as_str(), action) {
        ("DELETE", "") => {
            destroy(state, id);
            Response::new(200, "{}")
        }
        ("POST", "exec") => exec(state, root, id, &home, &body),
        ("PUT", "files") => match fs::write(file, &request.body) {
            Ok(()) => Response::new(200, "{}"),
            Err(problem) => error(500, &problem.to_string()),
        },
        ("GET", "files") => fs::read(file).map_or_else(
            |_| error(404, "no such file"),
            |text| Response::new(200, text),
        ),
        _ => error(405, "no such action"),
    }
}

fn create(state: &mut State, root: &Path, id: &str) -> Response {
    let key = id.strip_prefix("sbx_").unwrap_or_default();
    if key.len() != 16 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return error(400, "not an id");
    }
    if state.full > 0 {
        state.full -= 1;
        return error(503, "the host is full");
    }
    if state.machines.contains_key(id) {
        return error(409, "the sandbox already exists");
    }
    let home = root.join(id);
    fs::create_dir(&home).expect("a home folder");
    state.machines.insert(id.to_string(), home);
    Response::new(201, json!({ "id": id }).to_string())
}

fn exec(state: &Mutex<State>, root: &Path, id: &str, home: &Path, body: &Value) -> Response {
    // Files and not pipes, because a process in the background can keep a pipe open.
    let output = root.join(format!("output-{}", random::hex(8)));
    let errors = output.with_extension("errors");
    let mut child = {
        let mut state = lock(state);
        if state.silent > 0 {
            state.silent -= 1;
            return error(500, "the host restarts");
        }
        let child = Command::new("bash")
            .args(["-c", body["command"].as_str().unwrap_or_default()])
            .env_clear()
            .env("HOME", home)
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .stdin(std::process::Stdio::null())
            .stdout(File::create(&output).expect("a file for the output"))
            .stderr(File::create(&errors).expect("a file for the errors"))
            .process_group(0)
            .spawn()
            .expect("bash");
        state.commands.push((child.id(), id.to_string()));
        child
    };
    let end = Instant::now() + Duration::from_secs(body["timeout_s"].as_u64().unwrap_or(60));
    let status = loop {
        if let Some(status) = child.try_wait().expect("the state of a child") {
            break status;
        }
        if Instant::now() > end {
            kill(child.id());
        }
        thread::sleep(Duration::from_millis(5));
    };
    let text = |file: &Path| {
        let text = fs::read(file).unwrap_or_default();
        let _ = fs::remove_file(file);
        String::from_utf8_lossy(&text).into_owned()
    };
    let (stdout, stderr) = (text(&output), text(&errors));
    if !lock(state).machines.contains_key(id) {
        return error(404, "no such sandbox");
    }
    let exit_code = status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0));
    let result = json!({ "exit_code": exit_code, "stdout": stdout, "stderr": stderr });
    Response::new(200, result.to_string())
}

fn decode(text: &str) -> String {
    let mut bytes = Vec::new();
    let mut rest = text.as_bytes();
    while let [first, tail @ ..] = rest {
        let code = tail
            .get(..2)
            .and_then(|code| std::str::from_utf8(code).ok());
        match code.and_then(|code| u8::from_str_radix(code, 16).ok()) {
            Some(byte) if *first == b'%' => {
                bytes.push(byte);
                rest = &tail[2..];
            }
            _ => {
                bytes.push(*first);
                rest = tail;
            }
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}
