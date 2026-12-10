//! The RemoteDesktop restore token. Each session start uses up the token it
//! was given and returns the next one, so the file always holds the latest.

use std::io::{self, Write};
use std::path::PathBuf;

use crate::backend::BackendContext;

const FILE: &str = "portal-restore-token";

pub(super) struct TokenStore {
    /// `None` when the state directory could not be created: tokens then
    /// last only as long as the process.
    path: Option<PathBuf>,
}

impl TokenStore {
    pub fn new(context: &BackendContext) -> Self {
        let path = match context.state_dir() {
            Ok(dir) => Some(dir.join(FILE)),
            Err(error) => {
                tracing::warn!(%error, "no state directory for the portal restore token");
                None
            }
        };
        Self { path }
    }

    pub fn load(&self) -> Option<String> {
        let text = std::fs::read_to_string(self.path.as_ref()?).ok()?;
        let token = text.trim();
        (!token.is_empty()).then(|| token.to_owned())
    }

    pub fn exists(&self) -> bool {
        self.load().is_some()
    }

    /// Replaces the token, or removes it when `token` is `None`.
    pub fn store(&self, token: Option<&str>) {
        let Some(path) = &self.path else {
            return;
        };
        let result = match token {
            Some(token) => write_owner_only(path, token),
            None => match std::fs::remove_file(path) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            },
        };
        if let Err(error) = result {
            tracing::warn!(%error, "could not save the portal restore token");
        }
    }
}

fn write_owner_only(path: &std::path::Path, token: &str) -> io::Result<()> {
    let temporary = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&temporary)?;
    file.write_all(token.as_bytes())?;
    file.sync_all()?;
    std::fs::rename(&temporary, path)
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    #[test]
    fn the_token_is_kept_owner_only_and_replaced_or_removed() {
        let data = tempfile::tempdir().unwrap();
        let store = TokenStore::new(&BackendContext::new(data.path()));
        assert_eq!(store.load(), None);
        assert!(!store.exists());

        store.store(Some("first"));
        assert_eq!(store.load().as_deref(), Some("first"));
        let file = data.path().join("screen").join(FILE);
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);

        store.store(Some("second"));
        assert_eq!(store.load().as_deref(), Some("second"));
        assert!(!file.with_extension("tmp").exists());

        store.store(None);
        assert_eq!(store.load(), None);
        store.store(None);
    }

    #[test]
    fn a_blank_file_holds_no_token() {
        let data = tempfile::tempdir().unwrap();
        let store = TokenStore::new(&BackendContext::new(data.path()));
        std::fs::write(data.path().join("screen").join(FILE), "\n").unwrap();
        assert_eq!(store.load(), None);
    }
}
