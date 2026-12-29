use std::convert::Infallible;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use http_body_util::{BodyExt as _, Limited};
use hyper::body::Incoming;
use hyper::header::{ALLOW, AUTHORIZATION, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, HeaderMap};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{Map, Value, json};
use tokio::net::TcpListener;

use crate::access::{Access, Tokens};
use crate::body::{self, Body};
use crate::route::{Kind, Route, is_hash};
use crate::store::{Headers, Saved, Store};

const MAX_ENTRY_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_QUERY_BYTES: usize = 1024 * 1024;
const HEADER_LIMIT: Duration = Duration::from_secs(30);
/// How long an upload can be silent.
const SILENCE_LIMIT: Duration = Duration::from_secs(60);
/// What Turborepo sends with an entry and wants back. The tag is its signature of the content.
const TURBOREPO_HEADERS: [&str; 4] = [
    "x-artifact-tag",
    "x-artifact-duration",
    "x-artifact-sha",
    "x-artifact-dirty-hash",
];

type Answer = Response<Body>;

/// Answers until the process ends.
pub async fn serve(listener: TcpListener, store: Store, tokens: Tokens) {
    let shared = Arc::new((store, tokens));
    loop {
        let stream = match listener.accept().await {
            Ok((stream, _)) => stream,
            Err(error) => {
                eprintln!("cannot accept a connection: {error}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let shared = Arc::clone(&shared);
        tokio::spawn(async move {
            let service = service_fn(|request| {
                let shared = Arc::clone(&shared);
                async move { Ok::<_, Infallible>(answer(&shared.0, &shared.1, request).await) }
            });
            // An error here is a client that went away.
            let _ = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(HEADER_LIMIT)
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
}

async fn answer(store: &Store, tokens: &Tokens, request: Request<Incoming>) -> Answer {
    let (method, path) = (request.method().clone(), request.uri().path().to_string());
    let header = request
        .headers()
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok());
    let access = tokens.access(header);
    if access == Access::None {
        return refuse(StatusCode::UNAUTHORIZED, "a valid token is necessary");
    }
    let Some(route) = Route::find(&path) else {
        return refuse(StatusCode::NOT_FOUND, "no such path");
    };
    let result = match (route, &method) {
        (Route::Entry(kind, hash), &Method::GET) => Ok(download(store, kind, hash, true)),
        // Nx has no HEAD in its interface.
        (Route::Entry(kind, hash), &Method::HEAD) if kind != Kind::Nx => {
            Ok(download(store, kind, hash, false))
        }
        (Route::Entry(..), &Method::PUT) if access != Access::Write => {
            Ok(refuse(StatusCode::FORBIDDEN, "this token can only read"))
        }
        (Route::Entry(kind, hash), &Method::PUT) => upload(store, kind, hash, request).await,
        (Route::TurborepoStatus, &Method::GET) => {
            Ok(reply_json(StatusCode::OK, &json!({ "status": "enabled" })))
        }
        (Route::TurborepoEvents, &Method::POST) => Ok(reply_json(StatusCode::OK, &json!({}))),
        (Route::TurborepoQuery, &Method::POST) => Ok(describe(store, request).await),
        (route, _) => {
            let mut answer = refuse(StatusCode::METHOD_NOT_ALLOWED, "no such method");
            let allowed = match route {
                Route::Entry(Kind::Nx, _) => "GET, PUT",
                Route::Entry(..) => "GET, HEAD, PUT",
                Route::TurborepoStatus => "GET",
                Route::TurborepoEvents | Route::TurborepoQuery => "POST",
            };
            answer
                .headers_mut()
                .insert(ALLOW, allowed.parse().expect("a list of methods"));
            Ok(answer)
        }
    };
    result.unwrap_or_else(|error| {
        eprintln!("{method} {path}: {error}");
        refuse(StatusCode::INTERNAL_SERVER_ERROR, "the cache has a fault")
    })
}

fn download(store: &Store, kind: Kind, hash: &str, with_content: bool) -> Answer {
    let Some(entry) = store.find(kind, hash) else {
        return reply(StatusCode::NOT_FOUND, "not in the cache");
    };
    let mut answer = Response::builder()
        .header(CONTENT_TYPE, "application/octet-stream")
        .header(CONTENT_LENGTH, entry.size);
    for (name, value) in entry.headers {
        answer = answer.header(name, value);
    }
    let content = if with_content {
        body::file(entry.file, entry.size)
    } else {
        body::text("")
    };
    answer
        .body(content)
        .unwrap_or_else(|_| reply(StatusCode::NOT_FOUND, "not in the cache"))
}

async fn upload(
    store: &Store,
    kind: Kind,
    hash: &str,
    request: Request<Incoming>,
) -> io::Result<Answer> {
    let size = request
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|size| size.to_str().ok()?.parse().ok());
    let Some(size) = size else {
        return Ok(refuse(StatusCode::LENGTH_REQUIRED, "no content-length"));
    };
    // Nx continues without the cache after this status, and stops after others.
    if size > MAX_ENTRY_BYTES {
        return Ok(refuse(StatusCode::FORBIDDEN, "the entry is too large"));
    }
    let headers = if kind == Kind::Turborepo {
        signature(request.headers())
    } else {
        Vec::new()
    };
    let mut upload = store.upload(kind, hash, size, headers)?;
    let mut content = request.into_body();
    // A client that goes away or is silent leaves the upload incomplete.
    while let Ok(Some(Ok(frame))) = tokio::time::timeout(SILENCE_LIMIT, content.frame()).await {
        if let Some(data) = frame.data_ref() {
            upload.write(data)?;
        }
    }
    let saved = tokio::task::block_in_place(|| upload.finish())?;
    let status = match (&saved, kind) {
        (Saved::Incomplete | Saved::WrongHash, _) => StatusCode::BAD_REQUEST,
        (_, Kind::Turborepo) => StatusCode::ACCEPTED,
        (Saved::Exists, Kind::Nx) => StatusCode::CONFLICT,
        _ => StatusCode::OK,
    };
    Ok(match (saved, kind) {
        (Saved::Incomplete, _) => refuse(status, "the content is not complete"),
        (Saved::WrongHash, _) => refuse(status, "the content does not have this hash"),
        (_, Kind::Turborepo) => reply_json(status, &json!({ "urls": [] })),
        (Saved::Exists, _) => reply(status, "exists"),
        (Saved::New, _) => reply(status, "saved"),
    })
}

fn signature(headers: &HeaderMap) -> Headers {
    TURBOREPO_HEADERS
        .into_iter()
        .filter_map(|name| {
            Some((
                name.to_string(),
                headers.get(name)?.to_str().ok()?.to_string(),
            ))
        })
        .collect()
}

async fn describe(store: &Store, request: Request<Incoming>) -> Answer {
    let Ok(query) = Limited::new(request.into_body(), MAX_QUERY_BYTES)
        .collect()
        .await
    else {
        return refuse(StatusCode::BAD_REQUEST, "the query is too large");
    };
    let query: Value = serde_json::from_slice(&query.to_bytes()).unwrap_or_default();
    let Some(hashes) = query["hashes"].as_array() else {
        return reply(StatusCode::BAD_REQUEST, "the query has no hashes");
    };
    let answers: Map<String, Value> = hashes
        .iter()
        .filter_map(Value::as_str)
        .map(|hash| {
            (
                hash.to_string(),
                describe_entry(store, hash).unwrap_or_default(),
            )
        })
        .collect();
    reply_json(StatusCode::OK, &answers.into())
}

fn describe_entry(store: &Store, hash: &str) -> Option<Value> {
    let entry = is_hash(Kind::Turborepo, hash).then(|| store.find(Kind::Turborepo, hash))??;
    let header = |name: &str| {
        Some(
            entry
                .headers
                .iter()
                .find(|(given, _)| given == name)?
                .1
                .as_str(),
        )
    };
    let duration: f64 = header("x-artifact-duration")
        .and_then(|ms| ms.parse().ok())
        .unwrap_or(0.0);
    let mut info = json!({ "size": entry.size, "taskDurationMs": duration as u64 });
    if let Some(tag) = header("x-artifact-tag") {
        info["tag"] = tag.into();
    }
    Some(info)
}

fn reply(status: StatusCode, text: &'static str) -> Answer {
    let answer = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "text/plain");
    answer.body(body::text(text)).expect("a valid answer")
}

fn reply_json(status: StatusCode, value: &Value) -> Answer {
    let answer = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json");
    answer
        .body(body::text(value.to_string()))
        .expect("a valid answer")
}

/// Closes the connection, because the content of the request can still be on its way.
fn refuse(status: StatusCode, text: &'static str) -> Answer {
    let mut answer = reply(status, text);
    answer
        .headers_mut()
        .insert(CONNECTION, "close".parse().expect("a valid header"));
    answer
}
