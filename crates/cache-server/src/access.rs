use shared::secret;

const MIN_TOKEN_LENGTH: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Access {
    None,
    Read,
    Write,
}

#[derive(Debug)]
pub struct Tokens {
    write: String,
    read: Option<String>,
}

impl Tokens {
    /// The token for reading is for jobs that must not change the cache, such as those of a pull
    /// request.
    pub fn new(write: String, read: Option<String>) -> Result<Self, String> {
        if [Some(&write), read.as_ref()]
            .into_iter()
            .flatten()
            .any(|t| t.len() < MIN_TOKEN_LENGTH)
        {
            return Err(format!(
                "a token needs {MIN_TOKEN_LENGTH} characters or more"
            ));
        }
        if read.as_ref() == Some(&write) {
            return Err("the two tokens must be different".to_string());
        }
        Ok(Tokens { write, read })
    }

    pub fn access(&self, header: Option<&str>) -> Access {
        let given = header
            .and_then(|header| header.strip_prefix("Bearer "))
            .unwrap_or_default();
        if secret::is_same(given, &self.write) {
            Access::Write
        } else if self
            .read
            .as_ref()
            .is_some_and(|read| secret::is_same(given, read))
        {
            Access::Read
        } else {
            Access::None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_and_equal_tokens_are_refused() {
        let long = "w".repeat(32);
        assert!(
            Tokens::new("short".into(), None)
                .unwrap_err()
                .contains("32 characters")
        );
        assert!(Tokens::new(long.clone(), Some(String::new())).is_err());
        assert!(
            Tokens::new(long.clone(), Some(long))
                .unwrap_err()
                .contains("different")
        );
    }

    #[test]
    fn each_token_opens_its_own_access() {
        let (write, read) = ("w".repeat(32), "r".repeat(32));
        let tokens = Tokens::new(write.clone(), Some(read.clone())).unwrap();
        assert_eq!(
            tokens.access(Some(&format!("Bearer {write}"))),
            Access::Write
        );
        assert_eq!(tokens.access(Some(&format!("Bearer {read}"))), Access::Read);
        for wrong in [None, Some(""), Some("Bearer "), Some(write.as_str())] {
            assert_eq!(tokens.access(wrong), Access::None);
        }
    }
}
