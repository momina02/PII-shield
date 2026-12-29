// ner-worker.js
//
// The small AI model that spots names, places and organizations. It runs in
// a background thread started by offscreen.html (the extension's own hidden
// page), never inside the AI chat website itself. That matters: chat sites
// have strict security rules that block extensions from starting background
// threads on their pages, but the extension's own hidden page isn't bound by
// those rules.
//
// Your text never leaves your computer. The only thing ever downloaded is the
// AI model itself (once, then cached by Chrome).

// One self-contained file (built with esbuild from @huggingface/transformers
// 4.3.2 + onnxruntime-web), so Chrome has nothing left to look up by name.
import { pipeline, env } from "./vendor/transformers.bundle.js";

let classifier = null;

// The model knows four kinds of things. We use three. Its fourth, MISC
// ("miscellaneous"), fires on all sorts of capitalized words (languages,
// product names, events) and would add noise without protecting much.
const ENTITY_NAME_MAP = {
  PER: "PERSON",
  ORG: "ORGANIZATION",
  LOC: "LOCATION"
};

// Below this confidence we'd rather miss a borderline case than flag
// something that isn't really a name, place or organization.
const MIN_SCORE = 0.6;

function isWordChar(ch) {
  return /[\p{L}\p{N}]/u.test(ch);
}

// Finds `piece` in `text` at or after `from`, but only where it starts a new
// word (so "Ra" inside "Bharat" can't be mistaken for the start of "Rahul").
// Tries an exact-case match first, then ignores case as a fallback.
function findAtWordStart(text, piece, from) {
  const tryFind = (haystack, needle) => {
    let i = haystack.indexOf(needle, from);
    while (i !== -1) {
      if (i === 0 || !isWordChar(text[i - 1])) return i;
      i = haystack.indexOf(needle, i + 1);
    }
    return -1;
  };
  const exact = tryFind(text, piece);
  if (exact !== -1) return exact;
  const lowerText = text.toLowerCase();
  const lowerPiece = piece.toLowerCase();
  if (lowerText.length !== text.length || lowerPiece.length !== piece.length) return -1;
  return tryFind(lowerText, lowerPiece);
}

// The AI library tells us WHICH word-pieces are a name, but not WHERE they
// sit in the original text. This walks through the text left to right and
// finds each piece's exact character position. Pieces starting with "##" are
// the second half of a split word (e.g. "Pri" + "##yanka"), so they must sit
// directly after the piece before them.
function alignTokensToText(tokens, text) {
  const aligned = [];
  let cursor = 0;
  let prev = null;

  for (const tok of tokens) {
    const word = tok.word || "";
    const isContinuation = word.startsWith("##");
    const piece = isContinuation ? word.slice(2) : word;
    if (!piece) continue;

    let start = -1;
    if (isContinuation) {
      const followsPrevious = prev && tok.index === prev.index + 1;
      if (followsPrevious && text.startsWith(piece, prev.end)) start = prev.end;
    } else {
      start = findAtWordStart(text, piece, cursor);
    }

    if (start === -1) {
      prev = null; // couldn't place it confidently: skip it rather than guess
      continue;
    }

    const end = start + piece.length;
    const placed = { entity: tok.entity, score: tok.score, index: tok.index, start, end };
    aligned.push(placed);
    cursor = end;
    prev = placed;
  }
  return aligned;
}

// The precise way to find positions. The model's own tokenizer splits the
// WHOLE text into pieces (every word, not just names), and we walk through
// them strictly left to right. Every piece is consumed in order, so a word
// that appears twice (a city "Paris" and the person "Paris Hilton") can't be
// confused. Returns null if anything doesn't line up, and the search-based
// alignTokensToText above is used as a fallback instead.
function stripPrefix(piece) {
  return piece.startsWith("##") ? piece.slice(2) : piece;
}

function locateAllPieces(pieces, text) {
  const positions = [];
  const lowerText = text.toLowerCase();
  const sameLength = lowerText.length === text.length;
  let cursor = 0;
  for (const raw of pieces) {
    const piece = stripPrefix(raw);
    let at = piece ? text.indexOf(piece, cursor) : -1;
    if (at === -1 && piece && sameLength) at = lowerText.indexOf(piece.toLowerCase(), cursor);
    if (at === -1) {
      positions.push(null); // e.g. an emoji the model has no piece for: leave the cursor where it is
      continue;
    }
    positions.push({ start: at, end: at + piece.length });
    cursor = at + piece.length;
  }
  return positions;
}

function alignWithPieces(tokens, text, pieces) {
  if (!Array.isArray(pieces)) return null;
  const positions = locateAllPieces(pieces, text);
  const aligned = [];
  for (const tok of tokens) {
    // The model's input starts with one special [CLS] marker that tokenize()
    // leaves out, hence the -1.
    const i = tok.index - 1;
    const pos = positions[i];
    if (!pos || pieces[i] === undefined) return null;
    if (stripPrefix(pieces[i]).toLowerCase() !== stripPrefix(tok.word || "").toLowerCase()) return null;
    aligned.push({ entity: tok.entity, score: tok.score, index: tok.index, start: pos.start, end: pos.end });
  }
  return aligned;
}

// Turns individually-tagged pieces into whole names. The model tags each
// piece with a kind (PER, LOC, ORG...). Neighbouring pieces of the same kind,
// with only spaces (or nothing) between them, become one span: "Ra" + "hul" +
// "Verma" becomes "Rahul Verma".
function mergeTokensIntoEntities(tokens, text) {
  const entities = [];
  let current = null;

  for (const tok of tokens) {
    const dash = tok.entity.indexOf("-");
    const rawType = dash === -1 ? tok.entity : tok.entity.slice(dash + 1);
    const mappedType = ENTITY_NAME_MAP[rawType];

    if (!mappedType || tok.score < MIN_SCORE) {
      if (current) entities.push(current);
      current = null;
      continue;
    }

    const gapIsWhitespaceOnly =
      current && tok.start >= current.end && /^\s*$/.test(text.slice(current.end, tok.start));
    // Same kind (person/place/org) with nothing but spaces in between means
    // it's the same name, whatever the B-/I- tag says. The real model often
    // tags each piece of a split word as a fresh "B-" (it labelled "Acme" as
    // "A" + "c" + "me", three separate starts), which would otherwise mask as
    // [ORGANIZATION][ORGANIZATION][ORGANIZATION].
    const continuesCurrent = current && current.rawType === rawType && gapIsWhitespaceOnly;

    if (continuesCurrent) {
      current.end = tok.end;
      current.scoreSum += tok.score;
      current.scoreCount += 1;
    } else {
      if (current) entities.push(current);
      current = {
        rawType,
        type: mappedType,
        start: tok.start,
        end: tok.end,
        scoreSum: tok.score,
        scoreCount: 1
      };
    }
  }
  if (current) entities.push(current);

  return entities
    .filter((e) => e.scoreSum / e.scoreCount >= MIN_SCORE)
    .map((e) => ({
      type: e.type,
      start: e.start,
      end: e.end,
      text: text.slice(e.start, e.end)
    }));
}

// The model can only read about 400 words at a time and silently ignores
// anything past that. So a long pasted message is split into pieces of at
// most ~1,000 characters (cut at a space, never mid-word), and each piece is
// scanned separately. `offset` says where each piece starts in the full text.
const CHUNK_CHARS = 1000;
function splitIntoChunks(text) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + CHUNK_CHARS, text.length);
    if (end < text.length) {
      const lastSpace = text.slice(start, end).search(/\s\S*$/);
      if (lastSpace > 0) end = start + lastSpace;
    }
    chunks.push({ offset: start, text: text.slice(start, end) });
    start = end;
  }
  return chunks;
}

self.onmessage = async (event) => {
  const msg = event.data;

  if (msg.type === "init") {
    try {
      env.allowLocalModels = false; // the MODEL comes from Hugging Face (then cached)...
      env.useBrowserCache = true;
      env.backends.onnx.wasm.wasmPaths = msg.wasmPaths; // ...but the math engine is the copy bundled in vendor/
      env.backends.onnx.wasm.numThreads = 1;
      // Normally the library re-loads the engine's helper script through a
      // temporary "blob:" link (a caching trick). Chrome extensions are not
      // allowed to run blob: scripts, so that would fail. The engine files
      // already ship inside the extension, so there's nothing to cache anyway.
      env.useWasmCache = false;

      classifier = await pipeline("token-classification", "onnx-community/distilbert-NER-ONNX", {
        dtype: "q8", // the smaller, quantized version: faster, very slightly less precise
        device: "wasm" // the regular processor; works on every computer, no graphics-card features needed
      });
      self.postMessage({ type: "ready" });
    } catch (err) {
      self.postMessage({ type: "init-error", message: String(err && err.message ? err.message : err) });
    }
    return;
  }

  if (msg.type === "scan") {
    try {
      const entities = [];
      for (const chunk of splitIntoChunks(msg.text)) {
        const tokens = await classifier(chunk.text);
        let pieces = null;
        try {
          pieces = classifier.tokenizer.tokenize(chunk.text);
        } catch (e) {
          pieces = null;
        }
        const aligned =
          alignWithPieces(tokens, chunk.text, pieces) || alignTokensToText(tokens, chunk.text);
        for (const e of mergeTokensIntoEntities(aligned, chunk.text)) {
          entities.push({ ...e, start: e.start + chunk.offset, end: e.end + chunk.offset });
        }
      }
      self.postMessage({ type: "result", id: msg.id, entities });
    } catch (err) {
      self.postMessage({ type: "scan-error", id: msg.id, message: String(err && err.message ? err.message : err) });
    }
  }
};
