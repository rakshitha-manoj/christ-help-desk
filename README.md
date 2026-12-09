# CHRIST University Student Help Desk

A demo web app that answers the same student questions three different ways, so you can *show* how they differ:

| Tab | What it does | Handbook? | Language model? |
|---|---|---|---|
| **LLM only** | The model answers from its training data | No | Yes |
| **RAG only** | Searches the handbook and returns the best passages | Yes | No |
| **LLM + RAG** | Searches, then the model writes an answer from those passages and cites page numbers | Yes | Yes |
| **Compare** | One question to all three at once, with timings, citation and figure checks, and a CSV export | | |

The knowledge base is the *Christite Handbook 2026-27* (109 pages, in `data/handbook.pdf`).

Every chat tab has an **Under the hood** panel: the words that were searched, how passages were ranked, the exact prompt sent to the model, and automatic checks on the answer. That panel is the teaching tool.

## Run it

Requires **Node.js 20+**. There is nothing to install for the app itself.

```bash
npm start
# open http://localhost:3000
```

The **RAG only** tab works immediately. For the two LLM tabs, connect a model, either way:

1. **In the app:** click the status pill (top right), pick a provider, paste a key, press *Test connection*. Held in server memory only.
2. **Persistently:** `cp .env.example .env`, set a key, restart.

| Provider | Key from | Notes |
|---|---|---|
| Google Gemini | https://aistudio.google.com/apikey | free tier |
| Groq (Llama) | https://console.groq.com/keys | free tier |
| Anthropic Claude | https://console.anthropic.com/settings/keys | |
| OpenAI | https://platform.openai.com/api-keys | |
| Ollama | none | local, `ollama pull llama3.2` |
| Custom | | any OpenAI-compatible `/v1` endpoint |

Model names change often. If you see "model not found", set the current name in Settings or `LLM_MODEL`.

## A good demo flow

Use the **Compare** tab, or the suggested questions in each tab. All answers below are in the handbook:

1. *"What is the minimum attendance I need to sit for the end semester exams?"* The handbook says 85% aggregate attendance (p.52, also p.57 and p.87). Watch whether LLM only gives a confident number that the handbook does not contain. Many universities use 75%.
2. *"How many chances do I get to repeat a mid semester exam?"* 3, 2 or 1 depending on programme length (p.51). The right answer depends on a detail a general model cannot know.
3. *"What is the maximum number of CIA repeat courses I can register for at a time?"* Two (p.68 and p.70). Fine print.
4. *"Who is the Vice-Chancellor of CHRIST University?"* Not in the handbook. LLM + RAG should say it could not find it; LLM only may answer from memory (possibly out of date); RAG only returns nearby passages that do not answer it.
5. *"What is the capital of France?"* Off topic. RAG only has nothing sensible to return; shows why retrieval alone cannot say "I don't know".

In the LLM + RAG tab, click a **p.52** chip in the answer: the matching passage is highlighted in the panel on the right.

## How it works

```
question ─► retrieve (BM25) ─► top 4 passages ─┬─► RAG only:   show passages
                                               └─► LLM + RAG:  prompt = passages + question ─► model ─► answer + [p.N]
question ───────────────────────────────────────► LLM only:    prompt = question ─► model ─► answer
```

- **Ingest** (`scripts/ingest.js`): PDF to text per page, strip running footers, split into ~200-word overlapping chunks, tag each with printed page numbers and chapter (from the table of contents). Output: `data/chunks.json` (203 chunks, committed).
- **Retrieval** (`server/rag.js`): Okapi BM25 with light stemming, a small synonym/acronym table (ESE, MSE, CIA, "phone" ~ "mobile"...), and a phrase boost. No embeddings, no external services, so it is fast, free and fully explainable. Weakness: it matches words, not meaning; a question that shares no vocabulary with the handbook can miss.
- **Generation** (`server/llm.js`, `server/prompts.js`): streams from Anthropic's Messages API or any OpenAI-compatible API. The LLM + RAG prompt tells the model to use only the excerpts, cite pages, and say so if the answer is not there.
- **Checks** (`server/grounding.js`): pages cited by the answer are compared with the pages retrieved; percentages, rupee amounts and quantities in the answer are looked up in the handbook. These are heuristics, not proof, and the UI says so.

## Using a different or newer handbook

```bash
cp NewHandbook.pdf data/handbook.pdf
npm install          # one-off, only needed for ingest (installs pdfjs-dist)
npm run ingest       # uses `pdftotext` if installed, otherwise pure-JS pdfjs
```

Page numbers shown to users are the *printed* ones, detected from the page footers (here: PDF page minus 6). Suggested questions live in `server/index.js` (`SUGGESTIONS`).

## Tests

```bash
npm test
```

42 tests: retrieval accuracy on 30 real student questions (answer must be in the top 4), answer checks, SSE parsing, and the whole server (all three modes, both LLM protocols, error handling, timeouts, disconnects, settings security, rate limiting) against a built-in **mock LLM** (`scripts/mock-llm.js`, also runnable with `npm run mock` for offline UI work: Custom provider, base URL `http://localhost:4010/v1`, any model name). The mock returns canned text, so it verifies the plumbing, not model quality.

## Deploying publicly

Set the API key as an environment variable on the host, plus `DISABLE_SETTINGS=true` and a sensible `RATE_LIMIT_PER_MIN`, then run `npm start`. Anyone who can open the site can spend your API quota, so consider putting it behind a login or a low-cost model. The in-app Settings form only accepts requests from the machine the server runs on, and is refused when a proxy header is present.

## Project layout

```
server/   index.js (HTTP + SSE)  rag.js  llm.js  prompts.js  grounding.js  config.js
public/   index.html  css/styles.css  js/{main,chat,compare,settings,api,ui,md}.js
scripts/  ingest.js  mock-llm.js
data/     handbook.pdf  chunks.json
test/     *.test.js
```

## Notes

- The handbook content belongs to CHRIST (Deemed to be University). Check that you are happy to publish `data/` before making the repository public.
- The printed handbook is an abridged edition; it says the digital version is authoritative. This is a teaching demo, not an official source of university rules.
