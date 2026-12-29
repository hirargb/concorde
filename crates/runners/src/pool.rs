use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use shared::random;

use crate::github::GitHub;
use crate::records::{FinishedJob, Machine, Records};
use crate::release::Archive;
use crate::sandbox::SandboxHost;
use crate::scripts;
use crate::settings::Repository;

const INSTALL_SECONDS: u32 = 300;
const START_SECONDS: u32 = 30;
const WAIT_SECONDS: u32 = 90;
/// About 10 minutes. A restart of the sandbox host must not cost a job.
const MAX_SILENCE: u32 = 120;
const NAME_PREFIX: &str = "concorde-";

/// Keeps machines ready. Each one takes one job and is then deleted.
pub struct Pool {
    pub host: SandboxHost,
    pub github: GitHub,
    pub records: Records,
    pub archives: Vec<Archive>,
    pub labels: Vec<String>,
    pub log: Box<dyn Fn(String) + Send + Sync>,
    /// The pause after a failure. It doubles with each failure in a row, up to `max_retry`.
    pub retry: Duration,
    pub max_retry: Duration,
    pub undeleted: Mutex<Vec<Machine>>,
}

enum End {
    Exited(String),
    Gone,
}

impl Pool {
    /// Runs until the process is killed, which can happen at any time: the records know each
    /// machine, and the machines of an earlier process continue with the job that they have.
    pub fn run(&self, repositories: &[Repository]) {
        let mut earlier = self.records.machines();
        thread::scope(|scope| {
            for repository in repositories {
                for _ in 0..repository.machines {
                    let is_ready = |machine: &Machine| {
                        machine.repository == repository.name && machine.folder.is_some()
                    };
                    let index = earlier.iter().position(is_ready);
                    let machine = index.map(|index| earlier.swap_remove(index));
                    scope.spawn(|| self.keep_place(&repository.name, machine));
                }
            }
            for machine in &earlier {
                scope.spawn(|| self.retire(machine));
            }
        });
    }

    /// Deletes every machine, also one that has a job now. False when some could not be deleted.
    pub fn remove_all(&self) -> bool {
        let machines = self.records.machines();
        thread::scope(|scope| {
            for machine in &machines {
                scope.spawn(|| self.retire(machine));
            }
        });
        self.records.machines().is_empty()
    }

    fn keep_place(&self, repository: &str, mut earlier: Option<Machine>) {
        let mut pause = self.retry;
        loop {
            let machine = earlier.take().map_or_else(|| self.prepare(repository), Ok);
            match machine.and_then(|machine| self.serve(&machine)) {
                Ok(()) => pause = self.retry,
                Err(problem) => {
                    let seconds = pause.as_secs_f64().ceil();
                    self.log(
                        repository,
                        &format!("{problem}. The next try is in {seconds} s"),
                    );
                    thread::sleep(pause);
                    pause = (pause * 2).min(self.max_retry);
                }
            }
        }
    }

    fn prepare(&self, repository: &str) -> Result<Machine, String> {
        let undeleted = std::mem::take(&mut *self.undeleted());
        undeleted.iter().for_each(|machine| self.retire(machine));
        let key = random::hex(8);
        let mut machine = Machine {
            id: format!("sbx_{key}"),
            name: format!("{NAME_PREFIX}{key}"),
            repository: repository.to_string(),
            runner_id: None,
            folder: None,
        };
        let started = Instant::now();
        if let Err(problem) = self.start(&mut machine) {
            self.retire(&machine);
            return Err(problem);
        }
        let seconds = started.elapsed().as_secs_f64();
        self.log(
            repository,
            &format!("{} waits for a job (ready in {seconds:.1} s)", machine.name),
        );
        Ok(machine)
    }

    fn start(&self, machine: &mut Machine) -> Result<(), String> {
        // The record comes first: a crash after it can leave no machine that nobody knows.
        self.records.save(machine)?;
        self.host.create(&machine.id)?;
        let folder = self.command(machine, &scripts::install(&self.archives), INSTALL_SECONDS)?;
        let registration =
            self.github
                .register(&machine.repository, &machine.name, &self.labels)?;
        machine.runner_id = Some(registration.runner_id);
        self.records.save(machine)?;
        let secret = format!("{folder}/{}", scripts::SECRET_FILE);
        self.host
            .write(&machine.id, &secret, &registration.jit_config)?;
        self.command(machine, &scripts::start(&folder), START_SECONDS)?;
        machine.folder = Some(folder);
        self.records.save(machine)
    }

    /// Waits for the end of the job and deletes the machine.
    fn serve(&self, machine: &Machine) -> Result<(), String> {
        let folder = machine.folder.as_deref().unwrap_or_default();
        let result = match self.wait_for_end(machine, folder) {
            End::Gone => Err(format!(
                "{} does not answer or does not exist",
                machine.name
            )),
            End::Exited(code) => self.finish(machine, folder, &code),
        };
        self.retire(machine);
        result
    }

    fn finish(&self, machine: &Machine, folder: &str, code: &str) -> Result<(), String> {
        let log = self
            .host
            .read(&machine.id, &format!("{folder}/{}", scripts::LOG_FILE))?;
        self.records.save_log(machine, &log)?;
        let name = &machine.name;
        let job = FinishedJob::in_log(&log)
            .ok_or_else(|| format!("{name} ended without a job ({code}), see its log"))?;
        self.records.add_job(machine, &job)?;
        let message = format!("{} ended with {} on {name}", job.name, job.result);
        self.log(&machine.repository, &message);
        Ok(())
    }

    fn wait_for_end(&self, machine: &Machine, folder: &str) -> End {
        let mut silence = 0;
        loop {
            match self
                .host
                .run(&machine.id, &scripts::wait(folder), WAIT_SECONDS)
            {
                Ok(result) if result.exit_code == 0 => match result.stdout.trim() {
                    "running" => silence = 0,
                    code => return End::Exited(code.to_string()),
                },
                Err(error) if error.status == Some(404) => return End::Gone,
                _ if silence == MAX_SILENCE => return End::Gone,
                _ => {
                    silence += 1;
                    thread::sleep(self.retry);
                }
            }
        }
    }

    fn command(&self, machine: &Machine, script: &str, seconds: u32) -> Result<String, String> {
        let result = self.host.run(&machine.id, script, seconds)?;
        if result.exit_code == 0 {
            return Ok(result.stdout.trim().to_string());
        }
        let reason = match result.stderr.trim() {
            "" => format!("exit code {}", result.exit_code),
            text => text.lines().last().unwrap_or_default().to_string(),
        };
        Err(format!("a command in {} failed: {reason}", machine.name))
    }

    /// A failure keeps the record. The next machine or the next start tries it again.
    fn retire(&self, machine: &Machine) {
        let result = self
            .host
            .delete(&machine.id)
            .map_err(String::from)
            .and_then(|()| {
                if let Some(runner_id) = machine.runner_id {
                    self.github.remove(&machine.repository, runner_id)?;
                }
                self.records.forget(machine)
            });
        if let Err(problem) = result {
            self.log(
                &machine.repository,
                &format!("cannot delete {}: {problem}", machine.name),
            );
            self.undeleted().push(machine.clone());
        }
    }

    fn undeleted(&self) -> MutexGuard<'_, Vec<Machine>> {
        self.undeleted
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn log(&self, repository: &str, message: &str) {
        (self.log)(format!("{repository}: {message}"));
    }
}
