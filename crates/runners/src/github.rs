use serde_json::{Value, json};

use crate::request::Request;

const ANSWER_SECONDS: u32 = 30;
/// Runners of a repository without an organization are all in this group.
const DEFAULT_GROUP: u32 = 1;

pub struct Registration {
    pub runner_id: u64,
    /// A secret that lets one process take one job.
    pub jit_config: String,
}

/// Registers runners that take one job and are then removed by GitHub.
pub struct GitHub {
    url: String,
    headers: [String; 4],
}

impl GitHub {
    pub fn new(url: &str, token: &str) -> Self {
        let headers = [
            "accept: application/vnd.github+json".to_string(),
            format!("authorization: Bearer {token}"),
            "user-agent: concorde".to_string(),
            "x-github-api-version: 2022-11-28".to_string(),
        ];
        GitHub {
            url: url.into(),
            headers,
        }
    }

    pub fn register(
        &self,
        repository: &str,
        name: &str,
        labels: &[String],
    ) -> Result<Registration, String> {
        let body = json!({ "name": name, "labels": labels, "runner_group_id": DEFAULT_GROUP });
        let url = self.runners(repository, "generate-jitconfig");
        let answer = self.request("POST", &url, Some(&body.to_string())).send()?;
        let answer: Value = serde_json::from_str(&answer).unwrap_or_default();
        let runner_id = answer["runner"]["id"].as_u64();
        let jit_config = answer["encoded_jit_config"].as_str().map(str::to_string);
        match (runner_id, jit_config) {
            (Some(runner_id), Some(jit_config)) => Ok(Registration {
                runner_id,
                jit_config,
            }),
            _ => Err("GitHub gave no registration for the runner".to_string()),
        }
    }

    pub fn remove(&self, repository: &str, runner_id: u64) -> Result<(), String> {
        let url = self.runners(repository, &runner_id.to_string());
        Ok(self.request("DELETE", &url, None).send_deletion()?)
    }

    fn request<'a>(&'a self, method: &'a str, url: &'a str, body: Option<&'a str>) -> Request<'a> {
        Request {
            method,
            url,
            headers: &self.headers,
            body,
            timeout_seconds: ANSWER_SECONDS,
        }
    }

    fn runners(&self, repository: &str, path: &str) -> String {
        format!("{}/repos/{repository}/actions/runners/{path}", self.url)
    }
}
