//! The RemoteDesktop restore token, with the outputs it was approved for.
//! Each session start uses up the token it was given and returns the next
//! one, so the file always holds the latest.

use std::io::{self, Write};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::outputs::OutputId;
use crate::backend::BackendContext;

const FILE: &str = "portal-restore-token";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Saved {
    pub token: String,
    /// The shared outputs, when the compositor named them.
    pub outputs: Vec<OutputId>,
}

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

    pub fn load(&self) -> Option<Saved> {
        let text = std::fs::read_to_string(self.path.as_ref()?).ok()?;
        let saved: Saved = serde_json::from_str(&text).ok()?;
        (!saved.token.is_empty()).then_some(saved)
    }

    pub fn exists(&self) -> bool {
        self.load().is_some()
    }

    /// Replaces the token, or removes it when `saved` is `None`.
    pub fn store(&self, saved: Option<&Saved>) {
        let Some(path) = &self.path else {
            return;
        };
        let result = match saved {
            Some(saved) => {
                write_owner_only(path, &serde_json::to_string(saved).unwrap_or_default())
            }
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

fn write_owner_only(path: &std::path::Path, text: &str) -> io::Result<()> {
    let temporary = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&temporary)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()?;
    std::fs::rename(&temporary, path)
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    fn saved(token: &str) -> Saved {
        Saved {
            token: token.into(),
            outputs: vec![OutputId {
                name: "DP-1".into(),
                description: "Dell U2720Q".into(),
            }],
        }
    }

    #[test]
    fn the_token_is_kept_owner_only_and_replaced_or_removed() {
        let data = tempfile::tempdir().unwrap();
        let store = TokenStore::new(&BackendContext::new(data.path()));
        assert_eq!(store.load(), None);
        assert!(!store.exists());

        store.store(Some(&saved("first")));
        assert_eq!(store.load(), Some(saved("first")));
        let file = data.path().join("screen").join(FILE);
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);

        store.store(Some(&saved("second")));
        assert_eq!(
            store.load().map(|saved| saved.token).as_deref(),
            Some("second")
        );
        assert!(!file.with_extension("tmp").exists());

        store.store(None);
        assert_eq!(store.load(), None);
        store.store(None);
    }

    #[test]
    fn a_blank_or_unreadable_file_holds_no_token() {
        let data = tempfile::tempdir().unwrap();
        let store = TokenStore::new(&BackendContext::new(data.path()));
        let file = data.path().join("screen").join(FILE);
        for text in ["\n", "a-bare-token", r#"{"token":"","outputs":[]}"#] {
            std::fs::write(&file, text).unwrap();
            assert_eq!(store.load(), None);
        }
    }
}
