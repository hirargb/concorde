use std::fs;
use std::ops::Deref;
use std::path::{Path, PathBuf};

use shared::random;

/// A new folder that is deleted at the end of the test.
pub struct TempFolder(PathBuf);

impl TempFolder {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        let path = std::env::temp_dir().join(format!("concorde-test-{}", random::hex(8)));
        fs::create_dir(&path).expect("a temporary folder");
        TempFolder(
            path.canonicalize()
                .expect("the path of the temporary folder"),
        )
    }
}

impl Deref for TempFolder {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempFolder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
