//! HTTP requests with the `curl` of the system, so that no TLS library is part of this program.

use std::fmt;
use std::io::Write as _;
use std::process::{Command, Stdio};

#[derive(Debug)]
pub struct RequestError {
    /// The status of the answer, or None without an answer.
    pub status: Option<u16>,
    message: String,
}

impl fmt::Display for RequestError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl From<RequestError> for String {
    fn from(error: RequestError) -> Self {
        error.message
    }
}

pub struct Request<'a> {
    pub method: &'a str,
    pub url: &'a str,
    pub headers: &'a [String],
    pub body: Option<&'a str>,
    pub timeout_seconds: u32,
}

impl Request<'_> {
    /// Sends the request and gives the text of the answer. An error never has a header in it.
    pub fn send(&self) -> Result<String, RequestError> {
        let label = format!("{} {}", self.method, path(self.url));
        let fail = |status, reason: &str| {
            let reason: String = reason.trim().chars().take(300).collect();
            RequestError {
                status,
                message: format!("{label}: {reason}"),
            }
        };
        // The first option keeps out the settings of the user. The rest comes over stdin, because
        // every user of the machine can read the arguments of a process.
        let child = Command::new("curl")
            .args(["--disable", "--config", "-"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child =
            child.map_err(|error| fail(None, &format!("cannot start curl: {error}")))?;
        if let Some(mut stdin) = child.stdin.take() {
            // When curl ends early, its exit code says why.
            let _ = stdin.write_all(self.config().as_bytes());
        }
        let output = child
            .wait_with_output()
            .map_err(|error| fail(None, &error.to_string()))?;
        if !output.status.success() {
            return Err(fail(None, &String::from_utf8_lossy(&output.stderr)));
        }
        let answer = String::from_utf8_lossy(&output.stdout);
        let (body, status) = answer.rsplit_once('\n').unwrap_or_default();
        match status.parse() {
            Ok(200..=299) => Ok(body.to_string()),
            Ok(status) => Err(fail(Some(status), &format!("{status} {body}"))),
            Err(_) => Err(fail(None, "curl gave no status")),
        }
    }

    /// Like `send`, for something that may already be gone.
    pub fn send_deletion(&self) -> Result<(), RequestError> {
        match self.send() {
            Err(error) if error.status != Some(404) => Err(error),
            _ => Ok(()),
        }
    }

    fn config(&self) -> String {
        let mut lines = vec![
            "silent".to_string(),
            "show-error".to_string(),
            "globoff".to_string(),
            option("proto", "=http,https"),
            option("max-time", &self.timeout_seconds.to_string()),
            option("write-out", "\n%{http_code}"),
            option("request", self.method),
            option("url", self.url),
        ];
        lines.extend(self.headers.iter().map(|header| option("header", header)));
        if let Some(body) = self.body {
            lines.push(option("header", "content-type: application/json"));
            lines.push(option("data-raw", body));
        }
        lines.join("\n")
    }
}

/// One line of a curl config. These are the characters that have a meaning in quotes.
fn option(name: &str, value: &str) -> String {
    let mut line = format!("{name} = \"");
    for character in value.chars() {
        match character {
            '\\' => line += "\\\\",
            '"' => line += "\\\"",
            '\n' => line += "\\n",
            '\r' => line += "\\r",
            '\t' => line += "\\t",
            other => line.push(other),
        }
    }
    line + "\""
}

/// The path without the query, for messages.
fn path(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let path = rest.find('/').map_or("/", |start| &rest[start..]);
    path.split('?').next().unwrap_or(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_value_cannot_add_an_option() {
        let line = option("header", "a: \"b\"\nurl = \"http://other\" \\");
        assert_eq!(line, r#"header = "a: \"b\"\nurl = \"http://other\" \\""#);
        assert_eq!(line.lines().count(), 1);
    }

    #[test]
    fn a_message_has_the_path_only() {
        assert_eq!(path("https://api.github.com/repos/a/b?x=1"), "/repos/a/b");
        assert_eq!(path("http://host"), "/");
    }
}
