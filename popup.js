// popup.js — runs when the user clicks the toolbar icon.
// Its only job: read/write the "enabled" setting into chrome.storage.sync,
// which content.js (on every matching tab) listens to.

const toggle = document.getElementById("toggle");
const stateLabel = document.getElementById("state-label");

function render(enabled) {
  toggle.classList.toggle("on", enabled);
  stateLabel.textContent = enabled ? "On" : "Off";
}

// Load the current setting when the popup opens, defaulting to on.
chrome.storage.sync.get(["enabled"], (result) => {
  const enabled = typeof result.enabled === "boolean" ? result.enabled : true;
  render(enabled);
});

toggle.addEventListener("click", () => {
  const nowEnabled = !toggle.classList.contains("on");
  chrome.storage.sync.set({ enabled: nowEnabled });
  render(nowEnabled);
});
