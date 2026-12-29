use serde_json::{Value, json};

use crate::request::{Request, RequestError};

/// A cold start of a virtual machine can take minutes on a full host.
const CREATE_SECONDS: u32 = 280;
const ANSWER_SECONDS: u32 = 30;

#[derive(Debug, PartialEq, Eq)]
pub struct CommandResult {
    pub exit_code: i64,
    pub stdout: String,
    pub stderr: String,
}

/// The HTTP interface of the program that makes virtual machines on a server.
pub struct SandboxHost {
    url: String,
    authorization: String,
}

impl SandboxHost {
    pub fn new(url: &str, token: &str) -> Self {
        SandboxHost {
            url: url.into(),
            authorization: format!("authorization: Bearer {token}"),
        }
    }

    /// The caller chooses the id, so it can record it first and always clean up.
    pub fn create(&self, id: &str) -> Result<(), RequestError> {
        let body = json!({ "id": id }).to_string();
        self.send("POST", "/v1/sandboxes", Some(&body), CREATE_SECONDS)
            .map(drop)
    }

    pub fn run(
        &self,
        id: &str,
        command: &str,
        seconds: u32,
    ) -> Result<CommandResult, RequestError> {
        let body = json!({ "command": command, "timeout_s": seconds }).to_string();
        let path = format!("/v1/sandboxes/{id}/exec");
        let answer = self.send("POST", &path, Some(&body), seconds + ANSWER_SECONDS)?;
        let answer: Value = serde_json::from_str(&answer).unwrap_or_default();
        let text = |name: &str| answer[name].as_str().unwrap_or_default().to_string();
        Ok(CommandResult {
            exit_code: answer["exit_code"].as_i64().unwrap_or(-1),
            stdout: text("stdout"),
            stderr: text("stderr"),
        })
    }

    pub fn write(&self, id: &str, file: &str, text: &str) -> Result<(), RequestError> {
        self.send("PUT", &file_path(id, file), Some(text), ANSWER_SECONDS)
            .map(drop)
    }

    pub fn read(&self, id: &str, file: &str) -> Result<String, RequestError> {
        self.send("GET", &file_path(id, file), None, ANSWER_SECONDS)
    }

    pub fn delete(&self, id: &str) -> Result<(), RequestError> {
        let url = format!("{}/v1/sandboxes/{id}", self.url);
        self.request("DELETE", &url, None, ANSWER_SECONDS)
            .send_deletion()
    }

    fn send(
        &self,
        method: &str,
        path: &str,
        body: Option<&str>,
        timeout_seconds: u32,
    ) -> Result<String, RequestError> {
        let url = format!("{}{path}", self.url);
        self.request(method, &url, body, timeout_seconds).send()
    }

    fn request<'a>(
        &'a self,
        method: &'a str,
        url: &'a str,
        body: Option<&'a str>,
        timeout_seconds: u32,
    ) -> Request<'a> {
        let headers = std::slice::from_ref(&self.authorization);
        Request {
            method,
            url,
            headers,
            body,
            timeout_seconds,
        }
    }
}

fn file_path(id: &str, file: &str) -> String {
    let is_plain = |byte: u8| byte.is_ascii_alphanumeric() || b"-._~/".contains(&byte);
    let encode = |byte| {
        if is_plain(byte) {
            char::from(byte).into()
        } else {
            format!("%{byte:02X}")
        }
    };
    let file: String = file.bytes().map(encode).collect();
    format!("/v1/sandboxes/{id}/files?path={file}")
}
