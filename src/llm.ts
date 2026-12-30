import { invoke } from "@tauri-apps/api/core";

const LS_API_KEY = "pet_api_key";
const INVALID_RESPONSE = "大模型返回数据格式异常";

export function isTauriRuntime(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

export function normalizeApiEndpoint(value: string, models = false): string {
  if (!value.trim()) return "";
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("大模型地址无效，请填写完整的 HTTP 或 HTTPS 地址");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("请使用不含登录凭据的 HTTP 或 HTTPS 地址");
  }
  let path = url.pathname.replace(/\/+$/, "");
  // Older settings saved this exact path when given a /v1 base URL.
  if (path === "/v1/v1/chat/completions") path = "/v1/chat/completions";
  if (!path.endsWith("/chat/completions")) {
    if (!/\/v\d+(?:\.\d+)?$/i.test(path)) path += "/v1";
    path += "/chat/completions";
  }
  url.pathname = models ? path.replace(/\/chat\/completions$/, "/models") : path;
  url.hash = "";
  return url.href;
}

export async function saveApiKey(key: string): Promise<void> {
  if (!isTauriRuntime()) {
    if (key) localStorage.setItem(LS_API_KEY, key);
    else localStorage.removeItem(LS_API_KEY);
    return;
  }
  if (key) await invoke("set_api_key", { key });
  else await invoke("delete_api_key");
  localStorage.removeItem(LS_API_KEY);
}

async function migrateLegacyKey(): Promise<void> {
  const key = localStorage.getItem(LS_API_KEY);
  if (key) await saveApiKey(key);
}

// Only the settings editor needs to display an existing key. Requests without
// a draft key read the credential directly in Rust.
export async function getApiKeyForEditing(): Promise<string> {
  if (!isTauriRuntime()) return localStorage.getItem(LS_API_KEY) || "";
  await migrateLegacyKey();
  return await invoke<string | null>("get_api_key") || "";
}

interface ChatRequest {
  model: string;
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  max_tokens: number;
  temperature?: number;
}

export class MissingApiKeyError extends Error {
  constructor() {
    super("请先配置 API Key");
  }
}

async function invokeLlm<T>(
  command: "llm_list_models" | "llm_chat_completion",
  endpoint: string,
  key?: string,
  request?: ChatRequest,
): Promise<T> {
  if (!key) await migrateLegacyKey();
  try {
    return await invoke<T>(command, { endpoint, apiKey: key || null, request });
  } catch (err) {
    if (err === "missing_api_key") throw new MissingApiKeyError();
    throw err;
  }
}

interface ApiResponse {
  data?: { id?: string }[];
  choices?: { message?: { content?: string }; finish_reason?: string }[];
  error?: { message?: string; code?: string } | string;
  message?: string;
  detail?: string;
}

// Browser development only. A failed native request must never be retried
// through the WebView (CORS, duplicate charges and different credentials).
async function browserRequest(endpoint: string, key: string, request?: ChatRequest): Promise<ApiResponse> {
  if (!key) throw new MissingApiKeyError();
  const signal = AbortSignal.timeout(60_000);
  let response: Response;
  let data: ApiResponse | null;
  try {
    response = await fetch(endpoint, {
      method: request ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        ...(request && { "Content-Type": "application/json" }),
      },
      body: request && JSON.stringify(request),
      signal,
    });
    data = await response.json().catch(() => null);
  } catch {
    throw new Error(signal.aborted ? "大模型请求超时" : "网络连接失败，请检查地址、网络和浏览器跨域限制");
  }
  if (signal.aborted) throw new Error("大模型请求超时");
  if (!response.ok || data?.error) {
    const error = data?.error;
    const detail = (typeof error === "string" ? error : error?.message || error?.code) || data?.message || data?.detail;
    const reason = response.ok ? "大模型请求失败" : `HTTP ${response.status}`;
    const safe = typeof detail === "string" ? detail.replaceAll(key, "[已隐藏]").slice(0, 180) : "";
    throw new Error(safe ? `${reason}：${safe}` : reason);
  }
  if (!data) throw new Error(INVALID_RESPONSE);
  return data;
}

export async function listModels(value: string, key?: string): Promise<string[]> {
  const endpoint = normalizeApiEndpoint(value, true);
  if (!endpoint) throw new Error("请先填写大模型地址");
  if (isTauriRuntime()) return invokeLlm<string[]>("llm_list_models", endpoint, key);
  const { data } = await browserRequest(endpoint, key || localStorage.getItem(LS_API_KEY) || "");
  if (!Array.isArray(data)) throw new Error(INVALID_RESPONSE);
  const models = data.map(item => item?.id).filter((id): id is string => typeof id === "string" && !!id.trim());
  if (data.length && !models.length) throw new Error(INVALID_RESPONSE);
  return models;
}

export async function chatCompletion(value: string, request: ChatRequest, key?: string): Promise<string> {
  const endpoint = normalizeApiEndpoint(value);
  if (!endpoint) throw new Error("请先填写大模型地址");
  if (isTauriRuntime()) return invokeLlm<string>("llm_chat_completion", endpoint, key, request);
  const data = await browserRequest(endpoint, key || localStorage.getItem(LS_API_KEY) || "", request);
  const choice = data.choices?.[0];
  const text = choice?.message?.content;
  if (typeof text === "string") return text.trim();
  if (choice?.message && choice.finish_reason === "length") return "";
  throw new Error(INVALID_RESPONSE);
}

export async function testConnection(value: string, model: string, content: "ping" | "hi", key?: string): Promise<void> {
  await chatCompletion(value, {
    model,
    messages: [{ role: "user", content }],
    max_tokens: 1,
  }, key);
}
