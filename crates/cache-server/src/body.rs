use std::fs::File;
use std::io::{self, Read as _};
use std::pin::Pin;
use std::task::{Context, Poll};

use bytes::Bytes;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Body as HttpBody, Frame};

pub type Body = BoxBody<Bytes, io::Error>;

const PART: usize = 256 * 1024;

pub fn text(text: impl Into<Bytes>) -> Body {
    Full::new(text.into())
        .map_err(|never| match never {})
        .boxed()
}

/// Sends a file in parts, so that a large entry never is in memory.
pub fn file(file: File, size: u64) -> Body {
    BodyExt::boxed(FileBody { file, left: size })
}

struct FileBody {
    file: File,
    left: u64,
}

impl HttpBody for FileBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        if self.left == 0 {
            return Poll::Ready(None);
        }
        let mut part = vec![0; PART.min(usize::try_from(self.left).unwrap_or(PART))];
        Poll::Ready(Some(self.file.read_exact(&mut part).map(|()| {
            self.left -= part.len() as u64;
            Frame::data(part.into())
        })))
    }
}
