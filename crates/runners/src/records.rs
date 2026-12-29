use std::fs::{self, File, OpenOptions};
use std::io::{self, Write as _};
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::{Value, json};
use shared::time;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Machine {
    /// The id at the sandbox host.
    pub id: String,
    pub name: String,
    pub repository: String,
    pub runner_id: Option<u64>,
    /// The folder of the runner in the machine. None until the runner started.
    pub folder: Option<String>,
}

impl Machine {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "repository": self.repository,
            "runnerId": self.runner_id,
            "folder": self.folder,
        })
    }

    fn from_json(value: &Value) -> Option<Self> {
        let text = |name: &str| value[name].as_str().map(str::to_string);
        Some(Machine {
            id: text("id")?,
            name: text("name")?,
            repository: text("repository")?,
            runner_id: value["runnerId"].as_u64(),
            folder: text("folder"),
        })
    }
}

/// What must outlive this process: the machines that exist, the finished jobs and their logs.
#[derive(Debug)]
pub struct Records {
    directory: PathBuf,
    machines: Mutex<Vec<Machine>>,
    /// Two processes with the same records would delete each other's machines.
    _lock: File,
}

impl Records {
    pub fn open(directory: &Path) -> Result<Self, String> {
        let fail = |error: io::Error| format!("{}: {error}", directory.display());
        let logs = directory.join("logs");
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(logs)
            .map_err(fail)?;
        let lock = File::create(directory.join("lock")).map_err(fail)?;
        lock.try_lock()
            .map_err(|_| format!("{} is in use by another process", directory.display()))?;
        let file = directory.join("machines.json");
        let text = if file.exists() {
            fs::read_to_string(&file).map_err(fail)?
        } else {
            "[]".into()
        };
        // A list that cannot be read must stop the program, or its machines would run forever.
        let machines = serde_json::from_str::<Vec<Value>>(&text)
            .ok()
            .and_then(|list| list.iter().map(Machine::from_json).collect())
            .ok_or_else(|| format!("{} is damaged", file.display()))?;
        Ok(Records {
            directory: directory.into(),
            machines: Mutex::new(machines),
            _lock: lock,
        })
    }

    pub fn machines(&self) -> Vec<Machine> {
        self.lock().clone()
    }

    pub fn save(&self, machine: &Machine) -> Result<(), String> {
        self.change(|machines| {
            machines.retain(|known| known.id != machine.id);
            machines.push(machine.clone());
        })
    }

    pub fn forget(&self, machine: &Machine) -> Result<(), String> {
        self.change(|machines| machines.retain(|known| known.id != machine.id))
    }

    pub fn add_job(&self, machine: &Machine, job: &FinishedJob) -> Result<(), String> {
        let entry = json!({
            "at": time::now(),
            "repository": machine.repository,
            "machine": machine.name,
            "job": job.name,
            "result": job.result,
        });
        let file = self.directory.join("jobs.jsonl");
        OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&file)
            .and_then(|mut jobs| jobs.write_all(format!("{entry}\n").as_bytes()))
            .map_err(|error| format!("{}: {error}", file.display()))
    }

    pub fn save_log(&self, machine: &Machine, text: &str) -> Result<(), String> {
        let file = self
            .directory
            .join("logs")
            .join(format!("{}.log", machine.name));
        fs::write(&file, text).map_err(|error| format!("{}: {error}", file.display()))
    }

    /// A crash in the middle must leave the old list.
    fn change(&self, edit: impl FnOnce(&mut Vec<Machine>)) -> Result<(), String> {
        let mut machines = self.lock();
        edit(&mut machines);
        let list: Vec<Value> = machines.iter().map(Machine::to_json).collect();
        let (file, next) = (
            self.directory.join("machines.json"),
            self.directory.join("machines.json.next"),
        );
        File::create(&next)
            .and_then(|mut file| {
                file.write_all(format!("{:#}\n", Value::from(list)).as_bytes())?;
                file.sync_all()
            })
            .and_then(|()| fs::rename(&next, &file))
            .map_err(|error| format!("{}: {error}", file.display()))
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Machine>> {
        self.machines.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct FinishedJob {
    pub name: String,
    pub result: String,
}

impl FinishedJob {
    /// The job in the log of a runner. None when the runner ended without one.
    pub fn in_log(log: &str) -> Option<Self> {
        log.lines().find_map(|line| {
            let (_, rest) = line.split_once(": Job ")?;
            let (name, result) = rest.rsplit_once(" completed with result: ")?;
            Some(FinishedJob {
                name: name.into(),
                result: result.trim().into(),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_job_is_found_by_the_line_at_its_end() {
        let log = "Listening for Jobs\n2026-12-29 23:28:05Z: Running job: build (22)\n\
                   2026-12-29 23:28:12Z: Job build (22) completed with result: Succeeded\r\n";
        let job = FinishedJob {
            name: "build (22)".into(),
            result: "Succeeded".into(),
        };
        assert_eq!(FinishedJob::in_log(log), Some(job));
        assert_eq!(
            FinishedJob::in_log("2026-12-29 23:28:05Z: Running job: build"),
            None
        );
    }
}
