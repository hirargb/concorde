use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Repository {
    /// The owner and the name, such as `octo/website`.
    pub name: String,
    /// How many machines wait for a job of this repository at all times.
    pub machines: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Settings {
    pub repositories: Vec<Repository>,
    pub labels: Vec<String>,
    pub sandbox_url: String,
    pub github_url: String,
    /// The records and the logs.
    pub directory: PathBuf,
}

const KNOWN: [&str; 5] = [
    "repositories",
    "labels",
    "sandboxUrl",
    "githubUrl",
    "directory",
];

impl Settings {
    pub fn read(file: &Path) -> Result<Self, String> {
        let text = fs::read_to_string(file).map_err(|error| error.to_string());
        let folder = file.parent().unwrap_or(Path::new("."));
        text.and_then(|text| Self::parse(&text, folder))
            .map_err(|problem| format!("{}: {problem}", file.display()))
    }

    fn parse(text: &str, folder: &Path) -> Result<Self, String> {
        let given: Value = serde_json::from_str(text).map_err(|error| error.to_string())?;
        let given = given.as_object().ok_or("the settings must be an object")?;
        only_known(given, &KNOWN)?;
        let repositories = given.get("repositories").and_then(Value::as_array);
        let repositories = repositories
            .filter(|list| !list.is_empty())
            .ok_or("\"repositories\" must be a list with at least one entry")?;
        let labels = match given.get("labels") {
            None => Some(vec!["concorde".to_string()]),
            Some(labels) => labels.as_array().and_then(|labels| {
                labels
                    .iter()
                    .map(|label| label.as_str().map(str::to_string))
                    .collect()
            }),
        };
        let url = |name, default| {
            Ok::<_, String>(
                text_of(given, name, default)?
                    .trim_end_matches('/')
                    .to_string(),
            )
        };
        Ok(Settings {
            repositories: repositories
                .iter()
                .map(parse_repository)
                .collect::<Result<_, _>>()?,
            labels: labels
                .filter(|labels| !labels.is_empty())
                .ok_or("\"labels\" must be a list of texts")?,
            sandbox_url: url("sandboxUrl", "http://127.0.0.1:7070")?,
            github_url: url("githubUrl", "https://api.github.com")?,
            directory: folder.join(text_of(given, "directory", "concorde-runners")?),
        })
    }
}

/// A setting that is not known can be a typing mistake, so it is never ignored.
fn only_known(given: &Map<String, Value>, known: &[&str]) -> Result<(), String> {
    match given.keys().find(|name| !known.contains(&name.as_str())) {
        Some(name) => Err(format!("unknown setting: {name}")),
        None => Ok(()),
    }
}

fn text_of<'a>(
    given: &'a Map<String, Value>,
    name: &str,
    default: &'a str,
) -> Result<&'a str, String> {
    match given.get(name) {
        None => Ok(default),
        Some(value) => value
            .as_str()
            .filter(|text| !text.is_empty())
            .ok_or_else(|| format!("\"{name}\" must be a text")),
    }
}

fn parse_repository(entry: &Value) -> Result<Repository, String> {
    let wrong = "\"repository\" must be an owner and a name, such as octo/website";
    let entry = entry.as_object().ok_or(wrong)?;
    only_known(entry, &["repository", "machines"])?;
    let name = entry
        .get("repository")
        .and_then(Value::as_str)
        .filter(|name| is_repository(name));
    let name = name.ok_or(wrong)?.to_string();
    let machines = entry.get("machines").map_or(Some(1), Value::as_u64);
    match machines.and_then(|machines| usize::try_from(machines).ok()) {
        Some(machines) if machines > 0 => Ok(Repository { name, machines }),
        _ => Err(format!(
            "\"machines\" of {name} must be a whole number above 0"
        )),
    }
}

fn is_repository(name: &str) -> bool {
    let is_part = |part: &str| {
        let is_known = |byte: u8| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte);
        !matches!(part, "" | "." | "..") && part.bytes().all(is_known)
    };
    name.split_once('/')
        .is_some_and(|(owner, name)| is_part(owner) && is_part(name))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Result<Settings, String> {
        Settings::parse(text, Path::new("/etc/concorde"))
    }

    #[test]
    fn only_the_repositories_are_necessary() {
        let settings = parse(r#"{"repositories":[{"repository":"octo/website"}]}"#).unwrap();
        let expected = Settings {
            repositories: vec![Repository {
                name: "octo/website".into(),
                machines: 1,
            }],
            labels: vec!["concorde".into()],
            sandbox_url: "http://127.0.0.1:7070".into(),
            github_url: "https://api.github.com".into(),
            directory: "/etc/concorde/concorde-runners".into(),
        };
        assert_eq!(settings, expected);
    }

    #[test]
    fn a_wrong_setting_stops_with_its_name() {
        let one = r#""repositories":[{"repository":"octo/website"}]"#;
        for (text, message) in [
            ("{", "EOF"),
            ("[]", "must be an object"),
            (
                &format!(r#"{{{one},"label":["x"]}}"#),
                "unknown setting: label",
            ),
            (r#"{"repositories":[]}"#, "at least one entry"),
            (
                r#"{"repositories":[{"repository":"website"}]}"#,
                "an owner and a name",
            ),
            (
                r#"{"repositories":[{"repository":"octo/.."}]}"#,
                "an owner and a name",
            ),
            (
                r#"{"repositories":[{"repository":"octo/a/b"}]}"#,
                "an owner and a name",
            ),
            (
                r#"{"repositories":[{"repository":"octo/a","machines":0}]}"#,
                "above 0",
            ),
            (
                r#"{"repositories":[{"repository":"octo/a","machine":2}]}"#,
                "unknown setting: machine",
            ),
            (&format!(r#"{{{one},"labels":[1]}}"#), "list of texts"),
            (
                &format!(r#"{{{one},"sandboxUrl":7070}}"#),
                "\"sandboxUrl\" must be a text",
            ),
        ] {
            let error = parse(text).unwrap_err();
            assert!(error.contains(message), "{text} gave: {error}");
        }
    }
}
