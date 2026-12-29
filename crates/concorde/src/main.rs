//! The programs of Concorde that run on a server.

use std::env;
use std::net::IpAddr;
use std::path::Path;
use std::process::ExitCode;
use std::sync::Mutex;
use std::time::Duration;

use cache_server::{Store, Tokens};
use runners::github::GitHub;
use runners::pool::Pool;
use runners::records::Records;
use runners::release;
use runners::sandbox::SandboxHost;
use runners::settings::Settings;
use shared::args::Args;
use shared::time;

const USAGE: &str = "usage:
  concorde cache <folder> [--host 127.0.0.1] [--port 7650] [--max-gb 20]
  concorde runners <settings.json> [--remove]";

fn main() -> ExitCode {
    let mut given = env::args().skip(1);
    let result = match given.next().as_deref() {
        Some("cache") => cache(given),
        Some("runners") => runners(given),
        _ => Err(USAGE.to_string()),
    };
    result.unwrap_or_else(|message| {
        eprintln!("{message}");
        ExitCode::FAILURE
    })
}

fn secret(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

fn needed_secret(name: &str) -> Result<String, String> {
    secret(name).ok_or_else(|| format!("set {name}"))
}

fn cache(given: impl Iterator<Item = String>) -> Result<ExitCode, String> {
    let args = Args::parse(given, &["host", "port", "max-gb"], &[])?;
    let [folder] = args.positional.as_slice() else {
        return Err(USAGE.to_string());
    };
    let write = needed_secret("FFCI_CACHE_TOKEN")?;
    let host: IpAddr = args
        .option("host", "127.0.0.1")
        .parse()
        .map_err(|_| "--host needs an IP address")?;
    let port: u16 = args
        .option("port", "7650")
        .parse()
        .map_err(|_| "--port needs a port number")?;
    let gigabytes: f64 = args.option("max-gb", "20").parse().unwrap_or(0.0);
    if !(gigabytes > 0.0 && gigabytes.is_finite()) {
        return Err("--max-gb needs a number above 0".to_string());
    }
    let tokens = Tokens::new(write, secret("FFCI_CACHE_READ_TOKEN"))?;
    let store = Store::open(Path::new(folder), (gigabytes * 1024f64.powi(3)) as u64)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build();
    let runtime = runtime.map_err(|error| format!("cannot start: {error}"))?;
    runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind((host, port)).await;
        let listener =
            listener.map_err(|error| format!("cannot listen on {host}:{port}: {error}"))?;
        let address = listener.local_addr().map_err(|error| error.to_string())?;
        println!("The cache is at http://{address}");
        if !host.is_loopback() {
            println!("NOTE the connection is not encrypted: put a proxy with TLS in front of it");
        }
        cache_server::serve(listener, store, tokens).await;
        Ok(ExitCode::SUCCESS)
    })
}

fn runners(given: impl Iterator<Item = String>) -> Result<ExitCode, String> {
    let args = Args::parse(given, &[], &["remove"])?;
    let [file] = args.positional.as_slice() else {
        return Err(USAGE.to_string());
    };
    let settings = Settings::read(Path::new(file))?;
    let pool = Pool {
        host: SandboxHost::new(&settings.sandbox_url, &needed_secret("FFCI_SANDBOX_TOKEN")?),
        github: GitHub::new(&settings.github_url, &needed_secret("FFCI_GITHUB_TOKEN")?),
        records: Records::open(&settings.directory)?,
        archives: release::archives(),
        labels: settings.labels,
        log: Box::new(|line| println!("{} {line}", time::now())),
        retry: Duration::from_secs(5),
        max_retry: Duration::from_secs(300),
        undeleted: Mutex::default(),
    };
    if !args.has("remove") {
        pool.run(&settings.repositories);
        return Ok(ExitCode::SUCCESS);
    }
    if pool.remove_all() {
        println!("Every machine is deleted");
        return Ok(ExitCode::SUCCESS);
    }
    println!("Some machines are left, run it again");
    Ok(ExitCode::FAILURE)
}
