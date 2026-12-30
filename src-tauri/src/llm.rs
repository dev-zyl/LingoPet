use reqwest::{redirect, Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{error::Error, time::Duration};
use tauri::State;

const INVALID_ENDPOINT: &str = "大模型地址无效，请检查 HTTP 或 HTTPS 地址及接口路径";
const INVALID_RESPONSE: &str = "大模型返回数据格式异常";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    System,
    User,
    Assistant,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Message {
    role: Role,
    content: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ChatRequest {
    model: String,
    messages: Vec<Message>,
    max_tokens: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f64>,
}

pub struct LlmClient(Client);

impl LlmClient {
    pub fn new() -> reqwest::Result<Self> {
        Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(60))
            .redirect(redirect::Policy::none())
            .build()
            .map(Self)
    }

    // The shared frontend normalizes base URLs. Independently enforce the two
    // allowed operations here, even for direct IPC calls.
    async fn request(
        &self,
        endpoint: &str,
        api_key: Option<String>,
        chat: Option<ChatRequest>,
    ) -> Result<Value, String> {
        let url = Url::parse(endpoint).map_err(|_| INVALID_ENDPOINT)?;
        let suffix = if chat.is_some() {
            "/chat/completions"
        } else {
            "/models"
        };
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || !url.path().ends_with(suffix)
        {
            return Err(INVALID_ENDPOINT.into());
        }
        let request = match chat {
            Some(body) => self.0.post(url).json(&body),
            None => self.0.get(url),
        };
        let key = match api_key.filter(|s| !s.trim().is_empty()) {
            Some(key) => key,
            None => tauri::async_runtime::spawn_blocking(super::get_api_key)
                .await
                .map_err(|_| "无法读取系统凭据")??
                .ok_or("missing_api_key")?,
        };
        let key = key.trim();
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("API Key 格式无效".into());
        }
        let response = request
            .bearer_auth(key)
            .send()
            .await
            .map_err(network_error)?;
        let status = response.status();
        let bytes = response.bytes().await.map_err(network_error)?;
        let data = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
        if !status.is_success() || !data["error"].is_null() {
            return Err(api_error(status, &data, key));
        }
        Ok(data)
    }
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        return "大模型请求超时，请稍后重试".into();
    }
    // reqwest wraps the resolver and rustls errors. Never display the raw
    // chain, which may contain the full URL or other sensitive data.
    let mut cause = error.source();
    while let Some(err) = cause {
        let message = err.to_string().to_ascii_lowercase();
        if message.contains("dns") || message.contains("lookup address") {
            return "DNS 解析失败，请检查大模型域名".into();
        }
        if message.contains("certificate") || message.contains("tls") {
            return "TLS 证书或握手异常，请检查证书和系统时间".into();
        }
        cause = err.source();
    }
    "网络连接失败，请检查网络和大模型地址".into()
}

fn api_error(status: StatusCode, data: &Value, key: &str) -> String {
    let error = &data["error"];
    let detail = [
        &error["message"],
        error,
        &data["message"],
        &data["detail"],
        &error["code"],
    ]
    .into_iter()
    .find_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
    .unwrap_or_default();
    let code = error["code"].as_str().unwrap_or_default();
    let reason = match status.as_u16() {
        401 => "认证失败，请检查 API Key",
        403 => "访问被拒绝，请检查权限",
        429 => "请求过多或额度不足",
        500..=599 => "大模型服务异常",
        _ if matches!(code, "model_not_found" | "invalid_model")
            || detail.to_ascii_lowercase().contains("model not found")
            || detail.contains("模型不存在") =>
        {
            "模型不存在或不可用"
        }
        404 => "接口或模型不存在，请检查地址和模型名称",
        400 | 422 => "模型或请求参数不受支持",
        300..=399 => "接口发生重定向，请填写最终地址",
        _ => "大模型请求失败",
    };
    let mut message = if status.is_success() {
        reason.to_string()
    } else {
        format!("HTTP {} {reason}", status.as_u16())
    };
    // Some providers echo the supplied token, even on authentication failure.
    // Redact before truncation so a long message cannot expose a token prefix.
    if !detail.is_empty() {
        let safe = detail.replace(key, "[已隐藏]");
        message.push('：');
        message.extend(safe.chars().filter(|c| !c.is_control()).take(180));
    }
    message
}

fn model_ids(data: &Value) -> Result<Vec<String>, String> {
    let items = data["data"].as_array().ok_or(INVALID_RESPONSE)?;
    let models: Vec<_> = items
        .iter()
        .filter_map(|item| item["id"].as_str())
        .filter(|id| !id.trim().is_empty())
        .map(String::from)
        .collect();
    if models.is_empty() && !items.is_empty() {
        return Err(INVALID_RESPONSE.into());
    }
    Ok(models)
}

fn completion(data: &Value) -> Result<String, String> {
    let choice = &data["choices"][0];
    match choice["message"]["content"].as_str() {
        Some(text) => Ok(text.trim().to_string()),
        // A one-token connection probe may finish before producing any text.
        None if choice["message"].is_object() && choice["finish_reason"] == "length" => {
            Ok(String::new())
        }
        None => Err(INVALID_RESPONSE.into()),
    }
}

#[tauri::command]
pub async fn llm_list_models(
    client: State<'_, LlmClient>,
    endpoint: String,
    api_key: Option<String>,
) -> Result<Vec<String>, String> {
    let data = client.request(&endpoint, api_key, None).await?;
    model_ids(&data)
}

#[tauri::command]
pub async fn llm_chat_completion(
    client: State<'_, LlmClient>,
    endpoint: String,
    api_key: Option<String>,
    request: ChatRequest,
) -> Result<String, String> {
    let data = client.request(&endpoint, api_key, Some(request)).await?;
    completion(&data)
}

#[cfg(test)]
mod tests;
