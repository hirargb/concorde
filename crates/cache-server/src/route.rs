//! The paths that each tool defines for its own cache servers.

/// Each kind has its own folder, so two tools can never read each other's entries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Nx,
    Turborepo,
    /// The result of an action. It names files that are in `BazelContents`.
    BazelAction,
    /// A file whose name is the SHA-256 of its content.
    BazelContents,
}

impl Kind {
    pub const ALL: [Kind; 4] = [
        Kind::Nx,
        Kind::Turborepo,
        Kind::BazelAction,
        Kind::BazelContents,
    ];

    pub fn folder(self) -> &'static str {
        match self {
            Kind::Nx => "nx",
            Kind::Turborepo => "turborepo",
            Kind::BazelAction => "bazel-ac",
            Kind::BazelContents => "bazel-cas",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Route<'a> {
    Entry(Kind, &'a str),
    TurborepoStatus,
    TurborepoEvents,
    TurborepoQuery,
}

impl<'a> Route<'a> {
    pub fn find(path: &'a str) -> Option<Self> {
        match path {
            "/v8/artifacts" => return Some(Route::TurborepoQuery),
            "/v8/artifacts/status" => return Some(Route::TurborepoStatus),
            "/v8/artifacts/events" => return Some(Route::TurborepoEvents),
            _ => {}
        }
        let (kind, hash) = [
            ("/v1/cache/", Kind::Nx),
            ("/v8/artifacts/", Kind::Turborepo),
            ("/bazel/v1/ac/", Kind::BazelAction),
            ("/bazel/v1/cas/", Kind::BazelContents),
        ]
        .into_iter()
        .find_map(|(prefix, kind)| Some((kind, path.strip_prefix(prefix)?)))?;
        is_hash(kind, hash).then_some(Route::Entry(kind, hash))
    }
}

/// The hash becomes a file name, so it must never have a dot or a slash.
pub fn is_hash(kind: Kind, hash: &str) -> bool {
    let is_name = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_';
    let is_digit = |byte: u8| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte);
    let has_length = (1..=128).contains(&hash.len());
    match kind {
        Kind::Nx => has_length && hash.bytes().all(is_name),
        Kind::Turborepo => has_length && hash.bytes().all(|byte| byte.is_ascii_hexdigit()),
        Kind::BazelAction | Kind::BazelContents => hash.len() == 64 && hash.bytes().all(is_digit),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_tool_has_its_paths() {
        let sha = "a1".repeat(32);
        assert_eq!(
            Route::find("/v1/cache/x-1_Z"),
            Some(Route::Entry(Kind::Nx, "x-1_Z"))
        );
        assert_eq!(
            Route::find("/v8/artifacts/AB12"),
            Some(Route::Entry(Kind::Turborepo, "AB12"))
        );
        assert_eq!(
            Route::find("/v8/artifacts/status"),
            Some(Route::TurborepoStatus)
        );
        let path = format!("/bazel/v1/cas/{sha}");
        assert_eq!(
            Route::find(&path),
            Some(Route::Entry(Kind::BazelContents, sha.as_str()))
        );
    }

    #[test]
    fn a_name_that_is_no_hash_has_no_route() {
        let long = "a".repeat(129);
        let names = [
            "", ".", "..", "../x", "a/b", "a.json", "%2e%2e", "a%00", "é", &long,
        ];
        for prefix in [
            "/v1/cache/",
            "/v8/artifacts/",
            "/bazel/v1/ac/",
            "/bazel/v1/cas/",
        ] {
            for name in names {
                assert_eq!(
                    Route::find(&format!("{prefix}{name}")),
                    None,
                    "{prefix}{name}"
                );
            }
        }
        assert_eq!(
            Route::find(&format!("/bazel/v1/ac/{}", "A1".repeat(32))),
            None
        );
        assert_eq!(Route::find("/"), None);
    }
}
