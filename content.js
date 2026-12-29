// content.js — runs inside the AI chat page itself.

// ---------- 1. Settings ----------
// Just one setting now: is the extension on for this site at all? When it
// detects something sensitive, it always asks once — mask it, or send as-is
// — rather than having separate "auto" and "highlight" modes to pick between.
let extensionEnabled = true;
chrome.storage.sync.get(["enabled"], (result) => {
  if (typeof result.enabled === "boolean") extensionEnabled = result.enabled;
});
chrome.storage.onChanged.addListener((changes) => {
  if (changes.enabled) {
    extensionEnabled = changes.enabled.newValue;
    if (!extensionEnabled) {
      // Turned off mid-session — clear away anything we were showing so
      // nothing is left dangling on the page.
      deactivateOverlay();
      removeBanner();
      if (selectionBtn) {
        selectionBtn.remove();
        selectionBtn = null;
      }
    }
  }
});

// ---------- 2. Debounce helper ----------
function debounce(fn, delay) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

// ---------- 3. Scanning text for PII ----------
function scanText(text) {
  const matches = [];
  for (const pattern of PII_PATTERNS) {
    pattern.regex.lastIndex = 0;
    let m;
    while ((m = pattern.regex.exec(text)) !== null) {
      if (pattern.name === "CARD") {
        const digitsOnly = m[0].replace(/[ -]/g, "");
        if (digitsOnly.length < 13 || !passesLuhnCheck(digitsOnly)) continue;
      }
      if (pattern.name === "PHONE") {
        const digitsOnly = m[0].replace(/\D/g, "");
        // Too short to be a real phone number (avoids flagging small groups
        // of numbers, like a version number or a short id).
        if (digitsOnly.length < 7) continue;
        // Dates (2026-12-25, 12/25/2026, 25.12.2026, etc.) have the same
        // "digits-separator-digits-separator-digits" shape as a phone
        // number, so the loose PHONE pattern was flagging them too. Skip
        // anything that's shaped like a plain calendar date.
        const looksLikeDate =
          /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(m[0]) ||
          /^\d{1,2}[-/.]\d{1,2}[-/.]\d{4}$/.test(m[0]);
        if (looksLikeDate) continue;
        // A bare run of digits with no "+", no parens, and no separators
        // (just one unbroken group of numbers) looks exactly like an order
        // number, invoice number, or tracking number. Formatted numbers
        // (dashes, spaces, parens, a leading "+") stay fully trusted; a bare
        // digit run is only accepted if a phone-related word is nearby.
        const looksBareDigitRun = /^\d+$/.test(m[0]);
        // Reference/invoice numbers often look like "2026-001234" — a
        // recent-year-like prefix (19xx/20xx) followed by one padded block
        // of digits. Real phone numbers essentially never start that way,
        // so treat this shape the same as a bare digit run.
        const looksLikeReferenceNumber = /^(?:19|20)\d{2}[-/.]\d+$/.test(m[0]);
        if ((looksBareDigitRun || looksLikeReferenceNumber) && pattern.looseContextWords) {
          const windowStart = Math.max(0, m.index - 40);
          const before = text.slice(windowStart, m.index).toLowerCase();
          const hasPhoneContext = pattern.looseContextWords.some((w) =>
            before.includes(w)
          );
          if (!hasPhoneContext) continue;
        }
      }
      if (pattern.name === "IBAN") {
        if (!passesIbanCheck(m[0])) continue;
      }
      if (pattern.contextWords) {
        // Only accept this match if one of its trigger words appears
        // shortly before it in the text (see patterns.js for why).
        const windowStart = Math.max(0, m.index - 40);
        const before = text.slice(windowStart, m.index).toLowerCase();
        const hasContext = pattern.contextWords.some((w) => before.includes(w));
        if (!hasContext) continue;
      }
      matches.push({
        name: pattern.name,
        text: m[0],
        start: m.index,
        end: m.index + m[0].length,
        priority: pattern.priority ?? 2
      });
    }
  }

  return resolvePriorityOverlaps(matches);
}

// Pulled out of scanText so it can also be used to merge in the AI-detected
// names/places/organizations (section 3b, below) alongside the regex
// matches — same rule either way: lower `priority` number wins when two
// matches cover the same text, and the shorter one loses on a tie.
function resolvePriorityOverlaps(matches) {
  const byPriority = [...matches].sort(
    (a, b) => a.priority - b.priority || (b.end - b.start) - (a.end - a.start)
  );
  const accepted = [];
  for (const match of byPriority) {
    const overlapsExisting = accepted.some(
      (taken) => match.start < taken.end && match.end > taken.start
    );
    if (!overlapsExisting) accepted.push(match);
  }

  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

// ---------- 3b. AI-based detection (names, places, organizations) ----------
// Regex can only catch things with a predictable SHAPE (an email always has
// an @, a card number is always digits). A person's name or a city has no
// fixed shape, so a small AI model reads the sentence instead. Nothing about
// your text ever leaves your computer.
//
// Where the AI runs: NOT on the chat site's page. AI chat sites have strict
// security rules that stop extensions from starting background threads on
// their pages (that's exactly why the first version never worked). So the
// model runs in the extension's own hidden page (offscreen.html), and this
// file just sends it the text and gets back the names it found.
//
// Timing: the AI takes a moment, while regex is instant. So the AI scans in
// the background every time you pause typing, and its latest answer is kept.
// When you press Enter, that answer is used if it's for the exact text you're
// sending. If you hit Enter faster than it can keep up, that one send uses
// regex only, same as before this feature existed.
let nerStarted = false;
let nerAnnouncedReady = false;
let nerRequestSeq = 0;
let nerCache = { text: "", entities: [] };
let lastScannedEl = null; // the box the most recent typing-pause scan was for
const nerLoggedErrors = new Set();

const NER_LABELS = {
  PERSON: "Person's name",
  ORGANIZATION: "Organization name",
  LOCATION: "Location"
};
Object.assign(PII_LABELS, NER_LABELS);

function logNerProblemOnce(message) {
  if (nerLoggedErrors.has(message)) return;
  nerLoggedErrors.add(message);
  console.log("[PII Shield] AI name/place detection problem (pattern detection still works):", message);
}

// chrome.runtime.sendMessage, but it never throws and always answers.
// (It CAN throw right after the extension is reloaded, with "Extension
// context invalidated", until the chat page is refreshed.)
function sendToExtension(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (reply) => {
        const err = chrome.runtime.lastError;
        if (err) resolve({ error: err.message });
        else resolve(reply || { error: "no reply" });
      });
    } catch (err) {
      resolve({ error: String(err && err.message ? err.message : err) });
    }
  });
}

// Asks the background script to start the hidden AI page, if it isn't
// running yet. Starting it early (on page load) gives the model a head start
// on its one-time download.
async function ensureNerEngine() {
  if (nerStarted) return;
  nerStarted = true;
  const reply = await sendToExtension({ target: "background", type: "ensure-ner" });
  if (reply.error) {
    nerStarted = false;
    logNerProblemOnce(`couldn't start the AI engine: ${reply.error}`);
  }
}

function refreshOverlayWithAi(text) {
  if (!lastScannedEl || !document.contains(lastScannedEl)) return;
  // The on-screen highlight only exists for plain text boxes (see section 8).
  if (lastScannedEl.tagName !== "TEXTAREA" && lastScannedEl.tagName !== "INPUT") return;
  if (getElementText(lastScannedEl) !== text) return;
  const merged = mergeWithCachedNer(text, scanText(text));
  if (merged.length > 0) activateOverlay(lastScannedEl, text, merged, "full");
}

async function requestNerScan(text) {
  if (!text.trim()) return;
  if (!nerStarted) await ensureNerEngine();
  if (!nerStarted) return;

  const requestId = ++nerRequestSeq;
  const reply = await sendToExtension({ target: "offscreen", type: "ner-scan", text });
  if (requestId !== nerRequestSeq) return; // a newer scan was asked for meanwhile: ignore this one

  if (reply.loading) {
    // The model is still downloading (first time only). Ask again in a
    // couple of seconds, as long as the text hasn't changed.
    setTimeout(() => {
      if (requestId === nerRequestSeq && lastScannedEl && getElementText(lastScannedEl) === text) {
        requestNerScan(text);
      }
    }, 2000);
    return;
  }

  if (reply.error) {
    // "Receiving end does not exist" / "message port closed" mean the hidden
    // AI page isn't running (Chrome can close it); start it again next time.
    if (/receiving end does not exist|message port closed|no reply/i.test(reply.error)) {
      nerStarted = false;
    }
    logNerProblemOnce(reply.error);
    return;
  }

  if (!nerAnnouncedReady) {
    nerAnnouncedReady = true;
    console.log("[PII Shield] AI name/place detection is active.");
  }
  nerCache = { text, entities: reply.entities || [] };
  refreshOverlayWithAi(text);
}

// Merges a fresh regex scan with the AI's cached result, but ONLY if that
// cached result is for this exact text — otherwise the AI simply hasn't
// caught up yet (or hasn't finished loading at all), and this quietly
// returns just the regex matches, same as before this feature existed.
// No new AI scan is kicked off here — this is deliberately instant, for the
// Enter-key handler, which needs an answer right now, not a moment from now.
function mergeWithCachedNer(text, regexMatches) {
  if (nerCache.text !== text || nerCache.entities.length === 0) {
    return regexMatches;
  }
  const nerAsMatches = nerCache.entities.map((e) => ({
    name: e.type,
    text: e.text,
    start: e.start,
    end: e.end,
    // The lowest-confidence tier of all — lower priority than even PHONE
    // (our loosest regex pattern, priority 3). Regex matches are based on
    // concrete, checkable shapes (a checksum, a fixed format), so any regex
    // match — even a loose one — should always win if the AI's guess
    // happens to overlap the same text. The AI is only meant to fill in
    // what regex structurally cannot catch at all (names, places,
    // organizations), never to override something regex already caught.
    priority: 4
  }));
  return resolvePriorityOverlaps([...regexMatches, ...nerAsMatches]);
}

// Used by the typing-pause handler (section 8): merges in whatever AI result
// is already cached, AND kicks off a fresh background scan so that the
// cache is ready in time for the NEXT pause (or the Enter key, via
// mergeWithCachedNer above).
function scanTextWithAi(text) {
  const regexMatches = scanText(text);
  requestNerScan(text);
  return mergeWithCachedNer(text, regexMatches);
}

// ---------- 4. Building the masked version of a string ----------
function buildMaskedText(text, matches) {
  let result = "";
  let cursor = 0;
  for (const match of matches) {
    result += text.slice(cursor, match.start);
    result += `[${match.name}]`;
    cursor = match.end;
  }
  result += text.slice(cursor);
  return result;
}

// ---------- 5. Reading/writing text ----------
function getElementText(el) {
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return el.value;
  return el.innerText;
}

// Walks the actual text nodes inside `root` and turns a pair of plain
// character offsets (start/end, counted the same way scanText counts them)
// into a real DOM Range spanning exactly that stretch of text. Needed so we
// can select and replace just one matched word, instead of the whole box.
function getRangeForOffsets(root, start, end) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let node;
  let pos = 0;
  let startNode = null, startOffset = 0;
  let endNode = null, endOffset = 0;
  while ((node = walker.nextNode())) {
    const len = node.textContent.length;
    if (startNode === null && start <= pos + len) {
      startNode = node;
      startOffset = start - pos;
    }
    if (endNode === null && end <= pos + len) {
      endNode = node;
      endOffset = end - pos;
      break;
    }
    pos += len;
  }
  if (!startNode || !endNode) return null;
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  return range;
}

// newText is used for TEXTAREA/INPUT boxes. originalText + matches are used
// for contenteditable boxes (like Gemini's) instead, to replace just the
// sensitive words rather than the whole box's content — see why below.
function setElementText(el, newText, originalText, matches) {
  deactivateOverlay(); // the real text is changing now, so stop hiding it
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    el.value = newText;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }

  if (Array.isArray(matches) && matches.length > 0 && typeof originalText === "string") {
    // Rich-text/contenteditable boxes (like Gemini's) often keep their OWN
    // internal copy of "what you typed", separate from the visible DOM.
    // Replacing the WHOLE box's content in one shot — selecting everything
    // and inserting the fully-masked text — triggers the site's own
    // paste/edit handling to run on a giant chunk of text all at once,
    // which on Gemini specifically caused a runaway loop that kept
    // re-inserting and duplicating the text until it was a garbled mess
    // (confirmed live). A much smaller, more realistic edit — selecting
    // just one sensitive word and retyping it, the way a person actually
    // edits — doesn't trigger that: each match gets its own small
    // execCommand("insertText"), working from the END of the text backward
    // so that earlier positions don't shift as later ones are replaced.
    const inReverseOrder = [...matches].sort((a, b) => b.start - a.start);
    for (const m of inReverseOrder) {
      const range = getRangeForOffsets(el, m.start, m.end);
      if (!range) continue;
      el.focus();
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("insertText", false, `[${m.name}]`);
    }
    console.log("[PII Shield] per-match replace done | box now shows:", el.innerText);
    return;
  }

  // Fallback when we don't have individual match positions: replace the
  // whole box at once. Fine for simple cases; the per-match path above is
  // preferred whenever matches are available.
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  document.execCommand("insertText", false, newText);
}

// After masking, don't just assume the edit "took" and immediately resend.
// Some sites need a real moment to notice the edit and re-render, so this
// polls for a bit rather than firing once. It checks that none of the
// ORIGINAL sensitive snippets are still present, rather than an exact
// string match against the full masked text — a site's re-render can
// harmlessly reformat whitespace, and an exact match would wrongly treat
// that as "still not masked". If the sensitive values are still visibly
// there after a generous wait, this does NOT send — a privacy tool that
// quietly sends the raw data the moment it's unsure has failed at the one
// thing it's for. Instead it stops and asks you.
function maskAndSend(el, matches, maxWaitMs = 3000) {
  const start = Date.now();
  (function check() {
    const current = getElementText(el);
    const stillSensitive = matches.some((m) => current.includes(m.text));
    console.log("[PII Shield] maskAndSend check at +" + (Date.now() - start) + "ms | stillSensitive:", stillSensitive, "| current text:", JSON.stringify(current));
    if (!stillSensitive) {
      triggerSend(el);
      return;
    }
    if (Date.now() - start > maxWaitMs) {
      showBanner(el, matches, [
        { label: "Still unmasked — send anyway", onClick: () => triggerSend(el) },
        { label: "Cancel", onClick: () => {} }
      ]);
      return;
    }
    setTimeout(check, 50);
  })();
}

// ---------- 6. Inline highlight overlay (fixes "one huge box" issue) ----------
// A <textarea> (and most contenteditable boxes) can only show ONE color for
// ALL their text — there's no built-in way to color just part of it. The
// trick (same one tools like Grammarly use): lay an invisible-background
// "mirror" div exactly on top, showing the SAME text but with matched spans
// colored. Then make the real box's own text transparent (but keep its
// cursor visible via caret-color), so only our colored mirror shows through.
let overlay = null;
let overlayTarget = null;

function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// `style` is "full" (Highlight mode: colored background, needs a decision)
// or "subtle" (Auto mode: underline only, informational — it's getting
// masked automatically regardless, so no decision is needed from you).
function buildHighlightedHtml(text, matches, style) {
  let html = "";
  let cursor = 0;
  for (const match of matches) {
    html += escapeHtml(text.slice(cursor, match.start));
    html += `<mark class="pii-shield-mark pii-shield-mark-${style}" data-start="${match.start}" data-end="${match.end}" data-name="${match.name}">${escapeHtml(match.text)}</mark>`;
    cursor = match.end;
  }
  html += escapeHtml(text.slice(cursor));
  return html.replace(/\n/g, "<br>");
}

function syncOverlayGeometry(el) {
  const rect = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  Object.assign(overlay.style, {
    top: `${window.scrollY + rect.top}px`,
    left: `${window.scrollX + rect.left}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    font: cs.font,
    letterSpacing: cs.letterSpacing,
    lineHeight: cs.lineHeight,
    padding: cs.padding,
    boxSizing: cs.boxSizing,
    borderWidth: cs.borderWidth,
    borderStyle: cs.borderStyle,
    borderColor: "transparent",
    // Once the box's own text has been hidden (see activateOverlay), its
    // colour reads as "transparent", so use the colour saved before hiding.
    // (Copying it fresh each time is what made the text vanish on redraws.)
    color: el.dataset.piiShieldColor || cs.color
  });
  overlay.scrollTop = el.scrollTop;
  overlay.scrollLeft = el.scrollLeft;
}

function activateOverlay(el, text, matches, style) {
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.className = "pii-shield-overlay";
    document.body.appendChild(overlay);
    overlay.addEventListener("mouseover", handleMarkHover);
    overlay.addEventListener("mouseout", handleMarkUnhover);
  }
  if (overlayTarget && overlayTarget !== el) deactivateOverlay();
  overlayTarget = el;
  syncOverlayGeometry(el);
  overlay.innerHTML = buildHighlightedHtml(text, matches, style);
  overlay.style.display = "block";

  if (!el.dataset.piiShieldHidden) {
    const originalColor = getComputedStyle(el).color;
    el.dataset.piiShieldColor = originalColor; // remembered for every later redraw
    el.style.caretColor = originalColor; // keep the blinking cursor visible
    el.style.color = "transparent"; // hide the real (uncolored) text
    el.dataset.piiShieldHidden = "true";
  }
  startFollowingTarget();
}

// Chat sites move their text box around without any scroll or resize event:
// Duck.ai re-centres it as it grows by a line, which left the highlights one
// line too low. So while highlights are showing, check the box's position a
// few times a second and move the highlight layer along with it.
let followTimer = null;
let lastTargetBox = "";

function startFollowingTarget() {
  if (followTimer) return;
  lastTargetBox = "";
  followTimer = setInterval(() => {
    if (!overlayTarget) return stopFollowingTarget();
    if (!document.contains(overlayTarget)) return deactivateOverlay(); // the site replaced the box (e.g. after sending)
    const b = overlayTarget.getBoundingClientRect();
    const box = `${b.top}|${b.left}|${b.width}|${b.height}|${overlayTarget.scrollTop}|${window.scrollY}`;
    if (box !== lastTargetBox) {
      lastTargetBox = box;
      syncOverlayGeometry(overlayTarget);
    }
  }, 150);
}

function stopFollowingTarget() {
  if (followTimer) clearInterval(followTimer);
  followTimer = null;
}

function deactivateOverlay() {
  stopFollowingTarget();
  if (overlay) overlay.style.display = "none";
  if (overlayTarget && overlayTarget.dataset.piiShieldHidden) {
    overlayTarget.style.color = "";
    overlayTarget.style.caretColor = "";
    delete overlayTarget.dataset.piiShieldHidden;
    delete overlayTarget.dataset.piiShieldColor;
  }
  overlayTarget = null;
  removeTooltip();
}

// ---------- 6b. Hover tooltip for an individual highlighted span ----------
// Each <mark> has pointer-events re-enabled (see CSS) even though its parent
// overlay is click-through, so hovering one shows what it is. In Highlight
// mode you also get "Mask" / "Keep" so you can decide right then, instead of
// waiting until you hit Enter.
let tooltip = null;

function handleMarkHover(event) {
  const mark = event.target.closest(".pii-shield-mark");
  if (!mark) return;
  showTooltip(mark);
}

function handleMarkUnhover(event) {
  // Only actually hide if the mouse left the mark for somewhere that ISN'T
  // the tooltip itself (so you can move your mouse down onto its buttons).
  const related = event.relatedTarget;
  if (related && (related.closest?.(".pii-shield-mark") || related.closest?.(".pii-shield-tooltip"))) return;
  removeTooltip();
}

function showTooltip(mark) {
  removeTooltip();
  const name = mark.dataset.name;
  const label = PII_LABELS[name] || name;

  tooltip = document.createElement("div");
  tooltip.className = "pii-shield-tooltip";
  tooltip.innerHTML = `<span>${label}</span><button class="pii-shield-tt-btn" data-action="mask">Mask</button><button class="pii-shield-tt-btn pii-shield-tt-btn-secondary" data-action="keep">Keep</button>`;

  const rect = mark.getBoundingClientRect();
  tooltip.style.top = `${window.scrollY + rect.top - 34}px`;
  tooltip.style.left = `${window.scrollX + rect.left}px`;

  const el = overlayTarget;
  const start = parseInt(mark.dataset.start, 10);
  const end = parseInt(mark.dataset.end, 10);
  const originalText = mark.textContent;

  // mousedown + preventDefault here too, so this never risks the same
  // focus-loss issue fixed in showBanner above, even though today it only
  // ever runs against a TEXTAREA/INPUT (where it wasn't actually a
  // problem) — keeps this consistent in case that ever changes.
  tooltip.querySelector('[data-action="mask"]').addEventListener("mousedown", (e) => {
    e.preventDefault();
    const current = getElementText(el);
    // Sanity check: only touch this exact span if the text hasn't shifted
    // since we captured these positions (e.g. from further typing).
    if (current.slice(start, end) === originalText) {
      setElementText(el, current.slice(0, start) + `[${name}]` + current.slice(end));
    } else {
      setElementText(el, buildMaskedText(current, scanText(current))); // safe fallback
    }
    removeTooltip();
  });
  tooltip.querySelector('[data-action="keep"]').addEventListener("mousedown", (e) => {
    e.preventDefault();
    removeTooltip();
  });

  tooltip.addEventListener("mouseleave", removeTooltip);
  document.body.appendChild(tooltip);
}

function removeTooltip() {
  if (tooltip) {
    tooltip.remove();
    tooltip = null;
  }
}

// Keep the overlay lined up if the page scrolls or resizes while it's showing.
document.addEventListener("scroll", () => { if (overlayTarget) syncOverlayGeometry(overlayTarget); }, true);
window.addEventListener("resize", () => { if (overlayTarget) syncOverlayGeometry(overlayTarget); });

// ---------- 7. The floating summary banner ----------
let banner = null;

// maskViaClipboard selects the box's whole text BEFORE it has a banner up
// yet (the clipboard write it waits on is async), so checking "is a banner
// showing right now" isn't enough to hide the separate Mask-selection
// button during that gap. This flag covers that gap explicitly, start to
// finish, regardless of whether a banner happens to exist at each instant.
let suppressSelectionButton = false;
function showBanner(targetEl, matches, buttons) {
  removeBanner();
  banner = document.createElement("div");
  banner.className = "pii-shield-banner";

  const counts = {};
  matches.forEach((m) => (counts[m.name] = (counts[m.name] || 0) + 1));
  const summary = Object.entries(counts)
    .map(([name, count]) => `${count} ${name.toLowerCase()}`)
    .join(", ");

  const buttonsHtml = buttons
    .map((b, i) => `<button class="pii-shield-btn" data-idx="${i}">${b.label}</button>`)
    .join("");
  banner.innerHTML = `<span class="pii-shield-summary">${summary}</span>${buttonsHtml}`;

  buttons.forEach((b, i) => {
    // mousedown (not click) + preventDefault, same trick already used for the
    // "Mask selection" button below. A plain click on a button OUTSIDE the
    // text box lets the browser blur the box FIRST (moving focus to the
    // button), then fires our handler. On most sites that's harmless, but
    // on Gemini specifically, losing and regaining focus seems to reset its
    // own internal editor state right as we try to edit it — which is
    // exactly why "Mask & send" was failing there. Blocking the default
    // mousedown behavior keeps focus in the box the whole time, so the edit
    // isn't fighting Gemini's own refocus handling.
    banner.querySelectorAll(".pii-shield-btn")[i].addEventListener("mousedown", (e) => {
      e.preventDefault();
      removeBanner();
      b.onClick();
    });
  });

  const rect = targetEl.getBoundingClientRect();
  banner.style.top = `${window.scrollY + rect.top - 44}px`;
  banner.style.left = `${window.scrollX + rect.left}px`;
  document.body.appendChild(banner);

  // Clamp horizontally so it can never run off the right edge of the
  // screen (that's exactly what you saw get cut off earlier).
  const bannerRect = banner.getBoundingClientRect();
  const overflowRight = bannerRect.right - window.innerWidth;
  if (overflowRight > 0) {
    banner.style.left = `${window.scrollX + rect.left - overflowRight - 12}px`;
  }

  // Same idea, vertically: if placing the banner above the box would push
  // it off the top of the screen (seen live on Claude.ai, when the box sits
  // near the top), put it below the box instead.
  const bannerRectAfter = banner.getBoundingClientRect();
  if (bannerRectAfter.top < 0) {
    banner.style.top = `${window.scrollY + rect.bottom + 8}px`;
  }
}

function removeBanner() {
  if (banner) {
    banner.remove();
    banner = null;
  }
  suppressSelectionButton = false;
}

// ---------- 8. While typing: highlight inline, nothing else ----------
// Nothing here ever edits your text — it only colors a mirror on top, so
// you can see (and hover to mask/keep) anything sensitive before you even
// hit Enter.
//
// IMPORTANT LIMITATION: the mirror-overlay trick only works reliably on a
// plain <textarea>/<input>. Rich-text boxes (contenteditable, which is what
// ChatGPT's compose box turned out to be) build their own internal
// per-line structure that our simple mirror can't safely reproduce — trying
// to anyway produced a garbled, overlapping mess. So: overlay highlighting
// is TEXTAREA/INPUT-only. On a contenteditable box, no visual highlight is
// shown, but detection + masking (both typing-time and send-time) still
// work perfectly, since those operate on the text itself, not its layout.
const handleInput = debounce((event) => {
  if (!extensionEnabled) return;

  const el = event.target;
  if (el.tagName !== "TEXTAREA" && el.tagName !== "INPUT" && !el.isContentEditable) return;

  const text = getElementText(el);
  lastScannedEl = el; // so a slightly-later AI result (see section 3b) knows which box it belongs to

  if (el.tagName !== "TEXTAREA" && el.tagName !== "INPUT") {
    // Rich-text box (Claude.ai, ChatGPT, Gemini...): no on-screen highlight,
    // but the AI still needs to read the text NOW, so its answer is ready by
    // the time Enter is pressed. (Skipping this was why names were never
    // caught on these sites.)
    deactivateOverlay();
    requestNerScan(text);
    return;
  }

  const matches = scanTextWithAi(text);

  if (matches.length === 0) {
    deactivateOverlay();
    return;
  }

  activateOverlay(el, text, matches, "full");
}, 400);

document.addEventListener("input", handleInput, true);

// ---------- 9. Send-time enforcement ----------
let bypassNextEnter = false;

// Some sites (Gemini included) ignore a script-generated Enter keypress on
// purpose, as a safety measure against bots. So after "pressing Enter"
// ourselves, we check: did the box actually empty out (meaning it sent)?
// If not, we look for the page's own visible Send button and click that
// instead — a real click on the real button, which the page can't tell
// apart from a person clicking it.
function findSendButton(el) {
  const candidates = Array.from(
    document.querySelectorAll('button, [role="button"]')
  );
  const nearText = (btn) => {
    const label = (
      (btn.getAttribute("aria-label") || "") +
      " " +
      (btn.getAttribute("data-testid") || "") +
      " " +
      (btn.title || "") +
      " " +
      btn.textContent
    ).toLowerCase();
    return /send|submit/.test(label) && !/stop|cancel|record|voice|mic/.test(label);
  };
  const visible = candidates.filter((btn) => {
    const r = btn.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !btn.disabled;
  });
  const matches = visible.filter(nearText);
  if (matches.length === 0) return null;
  // Prefer the button closest to the input box on the page (by DOM proximity).
  let best = matches[0];
  let bestDist = Infinity;
  const elRect = el.getBoundingClientRect();
  for (const btn of matches) {
    const r = btn.getBoundingClientRect();
    const dist = Math.abs(r.top - elRect.top) + Math.abs(r.left - elRect.left);
    if (dist < bestDist) {
      bestDist = dist;
      best = btn;
    }
  }
  return best;
}

// For rich-text/contenteditable boxes (Lexical-style editors like Gemini's),
// we discovered that editing the visible DOM does NOT reliably change what
// actually gets sent — the editor can keep its own private copy of the text
// that our edit never touches, so the real (unmasked) version slips through
// silently. That's worse than an edit simply not working, because it LOOKS
// successful. So for these boxes we don't try to auto-edit at all. Instead:
// copy the masked text to the clipboard, select everything in the box, and
// ask the person to paste it in themselves (Ctrl+V). A real paste the user
// actually performs goes through the browser's normal trusted paste path,
// which the editor can't tell apart from someone typing it normally — so
// unlike our scripted edits, it's guaranteed to actually replace what's there.
function selectAllContent(el) {
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function maskViaClipboard(el, text, matches) {
  const masked = buildMaskedText(text, matches);
  suppressSelectionButton = true; // covers the gap before the banner below exists
  selectAllContent(el);

  const writeClipboard = () => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(masked);
    }
    // Fallback for pages that block the modern clipboard API: a hidden
    // temporary textarea + the older copy command.
    const temp = document.createElement("textarea");
    temp.value = masked;
    temp.style.position = "fixed";
    temp.style.opacity = "0";
    document.body.appendChild(temp);
    temp.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(temp);
    selectAllContent(el); // restore selection/focus to the real box
    return ok ? Promise.resolve() : Promise.reject(new Error("execCommand copy failed"));
  };

  writeClipboard().then(
    () => {
      console.log("[PII Shield] Masked text copied to clipboard, box selected, waiting for user paste.");
      // No button here on purpose — pasting is what dismisses this (handled
      // below), so a "Got it" button would just be one more thing to click
      // for no reason.
      showBanner(el, matches, []);
      // Overwrite the banner's text to explain the paste step, since this
      // isn't the usual "choose an action" banner.
      if (banner) {
        const summaryEl = banner.querySelector(".pii-shield-summary");
        if (summaryEl) {
          summaryEl.textContent =
            "Masked version copied — press Ctrl+V (or Cmd+V) here, then Enter to send.";
        }
      }
      // The whole point of this banner is "paste now" — so once you
      // actually do that, it's served its purpose and should get out of the
      // way on its own, instead of making you also click "Got it".
      el.addEventListener("paste", () => removeBanner(), { once: true });
    },
    (err) => {
      console.log("[PII Shield] Clipboard write failed:", err);
      showBanner(el, matches, [
        { label: "Send anyway (unmasked)", onClick: () => triggerSend(el) },
        { label: "Cancel", onClick: () => {} }
      ]);
    }
  );
}

function triggerSend(el) {
  bypassNextEnter = true;
  const textBefore = getElementText(el);
  el.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true
    })
  );
  // Give the page a brief moment to react, then check whether it actually
  // sent (the box clears on send on every site we've tested). If it's still
  // sitting there unchanged, the simulated Enter didn't work — fall back to
  // clicking the real Send button.
  setTimeout(() => {
    const textAfter = getElementText(el);
    const stillThere = textAfter.trim().length > 0 && textAfter === textBefore;
    console.log("[PII Shield] triggerSend: Enter key check | stillThere:", stillThere, "| textAfter:", JSON.stringify(textAfter));
    if (stillThere) {
      const btn = findSendButton(el);
      console.log("[PII Shield] triggerSend: falling back to Send button click | found button:", !!btn);
      if (btn) btn.click();
    }
  }, 150);
}

// Just one behavior now, everywhere: if the message has something sensitive
// in it, block the send and ask ONCE — "Mask & send" or "Send anyway" — then
// do exactly what was chosen. No separate modes, no silent auto-masking.
document.addEventListener(
  "keydown",
  (event) => {
    if (!extensionEnabled) return;
    if (event.key !== "Enter" || event.shiftKey) return;

    const el = event.target;
    if (el.tagName !== "TEXTAREA" && el.tagName !== "INPUT" && !el.isContentEditable) return;

    if (bypassNextEnter) {
      bypassNextEnter = false;
      return;
    }

    const text = getElementText(el);
    const matches = mergeWithCachedNer(text, scanText(text));
    if (matches.length === 0) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    removeBanner();

    const isPlainField = el.tagName === "TEXTAREA" || el.tagName === "INPUT";

    if (!isPlainField) {
      // Rich-text box (contenteditable, e.g. Gemini/Claude.ai) — can't safely
      // auto-edit these, see maskViaClipboard's comment above. "Mask & send"
      // here means: copy the masked version to your clipboard and ask you to
      // paste it in, which is the only verified-safe way to actually replace
      // what's in one of these boxes.
      showBanner(el, matches, [
        {
          label: "Mask & send",
          onClick: () => maskViaClipboard(el, text, matches)
        },
        {
          label: "Send anyway",
          onClick: () => triggerSend(el)
        }
      ]);
      return;
    }

    showBanner(el, matches, [
      {
        label: "Mask & send",
        onClick: () => {
          console.log("[PII Shield] Mask & send clicked. Original text:", JSON.stringify(text), "| matches:", matches);
          setElementText(el, buildMaskedText(text, matches), text, matches);
          maskAndSend(el, matches);
        }
      },
      {
        label: "Send anyway",
        onClick: () => triggerSend(el)
      }
    ]);
  },
  true
);

// ---------- 10. Manual "mask selection" ----------
// Fixed to work for BOTH:
//  - <textarea>/<input>, whose selection lives in .selectionStart/.selectionEnd
//    (window.getSelection() CANNOT see this — that was the bug)
//  - contenteditable boxes, which DO use window.getSelection()
// Anything selected this way — matched by our regex or not — becomes the
// generic [CONFIDENTIAL INFORMATION] label, since by definition we don't
// know what kind of data it is; that's exactly why you're masking it
// yourself instead of relying on a specific pattern.
const CONFIDENTIAL_LABEL = "[CONFIDENTIAL INFORMATION]";
let selectionBtn = null;

function getActiveSelectionInfo() {
  const active = document.activeElement;

  if (active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) {
    const start = active.selectionStart;
    const end = active.selectionEnd;
    if (start == null || end == null || end <= start) return null;
    const rect = active.getBoundingClientRect();
    return {
      kind: "form-field",
      el: active,
      text: active.value.slice(start, end),
      start,
      end,
      rect: { top: rect.top, left: rect.left }
    };
  }

  const selection = window.getSelection();
  const text = selection.toString();
  if (!text || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);

  // Only offer "Mask selection" for text selected INSIDE the message box
  // itself (a contenteditable compose field, like Gemini's) — never for
  // text selected elsewhere on the page, such as the AI's own replies,
  // which aren't something you're about to send.
  const container =
    range.commonAncestorContainer.nodeType === 1
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
  if (!container?.closest?.('[contenteditable="true"]')) return null;

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  return { kind: "contenteditable", range, text, rect };
}

function replaceSelectionWithLabel(info) {
  if (info.kind === "form-field") {
    const el = info.el;
    el.value = el.value.slice(0, info.start) + CONFIDENTIAL_LABEL + el.value.slice(info.end);
    const caretPos = info.start + CONFIDENTIAL_LABEL.length;
    el.selectionStart = el.selectionEnd = caretPos;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    const range = info.range;
    range.deleteContents();
    range.insertNode(document.createTextNode(CONFIDENTIAL_LABEL));
    range.collapse(false);
    const container =
      range.commonAncestorContainer.nodeType === 1
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement;
    container?.closest?.('[contenteditable="true"]')?.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

document.addEventListener("selectionchange", () => {
  if (!extensionEnabled) return;

  // While our own "Mask & send / Send anyway" banner is open, OR while
  // maskViaClipboard has just selected the whole box itself (before its own
  // banner exists yet — see suppressSelectionButton's definition above),
  // that selection shouldn't also pop up the separate "Mask selection"
  // button on top of what we're already showing.
  if (banner || suppressSelectionButton) {
    if (selectionBtn) {
      selectionBtn.remove();
      selectionBtn = null;
    }
    return;
  }

  const info = getActiveSelectionInfo();

  if (!info || info.text.trim().length < 2) {
    if (selectionBtn) {
      selectionBtn.remove();
      selectionBtn = null;
    }
    return;
  }

  if (selectionBtn) selectionBtn.remove();
  selectionBtn = document.createElement("button");
  selectionBtn.className = "pii-shield-select-btn";
  selectionBtn.innerText = "Mask selection";
  selectionBtn.style.top = `${window.scrollY + info.rect.top - 32}px`;
  selectionBtn.style.left = `${window.scrollX + info.rect.left}px`;

  selectionBtn.addEventListener("mousedown", (e) => {
    e.preventDefault(); // mousedown (not click) fires before focus/selection is lost
    replaceSelectionWithLabel(info);
    selectionBtn.remove();
    selectionBtn = null;
  });

  document.body.appendChild(selectionBtn);
});

// ---------- 11. Start loading the AI model early ----------
// The model is only ever used once someone actually types something, but
// starting the (one-time, cached) download the moment the page is ready
// means it's much more likely to already be loaded by the time it's needed,
// instead of someone's first scan being the one that waits on it.
if (extensionEnabled) ensureNerEngine();
