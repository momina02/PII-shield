# PII Shield for AI Chats

A Chrome extension that stops you from accidentally sending personal or secret information to an AI chatbot.

When you press Enter in a supported AI chat, PII Shield checks your message. If it finds something sensitive, such as a name, an email address, a card number or an API key, it holds the message and asks what you want to do:

- **Mask & send** replaces each item with a label like `[PERSON]` or `[EMAIL]`, then sends.
- **Send anyway** sends your message unchanged.

Everything runs on your own computer. Your messages are never sent anywhere.

<!-- To show a screenshot here: save it as docs/screenshot.png in this repo, then remove these comment markers from the line below.
![PII Shield stopping a message that contains a name and an email address](docs/screenshot.png)
-->

## Example

You type:

```
My name is Rahul Verma and I live in Mumbai. I work at Acme Corporation. Email john.smith@example.com
```

PII Shield shows `1 person, 1 location, 1 organization, 1 email`. If you choose **Mask & send**, the AI receives:

```
My name is [PERSON] and I live in [LOCATION]. I work at [ORGANIZATION]. Email [EMAIL]
```

## What it detects

| Type | How it's detected |
| --- | --- |
| Names, places, organizations | A small AI model (distilbert-NER) running in the browser |
| Email addresses | Pattern match |
| Phone numbers | Patterns for many countries' formats; plain digit runs only count when a word like "phone" or "call" is nearby, so order numbers and dates aren't flagged |
| Credit and debit cards | Pattern match, confirmed with the Luhn checksum |
| Bank accounts (IBAN) | Pattern match, confirmed with the IBAN mod-97 checksum |
| US Social Security numbers | Pattern match |
| Passwords | Text after a label such as `password:` |
| API keys and tokens | Known prefixes for OpenAI, Anthropic, AWS, GitHub, Google, Slack, Stripe, SendGrid, npm and Twilio |
| JWTs and private keys | Their fixed formats |
| IP and MAC addresses | Pattern match |
| Bitcoin and Ethereum wallets | Address formats |
| Passport, licence, policy and member IDs | Only when a word like "passport" appears just before the number |

You can also select any text yourself and mask it with one click.

## How it works

```mermaid
flowchart LR
    T[Text in the chat box] --> P[Pattern checks<br/>regex, checksums, context words]
    T --> A[On-device AI model<br/>distilbert-NER in a background worker]
    P --> M[Merge the results<br/>a pattern match wins any overlap]
    A --> M
    M --> E{Enter pressed}
    E -->|nothing found| S[Message sends normally]
    E -->|something found| B[Banner: Mask & send or Send anyway]
```

- **Pattern checks** run instantly in the page (`content.js`, with the rules in `patterns.js`). Checksums and nearby context words keep false alarms down.
- **The AI model** finds what patterns can't: names, places and organizations. It's [distilbert-NER](https://huggingface.co/onnx-community/distilbert-NER-ONNX), quantized to 8-bit, running on [Transformers.js](https://github.com/huggingface/transformers.js) and [ONNX Runtime Web](https://onnxruntime.ai) (WebAssembly). It runs in the extension's own offscreen page (`offscreen.html`, `ner-worker.js`), because AI chat sites' security rules block extensions from starting background workers inside their pages.
- **While you type**, the AI scans in the background and its latest answer is kept. When you press Enter, that answer is combined with the pattern results.

## Engineering notes

Problems solved along the way:

- **Strict security rules on chat sites.** Sites like Duck.ai only allow `blob:` workers, so a worker started from the page never loads. The model runs in a Chrome offscreen document instead, and the page talks to it with extension messages.
- **No character positions from the model.** The token-classification pipeline says *which* word pieces are names, but not *where* they are. The worker re-tokenizes the text and walks through every piece in order to find exact positions, so a repeated word (the city "Paris" and the person "Paris Hilton") can't be confused.
- **Names split into pieces.** The model tags each piece of a split word separately ("Acme" came back as "A" + "c" + "me"). Neighbouring pieces of the same kind are merged into one span, so it masks as one `[ORGANIZATION]`.
- **Phone-number false alarms.** Dates, invoice numbers and order numbers look like phone numbers. Shape checks and context words filter them out.
- **Long messages.** The model reads about 400 words at a time, so long text is split at spaces and scanned in pieces.

Tested end to end in Chrome with Playwright, and live on 20 AI chat sites.

## Privacy

- All checks happen on your computer. Your messages are never sent to anyone.
- No accounts, no tracking, no analytics, no ads.
- The only download is the AI model, from Hugging Face, the first time it's needed. Chrome then keeps it on your device.
- The only setting stored is the on/off switch.

Full details: [PRIVACY.md](PRIVACY.md)

## Supported sites

ChatGPT, Claude, Gemini, Meta AI, DeepSeek, Microsoft Copilot, Perplexity, Mistral Le Chat, Grok, Poe, HuggingChat, Google AI Studio, NotebookLM, Qwen, Kimi, Duck.ai, OpenRouter, Character.ai, JanitorAI, Baidu ERNIE (Yiyan / Wenxin), Tencent Yuanbao, Doubao, ChatGLM, Kagi Assistant, Consensus, Elicit, Scite, and developer consoles from OpenAI, Anthropic, xAI, Mistral, Groq, NVIDIA and Azure AI Foundry. The full list is in `manifest.json`.

## Install

**From the Chrome Web Store:** link coming soon.

**From this repository:**

1. Download this repository (green **Code** button, then **Download ZIP**) and unzip it.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the unzipped folder (the one that contains `manifest.json`).

The first scan after installing takes a little longer while the AI model downloads once.

## Limitations

- The AI model was trained mostly on English text with normal capitals. It can miss names written all in lowercase, or very unusual names.
- If you press Enter before the AI has finished reading a message you just typed, that message is checked by the pattern rules only.
- On chat sites with a rich-text message box (ChatGPT, Claude, Gemini), there's no live highlighting while you type. The check happens when you press Enter.

## Project structure

| File | What it does |
| --- | --- |
| `manifest.json` | Extension settings: permissions and the list of supported sites |
| `content.js` | Runs on the chat sites: watches the message box, highlights, shows the banner, masks |
| `content.css` | Styles for the highlights and the banner |
| `patterns.js` | The pattern rules, checksums and labels |
| `background.js` | Starts the offscreen page when the AI is needed |
| `offscreen.html`, `offscreen.js` | The extension's hidden page that hosts the AI worker |
| `ner-worker.js` | Runs the AI model and turns its output into exact text positions |
| `popup.html`, `popup.js` | The on/off switch in the toolbar |
| `vendor/` | Transformers.js and the ONNX Runtime WebAssembly engine, bundled so no code is loaded from the internet |

## Credits

- [Transformers.js](https://github.com/huggingface/transformers.js) by Hugging Face (Apache-2.0)
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) by Microsoft (MIT)
- [distilbert-NER](https://huggingface.co/dslim/distilbert-NER) by dslim, in the [ONNX conversion](https://huggingface.co/onnx-community/distilbert-NER-ONNX) by onnx-community
