import assert from "node:assert/strict";
import test from "node:test";
import {
  chatCompletion, listModels, MissingApiKeyError, normalizeApiEndpoint, saveApiKey, testConnection,
} from "../src/llm.ts";

test("normalize chat and model URLs without changing provider prefixes or query parameters", () => {
  for (const [input, base] of [
    ["https://example.com", "https://example.com/v1"],
    ["https://example.com/v1", "https://example.com/v1"],
    ["https://example.com/v1/", "https://example.com/v1"],
    ["https://example.com/v1/chat/completions", "https://example.com/v1"],
    ["https://example.com/v1/v1/chat/completions", "https://example.com/v1"],
    ["https://example.com/api/paas/v4/chat/completions", "https://example.com/api/paas/v4"],
    ["http://localhost:11434/v1", "http://localhost:11434/v1"],
    [" https://example.com/proxy/// ", "https://example.com/proxy/v1"],
    ["https://example.com/api/paas/v4/", "https://example.com/api/paas/v4"],
    ["https://example.com/custom/chat/completions/", "https://example.com/custom"],
  ]) {
    const chat = normalizeApiEndpoint(input);
    assert.equal(chat, base + "/chat/completions");
    assert.equal(normalizeApiEndpoint(chat), chat);
    assert.equal(normalizeApiEndpoint(input, true), base + "/models");
  }
  assert.equal(normalizeApiEndpoint("https://example.com/proxy/v1/?x=1#frag", true),
    "https://example.com/proxy/v1/models?x=1");
  assert.equal(normalizeApiEndpoint(" "), "");
  for (const invalid of ["not a URL", "file:///tmp/path", "https://user:pass@example.com"]) {
    assert.throws(() => normalizeApiEndpoint(invalid));
  }
});

function setup(t, invoke) {
  const store = new Map();
  const globals = {
    window: invoke ? { __TAURI_INTERNALS__: { invoke } } : {},
    localStorage: {
      setItem: (k, v) => store.set(k, v),
      getItem: k => store.get(k) ?? null,
      removeItem: k => store.delete(k),
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  }
  return store;
}

const endpoint = "http://localhost:11434/v1";
const chat = {
  model: "example-model",
  messages: [{ role: "system", content: "persona" }, { role: "user", content: "hello" }],
  max_tokens: 80,
  temperature: 0.9,
};

test("native list, both probes and chat use IPC, including failed requests", async t => {
  const calls = [];
  const store = setup(t, async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "llm_list_models") throw new Error("HTTP 404");
    if (cmd === "llm_chat_completion") return "ok";
  });
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected WebView request"));
  store.set("pet_api_key", "legacy-test-value");
  await assert.rejects(listModels(endpoint), /HTTP 404/);
  assert.equal(store.has("pet_api_key"), false);
  assert.equal(calls[0].cmd, "set_api_key");
  assert.equal(calls[1].args.endpoint, endpoint + "/models");
  assert.equal(calls[1].args.apiKey, null);
  for (const prompt of ["ping", "hi"]) {
    await testConnection(endpoint, chat.model, prompt, "draft-test-value");
    const { cmd, args } = calls.at(-1);
    assert.equal(cmd, "llm_chat_completion");
    assert.equal(args.apiKey, "draft-test-value");
    assert.deepEqual(args.request, {
      model: chat.model, messages: [{ role: "user", content: prompt }], max_tokens: 1,
    });
  }
  assert.equal(await chatCompletion(endpoint, chat), "ok");
  assert.deepEqual(calls.at(-1).args, { endpoint: endpoint + "/chat/completions", apiKey: null, request: chat });
  assert.equal(fetch.mock.callCount(), 0);
});

test("missing credentials are distinguishable from a failed chat in both runtimes", async t => {
  setup(t, async () => { throw "missing_api_key"; });
  await assert.rejects(chatCompletion(endpoint, chat), MissingApiKeyError);
  delete window.__TAURI_INTERNALS__;
  await assert.rejects(chatCompletion(endpoint, chat), MissingApiKeyError);
});

test("a failed credential migration retains the old key and deletion clears both stores", async t => {
  const store = setup(t, async cmd => {
    if (cmd === "set_api_key") throw new Error("denied");
    assert.equal(cmd, "delete_api_key");
  });
  store.set("pet_api_key", "legacy-test-value");
  await assert.rejects(chatCompletion(endpoint, chat), /denied/);
  assert.ok(store.has("pet_api_key"));
  await saveApiKey("");
  assert.equal(store.has("pet_api_key"), false);
});

test("browser fallback uses fetch, preserves the payload and redacts server errors", async t => {
  const store = setup(t);
  await saveApiKey("browser-test-value");
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(init.headers.Authorization === "Bearer browser-test-value");
    if (url.endsWith("/models")) return Response.json({ data: [{ id: chat.model }] });
    if (JSON.parse(init.body).max_tokens === 1) {
      return Response.json({ error: { message: init.headers.Authorization } }, { status: 401 });
    }
    return Response.json({ choices: [{ message: { content: " ok " } }] });
  });
  assert.deepEqual(await listModels(endpoint), [chat.model]);
  assert.equal(await chatCompletion(endpoint, chat), "ok");
  assert.deepEqual(JSON.parse(fetch.mock.calls[1].arguments[1].body), chat);
  await assert.rejects(testConnection(endpoint, chat.model, "hi"),
    err => err.message.includes("401") && !err.message.includes("browser-test-value"));
  await saveApiKey("");
  assert.equal(store.has("pet_api_key"), false);
});
