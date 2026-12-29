// offscreen.js
//
// Runs inside offscreen.html, the extension's own hidden page. It starts the
// AI worker (ner-worker.js) and answers "scan this text" requests that come
// from the chat pages (content.js). Because this is the EXTENSION's page, not
// the chat site's, the chat site's security rules can't block it.

const RETRY_AFTER_MS = 60 * 1000; // if loading the model failed (e.g. offline), try again after a minute

let worker = null;
let state = "loading"; // "loading" | "ready" | "failed"
let lastError = "";
let failedAt = 0;
let nextId = 0;
const pending = new Map();

function fail(message) {
  state = "failed";
  lastError = message;
  failedAt = Date.now();
  for (const p of pending.values()) p.reject(new Error(message));
  pending.clear();
  if (worker) worker.terminate();
  worker = null;
}

function startWorker() {
  state = "loading";
  worker = new Worker("ner-worker.js", { type: "module" });
  worker.onmessage = (event) => {
    const msg = event.data;
    if (msg.type === "ready") {
      state = "ready";
    } else if (msg.type === "init-error") {
      fail(msg.message);
    } else if (msg.type === "result" || msg.type === "scan-error") {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.type === "result") p.resolve(msg.entities);
      else p.reject(new Error(msg.message));
    }
  };
  worker.onerror = (event) => fail((event && event.message) || "the AI worker could not start");
  worker.postMessage({
    type: "init",
    wasmPaths: {
      mjs: chrome.runtime.getURL("vendor/ort-wasm-simd-threaded.js"),
      wasm: chrome.runtime.getURL("vendor/ort-wasm-simd-threaded.wasm")
    }
  });
}

function scan(text) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    worker.postMessage({ type: "scan", id, text });
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen" || msg.type !== "ner-scan") return;

  if (state === "failed" && Date.now() - failedAt > RETRY_AFTER_MS) startWorker();

  if (state === "loading") {
    // First time only: the model is still downloading. Pattern detection
    // keeps working in the meantime; the page will simply ask again.
    sendResponse({ loading: true });
    return;
  }
  if (state === "failed") {
    sendResponse({ error: lastError });
    return;
  }

  scan(msg.text)
    .then((entities) => sendResponse({ entities }))
    .catch((err) => sendResponse({ error: String(err && err.message ? err.message : err) }));
  return true; // tells Chrome the answer comes later (asynchronously)
});

startWorker();
