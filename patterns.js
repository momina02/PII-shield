// patterns.js
// This file just defines WHAT counts as "sensitive." Keeping it separate from
// the logic that finds/replaces text makes it easy to tweak patterns later
// without touching the harder code in content.js.
//
// Each pattern has a `priority` (lower number = wins when two patterns match
// overlapping text). We need this because generic patterns like PHONE are
// written loosely (to catch many formats) and will sometimes ALSO match text
// that a more specific pattern (CARD, SSN, an API key) already identified
// more confidently. When that happens, the more specific match should win.

const PII_PATTERNS = [
  {
    name: "EMAIL",
    priority: 1,
    // one-or-more non-space chars, @, one-or-more non-space chars, ".", letters
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
  },
  {
    name: "IP",
    priority: 1,
    // four groups of 1-3 digits separated by dots (e.g. 192.168.1.1)
    // we also check each group is 0-255 in code, since regex alone would
    // also match invalid ones like 999.999.999.999
    regex: /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g
  },
  {
    name: "CARD",
    priority: 1,
    // 13-19 digits, optionally separated by spaces or dashes in groups of 4
    // (covers most credit card formats; the Luhn checksum below filters out
    // random numbers that happen to be the right length). The negative
    // lookbehind excludes anything with a leading "+" — real card numbers
    // are never written that way, but a long international phone number
    // can coincidentally be the right length and pass the Luhn check too,
    // so this keeps a phone number like "+52 1 55 1234 5678" from being
    // mislabeled as a card.
    regex: /(?<!\+)\b(?:\d[ -]?){13,19}\b/g
  },
  {
    name: "SSN",
    priority: 1,
    // US Social Security Number: fixed shape XXX-XX-XXXX
    regex: /\b\d{3}-\d{2}-\d{4}\b/g
  },
  {
    name: "PASSWORD_LABEL",
    priority: 1,
    // NOT a password detector (impossible by shape alone) — this only catches
    // the common habit of pasting a line like "password: hunter2" or "pwd=xyz"
    regex: /\b(?:password|pwd|passwd|pass)\s*[:=]\s*\S+/gi
  },

  // ---- API keys / secret tokens ----
  // Priority 0: the MOST specific patterns we have. Each provider uses a
  // distinctive prefix that essentially never shows up by coincidence in
  // normal text, so these should win over absolutely everything else.
  { name: "OPENAI_KEY", priority: 0, regex: /\bsk-[A-Za-z0-9]{20,}\b/g },
  { name: "ANTHROPIC_KEY", priority: 0, regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "AWS_ACCESS_KEY", priority: 0, regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "GITHUB_TOKEN", priority: 0, regex: /\bgh[pousr]_[A-Za-z0-9]{36}\b/g },
  { name: "GITHUB_FINE_GRAINED", priority: 0, regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "SLACK_TOKEN", priority: 0, regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "STRIPE_KEY", priority: 0, regex: /\bsk_(?:live|test)_[A-Za-z0-9]{20,}\b/g },
  { name: "GOOGLE_API_KEY", priority: 0, regex: /\bAIza[A-Za-z0-9_-]{35}\b/g },
  { name: "SENDGRID_KEY", priority: 0, regex: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { name: "NPM_TOKEN", priority: 0, regex: /\bnpm_[A-Za-z0-9]{36}\b/g },
  {
    name: "JWT",
    priority: 0,
    // three base64url segments joined by dots; JWTs always start "eyJ"
    // because that's the base64 encoding of the literal characters {"
    regex: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g
  },
  {
    name: "PRIVATE_KEY",
    priority: 0,
    // the literal PEM header — about as unambiguous as regex detection gets
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g
  },
  { name: "TWILIO_SID", priority: 0, regex: /\bAC[a-f0-9]{32}\b/g },
  { name: "TWILIO_AUTH_TOKEN", priority: 0, regex: /\bSK[a-f0-9]{32}\b/g },

  // ---- Financial / crypto / network identifiers ----
  {
    name: "IBAN",
    priority: 0,
    // 2 letters (country) + 2 digits (checksum) + up to 30 more
    // letters/digits. The mod-97 checksum below (like Luhn for cards) means
    // this almost never false-positives on random text.
    regex: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g
  },
  {
    name: "BTC_ADDRESS",
    priority: 0,
    // legacy (1...), script (3...), and bech32 (bc1...) Bitcoin address formats
    regex: /\b(?:bc1[a-z0-9]{25,39}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})\b/g
  },
  {
    name: "ETH_ADDRESS",
    priority: 0,
    // Ethereum (and most EVM chains): "0x" + 40 hex characters, always
    regex: /\b0x[a-fA-F0-9]{40}\b/g
  },
  {
    name: "MAC_ADDRESS",
    priority: 1,
    regex: /\b(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}\b/g
  },

  // ---- Context-dependent IDs (passport, driver's license, etc.) ----
  // These have no consistent shape across countries/states, so a bare regex
  // would be far too noisy on its own (it'd match almost any medium-length
  // code or order number). Instead, this only fires when one of the
  // `contextWords` appears in the text shortly before the number — the same
  // "context scoring" approach tools like Microsoft Presidio use to tell a
  // real SSN/passport number apart from a random reference number.
  {
    name: "CONTEXT_ID",
    priority: 2,
    regex: /\b[A-Z0-9][A-Z0-9 -]{5,14}[A-Z0-9]\b/g,
    contextWords: [
      "passport", "driver's license", "drivers license", "driver license",
      "national id", "national identity", "tax id", "policy number",
      "member id", "patient id", "medical record"
    ]
  },

  {
    name: "PHONE",
    priority: 3, // lowest priority: loosest pattern, most likely to overlap others
    // US/Canada-style: (123) 456-7890, 123-456-7890, 123.456.7890, +1 123 456 7890
    // PLUS a looser international pattern: optional "+country code", then
    // 2-4 more groups of 2-4 digits (e.g. +44 20 7946 0958, +91 98765 43210).
    // The negative lookbehind (instead of a plain \b) lets the leading "+"
    // itself be captured as part of the match, so masking removes the whole
    // number cleanly instead of leaving a stray "+" behind.
    // (?:\d{1,3}[\s.-]?){1,2} lets the optional prefix cover a country code
    // PLUS a single extra trunk digit some countries use (e.g. Mexico's
    // "+52 1 55 1234 5678"), not just one block.
    regex: /(?<![\w+])\+?(?:\d{1,3}[\s.-]?){1,2}\(?\d{2,4}\)?(?:[\s.-]?\d{2,4}){2,3}\b/g,
    // Words nearby that make a plain run of digits (no +, no parens, no
    // dashes/spaces grouping it like a phone number) much more likely to
    // actually be a phone number, rather than an order/invoice/tracking
    // number that just happens to be the right length.
    looseContextWords: [
      "phone", "mobile", "cell", "call", "text", "whatsapp", "contact",
      "tel", "dial", "sms", "reach me"
    ]
  }
];

// Luhn algorithm: the standard checksum real credit card numbers satisfy.
// We use this to avoid flagging every random 16-digit number as a "card".
function passesLuhnCheck(digitsOnly) {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digitsOnly.length - 1; i >= 0; i--) {
    let digit = parseInt(digitsOnly[i], 10);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

// IBAN checksum (mod-97): the same idea as the Luhn check for cards — real
// IBANs always satisfy this, so it filters out random text that happens to
// look IBAN-shaped (2 letters + digits).
function passesIbanCheck(code) {
  const rearranged = code.slice(4) + code.slice(0, 4);
  const expanded = rearranged
    .toUpperCase()
    .replace(/[A-Z]/g, (ch) => ch.charCodeAt(0) - 55);
  let remainder = expanded;
  while (remainder.length > 2) {
    const chunkLen = Math.min(9, remainder.length);
    const block = remainder.slice(0, chunkLen);
    remainder = String(parseInt(block, 10) % 97) + remainder.slice(chunkLen);
  }
  return parseInt(remainder, 10) % 97 === 1;
}

// Human-readable labels for the hover tooltip — shown instead of the raw
// pattern name (e.g. "Phone number" instead of "PHONE").
const PII_LABELS = {
  EMAIL: "Email address",
  IP: "IP address",
  PHONE: "Phone number",
  CARD: "Credit card number",
  SSN: "Social Security Number",
  PASSWORD_LABEL: "Password",
  OPENAI_KEY: "OpenAI API key",
  ANTHROPIC_KEY: "Anthropic API key",
  AWS_ACCESS_KEY: "AWS access key",
  GITHUB_TOKEN: "GitHub token",
  GITHUB_FINE_GRAINED: "GitHub fine-grained token",
  SLACK_TOKEN: "Slack token",
  STRIPE_KEY: "Stripe API key",
  GOOGLE_API_KEY: "Google API key",
  SENDGRID_KEY: "SendGrid API key",
  NPM_TOKEN: "npm token",
  JWT: "JWT / auth token",
  PRIVATE_KEY: "Private key",
  TWILIO_SID: "Twilio Account SID",
  TWILIO_AUTH_TOKEN: "Twilio API key SID",
  IBAN: "Bank account number (IBAN)",
  BTC_ADDRESS: "Bitcoin wallet address",
  ETH_ADDRESS: "Ethereum wallet address",
  MAC_ADDRESS: "Device MAC address",
  CONTEXT_ID: "ID number"
};
