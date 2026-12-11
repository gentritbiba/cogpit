#![allow(dead_code)]

use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode};
use core_screen::{ScreenConfig, ScreenState, router};
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;

pub fn state(backend: &str) -> (ScreenState, tempfile::TempDir) {
    let data = tempfile::tempdir().unwrap();
    let state = ScreenState::new(ScreenConfig {
        data_dir: data.path().to_path_buf(),
        backend: Some(backend.into()),
    });
    (state, data)
}

/// Width and height from a JPEG's SOF0 segment.
pub fn jpeg_size(bytes: &[u8]) -> (u32, u32) {
    assert_eq!(&bytes[..2], &[0xff, 0xd8], "not a JPEG");
    let mut at = 2;
    while at + 9 < bytes.len() {
        assert_eq!(bytes[at], 0xff);
        let marker = bytes[at + 1];
        let length = usize::from(u16::from_be_bytes([bytes[at + 2], bytes[at + 3]]));
        if marker == 0xc0 {
            let height = u16::from_be_bytes([bytes[at + 5], bytes[at + 6]]);
            let width = u16::from_be_bytes([bytes[at + 7], bytes[at + 8]]);
            return (u32::from(width), u32::from(height));
        }
        at += 2 + length;
    }
    panic!("no SOF0 segment");
}

pub struct Answer {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl Answer {
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }

    pub fn header(&self, name: &str) -> &str {
        self.headers[name].to_str().unwrap()
    }
}

pub async fn call(state: &ScreenState, method: Method, uri: &str, body: Option<&str>) -> Answer {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .body(body.map_or_else(Body::empty, |body| Body::from(body.to_owned())))
        .unwrap();
    let response = router(state.clone()).oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let body = response
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec();
    Answer {
        status,
        headers,
        body,
    }
}

pub async fn get(state: &ScreenState, uri: &str) -> Answer {
    call(state, Method::GET, uri, None).await
}

pub async fn post(state: &ScreenState, uri: &str, body: Value) -> Answer {
    call(state, Method::POST, uri, Some(&body.to_string())).await
}
