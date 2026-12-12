import "katex/dist/katex.min.css";
import "./styles.css";
import { SYLLABUSES, findSyllabus, findTopic, type Syllabus } from "../../syllabus/index";
import { ApiError, getJson, loginAs, speakText, streamChat, transcribeAudio, voiceStatus, type ChatMessage } from "./api";
import { extractScore, renderMarkdown } from "./render";
import { LocalProgressStore, prefs, type ProgressStore } from "./storage";
import { applyTheme, el, groupField, initTheme, nextTheme } from "./ui";
import { startUpdateCheck } from "./update-check";
import { formatDuration, initPomodoro, timerBar, timerButton } from "./pomodoro";
import { installCard, registerServiceWorker } from "./install";
import { flushFocus, queueFocus, startFocusSync } from "./focus-sync";
import { feedbackButton } from "./feedback";
import { ACCEPT, MAX_PHOTOS, onAttachmentWarning, readAttachment, type Attachment } from "./attachments";
import {
  availableVoices, canListen, canSpeak, configureAiVoice, currentAiVoice, currentRate, isSpeaking, Listener, onVoicesChanged, primeSpeech, RATES,
  setRate, setVoice, startSpeaking, stopSpeaking, testVoice, type ReplySpeaker,
} from "./speech";
import { canRecord, closeMic, VoiceRecorder } from "./recorder";
import { syncProgress } from "./progress-sync";
import { assignmentsPanel, cachedAssignments } from "./assignments-view";
import { summarize, type ProgressData, type Suggestion } from "../../shared/progress";
import { parseVerdict, type CheckSummary } from "../../shared/checks";
import { loadCareer } from "./career-sync";

/** "check" is a Prove it check set up by a parent: not in the picker, and never saved as his choice. */
type Mode = "learn" | "practise" | "mark" | "quiz" | "explain" | "check";
const MODES: { id: Mode; label: string }[] = [
  { id: "learn", label: "Learn" },
  { id: "explain", label: "Explain it" },
  { id: "practise", label: "Practise" },
  { id: "mark", label: "Mark my answer" },
  { id: "quiz", label: "Quick quiz" },
];
const COMMAND_WORDS = ["state", "describe", "explain", "calculate", "suggest", "compare", "evaluate", "how far do you agree"];

const store: ProgressStore = new LocalProgressStore();

function savedMode(): Mode {
  const m = prefs.get("mode");
  return MODES.some((x) => x.id === m) ? (m as Mode) : "learn";
}

const state = {
  token: prefs.get("token"),
  view: "chat" as "chat" | "progress" | "arcade",
  code: prefs.get("code") ?? SYLLABUSES[0].code,
  tier: prefs.get("tier"),
  topicId: prefs.get("topic") ?? "",
  mode: savedMode(),
  difficulty: prefs.get("difficulty") ?? "standard",
  commandWord: prefs.get("commandWord") ?? "explain",
  setupOpen: true,
  sessionId: newSessionId(),
  messages: [] as ChatMessage[],
  busy: false,
  recorded: false,
  /** He has answered out loud in this conversation (counts towards the weekly spoken explanation). */
  spoken: false,
  attachments: [] as Attachment[],
  /** The Prove it check this conversation is for (mode "check"). */
  checkId: null as string | null,
  /** A check his parent has set up, waiting for him to start. */
  pendingCheck: null as CheckSummary | null,
  /** The check in this conversation has its result. */
  checkDone: false,
};

// The open conversation is kept on this device so a reload or refresh doesn't lose it.
// Photos are not kept (too large, and more private this way).
const CONVO_KEY = "conversation";
const CONVO_MAX_AGE = 24 * 60 * 60 * 1000;

function saveConversation() {
  if (!state.messages.length) return prefs.set(CONVO_KEY, null);
  const messages = state.messages.map((m) =>
    m.images?.length ? { role: m.role, content: `${m.content}\n📷 ${m.images.length} photo(s) — not kept after reload` } : m,
  );
  try {
    prefs.set(CONVO_KEY, JSON.stringify({
      savedAt: Date.now(), sessionId: state.sessionId, recorded: state.recorded, spoken: state.spoken, messages,
      ...(state.mode === "check" && state.checkId ? { checkId: state.checkId, code: state.code, topicId: state.topicId } : {}),
    }));
  } catch {
    /* storage full — conversation just won't survive a reload */
  }
}

function restoreConversation() {
  try {
    const raw = prefs.get(CONVO_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as { savedAt: number; sessionId: string; recorded: boolean; messages: ChatMessage[] };
    if (Date.now() - saved.savedAt > CONVO_MAX_AGE || !Array.isArray(saved.messages)) return prefs.set(CONVO_KEY, null);
    if (!/^[A-Za-z0-9-]{8,64}$/.test(saved.sessionId)) return prefs.set(CONVO_KEY, null);
    state.sessionId = saved.sessionId as typeof state.sessionId;
    state.recorded = saved.recorded;
    state.spoken = (saved as { spoken?: boolean }).spoken === true;
    state.messages = saved.messages;
    state.setupOpen = state.messages.length === 0;
    const check = saved as { checkId?: unknown; code?: unknown; topicId?: unknown };
    if (typeof check.checkId === "string" && typeof check.code === "string" && typeof check.topicId === "string") {
      state.mode = "check";
      state.checkId = check.checkId;
      state.checkDone = saved.messages.some((m) => m.role === "assistant" && parseVerdict(m.content) !== null);
      state.code = check.code;
      state.topicId = check.topicId;
      state.setupOpen = false;
    }
  } catch {
    prefs.set(CONVO_KEY, null);
  }
}

// ---------------- voice ----------------
// Read-aloud is on by default in Explain it mode and off elsewhere; each is remembered separately.
// Hands-free: after each reply he's listened to automatically, and what he says is sent after a pause.

/** Explain it and Prove it checks are spoken conversations. */
function voiceMode() {
  return state.mode === "explain" || state.mode === "check";
}
function speakKey() {
  return voiceMode() ? "speak:explain" : "speak:other";
}
function speakOn() {
  if (!canSpeak) return false;
  const v = prefs.get(speakKey());
  return v === null ? voiceMode() : v === "1";
}
function handsFreeOn() {
  return canTalk() && voiceMode() && !(state.mode === "check" && state.checkDone) && (prefs.get("handsFree") ?? "1") === "1";
}

/** Whatever is listening right now: a recording for server speech-to-text, or the browser's recogniser. */
let listener: { stop(): void; abort(): void } | null = null;
let micBtn: HTMLButtonElement | null = null;
let statusEl: HTMLElement | null = null;
let transcribing = false;

/**
 * Server speech-to-text (Groq Whisper via the Worker): more accurate, and works on every device.
 * null = not known yet. If it isn't set up, the browser's own speech recognition is used instead.
 */
let serverStt: boolean | null = null;
const useServerStt = () => serverStt === true && canRecord;
/** Can he talk at all on this device? (Shown optimistically until the Worker has answered.) */
const canTalk = () => useServerStt() || canListen || (serverStt === null && canRecord);

/** Ask the Worker which voice features are on: speech-to-text, and the AI voice for replies. */
async function checkServerStt() {
  if (!state.token) return;
  const before = canTalk();
  const status = await voiceStatus(state.token);
  serverStt = status.stt;
  configureAiVoice(
    status.tts
      ? async (text, voice) => {
          if (!state.token) throw new Error("logged out");
          try {
            return await speakText(state.token, text, voice);
          } catch (ex) {
            // Today's AI voice allowance is used up: carry on with the device voice.
            if (ex instanceof ApiError && (ex.kind === "limit" || ex.status === 501)) configureAiVoice(null);
            throw ex;
          }
        }
      : null,
    status.voices,
  );
  // Show or hide the mic if that changed, unless he's in the middle of something.
  if (canTalk() !== before && state.view === "chat" && !state.busy && !listener && !(textarea?.value ?? "").trim()) render();
}

function stopVoice() {
  listener?.abort();
  listener = null;
  stopSpeaking();
  setStatus(null);
  updateMic();
}

/** "Listening…", "Thinking…" and so on, above the message box, so he knows what's happening. */
function setStatus(text: string | null, kind = "") {
  if (!statusEl) return;
  statusEl.className = `voice-status ${kind}`;
  statusEl.classList.toggle("hidden", !text);
  statusEl.replaceChildren();
  if (!text) return;
  if (kind === "listening") statusEl.append(el("span", { class: "level" }, el("span", {})));
  statusEl.append(el("span", {}, text));
}

function setLevel(level: number) {
  const bar = statusEl?.querySelector<HTMLElement>(".level > span");
  if (bar) bar.style.transform = `scaleX(${Math.max(0.04, level)})`;
}

function updateMic() {
  if (!micBtn) return;
  const on = Boolean(listener);
  micBtn.classList.toggle("listening", on);
  micBtn.disabled = transcribing;
  micBtn.textContent = transcribing ? "…" : on ? "✓" : "🎤";
  const label = on ? "Done: send what I said" : "Talk instead of typing";
  micBtn.setAttribute("aria-label", label);
  micBtn.title = label;
  if (textarea) textarea.placeholder = on ? "Listening…" : composerPlaceholder();
}

/** What to do with what he said: send it straight away (hands-free) or put it in the box to check. */
function useSpoken(before: string, text: string, auto: boolean) {
  const all = [before, text].filter(Boolean).join(" ").trim();
  if (!text) return;
  state.spoken = true;
  if (auto && !state.busy) {
    textarea.value = "";
    autosize();
    send(all);
  } else {
    textarea.value = all;
    autosize();
    textarea.focus();
  }
}

function startListening() {
  if (listener || transcribing || !textarea?.isConnected || !canTalk()) return;
  stopSpeaking(); // don't let it hear itself
  if (useServerStt() || (serverStt === null && canRecord && !canListen)) return void startRecording();
  if (!canListen) return addNotice("Talking isn't set up yet. Type your answer, or use the microphone on your keyboard.");
  const before = textarea.value.trim();
  const auto = handsFreeOn();
  listener = new Listener({
    silenceMs: auto ? 2500 : 8000,
    onText(text) {
      textarea.value = before ? `${before} ${text}` : text;
      autosize();
    },
    onEnd(text, problem) {
      listener = null;
      setStatus(null);
      updateMic();
      if (problem) addNotice(problem);
      textarea.value = before;
      useSpoken(before, text, auto);
    },
  });
  setStatus(auto ? "Listening… I'll send when you pause" : "Listening… tap ✓ when you've finished", "listening");
  updateMic();
}

/** Record one answer and turn it into text on the server. */
async function startRecording() {
  const token = state.token;
  const s = syllabus();
  const topic = findTopic(s, state.topicId)?.topic;
  if (!token || !topic) return;
  const before = textarea.value.trim();
  const auto = handsFreeOn();
  let aborted = false;
  const rec = new VoiceRecorder({
    // Hands-free sends after a short pause; otherwise he taps ✓ (or it stops after a long pause).
    silenceMs: auto ? 1400 : 4000,
    noSpeechMs: auto ? 12000 : 15000,
    maxMs: 120000,
    onLevel: setLevel,
    onSpeechStart: () => setStatus(auto ? "Listening… I'll send when you pause" : "Listening… tap ✓ when you've finished", "listening"),
    async onDone(audio) {
      listener = null;
      if (aborted) return updateMic();
      if (!audio) {
        setStatus(null);
        updateMic();
        if (auto) addNotice("I didn't hear anything. Tap 🎤 when you're ready.");
        return;
      }
      transcribing = true;
      setStatus("Got it, turning that into text…", "working");
      updateMic();
      try {
        const text = await transcribeAudio(token, audio, s.code, topic.id);
        transcribing = false;
        setStatus(null);
        updateMic();
        if (!text) return addNotice("Sorry, I couldn't make that out. Tap 🎤 and try again.");
        useSpoken(before, text, auto);
      } catch (ex) {
        transcribing = false;
        setStatus(null);
        updateMic();
        if (ex instanceof ApiError && ex.status === 401) return logOut();
        if (ex instanceof ApiError && ex.status === 501) serverStt = false; // fall back to the browser's own next time
        addNotice(ex instanceof ApiError && ex.kind === "limit" ? ex.message : ex instanceof Error ? ex.message : "Couldn't turn that into text.");
      }
    },
  });
  listener = {
    stop: () => rec.stop(),
    abort: () => {
      aborted = true;
      rec.cancel();
    },
  };
  setStatus("Listening…", "listening");
  updateMic();
  try {
    await rec.start();
  } catch (ex) {
    listener = null;
    setStatus(null);
    updateMic();
    const name = ex instanceof DOMException ? ex.name : "";
    addNotice(
      name === "NotAllowedError"
        ? "The microphone is blocked. Allow microphone access for this site in your settings (on iPhone: Settings → Apps → Safari → Microphone), then try again."
        : name === "NotFoundError"
          ? "No microphone was found."
          : "Couldn't start the microphone. Tap 🎤 to try again.",
    );
  }
}

function composerPlaceholder() {
  if (state.mode === "mark") return "Type, or tap 📎 for a photo…";
  if (voiceMode()) return canTalk() ? "Talk (🎤) or type…" : "Type your explanation…";
  return "Type your answer or question…";
}

/** Send progress to the Worker (in the background); a lost login logs out. */
function syncNow() {
  if (!state.token) return Promise.resolve(store.data());
  return syncProgress(state.token, store).catch((ex) => {
    if (ex instanceof ApiError && ex.status === 401) logOut();
    return store.data();
  });
}

function newSessionId() {
  return crypto.randomUUID();
}

function syllabus(): Syllabus {
  return findSyllabus(state.code) ?? SYLLABUSES[0];
}

function currentTier(s = syllabus()): string | null {
  if (!s.tiers) return null;
  return state.tier && s.tiers.includes(state.tier) ? state.tier : s.defaultTier;
}

function visibleTopics(s = syllabus()) {
  const tier = currentTier(s);
  return s.sections.map((sec) => ({
    ...sec,
    topics: sec.topics.filter((t) => !(t.tier === "extended" && tier === "Core")),
  }));
}

function ensureTopic() {
  const s = syllabus();
  const all = visibleTopics(s).flatMap((sec) => sec.topics);
  if (!all.some((t) => t.id === state.topicId)) state.topicId = all[0]?.id ?? "";
}

function savePrefs() {
  prefs.set("code", state.code);
  prefs.set("tier", state.tier);
  prefs.set("topic", state.topicId);
  if (state.mode !== "check") prefs.set("mode", state.mode);
  prefs.set("difficulty", state.difficulty);
  prefs.set("commandWord", state.commandWord);
}

function resetConversation() {
  // A new conversation leaves a Prove it check (it stays open for the parent until it's finished or cancelled).
  if (state.mode === "check") {
    state.mode = savedMode();
    state.checkId = null;
  }
  state.checkDone = false;
  state.sessionId = newSessionId();
  state.messages = [];
  state.recorded = false;
  state.spoken = false;
  saveConversation();
}

// ---------------- rendering ----------------

const root = document.getElementById("app")!;
initTheme();

let teardownView: (() => void) | null = null;

function render() {
  stopVoice();
  if (state.view !== "chat" || !state.token) closeMic();
  teardownView?.();
  teardownView = null;
  root.replaceChildren(state.token ? appView() : loginView());
}

function logOut() {
  prefs.set("token", null);
  state.token = null;
  render();
}

function loginView() {
  const input = el("input", { type: "password", placeholder: "Passcode", autocomplete: "current-password", "aria-label": "Passcode" }) as HTMLInputElement;
  const err = el("div", { class: "err", role: "alert" });
  const btn = el("button", { type: "submit" }, "Start studying");
  const form = el("form", { class: "login" },
    el("h1", {}, "IGCSE ", el("span", { style: "color:var(--accent)" }, "Tutor")),
    el("p", {}, "Enter the passcode to begin."),
    input, btn, err,
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.textContent = "";
    btn.setAttribute("disabled", "");
    try {
      const who = await loginAs("/api/login", { passcode: input.value });
      // A different user on this device (e.g. a parent testing): don't mix their careers.
      if ((prefs.get("user") ?? "student") !== who.user) prefs.set("career:v1", null);
      prefs.set("user", who.user);
      state.token = who.token;
      prefs.set("token", state.token);
      render();
      void checkServerStt();
      void syncNow();
      void flushFocus(state.token);
      void refreshCheck();
    } catch (ex) {
      err.textContent = ex instanceof Error ? ex.message : "Couldn't log in.";
    } finally {
      btn.removeAttribute("disabled");
    }
  });
  setTimeout(() => input.focus(), 0);
  return el("div", { class: "app" }, form);
}

function appView() {
  ensureTopic();
  const themeBtn = el("button", { class: "icon-btn", title: "Switch light/dark", "aria-label": "Switch light or dark mode" }, "◐");
  themeBtn.addEventListener("click", () => applyTheme(nextTheme()));
  const progressBtn = el("button", { class: "icon-btn", "aria-pressed": String(state.view === "progress") }, "Progress");
  progressBtn.addEventListener("click", () => {
    state.view = state.view === "progress" ? "chat" : "progress";
    render();
  });
  const arcadeBtn = el("button", { class: "icon-btn", "aria-pressed": String(state.view === "arcade") }, "Arcade");
  arcadeBtn.addEventListener("click", () => {
    state.view = state.view === "arcade" ? "chat" : "arcade";
    render();
  });
  const newBtn = el("button", { class: "icon-btn", title: "Start a new conversation" }, "New");
  newBtn.addEventListener("click", () => {
    resetConversation();
    state.view = "chat";
    render();
  });

  const header = el("header", { class: "top" },
    el("h1", {}, el("span", { class: "brand-long" }, "IGCSE "), el("span", {}, "Tutor")),
    prefs.get("user") === "tester" ? el("span", { class: "tester-badge", title: "Logged in with the tester passcode: a separate user" }, "Tester") : null,
    newBtn, arcadeBtn, progressBtn, timerButton(), themeBtn,
  );
  const bar = timerBar();

  if (state.view === "arcade") {
    const panel = el("section", { class: "panel arcade" }, el("p", { class: "meta" }, "Loading…"));
    openArcade(panel);
    return el("div", { class: "app" }, header, bar, panel);
  }

  if (state.view === "progress") {
    const panel = el("section", { class: "panel" }, el("p", { class: "meta" }, "Loading…"));
    renderProgress(panel);
    return el("div", { class: "app" }, header, bar, panel);
  }
  return el("div", { class: "app" }, header, bar, setupView(), checkBanner(), chatView(), composerView());
}

// ---------------- Prove it checks ----------------

/** Ask the Worker whether his parent has set up a check (cheap: one small read). */
async function refreshCheck() {
  if (!state.token) return;
  try {
    const { check } = await getJson<{ check: CheckSummary | null }>("/api/check", state.token);
    const before = state.pendingCheck?.id ?? null;
    state.pendingCheck = check;
    if ((check?.id ?? null) !== before && state.view === "chat" && !state.busy) {
      document.querySelector(".check-banner")?.replaceWith(checkBanner() ?? el("span", { class: "check-banner", hidden: "" }));
    }
  } catch (ex) {
    if (ex instanceof ApiError && ex.status === 401) logOut();
    // Otherwise (offline, or an older Worker) just don't show a check.
  }
}

/** "Your parent has set up a check": shown above the chat until he starts it. */
function checkBanner(): HTMLElement {
  const c = state.pendingCheck;
  if (!c || (state.mode === "check" && state.checkId === c.id)) return el("span", { class: "check-banner", hidden: "" });
  const start = el("button", { type: "button", class: "send-btn" }, "Start the check");
  start.addEventListener("click", () => startCheck(c));
  return el("div", { class: "check-banner card", role: "region", "aria-label": "Prove it check" },
    el("strong", {}, "🧪 Prove it check"),
    el("span", { class: "meta" }, `${c.subject}: ${c.topicTitle}`),
    el("p", {}, "Your parent has picked a question you've answered. Do this with them next to you: the tutor will ask you to explain your answer out loud. No hints, just show what you know."),
    el("p", { class: "check-question" }, c.question.length > 220 ? `${c.question.slice(0, 220)}…` : c.question),
    start,
  );
}

function startCheck(c: CheckSummary) {
  stopVoice();
  resetConversation();
  state.code = c.code;
  state.topicId = c.topicId;
  state.mode = "check";
  state.checkId = c.id;
  state.view = "chat";
  state.setupOpen = false;
  // Picking up a check he'd already begun on another device carries on in the same log.
  if (c.status === "started" && c.sessionId && /^[A-Za-z0-9-]{8,64}$/.test(c.sessionId)) state.sessionId = c.sessionId as typeof state.sessionId;
  render();
  primeSpeech();
  send("I'm ready for my check.");
}

function setupView() {
  const s = syllabus();
  const wrap = el("section", { class: "setup", "aria-label": "Study settings" });

  if (state.mode === "check") {
    const leave = el("button", { type: "button", class: "collapse-toggle" }, "Leave check");
    leave.addEventListener("click", () => {
      if (state.messages.length > 1 && !confirm("Leave the check? Your parent will see it wasn't finished, and can set it up again.")) return;
      resetConversation();
      render();
    });
    wrap.append(el("div", { class: "check-head" },
      el("span", {}, `🧪 Prove it check · ${s.subject} · ${findTopic(s, state.topicId)?.topic.title ?? ""}`), leave));
    return wrap;
  }
  const summary = `${s.subject} · ${findTopic(s, state.topicId)?.topic.title ?? ""} · ${MODES.find((m) => m.id === state.mode)?.label}`;
  const toggle = el("button", { class: "collapse-toggle", "aria-expanded": String(state.setupOpen) },
    state.setupOpen ? "Hide settings ▲" : `${summary} ▼`);
  toggle.addEventListener("click", () => {
    state.setupOpen = !state.setupOpen;
    render();
  });
  wrap.append(toggle);
  if (!state.setupOpen) return wrap;

  const changed = () => {
    savePrefs();
    if (state.messages.length) resetConversation();
    render();
  };

  // Subject
  const subjectSel = el("select", { "aria-label": "Subject" }) as HTMLSelectElement;
  for (const sy of SYLLABUSES) subjectSel.append(el("option", { value: sy.code }, `${sy.subject} (${sy.code})`));
  subjectSel.value = state.code;
  subjectSel.addEventListener("change", () => {
    state.code = subjectSel.value;
    state.topicId = "";
    changed();
  });

  // Topic
  const topicSel = el("select", { "aria-label": "Topic" }) as HTMLSelectElement;
  for (const sec of visibleTopics(s)) {
    const group = el("optgroup", { label: sec.title });
    for (const t of sec.topics) group.append(el("option", { value: t.id }, t.title));
    topicSel.append(group);
  }
  topicSel.value = state.topicId;
  topicSel.addEventListener("change", () => {
    state.topicId = topicSel.value;
    changed();
  });

  wrap.append(el("div", { class: "row" },
    el("label", { class: "field" }, "Subject", subjectSel),
    el("label", { class: "field" }, "Topic", topicSel),
  ));

  // Tier
  if (s.tiers) {
    const seg = el("div", { class: "segmented", role: "group", "aria-label": "Tier" });
    for (const t of s.tiers) {
      const b = el("button", { type: "button", "aria-pressed": String(currentTier(s) === t) }, t);
      b.addEventListener("click", () => {
        state.tier = t;
        changed();
      });
      seg.append(b);
    }
    wrap.append(groupField("Tier (Extended is needed for the top grades)", seg));
  }

  // Mode
  const modes = el("div", { class: "segmented", role: "group", "aria-label": "Mode" });
  for (const m of MODES) {
    const b = el("button", { type: "button", "aria-pressed": String(state.mode === m.id) }, m.label);
    b.addEventListener("click", () => {
      state.mode = m.id;
      changed();
    });
    modes.append(b);
  }
  wrap.append(groupField("Mode", modes));

  if (state.mode === "practise") {
    const diff = el("select", { "aria-label": "Difficulty" }) as HTMLSelectElement;
    for (const d of ["foundation", "standard", "challenging"]) diff.append(el("option", { value: d }, d[0].toUpperCase() + d.slice(1)));
    diff.value = state.difficulty;
    diff.addEventListener("change", () => {
      state.difficulty = diff.value;
      savePrefs();
    });
    const cw = el("select", { "aria-label": "Command word" }) as HTMLSelectElement;
    for (const c of COMMAND_WORDS) cw.append(el("option", { value: c }, c[0].toUpperCase() + c.slice(1)));
    cw.value = state.commandWord;
    cw.addEventListener("change", () => {
      state.commandWord = cw.value;
      savePrefs();
    });
    wrap.append(el("div", { class: "row" },
      el("label", { class: "field" }, "Difficulty", diff),
      el("label", { class: "field" }, "Command word", cw),
    ));
  }

  const topic = findTopic(s, state.topicId)?.topic;
  if (topic?.verify || s.verify) {
    wrap.append(el("div", { class: "verify-note" }, "Topic list still being checked against the official syllabus."));
  }
  return wrap;
}

let chatEl: HTMLElement;

function chatView() {
  chatEl = el("main", { class: "chat", "aria-live": "polite" });
  if (state.messages.length === 0) {
    chatEl.append(emptyState());
  } else {
    for (const m of state.messages) chatEl.append(messageBubble(m));
  }
  requestAnimationFrame(() => (chatEl.scrollTop = chatEl.scrollHeight));
  return chatEl;
}

function emptyState() {
  const s = syllabus();
  const topic = findTopic(s, state.topicId)?.topic;
  const starts: Record<Mode, string[]> = {
    learn: ["Teach me this from the start", "I know the basics — test me", "What do examiners look for here?"],
    explain: ["Ask me to explain something", "Ask me something tricky", "I'll pick: let me explain…"],
    practise: ["Give me a question"],
    mark: [],
    quiz: ["Start the quiz"],
    check: ["I'm ready for my check."],
  };
  const hint: Record<Mode, string> = {
    learn: "I'll explain step by step and check you've got it.",
    explain: canTalk()
      ? "You're the one explaining. I'll ask you to explain an idea out loud, like in class, then ask follow-up questions and give you feedback. Stuck? Say \"I don't get it\" or tap 🤔 and I'll teach it first. Tap 🎤 to talk; my replies are read aloud and shown here. " +
        (useServerStt() || !canListen ? "(Your recording is turned into text and then deleted.)" : "(Your phone's speech service turns your voice into text.)")
      : "You're the one explaining. I'll ask you to explain an idea, like in class, then ask follow-up questions and give you feedback. Stuck? Tap 🤔 and I'll teach it first. (Talking isn't supported in this browser, so type your answers. Try Chrome or Safari to talk.)",
    practise: "I'll set an original exam-style question, then mark your answer.",
    mark: "Paste or photograph the question (with marks, e.g. [4]) and your answer, and I'll mark it like an examiner. Tap 📎 to add a photo or file.",
    quiz: "Quick-fire recall questions — answer them all in one go.",
    check: "A Prove it check: the tutor asks about the answer your parent photographed, and you explain it out loud. No hints until the end.",
  };
  const qs = el("div", { class: "quick-starts" });
  for (const t of starts[state.mode]) {
    const b = el("button", { type: "button" }, t);
    b.addEventListener("click", () => {
      primeSpeech();
      if (t.endsWith("…")) {
        // He chooses the idea: let him say or type it.
        textarea.value = "I'd like to explain ";
        autosize();
        textarea.focus();
        if (canTalk()) startListening();
        return;
      }
      send(t);
    });
    qs.append(b);
  }
  return el("div", { class: "empty" },
    el("h2", {}, topic?.title ?? s.subject),
    el("p", {}, hint[state.mode]),
    qs,
  );
}

function messageBubble(m: ChatMessage, typing = false) {
  const div = el("div", { class: `msg ${m.role}${typing ? " typing" : ""}` });
  fillBubble(div, m);
  return div;
}

function fillBubble(div: HTMLElement, m: ChatMessage) {
  if (m.role === "user") {
    div.textContent = m.content;
    if (m.images?.length) {
      const row = el("div", { class: "thumbs" });
      for (const src of m.images) row.append(el("img", { src, alt: "Photo of work", class: "thumb" }));
      div.append(row);
    }
    return;
  }
  const { text, score } = extractScore(m.content);
  div.innerHTML = renderMarkdown(text);
  if (score) div.append(el("div", { class: "score-chip" }, `Score: ${score.got}/${score.max}`));
  if (canSpeak && m.role === "assistant" && text && !div.classList.contains("typing")) {
    const say = el("button", { type: "button", class: "say-btn", title: "Read this aloud", "aria-label": "Read this aloud" }, "🔊");
    say.addEventListener("click", () => {
      primeSpeech();
      listener?.abort();
      listener = null;
      updateMic();
      if (isSpeaking()) return stopSpeaking();
      startSpeaking().finish(m.content);
    });
    div.append(say);
  }
}

function addNotice(text: string, kind: "notice" | "error" = "notice") {
  chatEl.querySelector(".empty")?.remove();
  chatEl.append(el("div", { class: `msg ${kind}`, role: kind === "error" ? "alert" : "status" }, text));
  chatEl.scrollTop = chatEl.scrollHeight;
}

let textarea: HTMLTextAreaElement;
let sendBtn: HTMLButtonElement;

function autosize() {
  textarea.style.height = "auto";
  textarea.style.height = `${textarea.scrollHeight}px`;
}

/** Read-aloud and hands-free switches (Explain it mode). */
function voiceBar() {
  if (!voiceMode()) return null;
  const bar = el("div", { class: "voice-bar", role: "group", "aria-label": "Voice options" });
  // Saying "I don't get it" also works; this button makes asking for help one tap.
  const help = el("button", { type: "button", class: "voice-toggle help-btn", title: "Ask the tutor to teach the idea first" }, "🤔 Help me understand");
  help.addEventListener("click", () => {
    primeSpeech();
    listener?.abort();
    listener = null;
    updateMic();
    send("I don't understand this yet. Can you explain the idea to me first?");
  });
  if (state.mode !== "check") bar.append(help); // a check is about what he can show without help
  const toggle = (label: string, on: () => boolean, set: (v: boolean) => void) => {
    const b = el("button", { type: "button", class: "voice-toggle", "aria-pressed": String(on()) }, label);
    b.addEventListener("click", () => {
      primeSpeech();
      set(!on());
      b.setAttribute("aria-pressed", String(on()));
    });
    return b;
  };
  const wrap = el("div", {}, bar);
  if (canSpeak) {
    bar.append(toggle("🔊 Read replies aloud", speakOn, (v) => {
      prefs.set(speakKey(), v ? "1" : "0");
      if (!v) stopSpeaking();
    }));
  }
  if (canTalk()) {
    bar.append(toggle("🎙 Hands-free", handsFreeOn, (v) => prefs.set("handsFree", v ? "1" : "0")));
  }
  if (canSpeak) {
    let panel: HTMLElement | null = null;
    const voiceBtn = el("button", { type: "button", class: "voice-toggle", "aria-expanded": "false" }, "⚙ Voice");
    voiceBtn.addEventListener("click", () => {
      primeSpeech();
      if (panel) {
        panel.remove();
        panel = null;
      } else {
        panel = el("div", { class: "voice-panel" }, voiceSettings());
        wrap.append(panel);
      }
      voiceBtn.setAttribute("aria-expanded", String(Boolean(panel)));
    });
    bar.append(voiceBtn);
  }
  if (canTalk()) bar.append(el("span", { class: "voice-hint" }, "Hands-free: I listen after each reply and send when you pause."));
  return wrap;
}

/** Choose the reading voice and speed, with a Test button. Used in Explain it and on the Progress page. */
function voiceSettings(full = false) {
  const box = el("div", { class: "voice-settings" });
  const select = el("select", { "aria-label": "Voice" }) as HTMLSelectElement;
  const fill = () => {
    const voices = availableVoices();
    const chosen = prefs.get("voice");
    const ai = currentAiVoice();
    const auto = !prefs.get("voice") && ai ? `Automatic (AI voice: ${ai[0].toUpperCase()}${ai.slice(1)})` : "Automatic (best UK voice)";
    select.replaceChildren(el("option", { value: "" }, voices.length ? auto : "Loading voices…"));
    for (const v of voices) select.append(el("option", { value: v.id }, v.label));
    select.value = chosen && voices.some((v) => v.id === chosen) ? chosen : "";
  };
  fill();
  // Voices can arrive after the page loads; keep the list fresh while it's on screen.
  const stop = onVoicesChanged(() => (box.isConnected ? fill() : stop()));
  select.addEventListener("change", () => {
    setVoice(select.value || null);
    testVoice();
  });

  const speed = el("div", { class: "segmented", role: "group", "aria-label": "Speed" });
  for (const r of RATES) {
    const b = el("button", { type: "button", "aria-pressed": String(currentRate() === r.value) }, r.label);
    b.addEventListener("click", () => {
      setRate(r.value);
      for (const x of speed.children) x.setAttribute("aria-pressed", String(x === b));
      testVoice();
    });
    speed.append(b);
  }
  const test = el("button", { type: "button", class: "icon-btn" }, "▶ Test");
  test.addEventListener("click", () => testVoice());

  box.append(
    el("label", { class: "field" }, "Voice", select),
    groupField("Speed", speed),
    test,
    el("p", { class: "voice-hint" },
      "★★ AI voices sound the most natural (they need an internet connection; speed doesn't apply to them). " +
      "★ = the most natural of this device's own voices."),
    full ? el("p", { class: "voice-hint" },
      "For better device voices, download an Enhanced or Premium English voice in your device's settings " +
      "(iPhone/iPad: Settings → Accessibility → Spoken Content → Voices; Mac: System Settings → Accessibility → Spoken Content → System voice → Manage Voices), " +
      "then fully close and reopen the browser or app. On a Mac, use Safari: Chrome can't use downloaded voices. " +
      "Microsoft Edge also has free, natural-sounding voices.") : "",
  );
  return box;
}

let trayEl: HTMLElement;

function renderTray() {
  trayEl.replaceChildren();
  trayEl.classList.toggle("hidden", state.attachments.length === 0);
  if (!state.attachments.length) return;
  const items = el("div", { class: "tray-items" });
  state.attachments.forEach((a, i) => {
    const remove = el("button", { type: "button", class: "tray-remove", "aria-label": `Remove ${a.name}` }, "×");
    remove.addEventListener("click", () => {
      state.attachments.splice(i, 1);
      renderTray();
    });
    items.append(el("div", { class: "tray-item" },
      a.kind === "image" ? el("img", { src: a.dataUrl, alt: a.name, class: "thumb" }) : el("span", { class: "file-chip" }, `📄 ${a.name}`),
      remove,
    ));
  });
  trayEl.append(items, el("div", { class: "tray-hint" }, "Crop out your name and school before sending. Photos are kept for 30 days so your parent can pick one for a Prove it check, then deleted."));
}

function composerView() {
  onAttachmentWarning((msg) => addNotice(msg));
  textarea = el("textarea", {
    rows: "1",
    placeholder: composerPlaceholder(),
    "aria-label": "Message",
    enterkeyhint: "send",
  }) as HTMLTextAreaElement;
  sendBtn = el("button", { class: "send-btn", type: "submit" }, "Send") as HTMLButtonElement;

  const fileInput = el("input", { type: "file", accept: ACCEPT, multiple: "", class: "hidden", "aria-hidden": "true" }) as HTMLInputElement;
  const attachBtn = el("button", { type: "button", class: "attach-btn", title: "Add a photo or file", "aria-label": "Add a photo or file" }, "📎") as HTMLButtonElement;
  attachBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = "";
    attachBtn.disabled = true;
    attachBtn.textContent = "…";
    for (const f of files) {
      try {
        const added = await readAttachment(f);
        for (const a of added) {
          if (a.kind === "image" && state.attachments.filter((x) => x.kind === "image").length >= MAX_PHOTOS) {
            addNotice(`You can send up to ${MAX_PHOTOS} photos at once.`);
            break;
          }
          state.attachments.push(a);
        }
      } catch (ex) {
        addNotice(ex instanceof Error ? ex.message : "Couldn't read that file.", "error");
      }
    }
    attachBtn.disabled = false;
    attachBtn.textContent = "📎";
    renderTray();
  });

  trayEl = el("div", { class: "tray hidden" });
  renderTray();
  micBtn = null;
  if (canTalk()) {
    micBtn = el("button", { type: "button", class: "attach-btn mic-btn" }) as HTMLButtonElement;
    micBtn.addEventListener("click", () => {
      primeSpeech();
      if (listener) listener.stop();
      else startListening();
    });
  }
  const row = el("form", { class: "composer" }, attachBtn, fileInput, micBtn, textarea, sendBtn) as HTMLFormElement;
  updateMic();
  textarea.addEventListener("input", autosize);
  textarea.addEventListener("keydown", (e) => {
    // Enter sends on desktop; on phones Enter makes a new line and the Send button sends.
    if (e.key === "Enter" && !e.shiftKey && window.matchMedia("(pointer: fine)").matches) {
      e.preventDefault();
      row.requestSubmit();
    }
  });
  row.addEventListener("submit", (e) => {
    e.preventDefault();
    primeSpeech();
    listener?.abort(); // what was heard is already in the box
    listener = null;
    updateMic();
    const text = textarea.value.trim();
    if (!text && state.attachments.length === 0) return;
    const attachments = state.attachments;
    state.attachments = [];
    renderTray();
    textarea.value = "";
    autosize();
    send(text, attachments);
  });
  statusEl = el("div", { class: "voice-status hidden", role: "status", "aria-live": "polite" });
  return el("div", { class: "composer-wrap" }, voiceBar(), statusEl, trayEl, row);
}

/** Only the most recent photos are re-sent; older ones are dropped to keep uploads small. */
/** The tutor only needs the recent part of a long conversation (a long hands-free session can run to hundreds). */
const MAX_SENT_MESSAGES = 60;

function forSending(messages: ChatMessage[]): ChatMessage[] {
  let seen = false;
  return messages
    .slice(-MAX_SENT_MESSAGES)
    .reverse()
    .map((m) => {
      if (!m.images?.length) return m;
      if (seen) return { role: m.role, content: m.content };
      seen = true;
      return m;
    })
    .reverse();
}

async function send(text: string, attachments: Attachment[] = []) {
  if (state.busy || !state.token) return;
  const s = syllabus();
  const found = findTopic(s, state.topicId);
  if (!found) return;

  state.busy = true;
  sendBtn.disabled = true;
  stopSpeaking();
  // When it has finished reading the reply, listen for his answer (hands-free). Deferred so "busy" is cleared first.
  const speaker: ReplySpeaker | null = speakOn() ? startSpeaking(() => setTimeout(() => {
    setStatus(null);
    if (handsFreeOn() && !state.busy && state.view === "chat") startListening();
  }, 0)) : null;
  const voiceTurn = voiceMode();
  if (voiceTurn) setStatus("Thinking…", "working");
  let started = false;
  if (state.setupOpen && state.messages.length === 0) state.setupOpen = false; // give the chat room on phones
  document.querySelector(".setup")?.replaceWith(setupView());

  const images = attachments.filter((a) => a.kind === "image").map((a) => a.dataUrl);
  const fileText = attachments
    .filter((a): a is Extract<Attachment, { kind: "text" }> => a.kind === "text")
    .map((a) => `\n\n[From file: ${a.name}]\n${a.text}`)
    .join("");
  const content = (text || (images.length ? "Please check my work in the photo." : "")) + fileText;
  const userMsg: ChatMessage = { role: "user", content, ...(images.length ? { images } : {}) };
  state.messages.push(userMsg);
  saveConversation();
  chatEl.querySelector(".empty")?.remove();
  chatEl.append(messageBubble(userMsg));
  const reply: ChatMessage = { role: "assistant", content: "" };
  const bubble = messageBubble(reply, true);
  // Photo marking can take a while before the first words appear.
  if (images.length) bubble.append(el("span", { class: "thinking-note" }, "Reading your work — this can take up to a minute…"));
  chatEl.append(bubble);
  chatEl.scrollTop = chatEl.scrollHeight;

  if (!state.recorded) {
    state.recorded = true;
    store.recordStudy({ code: s.code, topicId: found.topic.id, topicTitle: found.topic.title, subject: s.subject });
  }

  let pending = false;
  try {
    const result = await streamChat(
      state.token,
      {
        sessionId: state.sessionId,
        code: s.code,
        topicId: found.topic.id,
        tier: currentTier(s),
        mode: state.mode,
        difficulty: state.mode === "practise" ? state.difficulty : undefined,
        commandWord: state.mode === "practise" ? state.commandWord : undefined,
        messages: forSending(state.messages),
        ...(state.mode === "check" && state.checkId ? { checkId: state.checkId } : {}),
      },
      (delta) => {
        reply.content += delta;
        speaker?.feed(reply.content);
        if (!started) {
          started = true;
          if (voiceTurn) setStatus(speaker ? "Speaking… tap 🎤 to answer" : null, "speaking");
        }
        if (!pending) {
          pending = true;
          requestAnimationFrame(() => {
            pending = false;
            const nearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 120;
            fillBubble(bubble, reply);
            if (nearBottom) chatEl.scrollTop = chatEl.scrollHeight;
          });
        }
      },
    );
    bubble.classList.remove("typing");
    fillBubble(bubble, reply);
    state.messages.push(reply);
    saveConversation();
    const checkFinished = state.mode === "check" && parseVerdict(reply.content) !== null;
    if (checkFinished) {
      state.pendingCheck = null;
      state.checkDone = true; // stop hands-free listening: the check is over
      addNotice("✅ Check finished. The result has been saved for your parent. Tap New when you're ready to carry on.");
    }
    if (speaker) speaker.finish(reply.content);
    else {
      setStatus(null);
      if (handsFreeOn()) setTimeout(startListening, 0); // after busy is cleared below
    }
    if (result.truncated) {
      const btn = el("button", { type: "button", class: "continue-btn" }, "Continue ▸");
      const note = el("div", { class: "msg notice", role: "status" }, "That reply was long, so it stopped early. ", btn);
      btn.addEventListener("click", () => {
        note.remove();
        send("Please continue from exactly where you stopped.");
      });
      chatEl.append(note);
      chatEl.scrollTop = chatEl.scrollHeight;
    }

    const { score } = extractScore(reply.content);
    if (score && state.mode !== "learn") {
      store.recordScore({
        code: s.code, topicId: found.topic.id, topicTitle: found.topic.title, subject: s.subject,
        mode: state.mode, got: score.got, max: score.max, spoken: state.spoken,
      });
      void syncNow();
    }
  } catch (ex) {
    speaker?.stop();
    setStatus(null);
    bubble.remove();
    state.messages.pop(); // let him resend
    saveConversation();
    if (ex instanceof ApiError && ex.status === 401) return logOut();
    if (ex instanceof ApiError && ex.kind === "limit") addNotice(ex.message);
    else addNotice(ex instanceof Error ? ex.message : "Something went wrong.", "error");
    textarea.value = text;
    state.attachments = attachments;
    renderTray();
  } finally {
    state.busy = false;
    sendBtn.disabled = false;
    chatEl.scrollTop = chatEl.scrollHeight;
  }
}

async function openArcade(panel: HTMLElement) {
  const token = state.token;
  if (!token) return;
  let cancelled = false;
  teardownView = () => (cancelled = true);
  let mountArcade;
  try {
    ({ mountArcade } = await import("./arcade"));
  } catch {
    if (!cancelled) panel.replaceChildren(el("p", { class: "err" }, "Couldn't load the arcade. Check your connection and try again."));
    return;
  }
  if (cancelled) return;
  ensureTopic();
  teardownView = mountArcade(panel, {
    token,
    code: state.code,
    topicId: state.topicId,
    tier: currentTier(),
    store,
    onTopicChange(code, topicId) {
      if (code === state.code && topicId === state.topicId) return;
      state.code = code;
      state.topicId = topicId;
      if (state.messages.length) resetConversation();
      savePrefs();
    },
    onLearn(code, topicId, message) {
      state.code = code;
      state.topicId = topicId;
      state.mode = "learn";
      state.view = "chat";
      state.setupOpen = false;
      resetConversation();
      savePrefs();
      render();
      send(message);
    },
    onAuthLost: logOut,
  });
}

const MODE_LABEL: Record<Suggestion["mode"], string> = { explain: "Explain it", practise: "Practise", learn: "Learn" };
const OPENERS: Record<Suggestion["mode"], string> = {
  explain: "Ask me to explain something",
  practise: "Give me a question",
  learn: "Teach me this from the start",
};

/** Open a suggestion: the right subject, topic and mode, and start straight away. */
function startSuggestion(sg: Suggestion) {
  state.code = sg.code;
  state.topicId = sg.topicId;
  state.mode = sg.mode;
  state.view = "chat";
  state.setupOpen = false;
  resetConversation();
  savePrefs();
  render();
  primeSpeech();
  send(OPENERS[sg.mode]);
}

/** One card per subject: coverage, this week's spoken explanation, strengths, areas to develop, what next. */
function subjectCards(progress: ProgressData) {
  const frag = document.createDocumentFragment();
  const summaries = summarize(progress, loadCareer(), new Date(), { [state.code]: currentTier() }, cachedAssignments());
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  for (const sm of summaries) {
    const spokenDone = sm.spokenThisWeek >= sm.spokenTarget;
    const card = el("div", { class: "card subject-card" },
      el("div", { class: "subject-head" },
        el("strong", {}, sm.subject),
        el("span", { class: `spoken-chip${spokenDone ? " done" : ""}`, title: "Spoken explanations this week (Explain it, answered out loud)" },
          spokenDone ? `🎙 Explained this week ✓` : `🎙 Explanation due this week`),
      ),
      el("div", { class: "meta" },
        `${sm.started} of ${sm.topics} topics started` + (sm.performance !== null ? ` · recent marks ${pct(sm.performance)}` : "")),
      el("div", { class: "bar" }, el("div", { style: `width:${Math.round(sm.coverage * 100)}%` })),
    );
    const list = (label: string, items: typeof sm.strengths, empty: string) =>
      el("div", { class: "subject-row" },
        el("span", { class: "meta" }, label),
        items.length
          ? el("span", {}, items.map((t) => `${t.title} (${pct(t.performance ?? 0)})`).join(" · "))
          : el("span", { class: "meta" }, empty),
      );
    card.append(
      list("Strengths", sm.strengths, "None yet: score 75%+ on a topic twice"),
      list("To develop", sm.develop, sm.started ? "Nothing below 60% recently" : "Not started yet"),
    );
    if (sm.next.length) {
      const next = el("div", { class: "next-list" }, el("span", { class: "meta" }, "Do this next"));
      for (const sg of sm.next) {
        const b = el("button", { type: "button", class: "next-btn" },
          el("strong", {}, `${MODE_LABEL[sg.mode]}: ${sg.title}`),
          el("span", { class: "meta" }, sg.reason),
        );
        b.addEventListener("click", () => startSuggestion(sg));
        next.append(b);
      }
      card.append(next);
    }
    frag.append(card);
  }
  return frag;
}

async function renderProgress(panel: HTMLElement) {
  const [all, focus] = await Promise.all([store.all(), store.focusLog()]);
  panel.replaceChildren();

  const install = installCard();
  if (install) panel.append(install);

  // Shown straight away from this device, then refreshed once the Worker's copy (other devices) is in.
  const subjects = el("div", { class: "subjects" }, subjectCards(store.data()));
  panel.append(el("h2", {}, "Your subjects"), subjects);
  void syncNow().then((p) => subjects.isConnected && subjects.replaceChildren(subjectCards(p)));

  // Wolsey Hall marked work: marks feed the subject cards above, comments go to the tutor.
  panel.append(
    el("h2", { style: "margin-top:24px" }, "Wolsey Hall marked work"),
    assignmentsPanel({
      base: "/api",
      token: () => state.token,
      onAuthLost: logOut,
      onChange: () => subjects.isConnected && subjects.replaceChildren(subjectCards(store.data())),
    }),
  );

  panel.append(el("h2", { style: "margin-top:24px" }, "Focus time"));
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const startOfWeek = new Date(startOfToday);
  startOfWeek.setDate(startOfWeek.getDate() - ((startOfWeek.getDay() + 6) % 7)); // Monday
  const since = (d: Date) => focus.filter((r) => new Date(r.at) >= d);
  const sum = (rs: typeof focus) => rs.reduce((n, r) => n + r.minutes, 0);
  const today = since(startOfToday);
  const week = since(startOfWeek);
  if (focus.length === 0) {
    panel.append(el("p", { class: "meta" }, "No focus blocks yet. Tap ⏱ at the top to start a 25-minute focus block."));
  } else {
    const bySubject = new Map<string, number>();
    for (const r of week) bySubject.set(r.subject, (bySubject.get(r.subject) ?? 0) + r.minutes);
    panel.append(el("div", { class: "card" },
      el("strong", {}, `${today.length} focus block${today.length === 1 ? "" : "s"} today · ${formatDuration(sum(today))}`),
      el("div", { class: "meta" }, `This week: ${week.length} block${week.length === 1 ? "" : "s"} · ${formatDuration(sum(week))}`),
      ...[...bySubject].sort((a, b) => b[1] - a[1]).map(([subject, mins]) => el("div", { class: "meta" }, `${subject}: ${formatDuration(mins)}`)),
    ));
  }

  panel.append(el("h2", { style: "margin-top:24px" }, "Topics covered"));
  if (all.length === 0) panel.append(el("p", { class: "meta" }, "Nothing yet — pick a topic and start."));
  for (const t of all) {
    const last = t.scores.at(-1);
    panel.append(el("div", { class: "card" },
      el("strong", {}, t.topicTitle),
      el("div", { class: "meta" },
        `${t.subject} · ${t.sessions} session(s) · last ${new Date(t.lastStudied).toLocaleDateString("en-GB")}` +
          (last ? ` · latest score ${last.got}/${last.max}` : ""),
      ),
    ));
  }

  if (canSpeak) {
    panel.append(el("h2", { style: "margin-top:24px" }, "Reading voice"));
    panel.append(el("div", { class: "card" }, voiceSettings(true)));
  }

  panel.append(el("div", { class: "card feedback-card", style: "margin-top:24px" },
    el("strong", {}, "Something not right, or an idea?"),
    el("div", { class: "meta" }, "Tell us about the tutor, the Arcade or the timer. It goes to your parent's view."),
    feedbackButton("Send feedback", () => {
      if (!state.token) return null;
      const s = syllabus();
      return {
        token: state.token,
        area: "other",
        context: { view: "progress", code: s.code, topic: findTopic(s, state.topicId)?.topic.title },
        onAuthLost: logOut,
      };
    }),
  ));

  // No "clear" button any more: progress is kept on his account, so clearing one device would just re-sync.
  const logout = el("button", { class: "icon-btn", style: "margin-top:16px" }, "Log out");
  logout.addEventListener("click", logOut);
  panel.append(logout);
}

registerServiceWorker();
restoreConversation();
initPomodoro({
  store,
  currentTopic() {
    const s = syllabus();
    ensureTopic();
    const found = findTopic(s, state.topicId);
    return found ? { code: s.code, subject: s.subject, topicId: found.topic.id, topicTitle: found.topic.title } : null;
  },
  openArcade(code, topicId) {
    state.code = code;
    state.topicId = topicId;
    state.view = "arcade";
    savePrefs();
    render();
  },
  onFocusRecorded(r) {
    queueFocus(r);
    void flushFocus(state.token);
  },
});
startFocusSync(() => state.token);
render();
void checkServerStt();
void syncNow(); // pick up progress from other devices, and send any arcade marks
void refreshCheck();
// A check his parent sets up while the app is open appears within a minute (or on coming back to it).
setInterval(() => {
  if (document.visibilityState === "visible" && state.view === "chat" && !state.busy) void refreshCheck();
}, 60_000);
// Let go of the microphone when the app goes into the background.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    stopVoice();
    closeMic();
  } else void refreshCheck();
});
startUpdateCheck(
  () => !state.busy && !listener && state.messages.length === 0 && state.attachments.length === 0 && !(textarea?.value ?? "").trim(),
  () => {
    const btn = el("button", { type: "button" }, "Update");
    btn.addEventListener("click", () => location.reload()); // the conversation is saved, so nothing is lost
    document.querySelector(".app")?.prepend(el("div", { class: "update-bar", role: "status" }, "A new version is ready. ", btn));
  },
);
