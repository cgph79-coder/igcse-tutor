# IGCSE Tutor

An AI study and revision tutor for Cambridge IGCSE, built for one student first and structured so it could become a product later.

**Subjects:** Additional Mathematics (0606), Co-ordinated Sciences Double Award (0973), Computer Science (0984), History (0977, Option B with Germany, Russia and the USA).

**Modes:** Learn · Explain it · Practise (original exam-style questions, marked) · Mark my answer · Quick quiz. The **Arcade** has quick recall games: Asteroid answers (all subjects) and Dispatches, a text adventure for every subject where you travel as a young newspaper reporter and check a fact at every stop. Every run counts towards a career: each topic has three levels, and ranks go from Cub reporter to Editor. The career is saved on the device and the Worker (progress only), and shown in the parent view. Topics at three stars open the Editor's desk: three exam-style questions with typed answers, marked by the tutor against a mark scheme (up to 4 a day). **Progress** shows a card for each subject: how many topics he has started, his recent marks, strengths (75%+ at least twice), topics to develop (below 60%), and up to three "Do this next" suggestions he can tap to start straight away. At least one **spoken explanation** per subject is expected each week (an Explain it session answered out loud and marked by the tutor); each card shows whether this week's is done. Progress is saved on the device and the Worker, so it follows him between his phone and Mac, and the same cards appear in the parent view.

**Wolsey Hall marked work** (on the Progress page, and in the parent view so you can load the backlog for him): add the marked PDFs, several at once if you like. The app reads the subject, assignment number and paper total from the PDF, turns the marked pages into images (the cover page, which has his name, never leaves the device) and the photo-checking AI reads each question's mark and the tutor's handwritten comments. You check the overall mark (it's added up from the margin marks; if a question's mark couldn't be read you type it in), can paste in Wolsey Hall's overall comments, and save. Then:
- the marks count towards progress for those topics, and count double, because they are real teacher assessments;
- topics where marks were lost show up in "Do this next" until he has worked on them in the app;
- the tutor knows the comments when he studies that topic, and checks he has fixed what was picked up;
- a copy of each PDF is kept in the Worker's storage (no expiry) and can be opened or deleted from the list. Uploading the same assignment again replaces it.

It needs photo checking switched on (the `LLM_VISION_API_KEY` secret). Reading one assignment is one image-model call (5–16 pages); at most 40 a day (`DAILY_ASSIGNMENT_READS`).

**Prove it checks** (parent view): check he really understands an answer he has written. Photograph the question and his answer (up to 4 photos, or a PDF), and the photo-checking AI types them out and suggests 3 to 5 probing questions ("why did you…", "what would change if…", a similar question to talk through). You can edit everything before setting it up, or type it in yourself. Work he has already sent to the tutor with photos in the last 30 days (for example, to check an assignment before submitting) is listed at the top, with the tutor's marking: tap **Prove it from this** instead of photographing it again, and the probing questions aim at where he lost marks. A "Prove it check" card then appears at the top of the tutor on his device (within a minute if it's already open). He taps Start and answers out loud while you watch: the tutor asks one question at a time, gives no hints, and at the end shows a result for each question (Secure, Partly, Not shown) with the evidence from what he said, an overall verdict and a short mini-lesson on anything missed. The result appears in the parent view with a link to the full conversation; add a note and confirm you watched it. A check keeps only the typed-out question, answer and result. A check counts as that week's spoken explanation if he answered out loud. Reading the photos is one image-model call; at most 20 a day (`DAILY_CHECK_READS`). The conversation itself uses the normal tutor.

**Explain it (voice):** he explains an idea out loud, as he would to a teacher in class. The tutor asks follow-up questions ("why?", "give me an example"), nudges rather than gives answers, and if he doesn't understand (he can say so, or tap 🤔 Help me understand) it teaches the idea in a short mini-lesson and then asks him to explain it back. At the end it gives feedback on what he covered, the key terms he missed, how clear he was, and a short model explanation, with a score. Tap 🎤 to talk (in any mode); replies are read aloud and shown as text, and 🔊 under any reply reads it again. In Explain it, **hands-free** (on by default) listens after each reply and sends when he pauses, so it flows like a conversation. What he says is recorded on the device, which notices when he stops talking (or he taps ✓), then sent through the Worker to a speech-to-text service (Whisper on Groq, with the topic's key terms as a vocabulary hint so subject words come out right). This works the same on iPhone, Android, Mac and in every browser. The audio is never stored; the text then goes through the same privacy filter, safety checks and parent logs as typing. Until the Groq key is set (see *Voice answers (Groq)* below), the app falls back to the browser's own speech recognition, which works in Chrome and Safari only and is less reliable on iPhones. Replies are read aloud in a natural-sounding AI voice (Orpheus on Groq, American accent: Hannah by default; ⚙ Voice offers Diana, Autumn, Troy, Daniel and Austin), sent sentence by sentence through the Worker so speech starts quickly. Only the tutor's reply text goes to Groq. If the AI voice fails or the day's allowance is used up, the device's own voice takes over. **⚙ Voice** (in Explain it, and on the Progress page) chooses the reading voice and speed from the voices installed on the device; downloading an Enhanced or Premium English voice in the phone's or Mac's settings makes it sound much more natural.

**Photos and files:** tap 📎 to add up to 6 photos of handwritten work, a PDF, a Word (.docx) or a .txt file. Word and .txt files are read on the phone and go through the normal tutor. Photos and PDF pages (up to 6, so handwriting on worksheets is seen) go to an image-reading model (Claude Sonnet via OpenRouter by default), which marks the work against the syllabus and mark-scheme principles.

## How it fits together

```
Phone / browser ──► GitHub Pages (web/)  ──►  Cloudflare Worker (worker/)  ──►  LLM provider
                    static site, no secrets     passcode check, daily caps,       (DeepSeek, OpenRouter,
                                                privacy filter, safeguarding,      or any OpenAI-compatible API)
                                                parent logs in KV (90 days)
```

- The **API key lives only in the Worker** as a Cloudflare secret. It is never in the website, the repo or the logs.
- Only your GitHub Pages site may call the Worker.
- Before any message reaches the AI, the Worker removes emails, phone numbers, addresses, postcodes, self-introduced names and any words you list in `BLOCKED_TERMS`.
- Clear self-harm or abuse messages get a fixed, kind reply with Childline (0800 1111) and are never sent to the AI. They're flagged in the parent view.
- The parent view also shows study-timer time per day and per subject. Only the time, length and subject of each finished focus block is sent, never anything he typed.
- In-app feedback (from Progress and the Arcade results screen) goes through the same privacy filter and appears in the parent view. It can include app details (version, screen, topic), but never the conversation.

```
igcse-tutor/
├── web/                 the website (Vite + TypeScript)
├── worker/              the Cloudflare Worker (+ tests)
│   └── src/prompts/tutor.ts   the tutor's instructions
├── syllabus/            one JSON file per subject
├── docs/                BUILD_BRIEF.md, COMMERCIALISATION.md
└── private-reference/   your own papers/notes — gitignored, never uploaded
```

---

## Setup, step by step

You need: a Mac with **Node.js 22 or newer** (`node -v` to check; install from nodejs.org), your **Cloudflare** account, your **GitHub** account, and an API key from your LLM provider (DeepSeek: platform.deepseek.com → API keys).

All commands are run in Terminal from the project folder.

### 1. Install

```bash
npm install
```

### 2. Try it on your computer (optional)

```bash
cp worker/.dev.vars.example worker/.dev.vars
```

Edit `worker/.dev.vars` and fill in your API key and some passcodes. Then, in two Terminal windows:

```bash
npm run dev:worker
```

```bash
npm run dev:web
```

Open http://localhost:5173/igcse-tutor/ and log in with the `TUTOR_PASSCODE` you chose.

### 3. Set up the Cloudflare Worker

Log in (opens your browser):

```bash
npx wrangler login
```

Create the storage for daily limits and parent logs:

```bash
npx wrangler kv namespace create TUTOR_KV --cwd worker
```

It prints an `id = "…"`. Copy that id into `worker/wrangler.toml`, replacing `REPLACE_WITH_YOUR_KV_NAMESPACE_ID`.

Now add the secrets. Each command asks you to paste a value; nothing is saved in the repo.

```bash
npx wrangler secret put LLM_API_KEY --cwd worker
```

```bash
npx wrangler secret put TUTOR_PASSCODE --cwd worker
```

```bash
npx wrangler secret put PARENT_PASSWORD --cwd worker
```

```bash
npx wrangler secret put TOKEN_SECRET --cwd worker
```

**Optional: a tester login for you.** To try the app as yourself without touching his progress, set a third passcode (different from the other two):

```bash
npx wrangler secret put TESTER_PASSCODE --cwd worker
```

Logging in with it makes you a separate user, "tester": your own career, daily limits and Editor's desk runs (which open on every topic, so you can try them straight away). Your sessions are labelled **Tester** in the parent view, and a Tester badge shows in the app. On a device he also uses, logging in as the other user clears that device's copy of the career; the copy on the Worker is kept. To remove the tester login, run `npx wrangler secret delete TESTER_PASSCODE --cwd worker`.

For `TOKEN_SECRET`, paste a long random string. You can make one with:

```bash
openssl rand -hex 32
```

Optional but recommended: words that should always be removed before anything reaches the AI, such as your son's first name, surname and school, comma-separated:

```bash
npx wrangler secret put BLOCKED_TERMS --cwd worker
```

Deploy:

```bash
npm run deploy:worker
```

It prints your Worker's address, like `https://igcse-tutor-worker.<your-subdomain>.workers.dev`. Keep it for step 4.

> **Keep in mind:** use a different value for `TUTOR_PASSCODE` and `PARENT_PASSWORD`. Changing `TOKEN_SECRET` logs everyone out.

### 4. Put the website on GitHub Pages

1. Create an empty repository called `igcse-tutor` on GitHub (private or public; the website will be public either way, but only usable with the passcode).
2. Push this folder to it:

   ```bash
   git remote add origin https://github.com/cgph79-coder/igcse-tutor.git
   ```

   ```bash
   git push -u origin main
   ```

3. On GitHub, open the repo → **Settings → Pages** → under "Build and deployment", set **Source** to **GitHub Actions**.
4. **Settings → Secrets and variables → Actions → Variables tab → New repository variable**: name `WORKER_URL`, value = the Worker address from step 3.
5. **Actions** tab → "Deploy web app to GitHub Pages" → **Run workflow** (it also runs on every push).

The site will be at **https://cgph79-coder.github.io/igcse-tutor/**, and the parent view at **https://cgph79-coder.github.io/igcse-tutor/parent/**.

If your GitHub username or the repo name is different, update `ALLOWED_ORIGINS` in `worker/wrangler.toml` to `https://<username>.github.io` and run `npm run deploy:worker` again.

---

## Everyday changes

### Change the AI provider

Edit `worker/wrangler.toml`:

| Provider | `LLM_BASE_URL` | `LLM_MODEL` (example) |
|---|---|---|
| DeepSeek direct (data stored in China) | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenRouter (choose US-hosted providers) | `https://openrouter.ai/api/v1` | `deepseek/deepseek-chat` or `anthropic/claude-sonnet-5.5` |
| Anthropic direct | `https://api.anthropic.com/v1` | `claude-sonnet-5-5` |

Then put the new provider's key in place and redeploy:

```bash
npx wrangler secret put LLM_API_KEY --cwd worker
```

```bash
npm run deploy:worker
```

Model names change over time; check the provider's model list if you get an error.

### Photo checking (OpenRouter)

Photos need a model that can read images; DeepSeek can't. By default they go to Claude Sonnet through OpenRouter (about 1.5p per photo checked). Everything else stays on DeepSeek.

1. Sign up at openrouter.ai, add credit (e.g. $10, auto top-up off), switch off prompt training/logging in **Settings → Privacy**, and create a key under **Keys** with a credit limit.
2. Give the key to the Worker:

   ```bash
   npx wrangler secret put LLM_VISION_API_KEY --cwd worker
   ```

Until that key is set, the app tells him photo checking isn't switched on yet. To use a cheaper model, change `LLM_VISION_MODEL` in `worker/wrangler.toml` (e.g. `anthropic/claude-haiku-5.5`) and run `npm run deploy:worker`.

Privacy: photos are shrunk on the phone and sent only through your Worker. They are not in the session logs (the log shows "[1 photo(s) attached]" plus the tutor's feedback), but they are kept with the tutor's marking for 30 days so you can start a Prove it check from them, then deleted automatically; you can delete any sooner from the parent view. The app tells him this when he adds a photo. The privacy filter can't remove names written in a photo, so the app reminds him to crop them out, and the tutor is told to ignore any it sees. On OpenRouter the Worker asks for providers that don't store or train on prompts.

### Voice answers (Groq)

Speech-to-text for voice answers goes through Groq's Whisper (fast, and costs well under 1p per minute of speech). Without a key, the app uses the browser's own speech recognition instead.

1. Sign up at console.groq.com, add a payment method if you want higher limits, check the data controls in its settings, and create an API key under **API Keys**.
2. Give the key to the Worker and deploy:

   ```bash
   npx wrangler secret put STT_API_KEY --cwd worker
   npm run deploy:worker
   ```

The same key also powers the tutor's AI voice (Orpheus, $22 per million characters, so roughly 5–10p for a long voice session). `DAILY_TRANSCRIBE_LIMIT` in `worker/wrangler.toml` caps voice answers per day (default 400), and `DAILY_SPEECH_CHARS` caps how much the AI voice reads per day (default 40,000 characters, under $1); set it to "0" to switch the AI voice off. If the AI voice never plays, check the Groq console in case the Orpheus model asks you to accept its terms first. `STT_MODEL` can be `whisper-large-v3` for slightly better accuracy at a little more delay. The Worker logs timings (never words or audio) so slowness can be traced: `stt … ms=` for speech-to-text, `tts … ms=` for each sentence of the AI voice, and `first_ms=` for how long the tutor took to start replying. See them with `npx wrangler tail --cwd worker`.

### Change the daily limits or reply length

In `worker/wrangler.toml`: `DAILY_REQUEST_LIMIT`, `DAILY_TOKEN_LIMIT`, `MAX_TOKENS`, `MAX_HISTORY_MESSAGES`. Then `npm run deploy:worker`. Days reset at midnight UK time.

### Add a subject

See [`syllabus/README.md`](syllabus/README.md): copy a JSON file, fill in the topics, add one line to `syllabus/index.ts`, then push (the website rebuilds) and run `npm run deploy:worker`. For better exam technique, add a short entry for the new code in `SUBJECT_GUIDANCE` in `worker/src/prompts/tutor.ts`.

### Check the syllabus topics

Anything marked `"verify": true` in `syllabus/*.json` is something to check against the official Cambridge syllabus PDF.

### Run the tests

```bash
npm test
```

---

## Privacy and safety

- No analytics, no trackers, no third-party scripts. Study progress (topics, marks, dates and whether an explanation was spoken) is kept on his device and in the Worker's storage for the parent view; no conversation text or audio is part of it. Wolsey Hall marked PDFs are kept in the Worker's storage as his coursework record; their pages (not the cover) are sent to the photo-checking AI once, to read the marking.
- Parent logs hold the privacy-filtered text (what the AI saw) and are deleted automatically 90 days after the session's last message.
- The privacy filter is best-effort. `BLOCKED_TERMS` is the most reliable way to stop specific names reaching the AI.
- If the provider stores data abroad (DeepSeek direct stores in China), the schoolwork itself still goes there.

## Copyright

Exam-board past papers and mark schemes are copyrighted. **Never commit them.** All questions are written by the AI. Put any private reference material in `private-reference/` — git ignores everything in it.

## Troubleshooting

- **"That passcode isn't right"** — re-set it with `npx wrangler secret put TUTOR_PASSCODE --cwd worker`. After 10 wrong tries the Worker blocks that network for an hour.
- **Login works but nothing happens / network error** — `WORKER_URL` in GitHub is wrong, or `ALLOWED_ORIGINS` doesn't match your site's address.
- **"The tutor isn't set up correctly"** — the API key is wrong or the account is out of credit.
- **See what the Worker is doing** — `npx wrangler tail --cwd worker` (message contents are never logged).
