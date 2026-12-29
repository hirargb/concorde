//! Files on disk, one for each entry. The oldest unused ones go when the limit is reached.

use std::fs::{self, File};
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::SystemTime;

use serde_json::{Map, Value};
use shared::random;
use shared::sha256::{self, Sha256};

use crate::route::Kind;

const MARKER: &str = "ffci-cache.txt";
const INCOMING: &str = "incoming";
const HEADERS: &str = ".json";

pub type Headers = Vec<(String, String)>;

#[derive(Debug, PartialEq, Eq)]
pub enum Saved {
    New,
    Exists,
    Incomplete,
    WrongHash,
}

pub struct Entry {
    pub file: File,
    pub size: u64,
    pub headers: Headers,
}

pub struct Store {
    directory: PathBuf,
    max_bytes: u64,
    /// The size of all entries. Who holds it is the only one that adds or deletes entries.
    bytes: Mutex<u64>,
}

struct Stored {
    path: PathBuf,
    size: u64,
    used_at: SystemTime,
}

impl Store {
    pub fn open(directory: &Path, max_bytes: u64) -> Result<Self, String> {
        let fail = |error: io::Error| format!("{}: {error}", directory.display());
        let marker = directory.join(MARKER);
        fs::create_dir_all(directory).map_err(fail)?;
        // The store deletes files, so it must never work in a folder of something else.
        if !marker.exists() && fs::read_dir(directory).map_err(fail)?.next().is_some() {
            let directory = directory.display();
            return Err(format!(
                "{directory} has other files: give an empty folder for the cache"
            ));
        }
        let note = "This folder belongs to the cache of Concorde, which deletes old files in it.\n";
        fs::write(marker, note).map_err(fail)?;
        // An upload that was running when the server stopped is not complete.
        let incoming = directory.join(INCOMING);
        if incoming.exists() {
            fs::remove_dir_all(&incoming).map_err(fail)?;
        }
        fs::create_dir(&incoming).map_err(fail)?;
        let store = Store {
            directory: directory.into(),
            max_bytes,
            bytes: Mutex::new(0),
        };
        *store.lock() = store
            .list()
            .map_err(fail)?
            .iter()
            .map(|stored| stored.size)
            .sum();
        Ok(store)
    }

    pub fn find(&self, kind: Kind, hash: &str) -> Option<Entry> {
        let path = self.path(kind, hash);
        // The lock keeps the entry and its headers together.
        let _bytes = self.lock();
        let file = File::open(&path).ok()?;
        let size = file.metadata().ok()?.len();
        // The time says when the entry was used. Without it, the entry only goes earlier.
        let _ = file.set_modified(SystemTime::now());
        Some(Entry {
            file,
            size,
            headers: read_headers(&path),
        })
    }

    /// `size` is the length that the client announced.
    pub fn upload(
        &self,
        kind: Kind,
        hash: &str,
        size: u64,
        headers: Headers,
    ) -> io::Result<Upload<'_>> {
        let incoming = self.directory.join(INCOMING).join(random::hex(16));
        let file = File::create_new(&incoming)?;
        let path = self.path(kind, hash);
        let sha = (kind == Kind::BazelContents).then(|| (Sha256::default(), hash.to_string()));
        Ok(Upload {
            store: self,
            kind,
            incoming,
            file,
            path,
            headers,
            sha,
            size,
            received: 0,
        })
    }

    fn publish(&self, upload: &Upload) -> io::Result<Saved> {
        let mut bytes = self.lock();
        let path = &upload.path;
        fs::create_dir_all(path.parent().unwrap_or(&self.directory))?;
        let previous = fs::metadata(path).ok().map(|metadata| metadata.len());
        // Bazel writes a result again when a file that it names is no longer in the cache. For the
        // others the first content stays, because its signature belongs to it.
        if previous.is_some() && upload.kind != Kind::BazelAction {
            return Ok(Saved::Exists);
        }
        if !upload.headers.is_empty() {
            let headers = upload
                .headers
                .iter()
                .map(|(name, value)| (name.clone(), value.clone().into()));
            fs::write(
                headers_path(path),
                Value::Object(headers.collect()).to_string(),
            )?;
        }
        fs::rename(&upload.incoming, path)?;
        *bytes = (*bytes + upload.size).saturating_sub(previous.unwrap_or(0));
        if *bytes > self.max_bytes {
            *bytes = self.clean()?;
        }
        Ok(Saved::New)
    }

    /// Deletes a little more than necessary, so that not every upload has to look at all files.
    fn clean(&self) -> io::Result<u64> {
        let mut entries = self.list()?;
        entries.sort_by_key(|stored| stored.used_at);
        let mut bytes: u64 = entries.iter().map(|stored| stored.size).sum();
        for Stored { path, size, .. } in entries {
            if bytes <= self.max_bytes / 10 * 9 {
                break;
            }
            fs::remove_file(&path)?;
            let _ = fs::remove_file(headers_path(&path));
            bytes -= size;
        }
        Ok(bytes)
    }

    fn list(&self) -> io::Result<Vec<Stored>> {
        let mut entries = Vec::new();
        for kind in Kind::ALL {
            let directory = self.directory.join(kind.folder());
            if !directory.exists() {
                continue;
            }
            for group in fs::read_dir(directory)? {
                for item in fs::read_dir(group?.path())? {
                    let path = item?.path();
                    if path.to_string_lossy().ends_with(HEADERS) {
                        continue;
                    }
                    let metadata = fs::metadata(&path)?;
                    entries.push(Stored {
                        size: metadata.len(),
                        used_at: metadata.modified()?,
                        path,
                    });
                }
            }
        }
        Ok(entries)
    }

    fn path(&self, kind: Kind, hash: &str) -> PathBuf {
        let group = &hash[..hash.len().min(2)];
        self.directory.join(kind.folder()).join(group).join(hash)
    }

    fn lock(&self) -> MutexGuard<'_, u64> {
        self.bytes.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// An entry that arrives. Nobody can read it before `finish`, and it is deleted without it.
pub struct Upload<'a> {
    store: &'a Store,
    kind: Kind,
    incoming: PathBuf,
    file: File,
    path: PathBuf,
    headers: Headers,
    sha: Option<(Sha256, String)>,
    size: u64,
    received: u64,
}

impl Upload<'_> {
    pub fn write(&mut self, data: &[u8]) -> io::Result<()> {
        self.received += data.len() as u64;
        if let Some((sha, _)) = &mut self.sha {
            sha.update(data);
        }
        self.file.write_all(data)
    }

    pub fn finish(mut self) -> io::Result<Saved> {
        if self.received != self.size {
            return Ok(Saved::Incomplete);
        }
        if let Some((sha, hash)) = self.sha.take()
            && sha256::to_hex(&sha.finish()) != hash
        {
            return Ok(Saved::WrongHash);
        }
        self.file.sync_all()?;
        self.store.publish(&self)
    }
}

impl Drop for Upload<'_> {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.incoming);
    }
}

fn headers_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(HEADERS);
    name.into()
}

fn read_headers(path: &Path) -> Headers {
    let text = fs::read_to_string(headers_path(path)).unwrap_or_default();
    let headers: Map<String, Value> = serde_json::from_str(&text).unwrap_or_default();
    headers
        .iter()
        .filter_map(|(name, value)| Some((name.clone(), value.as_str()?.into())))
        .collect()
}
