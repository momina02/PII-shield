// background.js
//
// Its only job: when a chat page asks for the AI name/place detector, make
// sure the extension's hidden page (offscreen.html) is running. The chat
// page then talks to that hidden page directly.

const OFFSCREEN_PATH = "offscreen.html";
let creating = null;

async function ensureOffscreenDocument() {
  const url = chrome.runtime.getURL(OFFSCREEN_PATH);
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [url]
  });
  if (existing.length > 0) return;

  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ["WORKERS"],
        justification:
          "Runs a small on-device AI model in a background worker to spot names, places and organizations in text the user types, so they can be masked before sending."
      })
      .catch((err) => {
        // Two chat tabs asking at the same moment can race; one wins, which is fine.
        if (!/single offscreen document/i.test(String(err && err.message))) throw err;
      })
      .finally(() => {
        creating = null;
      });
  }
  await creating;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== "background" || msg.type !== "ensure-ner") return;
  ensureOffscreenDocument()
    .then(() => sendResponse({ ok: true }))
    .catch((err) => sendResponse({ error: String(err && err.message ? err.message : err) }));
  return true; // answer comes asynchronously
});
