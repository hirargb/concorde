use std::fs::{self, File};
use std::io::Write as _;
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::time::{Duration, SystemTime};

use cache_server::{Store, Tokens, serve};
use shared::sha256;
use testkit::folder::TempFolder;
use testkit::http::{Response, read_response, send};
use testkit::until;

const WRITE: &str = "wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww";
const READ: &str = "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr";

struct Cache(SocketAddr);

impl Cache {
    fn start(folder: &Path, max_bytes: u64) -> Self {
        let store = Store::open(folder, max_bytes).unwrap();
        let tokens = Tokens::new(WRITE.into(), Some(READ.into())).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .unwrap();
            let _guard = runtime.enter();
            let listener = tokio::net::TcpListener::from_std(listener).unwrap();
            runtime.block_on(serve(listener, store, tokens));
        });
        Cache(address)
    }

    fn send_as(&self, token: &str, method: &str, path: &str, body: &[u8]) -> Response {
        let token = format!("Bearer {token}");
        send(self.0, method, path, &[("authorization", &token)], body)
    }

    fn send(&self, method: &str, path: &str, body: &[u8]) -> Response {
        self.send_as(WRITE, method, path, body)
    }

    fn status(&self, method: &str, path: &str, body: &[u8]) -> u16 {
        self.send(method, path, body).status
    }

    fn get(&self, path: &str) -> Option<String> {
        let answer = self.send("GET", path, b"");
        (answer.status == 200).then(|| answer.text())
    }
}

fn names(folder: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(folder)
        .unwrap()
        .map(|item| item.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

#[test]
fn nx_can_store_an_output_once_and_read_it_again() {
    let folder = TempFolder::new();
    let cache = Cache::start(&folder, 10_000_000);
    let body: Vec<u8> = (0..700_001u32).map(|i| (i % 251) as u8).collect();
    assert_eq!(cache.status("GET", "/v1/cache/123", b""), 404);
    assert_eq!(cache.status("PUT", "/v1/cache/123", &body), 200);
    assert_eq!(cache.status("PUT", "/v1/cache/123", b"other"), 409);
    let answer = cache.send_as(READ, "GET", "/v1/cache/123", b"");
    assert_eq!((answer.status, answer.body == body), (200, true));
}

#[test]
fn turborepo_gets_back_the_signature_that_it_sent() {
    let folder = TempFolder::new();
    let cache = Cache::start(&folder, 10_000_000);
    let token = format!("Bearer {WRITE}");
    let put = |body: &[u8], tag: &str| {
        let headers = [
            ("authorization", token.as_str()),
            ("x-artifact-tag", tag),
            ("x-artifact-duration", "1200"),
            ("x-other", "no"),
        ];
        send(
            cache.0,
            "PUT",
            "/v8/artifacts/ab12?teamId=t",
            &headers,
            body,
        )
    };
    assert_eq!(
        cache.get("/v8/artifacts/status").unwrap(),
        r#"{"status":"enabled"}"#
    );
    let saved = put(b"first", "c2lnbmVk");
    assert_eq!(
        (saved.status, saved.text()),
        (202, r#"{"urls":[]}"#.to_string())
    );
    assert_eq!(put(b"second", "b3RoZXI=").status, 202);

    // The content and its signature must be from the same upload.
    let answer = cache.send("GET", "/v8/artifacts/ab12", b"");
    assert_eq!(
        (answer.text().as_str(), answer.header("x-artifact-tag")),
        ("first", Some("c2lnbmVk"))
    );
    assert_eq!(answer.header("x-other"), None);
    let head = cache.send("HEAD", "/v8/artifacts/ab12", b"");
    assert_eq!(
        (head.status, head.header("content-length")),
        (200, Some("5"))
    );

    let query = br#"{"hashes":["ab12","ff","../../x"]}"#;
    let answer = cache.send("POST", "/v8/artifacts", query).text();
    let expected = r#"{"size":5,"tag":"c2lnbmVk","taskDurationMs":1200}"#;
    assert_eq!(
        answer,
        format!(r#"{{"../../x":null,"ab12":{expected},"ff":null}}"#)
    );
    assert_eq!(cache.status("POST", "/v8/artifacts", b"[]"), 400);
    assert_eq!(cache.status("POST", "/v8/artifacts/events", b"[]"), 200);
}

#[test]
fn bazel_can_replace_a_result_and_a_file_must_have_the_content_that_its_name_says() {
    let folder = TempFolder::new();
    let cache = Cache::start(&folder, 10_000_000);
    let name = sha256::to_hex(&sha256::digest(b"compiled"));
    let (contents, action) = (
        format!("/bazel/v1/cas/{name}"),
        format!("/bazel/v1/ac/{name}"),
    );
    assert_eq!(cache.status("PUT", &contents, b"changed"), 400);
    assert_eq!(cache.get(&contents), None);
    assert_eq!(cache.status("PUT", &contents, b"compiled"), 200);
    assert_eq!(cache.get(&contents).as_deref(), Some("compiled"));
    assert_eq!(cache.get(&action), None, "the kinds are separate");
    for body in ["one", "two"] {
        assert_eq!(cache.status("PUT", &action, body.as_bytes()), 200);
    }
    assert_eq!(cache.get(&action).as_deref(), Some("two"));
}

#[test]
fn a_token_is_necessary_and_the_token_for_reading_cannot_write() {
    let folder = TempFolder::new();
    let cache = Cache::start(&folder, 10_000_000);
    for token in ["", "wrong", &WRITE[1..], &format!("{WRITE}x")] {
        for method in ["GET", "PUT"] {
            assert_eq!(
                cache.send_as(token, method, "/v1/cache/1", b"x").status,
                401
            );
        }
    }
    let sha = "a".repeat(64);
    for path in [
        "/v1/cache/1",
        "/v8/artifacts/1",
        &format!("/bazel/v1/ac/{sha}"),
    ] {
        assert_eq!(cache.send_as(READ, "PUT", path, b"x").status, 403);
        assert_eq!(cache.status("GET", path, b""), 404);
    }
    assert_eq!(cache.status("DELETE", "/v1/cache/1", b""), 405);
}

#[test]
fn a_path_cannot_leave_the_folder_of_the_cache() {
    let folder = TempFolder::new();
    let directory = folder.join("cache");
    let cache = Cache::start(&directory, 10_000_000);
    for name in ["../../../escaped", "..%2f..%2fescaped", "a/b", ".", "%00"] {
        let status = cache.status("PUT", &format!("/v1/cache/{name}"), b"x");
        assert!([400, 404].contains(&status), "{name} gave {status}");
    }
    assert_eq!(names(&folder), ["cache"]);
    assert_eq!(names(&directory), ["ffci-cache.txt", "incoming"]);
}

#[test]
fn an_upload_that_stops_early_leaves_nothing() {
    let folder = TempFolder::new();
    let cache = Cache::start(&folder, 10_000_000);
    let incoming = folder.join("incoming");
    let mut stream = TcpStream::connect(cache.0).unwrap();
    let head = format!("PUT /v1/cache/77 HTTP/1.1\r\nhost: x\r\nauthorization: Bearer {WRITE}\r\n");
    write!(stream, "{head}content-length: 1000\r\n\r\nonly a part").unwrap();
    until("the upload starts", || !names(&incoming).is_empty());
    assert_eq!(cache.get("/v1/cache/77"), None, "not visible while it runs");
    drop(stream);
    until("the upload is deleted", || names(&incoming).is_empty());
    assert_eq!(cache.get("/v1/cache/77"), None);
    assert_eq!(cache.status("PUT", "/v1/cache/77", b"complete"), 200);
}

#[test]
fn an_upload_without_a_length_or_too_large_is_refused_at_once() {
    let folder = TempFolder::new();
    let cache = Cache::start(&folder, 10_000_000);
    let head = format!("PUT /v1/cache/1 HTTP/1.1\r\nhost: x\r\nauthorization: Bearer {WRITE}\r\n");
    for (length, status) in [
        ("transfer-encoding: chunked", 411),
        ("content-length: 3000000000", 403),
    ] {
        let mut stream = TcpStream::connect(cache.0).unwrap();
        write!(stream, "{head}{length}\r\n\r\n").unwrap();
        assert_eq!(
            read_response(stream, false).unwrap().status,
            status,
            "{length}"
        );
    }
    assert!(names(&folder.join("incoming")).is_empty());
}

#[test]
fn many_uploads_of_one_entry_store_exactly_one() {
    let folder = TempFolder::new();
    let cache = Cache::start(&folder, 10_000_000);
    let bodies: Vec<String> = (0..16).map(|i| format!("{i:02}").repeat(50_000)).collect();
    let statuses: Vec<u16> = std::thread::scope(|scope| {
        let uploads: Vec<_> = bodies
            .iter()
            .map(|body| scope.spawn(|| cache.status("PUT", "/v1/cache/same", body.as_bytes())))
            .collect();
        uploads
            .into_iter()
            .map(|upload| upload.join().unwrap())
            .collect()
    });
    assert_eq!(
        statuses.iter().filter(|status| **status == 200).count(),
        1,
        "{statuses:?}"
    );
    let winner = statuses.iter().position(|status| *status == 200).unwrap();
    assert_eq!(cache.get("/v1/cache/same").as_ref(), Some(&bodies[winner]));
}

#[test]
fn the_oldest_unused_entries_go_when_the_limit_is_reached() {
    let folder = TempFolder::new();
    let cache = Cache::start(&folder, 1_000);
    for (hash, age) in [("aa", 30), ("bb", 20), ("cc", 10)] {
        assert_eq!(
            cache.status("PUT", &format!("/v1/cache/{hash}"), &[b'x'; 300]),
            200
        );
        let file = File::options()
            .write(true)
            .open(folder.join("nx").join(hash).join(hash));
        file.unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(age))
            .unwrap();
    }
    // Now "aa" is in use again, so "bb" is the oldest.
    assert!(cache.get("/v1/cache/aa").is_some());
    assert_eq!(cache.status("PUT", "/v1/cache/dd", &[b'x'; 300]), 200);
    let is_there = |hash: &str| cache.get(&format!("/v1/cache/{hash}")).is_some();
    assert_eq!(
        ["aa", "bb", "cc", "dd"].map(is_there),
        [true, false, true, true]
    );
}

#[test]
fn the_cache_survives_a_new_start_and_refuses_a_folder_with_other_files() {
    let folder = TempFolder::new();
    let (kept, other) = (folder.join("kept"), folder.join("other"));
    assert_eq!(
        Cache::start(&kept, 1_000).status("PUT", "/v1/cache/5", b"kept"),
        200
    );
    assert_eq!(
        Cache::start(&kept, 1_000).get("/v1/cache/5").as_deref(),
        Some("kept")
    );
    fs::create_dir_all(other.join("incoming")).unwrap();
    fs::write(other.join("incoming/photo.jpg"), "mine").unwrap();
    let error = Store::open(&other, 1).err().unwrap();
    assert!(error.contains("has other files"), "{error}");
    assert!(other.join("incoming/photo.jpg").exists());
}
