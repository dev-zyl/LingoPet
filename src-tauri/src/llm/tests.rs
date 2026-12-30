use super::*;
use serde_json::json;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::thread;
use tauri::async_runtime::block_on;

const TEST_KEY: &str = "local-fixture-only";

// One connection per case. The fixture refuses preflight and never returns
// Access-Control-Allow-Origin. Validate the actual HTTP request on the wire.
fn mock(
    client: &LlmClient,
    body: Option<Value>,
    status: u16,
    response: &str,
) -> Result<Value, String> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let path = if body.is_some() {
        "/proxy/v1/chat/completions"
    } else {
        "/proxy/v1/models"
    };
    let endpoint = format!("http://{}{path}", listener.local_addr().unwrap());
    let request = body.clone().map(|v| serde_json::from_value(v).unwrap());
    let response = response.to_owned();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(&stream);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            assert_ne!(reader.read_line(&mut headers).unwrap(), 0);
        }
        if headers.starts_with("OPTIONS ") {
            stream
                .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                .unwrap();
            panic!("unexpected preflight");
        }
        let method = if body.is_some() { "POST" } else { "GET" };
        assert!(headers.starts_with(&format!("{method} {path} HTTP/1.1\r\n")));
        assert!(headers
            .lines()
            .any(|line| line == format!("authorization: Bearer {TEST_KEY}")));
        assert!(!headers.to_ascii_lowercase().contains("\r\norigin:"));
        if let Some(expected) = body {
            let len = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .unwrap();
            let mut bytes = vec![0; len.parse().unwrap()];
            reader.read_exact(&mut bytes).unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected);
        }
        write!(
            stream,
            "HTTP/1.1 {status} Mock\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
            response.len()
        )
        .unwrap();
    });
    let result = block_on(client.request(&endpoint, Some(TEST_KEY.into()), request));
    server.join().unwrap();
    result
}

#[test]
fn no_cors_models_probes_and_chat() {
    let client = LlmClient::new().unwrap();
    let models = mock(&client, None, 200, r#"{"data":[{"id":"mock-model"}]}"#).unwrap();
    assert_eq!(model_ids(&models).unwrap(), ["mock-model"]);
    for prompt in ["ping", "hi"] {
        let probe = json!({"model":"mock-model","messages":[{"role":"user","content":prompt}],"max_tokens":1});
        let response = mock(
            &client,
            Some(probe),
            200,
            r#"{"choices":[{"message":{"content":""},"finish_reason":"length"}]}"#,
        )
        .unwrap();
        assert!(completion(&response).is_ok());
    }
    let chat = json!({
        "model":"mock-model",
        "messages":[{"role":"system","content":"persona"},{"role":"user","content":"hello"}],
        "max_tokens":80, "temperature":0.9
    });
    let response = mock(
        &client,
        Some(chat),
        200,
        r#"{"choices":[{"message":{"content":" hello "}}]}"#,
    )
    .unwrap();
    assert_eq!(completion(&response).unwrap(), "hello");
}

#[test]
fn http_errors_include_status_and_safe_server_details() {
    let client = LlmClient::new().unwrap();
    let data = json!({"error":{"message":format!("rejected Bearer {TEST_KEY}")}}).to_string();
    for (status, reason) in [
        (400, "参数"),
        (401, "认证"),
        (403, "拒绝"),
        (404, "接口"),
        (422, "参数"),
        (429, "额度"),
        (503, "服务异常"),
    ] {
        let msg = mock(&client, None, status, &data).unwrap_err();
        assert!(msg.contains(&format!("HTTP {status}")) && msg.contains(reason));
        assert!(msg.contains("rejected") && !msg.contains(TEST_KEY));
    }
    let error = r#"{"error":{"code":"model_not_found","message":"unknown id"}}"#;
    for status in [200, 404] {
        let msg = mock(&client, None, status, error).unwrap_err();
        assert!(msg.contains("模型不存在") && msg.contains("unknown id"));
    }
    let msg = mock(&client, None, 502, "<html>gateway</html>").unwrap_err();
    assert!(msg.contains("HTTP 502") && !msg.contains("html"));
}

#[test]
fn malformed_results_are_not_successful_probes() {
    let client = LlmClient::new().unwrap();
    for raw in ["not json", "{}", r#"{"choices":[],"data":[{}]}"#] {
        let data = mock(&client, None, 200, raw).unwrap();
        assert_eq!(model_ids(&data).unwrap_err(), INVALID_RESPONSE);
        assert_eq!(completion(&data).unwrap_err(), INVALID_RESPONSE);
    }
}

#[test]
fn timeout_and_connection_refused_are_distinct() {
    let client = LlmClient(
        Client::builder()
            .timeout(Duration::from_millis(150))
            .build()
            .unwrap(),
    );
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/v1/models", listener.local_addr().unwrap());
    let send = || block_on(client.request(&endpoint, Some(TEST_KEY.into()), None)).unwrap_err();
    assert!(send().contains("超时"));
    drop(listener);
    assert!(send().contains("网络连接失败"));
}

#[test]
fn reject_unrelated_targets_and_arbitrary_payloads() {
    let client = LlmClient::new().unwrap();
    for url in [
        "file:///models",
        "https://user@localhost/models",
        "http://localhost/other",
        "https://localhost/chat/completions",
    ] {
        let err = block_on(client.request(url, Some(TEST_KEY.into()), None)).unwrap_err();
        assert_eq!(err, INVALID_ENDPOINT);
    }
    assert!(serde_json::from_value::<ChatRequest>(json!({
        "model":"m", "messages":[], "max_tokens":1, "headers":{}
    }))
    .is_err());
}
