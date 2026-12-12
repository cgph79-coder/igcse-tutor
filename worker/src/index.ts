/**
 * IGCSE Tutor Worker — the only route between the web app and the LLM.
 *
 * Routes:
 *   POST /api/login                 { passcode }  → { token }   (student)
 *   POST /api/chat                  stream a tutor reply (SSE)
 *   POST /api/quiz-questions        { code, topicId, tier, count, level? } → { questions } (arcade games)
 *   GET  /api/career                → { career } (Dispatches career, progress only)
 *   POST /api/career                { career } → { career } merged with the stored copy
 *   GET  /api/progress              → { progress } (sessions and marks per topic, progress only)
 *   POST /api/progress              { progress } → { progress } merged with the stored copy
 *   POST /api/exam/start            { code, topicId, tier } → { runId, questions } (Editor's desk, topic at ★★★)
 *   POST /api/exam/mark             { runId, answers } → { results, got, max }
 *   POST /api/focus                 { blocks: [{ at, minutes, code }] } → { saved } (study timer)
 *   POST /api/feedback              { area, text, context? } → { ok } (in-app feedback)
 *   GET  /api/transcribe            → { enabled } (is server speech-to-text set up?)
 *   GET  /api/voice                 → { stt, tts, voices } (which server voice features are on)
 *   POST /api/speak                 { text, voice } → audio/wav (the tutor's AI voice, ≤ 200 characters)
 *   POST /api/transcribe?code=…&topicId=…  audio body → { text } (voice answers; audio never stored)
 *   GET  /api/assignments           → { assignments, reading } (Wolsey Hall marked work; reading = AI reading is set up)
 *   POST /api/assignments/read      { code, pages, text, paperTotal?, module? } → { draft } (marks and comments read from the pages)
 *   POST /api/assignments/save      form: assignment (JSON), pdf (file) → { assignment, assignments } (PDF kept as evidence)
 *   GET  /api/assignments/pdf?id=…  → the stored PDF
 *   POST /api/assignments/delete    { id } → { assignments }
 *   GET  /api/check                 → { check } a "Prove it" check his parent has set up and he hasn't finished (or null)
 *   GET  /api/usage                 today's usage for the student
 *   POST /api/parent/login          { password }  → { token }   (parent)
 *   GET  /api/parent/sessions       list session logs
 *   GET  /api/parent/session?key=…  one session log
 *   …/api/parent/assignments…       the same five assignment routes, for the parent (acting for the student)
 *   GET  /api/parent/checks         → { checks } "Prove it" checks, newest last
 *   POST /api/parent/check/read     { code, images } or { workId } → { brief } (question, his answer and probing questions, read from photos)
 *   GET  /api/parent/work           → { work } (his work sent to the tutor with photos, kept 30 days)
 *   GET  /api/parent/work/image?id&n → one of those photos
 *   POST /api/parent/work/delete    { id } → { work }
 *   POST /api/parent/check/create   { brief } → { checks } (ready for him to start in Explain it's voice set-up)
 *   POST /api/parent/check/cancel   { id } → { checks }
 *   POST /api/parent/check/confirm  { id, note? } → { checks } (the parent was there and agrees)
 *   GET  /api/parent/feedback       in-app feedback, newest first
 *   POST /api/parent/feedback/done  { id } → remove one feedback item (once it's in the log)
 *   GET  /api/health
 */
import { bearer, checkSecret, issueToken, verifyToken, type Role, type TokenPayload } from "./auth";
import { num, type Env } from "./env";
import { hasImages, keepLatestImages, sanitizeMessages, trimHistory } from "./history";
import { callLlm, describeError, readOpenAiStream, textTarget, toLlmMessage, visionTarget, type LlmMessage } from "./llm";
import { appendToLog, listLogs, SESSION_ID, type LogMessage } from "./logs";
import { parseBlockedTerms, stripPii } from "./pii";
import { buildSystemPrompt, COMMAND_WORDS, type CommandWord, type Difficulty, type Mode } from "./prompts/tutor";
import {
  estimateTokens,
  getUsage,
  isOverLimit,
  LIMIT_MESSAGE,
  loginThrottled,
  recordLoginFailure,
  recordUsage,
} from "./ratelimit";
import { assessSafety, HIGH_RISK_REPLY } from "./safety";
import { cleanBlocks, getFocusDays, recordFocusBlocks } from "./focus";
import { deleteFeedback, listFeedback, saveFeedback } from "./feedback";
import { getCareer, saveCareer } from "./career";
import { getProgress, saveProgress } from "./progress";
import {
  buildReadPrompt,
  isPdf,
  deleteAssignment,
  getAssignmentPdf,
  listAssignments,
  MAX_PAGE_CHARS,
  MAX_PAGES,
  MAX_PDF_BYTES,
  parseReadResult,
  saveAssignment,
} from "./assignments";
import { cleanAssignment, feedbackForTopic, latestOverall } from "../../shared/assignments";
import { activeCheck, buildCheckReadPrompt, createCheck, listChecks, MAX_CHECK_IMAGES, parseCheckBrief, recordCheckTurn, updateCheck } from "./checks";
import { cleanBrief, summaryOf, type CheckRecord } from "../../shared/checks";
import { deleteWork, getWork, getWorkImage, listWork, saveWork } from "./work";
import {
  buildExamPrompt,
  buildMarkPrompt,
  countRun,
  MAX_ANSWER,
  newRunId,
  parseExamQuestions,
  parseMarks,
  publicQuestions,
  runsToday,
  saveRun,
  takeRun,
} from "./exam";
import { examUnlocked } from "../../shared/career";
import {
  addToBank,
  bankKey,
  buildCheckPrompt,
  buildQuizPrompt,
  buildLevelRound,
  buildRound,
  parseQuestions,
  parseVerdicts,
  readBank,
  shouldServeFromBank,
  shuffleOptions,
  dedupeCards,
  type McqQuestion,
} from "./quiz";
import { findSyllabus, findTopic } from "../../syllabus/index";
import {
  AUDIO_TYPES,
  audioType,
  baseType,
  cleanForTts,
  MAX_AUDIO_BYTES,
  MAX_TTS_CHARS,
  MIN_AUDIO_BYTES,
  synthesize,
  transcribe,
  TTS_VOICES,
  vocabularyPrompt,
  type TtsVoice,
} from "./transcribe";
import { ukDay } from "./ratelimit";

const STUDENT_ID = "student"; // single user for now; becomes a real user id with accounts
/**
 * A parent testing the app with TESTER_PASSCODE: a separate user with their own career, limits
 * and logs (labelled in the parent view), and the Editor's desk open on every topic.
 */
const TESTER_ID = "tester";
const STUDENT_TOKEN_TTL = 60 * 60 * 24 * 30; // 30 days
const PARENT_TOKEN_TTL = 60 * 60 * 12; // 12 hours
const MODES: Mode[] = ["learn", "practise", "mark", "quiz", "explain", "check"];
/** The most messages of one conversation the Worker looks at (the app sends no more than this). */
const MAX_SENT_MESSAGES = 60;
const DIFFICULTIES: Difficulty[] = ["foundation", "standard", "challenging"];

// ---------- helpers ----------

function allowedOrigins(env: Env): string[] {
  return env.ALLOWED_ORIGINS.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
}

function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get("Origin");
  const h: Record<string, string> = { Vary: "Origin" };
  if (origin && allowedOrigins(env).includes(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
    h["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    h["Access-Control-Max-Age"] = "86400";
  }
  return h;
}

function json(request: Request, env: Env, data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(request, env) },
  });
}

async function requireRole(request: Request, env: Env, role: Role): Promise<TokenPayload | null> {
  const payload = await verifyToken(env.TOKEN_SECRET, bearer(request));
  return payload && payload.role === role ? payload : null;
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;

// ---------- handlers ----------

async function handleLogin(request: Request, env: Env, role: Role): Promise<Response> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (await loginThrottled(env.TUTOR_KV, ip)) {
    return json(request, env, { error: "Too many attempts. Please wait an hour and try again." }, 429);
  }
  const body = await readJson(request);
  const expected = role === "student" ? env.TUTOR_PASSCODE : env.PARENT_PASSWORD;
  const submitted = role === "student" ? body?.passcode : body?.password;
  let sub = role === "student" ? STUDENT_ID : "parent";
  if (!(await checkSecret(submitted, expected))) {
    // The tester passcode logs in as a separate student user.
    if (role === "student" && (await checkSecret(submitted, env.TESTER_PASSCODE))) sub = TESTER_ID;
    else {
      await recordLoginFailure(env.TUTOR_KV, ip);
      return json(request, env, { error: "That passcode isn't right." }, 401);
    }
  }
  const token = await issueToken(env.TOKEN_SECRET, sub, role, role === "student" ? STUDENT_TOKEN_TTL : PARENT_TOKEN_TTL);
  return json(request, env, role === "student" ? { token, user: sub } : { token });
}

async function handleChat(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const started = Date.now();
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);

  const limits = { requests: num(env.DAILY_REQUEST_LIMIT, 150), tokens: num(env.DAILY_TOKEN_LIMIT, 400000) };
  if (isOverLimit(await getUsage(env.TUTOR_KV, user.sub), limits)) {
    return json(request, env, { error: "limit", message: LIMIT_MESSAGE }, 429);
  }

  const body = await readJson(request);
  if (!body) return json(request, env, { error: "Bad request." }, 400);

  const syllabus = findSyllabus(String(body.code ?? ""));
  const found = syllabus && findTopic(syllabus, String(body.topicId ?? ""));
  const mode = body.mode as Mode;
  const sessionId = String(body.sessionId ?? "");
  // Only the recent part of a long conversation is needed (the tutor sees the last few messages anyway).
  const rawMessages = sanitizeMessages(Array.isArray(body.messages) ? body.messages.slice(-MAX_SENT_MESSAGES) : body.messages);
  const problem = !syllabus
    ? "subject"
    : !found
      ? "topic"
      : !MODES.includes(mode)
        ? "mode"
        : !SESSION_ID.test(sessionId)
          ? "session"
          : !rawMessages
            ? "messages"
            : null;
  if (problem || !syllabus || !found || !rawMessages) {
    // Say which part was wrong, so a report of the error points straight at the cause (never any content).
    console.log(`chat bad request: ${problem} mode=${String(body.mode ?? "").slice(0, 12)} count=${Array.isArray(body.messages) ? body.messages.length : "-"}`);
    return json(request, env, { error: `Bad request (${problem}). Please tap New and try again.` }, 400);
  }
  // A "Prove it" check: only one his parent set up, still open, for this subject and topic.
  let check: CheckRecord | null = null;
  if (mode === "check") {
    check = await activeCheck(env.TUTOR_KV, user.sub, String(body.checkId ?? ""));
    if (!check || check.brief.code !== syllabus.code || check.brief.topicId !== found.topic.id) {
      return json(request, env, { error: "That check has finished or been cancelled. Tap New to carry on." }, 400);
    }
  }
  const tier =
    syllabus.tiers && typeof body.tier === "string" && syllabus.tiers.includes(body.tier)
      ? body.tier
      : syllabus.defaultTier;
  const difficulty = DIFFICULTIES.includes(body.difficulty as Difficulty) ? (body.difficulty as Difficulty) : undefined;
  const commandWord = COMMAND_WORDS.includes(body.commandWord as CommandWord)
    ? (body.commandWord as CommandWord)
    : undefined;

  // Privacy: strip personal info from every user message before it goes anywhere.
  const blocked = parseBlockedTerms(env.BLOCKED_TERMS);
  let lastRedactions: string[] = [];
  const messages = rawMessages.map((m, i) => {
    if (m.role !== "user") return m;
    const r = stripPii(m.content, blocked);
    if (i === rawMessages.length - 1) lastRedactions = r.redactions;
    return { ...m, content: r.text };
  });
  const latest = messages[messages.length - 1];
  const photoCount = latest.images?.length ?? 0;
  const safety = assessSafety(rawMessages[rawMessages.length - 1].content);
  const flags = safety === "none" ? [] : [safety === "high" ? "safeguarding-high" : "wellbeing"];

  const now = new Date();
  const logBase = {
    id: sessionId,
    userId: user.sub,
    subject: syllabus.subject,
    code: syllabus.code,
    topic: found.topic.title,
    tier,
    mode,
  };
  const retention = num(env.LOG_RETENTION_DAYS, 90);
  const userLog: LogMessage = {
    role: "user",
    // Photos are never stored in the logs — only a note that they were sent.
    content: photoCount ? `${latest.content}\n[${photoCount} photo(s) attached]`.trim() : latest.content,
    at: now.toISOString(),
    ...(lastRedactions.length ? { redactions: lastRedactions } : {}),
  };

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const write = (obj: unknown) => writer.write(encoder.encode(sse(obj)));
  const headers = {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(request, env),
  };

  // Safeguarding backstop: clear high-risk messages get a fixed, kind reply and never go to the LLM.
  if (safety === "high") {
    ctx.waitUntil(
      (async () => {
        await write({ type: "delta", text: HIGH_RISK_REPLY });
        await write({ type: "done", safeguarding: true });
        await writer.close();
        await recordUsage(env.TUTOR_KV, user.sub, 0);
        await appendToLog(
          env.TUTOR_KV,
          logBase,
          [userLog, { role: "assistant", content: HIGH_RISK_REPLY, at: new Date().toISOString() }],
          flags,
          retention,
        );
      })(),
    );
    return new Response(readable, { headers });
  }

  const withImages = keepLatestImages(messages);
  const history = trimHistory(withImages, num(env.MAX_HISTORY_MESSAGES, 16), num(env.MAX_HISTORY_CHARS, 24000));
  const usesPhotos = hasImages(history);
  const target = usesPhotos ? visionTarget(env) : textTarget(env);
  if (!target) {
    await writer.close();
    return json(request, env, { error: "Photo checking isn't switched on yet. Please type your answer instead, or ask a parent to set it up." }, 400);
  }

  // His Wolsey Hall tutor's feedback on this topic, so the tutor can check he's acted on it.
  // (Not during a check: that's about his own answer, not past feedback.)
  const assignments = check ? [] : await listAssignments(env.TUTOR_KV, user.sub).catch(() => []);
  const teacherFeedback = feedbackForTopic(assignments, syllabus.code, found.topic.id);
  const overall = latestOverall(assignments, syllabus.code);
  const system = buildSystemPrompt({
    ...(check ? { check: check.brief } : {}),
    teacherFeedback,
    teacherOverall: overall ? `${overall.title}: ${overall.text.slice(0, 600)}` : undefined,
    syllabus,
    section: found.section,
    topic: found.topic,
    tier,
    mode,
    difficulty,
    commandWord,
    quizLength: typeof body.quizLength === "number" ? body.quizLength : undefined,
    hasImages: usesPhotos,
  });
  const llmMessages: LlmMessage[] = [{ role: "system", content: system }, ...history.map(toLlmMessage)];

  let upstream: Response;
  try {
    // Marking (especially several photographed pages) needs more room than a teaching reply.
    const maxTokens = usesPhotos ? num(env.MAX_TOKENS_PHOTOS, 2000) : num(env.MAX_TOKENS, 800) + (mode === "mark" || mode === "check" ? 400 : 0);
    upstream = await callLlm(target, llmMessages, maxTokens);
  } catch {
    return json(request, env, { error: "The tutor service couldn't be reached. Please try again in a moment." }, 502);
  }
  if (!upstream.ok || !upstream.body) {
    // Log only the provider's short error message; never show it to the student.
    console.log(`LLM error model=${target.model} ${await describeError(upstream)}`);
    const msg =
      upstream.status === 401 || upstream.status === 402
        ? "The tutor isn't set up correctly (API key or credit). Please ask a parent to check."
        : "The tutor is busy right now. Please try again in a moment.";
    return json(request, env, { error: msg }, 502);
  }

  ctx.waitUntil(
    (async () => {
      let result;
      try {
        let firstMs: number | undefined;
        result = await readOpenAiStream(upstream.body!, (text) => {
          firstMs ??= Date.now() - started;
          return write({ type: "delta", text });
        });
        // Diagnostics only — never message content.
        console.log(
          `llm model=${target.model} finish=${result.finishReason ?? "?"} prompt=${result.promptTokens ?? "?"} ` +
            `completion=${result.completionTokens ?? "?"} reasoning=${result.reasoningTokens ?? 0} chars=${result.text.length} ` +
            `mode=${mode} first_ms=${firstMs ?? "?"} total_ms=${Date.now() - started}` +
            (result.error ? ` error=${result.error.slice(0, 120)}` : ""),
        );
        if (!result.text.trim()) {
          await write({ type: "error", message: "The tutor didn't manage to reply that time. Please send it again." });
        } else {
          await write({ type: "done", truncated: result.finishReason === "length" });
        }
      } catch {
        await write({ type: "error", message: "The reply was interrupted. Please try again." }).catch(() => {});
      } finally {
        await writer.close().catch(() => {});
      }
      const text = result?.text ?? "";
      const tokens =
        (result?.promptTokens ??
          estimateTokens(system + history.map((m) => m.content).join("")) +
            history.reduce((n, m) => n + (m.images?.length ?? 0) * 1600, 0)) +
        (result?.completionTokens ?? estimateTokens(text));
      await recordUsage(env.TUTOR_KV, user.sub, tokens);
      await appendToLog(
        env.TUTOR_KV,
        logBase,
        [userLog, { role: "assistant", content: text, at: new Date().toISOString() }],
        flags,
        retention,
      );
      // Photos of his work are kept for 30 days so his parent can use one for a Prove it check.
      if (photoCount && !check && text.trim() && latest.images) {
        const m = /\[\[\s*SCORE:\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*\]\]/i.exec(text);
        await saveWork(env.TUTOR_KV, user.sub, {
          at: now.toISOString(), code: syllabus.code, topicId: found.topic.id, mode, sessionId,
          note: latest.content, marking: text.replace(/\n?\[\[[^\]]*\]\]/g, "").trim(),
          ...(m && Number(m[2]) > 0 && Number(m[1]) <= Number(m[2]) ? { got: Number(m[1]), max: Number(m[2]) } : {}),
        }, latest.images).catch(() => console.log("work save failed"));
      }
      if (check && text.trim()) {
        const m = /\[\[\s*SCORE:\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*\]\]/i.exec(text);
        const score = m && Number(m[2]) > 0 && Number(m[1]) <= Number(m[2]) ? { got: Number(m[1]), max: Number(m[2]) } : undefined;
        await recordCheckTurn(env.TUTOR_KV, user.sub, check.id, sessionId, text, score);
      }
    })(),
  );

  return new Response(readable, { headers });
}

/** A batch of multiple-choice questions for the arcade games (JSON, not streamed). */
async function handleQuizQuestions(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);

  const body = await readJson(request);
  const syllabus = body && findSyllabus(String(body.code ?? ""));
  const found = syllabus && findTopic(syllabus, String(body?.topicId ?? ""));
  if (!body || !syllabus || !found) return json(request, env, { error: "Bad request." }, 400);
  const tier =
    syllabus.tiers && typeof body.tier === "string" && syllabus.tiers.includes(body.tier)
      ? body.tier
      : syllabus.defaultTier;
  const count = Math.min(15, Math.max(5, Math.round(Number(body.count) || 10)));
  // Career runs ask for one level of card; otherwise a round gets harder as it goes.
  const level = [1, 2, 3].includes(Number(body.level)) ? (Number(body.level) as 1 | 2 | 3) : null;
  // Never two versions of the same question in one round.
  const round = (pool: McqQuestion[]) => {
    const unique = dedupeCards(pool);
    return level ? buildLevelRound(unique, count, level) : buildRound(unique, count);
  };

  const key = bankKey(syllabus.code, tier, found.topic.id);
  const bank = await readBank(env.TUTOR_KV, key);
  if (shouldServeFromBank(bank.length, count)) {
    return json(request, env, { questions: round(bank).map((q) => shuffleOptions(q)), source: "bank" });
  }

  const limits = { requests: num(env.DAILY_REQUEST_LIMIT, 150), tokens: num(env.DAILY_TOKEN_LIMIT, 400000) };
  if (isOverLimit(await getUsage(env.TUTOR_KV, user.sub), limits)) {
    // Out of AI budget for today, but banked questions still let him play.
    if (bank.length >= 5) {
      return json(request, env, { questions: round(bank).map((q) => shuffleOptions(q)), source: "bank" });
    }
    return json(request, env, { error: "limit", message: LIMIT_MESSAGE }, 429);
  }

  const system = buildQuizPrompt({ syllabus, section: found.section, topic: found.topic, tier, count: count + 5 });
  const messages: LlmMessage[] = [
    { role: "system", content: system },
    { role: "user", content: "Write the questions now." },
  ];
  const target = textTarget(env);
  let upstream: Response;
  try {
    upstream = await callLlm(target, messages, num(env.MAX_TOKENS_QUIZ, 3000));
  } catch {
    return json(request, env, { error: "The question service couldn't be reached. Please try again in a moment." }, 502);
  }
  if (!upstream.ok || !upstream.body) {
    console.log(`LLM quiz error model=${target.model} ${await describeError(upstream)}`);
    return json(request, env, { error: "Couldn't get questions right now. Please try again in a moment." }, 502);
  }
  const result = await readOpenAiStream(upstream.body, () => {});
  const written = parseQuestions(result.text);
  let tokens = (result.promptTokens ?? estimateTokens(system)) + (result.completionTokens ?? estimateTokens(result.text));

  // Second pass: have the model check every card; only cards it explicitly passes are kept and saved.
  let fresh: McqQuestion[] = dedupeCards(written);
  let checked = false;
  if (written.length) {
    const checkPrompt = buildCheckPrompt({ syllabus, section: found.section, topic: found.topic, tier }, written);
    try {
      const res = await callLlm(target, [{ role: "system", content: checkPrompt }, { role: "user", content: "Check the cards now." }], num(env.MAX_TOKENS_QUIZ_CHECK, 1500));
      if (res.ok && res.body) {
        const check = await readOpenAiStream(res.body, () => {});
        tokens += (check.promptTokens ?? estimateTokens(checkPrompt)) + (check.completionTokens ?? estimateTokens(check.text));
        const passed = parseVerdicts(check.text, written.length);
        if (passed) {
          fresh = dedupeCards(written.filter((_, i) => passed.has(i)));
          checked = true;
        }
      } else {
        console.log(`LLM quiz check error model=${target.model} ${await describeError(res)}`);
      }
    } catch {
      /* checker unreachable: handled below */
    }
  }
  await recordUsage(env.TUTOR_KV, user.sub, tokens);
  console.log(
    `llm quiz model=${target.model} finish=${result.finishReason ?? "?"} valid=${written.length} ` +
      `checked=${checked} passed=${checked ? fresh.length : "-"} tokens=${tokens}`,
  );

  // Unchecked cards may still be played this once, but are never saved for future rounds.
  if (checked && fresh.length) await addToBank(env.TUTOR_KV, key, fresh);
  // A fresh batch has only about a third of its cards at any one level, so career runs also draw on the bank.
  const questions = fresh.length >= 5 && !level ? round(fresh) : round([...fresh, ...bank]);
  if (questions.length < 5) {
    return json(request, env, { error: "Couldn't make good questions that time. Please try again." }, 502);
  }
  return json(request, env, { questions: questions.map((q) => shuffleOptions(q)), source: "new" });
}

/** Finished study-timer blocks: time, length and subject only. Doesn't count towards the daily limit. */
async function handleFocus(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  const body = await readJson(request);
  if (!body || !Array.isArray(body.blocks)) return json(request, env, { error: "Bad request." }, 400);
  const saved = await recordFocusBlocks(env.TUTOR_KV, user.sub, cleanBlocks(body.blocks), num(env.LOG_RETENTION_DAYS, 90));
  return json(request, env, { saved });
}

/** The Dispatches career: GET returns the stored copy; POST merges the device's copy into it. */
async function handleCareer(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  if (request.method === "GET") return json(request, env, { career: await getCareer(env.TUTOR_KV, user.sub) });
  const body = await readJson(request);
  const career = await saveCareer(env.TUTOR_KV, user.sub, body?.career);
  return career ? json(request, env, { career }) : json(request, env, { error: "Bad request." }, 400);
}

async function handleProgress(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  if (request.method === "GET") return json(request, env, { progress: await getProgress(env.TUTOR_KV, user.sub) });
  const body = await readJson(request);
  const progress = await saveProgress(env.TUTOR_KV, user.sub, body?.progress);
  return progress ? json(request, env, { progress }) : json(request, env, { error: "Bad request." }, 400);
}

/** Read one complete (non-streamed) reply from the text model; null on any failure. */
async function askText(env: Env, system: string, user: string, maxTokens: number): Promise<{ text: string; tokens: number } | null> {
  const target = textTarget(env);
  try {
    const res = await callLlm(target, [{ role: "system", content: system }, { role: "user", content: user }], maxTokens);
    if (!res.ok || !res.body) {
      console.log(`LLM exam error model=${target.model} ${await describeError(res)}`);
      return null;
    }
    const r = await readOpenAiStream(res.body, () => {});
    return { text: r.text, tokens: (r.promptTokens ?? estimateTokens(system)) + (r.completionTokens ?? estimateTokens(r.text)) };
  } catch {
    return null;
  }
}

const EXAM_LIMIT_MESSAGE = "That's all the Editor's desk for today. It costs more than the other games. Try again tomorrow, or practise in the tutor.";

/** Editor's desk: three exam-style questions for a topic he has at ★★★. Mark schemes stay on the Worker. */
async function handleExamStart(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  const body = await readJson(request);
  const syllabus = body && findSyllabus(String(body.code ?? ""));
  const found = syllabus && findTopic(syllabus, String(body?.topicId ?? ""));
  if (!body || !syllabus || !found) return json(request, env, { error: "Bad request." }, 400);
  const tier =
    syllabus.tiers && typeof body.tier === "string" && syllabus.tiers.includes(body.tier) ? body.tier : syllabus.defaultTier;

  const career = await getCareer(env.TUTOR_KV, user.sub);
  if (user.sub !== TESTER_ID && (!career || !examUnlocked(career, syllabus.code, found.topic.id))) {
    return json(request, env, { error: "The Editor's desk opens once this topic has three stars." }, 403);
  }
  const limits = { requests: num(env.DAILY_REQUEST_LIMIT, 150), tokens: num(env.DAILY_TOKEN_LIMIT, 400000) };
  if (isOverLimit(await getUsage(env.TUTOR_KV, user.sub), limits)) {
    return json(request, env, { error: "limit", message: LIMIT_MESSAGE }, 429);
  }
  if ((await runsToday(env.TUTOR_KV, user.sub)) >= num(env.EXAM_DAILY_LIMIT, 4)) {
    return json(request, env, { error: "limit", message: EXAM_LIMIT_MESSAGE }, 429);
  }

  const o = { syllabus, section: found.section, topic: found.topic, tier };
  const reply = await askText(env, buildExamPrompt(o), "Write the questions now.", num(env.MAX_TOKENS_EXAM, 2500));
  if (reply) await recordUsage(env.TUTOR_KV, user.sub, reply.tokens);
  const questions = reply ? parseExamQuestions(reply.text) : [];
  if (!questions.length) return json(request, env, { error: "The editor couldn't set questions that time. Please try again." }, 502);

  const runId = newRunId();
  await saveRun(env.TUTOR_KV, user.sub, runId, { code: syllabus.code, topicId: found.topic.id, tier, createdAt: new Date().toISOString(), questions });
  await countRun(env.TUTOR_KV, user.sub);
  return json(request, env, { runId, questions: publicQuestions(questions) });
}

/** Mark the three answers together, log the run for the parent view, and return marks with the schemes. */
async function handleExamMark(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  const body = await readJson(request);
  const rawAnswers = Array.isArray(body?.answers) ? body!.answers : null;
  if (!body || !rawAnswers || rawAnswers.length > 10) return json(request, env, { error: "Bad request." }, 400);
  const runId = String(body.runId ?? "");
  const run = await takeRun(env.TUTOR_KV, user.sub, runId);
  if (!run) return json(request, env, { error: "This set of questions has expired. Start a new one from the career map." }, 404);
  const syllabus = findSyllabus(run.code)!;
  const found = findTopic(syllabus, run.topicId)!;

  // Same privacy filter and safeguarding check as the tutor chat.
  const blocked = parseBlockedTerms(env.BLOCKED_TERMS);
  const raw = run.questions.map((_, i) => String(rawAnswers[i] ?? "").slice(0, MAX_ANSWER).trim());
  const cleaned = raw.map((a) => stripPii(a, blocked));
  const answers = cleaned.map((r) => r.text);
  const redactions = [...new Set(cleaned.flatMap((r) => r.redactions))];
  const safety = assessSafety(raw.join("\n"));
  const flags = safety === "none" ? [] : [safety === "high" ? "safeguarding-high" : "wellbeing"];
  const retention = num(env.LOG_RETENTION_DAYS, 90);
  const logBase = { id: `exam-${runId}`, userId: user.sub, subject: syllabus.subject, code: syllabus.code, topic: found.topic.title, tier: run.tier, mode: "editor's desk" };
  const transcript = run.questions.map((q, i) => `Q${i + 1} [${q.marks}] ${q.q}\nAnswer: ${answers[i] || "(blank)"}`).join("\n\n");
  const userLog: LogMessage = { role: "user", content: transcript, at: new Date().toISOString(), ...(redactions.length ? { redactions } : {}) };

  if (safety === "high") {
    await appendToLog(env.TUTOR_KV, logBase, [userLog, { role: "assistant", content: HIGH_RISK_REPLY, at: new Date().toISOString() }], flags, retention);
    return json(request, env, { safeguarding: true, message: HIGH_RISK_REPLY });
  }

  const o = { syllabus, section: found.section, topic: found.topic, tier: run.tier };
  const reply = await askText(env, buildMarkPrompt(o, run.questions, answers), "Mark the answers now.", num(env.MAX_TOKENS_EXAM_MARK, 1500));
  if (reply) await recordUsage(env.TUTOR_KV, user.sub, reply.tokens);
  const marks = reply ? parseMarks(reply.text, run.questions) : null;
  if (!marks) {
    // Put the run back so he can try marking again without losing his answers.
    await saveRun(env.TUTOR_KV, user.sub, runId, run);
    return json(request, env, { error: "The editor couldn't mark that just now. Please try again." }, 502);
  }
  const got = marks.reduce((n, m) => n + m.marks, 0);
  const max = marks.reduce((n, m) => n + m.max, 0);
  const summary = marks.map((m, i) => `Q${i + 1}: ${m.marks}/${m.max}. ${m.feedback}`).join("\n") + `\nTotal: ${got}/${max}`;
  await appendToLog(env.TUTOR_KV, logBase, [userLog, { role: "assistant", content: summary, at: new Date().toISOString() }], flags, retention);
  return json(request, env, {
    got,
    max,
    results: marks.map((m, i) => ({ ...m, q: run.questions[i].q, answer: answers[i], scheme: run.questions[i].scheme, model: run.questions[i].model })),
  });
}

/** A short note about the app from the student, for the parent view and the feedback log. */
async function handleFeedback(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  const body = await readJson(request);
  if (!body) return json(request, env, { error: "Bad request." }, 400);
  const result = await saveFeedback(
    env.TUTOR_KV,
    user.sub,
    { area: body.area, text: body.text, context: body.context },
    parseBlockedTerms(env.BLOCKED_TERMS),
    num(env.LOG_RETENTION_DAYS, 90),
  );
  return result.ok ? json(request, env, { ok: true }) : json(request, env, { error: result.error }, result.status);
}

async function handleParentFeedback(request: Request, env: Env): Promise<Response> {
  if (!(await requireRole(request, env, "parent"))) return json(request, env, { error: "Please log in." }, 401);
  return json(request, env, { feedback: await listFeedback(env.TUTOR_KV) });
}

async function handleParentFeedbackDone(request: Request, env: Env): Promise<Response> {
  if (!(await requireRole(request, env, "parent"))) return json(request, env, { error: "Please log in." }, 401);
  const body = await readJson(request);
  const ok = await deleteFeedback(env.TUTOR_KV, String(body?.id ?? ""));
  return ok ? json(request, env, { ok: true }) : json(request, env, { error: "Bad id." }, 400);
}

// ---------- speech-to-text ----------

const STT_LIMIT_MESSAGE = "You've used today's voice allowance. You can still type, or use the microphone on your keyboard.";

async function handleTranscribeStatus(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  return json(request, env, { enabled: Boolean(env.STT_API_KEY) });
}

async function handleTranscribe(request: Request, env: Env, url: URL): Promise<Response> {
  const started = Date.now();
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  if (!env.STT_API_KEY) return json(request, env, { error: "Voice isn't set up on the server." }, 501);

  const countKey = `stt:${user.sub}:${ukDay()}`;
  const used = Number((await env.TUTOR_KV.get(countKey)) ?? 0) || 0;
  if (used >= num(env.DAILY_TRANSCRIBE_LIMIT, 400)) return json(request, env, { error: "limit", message: STT_LIMIT_MESSAGE }, 429);

  const type = audioType(request.headers.get("Content-Type"));
  const syllabus = findSyllabus(url.searchParams.get("code") ?? "");
  const found = syllabus && findTopic(syllabus, url.searchParams.get("topicId") ?? "");
  if (!AUDIO_TYPES.includes(type) || !syllabus || !found) {
    const problem = !AUDIO_TYPES.includes(type) ? `recording type ${baseType(request.headers.get("Content-Type")).slice(0, 30) || "missing"}` : "topic";
    console.log(`stt bad request: ${problem}`);
    return json(request, env, { error: `Couldn't use that recording (${problem}). Please type your answer, and tell a parent.` }, 400);
  }
  const declared = Number(request.headers.get("Content-Length") ?? 0);
  if (declared > MAX_AUDIO_BYTES) return json(request, env, { error: "That recording was too long. Try a shorter answer." }, 413);
  const audio = await request.arrayBuffer();
  if (audio.byteLength > MAX_AUDIO_BYTES) return json(request, env, { error: "That recording was too long. Try a shorter answer." }, 413);
  if (audio.byteLength < MIN_AUDIO_BYTES) return json(request, env, { text: "" });

  await env.TUTOR_KV.put(countKey, String(used + 1), { expirationTtl: 60 * 60 * 48 });
  const target = {
    baseUrl: env.STT_BASE_URL || "https://api.groq.com/openai/v1",
    model: env.STT_MODEL || "whisper-large-v3-turbo",
    apiKey: env.STT_API_KEY,
  };
  try {
    const text = await transcribe(target, audio, type, vocabularyPrompt(syllabus, found.topic));
    // Diagnostics only: never the audio or the words.
    console.log(`stt model=${target.model} type=${type} bytes=${audio.byteLength} ms=${Date.now() - started} chars=${text.length}`);
    return json(request, env, { text });
  } catch (err) {
    console.log(`stt error model=${target.model} ms=${Date.now() - started} ${err instanceof Error ? err.message : "unknown"}`);
    return json(request, env, { error: "Couldn't turn that into text. Please try again, or type it." }, 502);
  }
}

// ---------- text-to-speech (the tutor's AI voice) ----------

const ttsKey = (env: Env) => env.TTS_API_KEY || env.STT_API_KEY;
const ttsOn = (env: Env) => Boolean(ttsKey(env)) && num(env.DAILY_SPEECH_CHARS, 40000) > 0 && env.DAILY_SPEECH_CHARS !== "0";

async function handleVoiceStatus(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  return json(request, env, { stt: Boolean(env.STT_API_KEY), tts: ttsOn(env), voices: ttsOn(env) ? TTS_VOICES : [] });
}

async function handleSpeak(request: Request, env: Env): Promise<Response> {
  const started = Date.now();
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  const apiKey = ttsKey(env);
  if (!apiKey || !ttsOn(env)) return json(request, env, { error: "The AI voice isn't set up." }, 501);
  const body = await readJson(request);
  const voice = String(body?.voice ?? "") as TtsVoice;
  const text = cleanForTts(String(body?.text ?? ""));
  if (!TTS_VOICES.includes(voice) || !text || text.length > MAX_TTS_CHARS) return json(request, env, { error: "Bad request." }, 400);

  const countKey = `tts:${user.sub}:${ukDay()}`;
  const used = Number((await env.TUTOR_KV.get(countKey)) ?? 0) || 0;
  if (used + text.length > num(env.DAILY_SPEECH_CHARS, 40000)) return json(request, env, { error: "limit" }, 429);
  await env.TUTOR_KV.put(countKey, String(used + text.length), { expirationTtl: 60 * 60 * 48 });

  const target = {
    baseUrl: env.TTS_BASE_URL || "https://api.groq.com/openai/v1",
    model: env.TTS_MODEL || "canopylabs/orpheus-v1-english",
    apiKey,
  };
  try {
    const audio = await synthesize(target, text, voice);
    // Diagnostics only: never the words.
    console.log(`tts model=${target.model} voice=${voice} chars=${text.length} bytes=${audio.byteLength} ms=${Date.now() - started}`);
    return new Response(audio, { headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store", ...corsHeaders(request, env) } });
  } catch (err) {
    console.log(`tts error model=${target.model} ms=${Date.now() - started} ${err instanceof Error ? err.message : "unknown"}`);
    return json(request, env, { error: "The AI voice isn't available right now." }, 502);
  }
}

async function handleUsage(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  const usage = await getUsage(env.TUTOR_KV, user.sub);
  return json(request, env, {
    usage,
    limits: { requests: num(env.DAILY_REQUEST_LIMIT, 150), tokens: num(env.DAILY_TOKEN_LIMIT, 400000) },
  });
}

// ---------- Wolsey Hall marked assignments ----------

/** The student's own routes act on their user; the parent's act for the student. */
async function assignmentUser(request: Request, env: Env, role: Role): Promise<string | null> {
  const payload = await requireRole(request, env, role);
  return payload ? (role === "parent" ? STUDENT_ID : payload.sub) : null;
}

async function handleAssignments(request: Request, env: Env, url: URL, role: Role, action: string): Promise<Response> {
  const who = await assignmentUser(request, env, role);
  if (!who) return json(request, env, { error: role === "parent" ? "Please log in." : "Please log in again." }, 401);
  const kv = env.TUTOR_KV;

  if (action === "list" && request.method === "GET") {
    return json(request, env, { assignments: await listAssignments(kv, who), reading: Boolean(visionTarget(env)) });
  }
  if (action === "pdf" && request.method === "GET") {
    const id = url.searchParams.get("id") ?? "";
    const a = (await listAssignments(kv, who)).find((x) => x.id === id);
    const pdf = a && (await getAssignmentPdf(kv, who, id));
    if (!a || !pdf) return json(request, env, { error: "Not found." }, 404);
    return new Response(pdf, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${a.fileName.replace(/[^\w .()[\]-]/g, "_")}"`,
        "Cache-Control": "no-store",
        ...corsHeaders(request, env),
      },
    });
  }
  if (request.method !== "POST") return json(request, env, { error: "Not found." }, 404);
  const blocked = parseBlockedTerms(env.BLOCKED_TERMS);
  const clean = (t: string) => stripPii(t, blocked).text;

  if (action === "save") {
    // A form upload, so the PDF arrives as a file and needs no decoding.
    if (Number(request.headers.get("Content-Length") ?? 0) > MAX_PDF_BYTES + 200_000) {
      return json(request, env, { error: "That PDF is too large to keep (over 20 MB)." }, 413);
    }
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return json(request, env, { error: "Bad request." }, 400);
    }
    const file = form.get("pdf");
    let raw: unknown = null;
    try {
      raw = JSON.parse(String(form.get("assignment") ?? ""));
    } catch {
      /* handled below */
    }
    const a = cleanAssignment(raw);
    const pdf = file && typeof file !== "string" ? await file.arrayBuffer() : null;
    if (!a || !pdf || !isPdf(pdf)) return json(request, env, { error: "That doesn't look like a marked assignment PDF." }, 400);
    if (pdf.byteLength > MAX_PDF_BYTES) return json(request, env, { error: "That PDF is too large to keep (over 20 MB)." }, 413);
    const saved = {
      ...a,
      ...(a.overall ? { overall: clean(a.overall) } : {}),
      uploaded: new Date().toISOString(),
      pdfBytes: pdf.byteLength,
      addedBy: role === "parent" ? ("parent" as const) : ("student" as const),
    };
    const assignments = await saveAssignment(kv, who, saved, pdf);
    return json(request, env, { assignment: saved, assignments });
  }

  const body = await readJson(request);
  if (!body) return json(request, env, { error: "Bad request." }, 400);

  if (action === "delete") {
    return json(request, env, { assignments: await deleteAssignment(kv, who, String(body.id ?? "")) });
  }

  if (action === "read") {
    const target = visionTarget(env);
    if (!target) return json(request, env, { error: "Reading marked work needs photo checking switched on (the LLM_VISION_API_KEY secret)." }, 501);
    const syllabus = findSyllabus(String(body.code ?? ""));
    const pages = Array.isArray(body.pages) ? body.pages : [];
    const ok = pages.length > 0 && pages.length <= MAX_PAGES &&
      pages.every((p) => typeof p === "string" && p.startsWith("data:image/jpeg;base64,") && p.length <= MAX_PAGE_CHARS);
    if (!syllabus || !ok) return json(request, env, { error: "Bad request." }, 400);

    const countKey = `whread:${who}:${ukDay()}`;
    const used = Number((await kv.get(countKey)) ?? 0) || 0;
    if (used >= num(env.DAILY_ASSIGNMENT_READS, 40)) {
      return json(request, env, { error: "That's the most marked assignments that can be read today. Please carry on tomorrow." }, 429);
    }
    await kv.put(countKey, String(used + 1), { expirationTtl: 60 * 60 * 48 });

    const paperTotal = Number(body.paperTotal) > 0 ? Number(body.paperTotal) : null;
    const module = typeof body.module === "string" ? body.module.slice(0, 80) : null;
    const typed = clean(String(body.text ?? "")).slice(0, 15000);
    const messages: LlmMessage[] = [
      { role: "system", content: buildReadPrompt(syllabus, paperTotal, module) },
      {
        role: "user",
        content: [
          { type: "text", text: `Typed text of the question paper:\n${typed || "(none)"}\n\nThe marked pages follow, in order.` },
          ...(pages as string[]).map((url) => ({ type: "image_url" as const, image_url: { url } })),
        ],
      },
    ];
    const started = Date.now();
    let upstream: Response;
    try {
      upstream = await callLlm(target, messages, num(env.MAX_TOKENS_ASSIGNMENT, 5000));
    } catch {
      return json(request, env, { error: "The reading service couldn't be reached. Please try again in a moment." }, 502);
    }
    if (!upstream.ok || !upstream.body) {
      console.log(`LLM assignment error model=${target.model} ${await describeError(upstream)}`);
      return json(request, env, { error: "Couldn't read the marking right now. Please try again in a moment." }, 502);
    }
    const result = await readOpenAiStream(upstream.body, () => {});
    const draft = parseReadResult(syllabus.code, result.text);
    // Diagnostics only: never the content.
    console.log(
      `assignment read model=${target.model} pages=${pages.length} prompt=${result.promptTokens ?? "?"} ` +
        `completion=${result.completionTokens ?? "?"} questions=${draft?.questions.length ?? 0} ms=${Date.now() - started}`,
    );
    if (!draft) return json(request, env, { error: "Couldn't make out the marking on that one. Please try again." }, 502);
    return json(request, env, {
      draft: {
        ...draft,
        questions: draft.questions.map((q) => (q.comment ? { ...q, comment: clean(q.comment) } : q)),
        wentWell: draft.wentWell.map(clean),
        toImprove: draft.toImprove.map(clean),
      },
    });
  }
  return json(request, env, { error: "Not found." }, 404);
}

// ---------- "Prove it" checks ----------

async function handleStudentCheck(request: Request, env: Env): Promise<Response> {
  const user = await requireRole(request, env, "student");
  if (!user) return json(request, env, { error: "Please log in again." }, 401);
  const open = (await listChecks(env.TUTOR_KV, user.sub)).reverse().find((c) => c.status === "ready" || c.status === "started");
  return json(request, env, { check: open ? summaryOf(open) : null });
}

/** His checked work (photos kept for 30 days): list, one photo, or delete. Parent only. */
async function handleParentWork(request: Request, env: Env, url: URL, action: string): Promise<Response> {
  if (!(await requireRole(request, env, "parent"))) return json(request, env, { error: "Please log in." }, 401);
  const kv = env.TUTOR_KV;
  if (action === "list" && request.method === "GET") return json(request, env, { work: await listWork(kv, STUDENT_ID) });
  if (action === "image" && request.method === "GET") {
    const img = await getWorkImage(kv, STUDENT_ID, url.searchParams.get("id") ?? "", Number(url.searchParams.get("n") ?? 0));
    const m = img && /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(img);
    if (!m) return json(request, env, { error: "Not found." }, 404);
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, { headers: { "Content-Type": m[1], "Cache-Control": "no-store", ...corsHeaders(request, env) } });
  }
  if (action === "delete" && request.method === "POST") {
    const body = await readJson(request);
    const work = await deleteWork(kv, STUDENT_ID, String(body?.id ?? ""));
    return work ? json(request, env, { work }) : json(request, env, { error: "Not found." }, 404);
  }
  return json(request, env, { error: "Not found." }, 404);
}

const CHECK_IMAGE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;

async function handleParentCheck(request: Request, env: Env, action: string): Promise<Response> {
  if (!(await requireRole(request, env, "parent"))) return json(request, env, { error: "Please log in." }, 401);
  const kv = env.TUTOR_KV;
  if (action === "list" && request.method === "GET") return json(request, env, { checks: await listChecks(kv, STUDENT_ID) });
  if (request.method !== "POST") return json(request, env, { error: "Not found." }, 404);
  const body = await readJson(request);
  if (!body) return json(request, env, { error: "Bad request." }, 400);
  const blocked = parseBlockedTerms(env.BLOCKED_TERMS);
  const clean = (t: string) => stripPii(t, blocked).text;

  if (action === "read") {
    const target = visionTarget(env);
    if (!target) return json(request, env, { error: "Reading photos needs photo checking switched on (the LLM_VISION_API_KEY secret)." }, 501);
    // Either new photos, or work he already sent to the tutor (kept for 30 days), with its marking.
    const saved = typeof body.workId === "string" ? await getWork(kv, STUDENT_ID, body.workId) : null;
    if (typeof body.workId === "string" && !saved?.images.length) return json(request, env, { error: "That work's photos are no longer kept. Please add photos instead." }, 404);
    const syllabus = findSyllabus(saved ? saved.work.code : String(body.code ?? ""));
    const images = saved ? saved.images.slice(0, MAX_CHECK_IMAGES) : Array.isArray(body.images) ? body.images : [];
    const ok = images.length > 0 && images.length <= MAX_CHECK_IMAGES &&
      images.every((i) => typeof i === "string" && i.length <= 2_000_000 && CHECK_IMAGE.test(i));
    if (!syllabus || !ok) return json(request, env, { error: "Please add 1 to 4 photos of the question and his answer." }, 400);
    const countKey = `checkread:${ukDay()}`;
    const used = Number((await kv.get(countKey)) ?? 0) || 0;
    if (used >= num(env.DAILY_CHECK_READS, 20)) return json(request, env, { error: "That's the most checks that can be set up today. Please try tomorrow." }, 429);
    await kv.put(countKey, String(used + 1), { expirationTtl: 60 * 60 * 48 });
    const started = Date.now();
    let upstream: Response;
    try {
      upstream = await callLlm(target, [
        { role: "system", content: buildCheckReadPrompt(syllabus, saved?.work.marking) },
        { role: "user", content: [{ type: "text", text: "Here are the photos." }, ...(images as string[]).map((url) => ({ type: "image_url" as const, image_url: { url } }))] },
      ], num(env.MAX_TOKENS_CHECK_READ, 2500));
    } catch {
      return json(request, env, { error: "The reading service couldn't be reached. Please try again in a moment." }, 502);
    }
    if (!upstream.ok || !upstream.body) {
      console.log(`LLM check read error model=${target.model} ${await describeError(upstream)}`);
      return json(request, env, { error: "Couldn't read the photos right now. Please try again in a moment." }, 502);
    }
    const result = await readOpenAiStream(upstream.body, () => {});
    const brief = parseCheckBrief(syllabus.code, result.text);
    console.log(`check read model=${target.model} images=${images.length} prompt=${result.promptTokens ?? "?"} ok=${Boolean(brief)} ms=${Date.now() - started}`);
    if (!brief) return json(request, env, { error: "Couldn't make out the question and answer. Try a clearer, closer photo." }, 502);
    return json(request, env, {
      brief: { ...brief, question: clean(brief.question), answer: clean(brief.answer), probes: brief.probes.map(clean), keyPoints: brief.keyPoints.map(clean) },
    });
  }
  if (action === "create") {
    const brief = cleanBrief(body.brief);
    if (!brief) return json(request, env, { error: "Please check the subject, topic, question and at least two probing questions." }, 400);
    return json(request, env, { checks: await createCheck(kv, STUDENT_ID, brief) });
  }
  const id = String(body.id ?? "");
  if (action === "cancel") {
    const checks = await updateCheck(kv, STUDENT_ID, id, (c) => (c.status === "done" ? null : { ...c, status: "cancelled" }));
    return checks ? json(request, env, { checks }) : json(request, env, { error: "Not found." }, 404);
  }
  if (action === "confirm") {
    const note = clean(String(body.note ?? "")).slice(0, 2000);
    const checks = await updateCheck(kv, STUDENT_ID, id, (c) =>
      c.status === "done" ? { ...c, confirmedAt: new Date().toISOString(), ...(note ? { note } : {}) } : null);
    return checks ? json(request, env, { checks }) : json(request, env, { error: "That check isn't finished yet." }, 400);
  }
  return json(request, env, { error: "Not found." }, 404);
}

async function handleParentSessions(request: Request, env: Env): Promise<Response> {
  if (!(await requireRole(request, env, "parent"))) return json(request, env, { error: "Please log in." }, 401);
  const [sessions, usage, focus, career, progress, assignments, checks] = await Promise.all([
    listLogs(env.TUTOR_KV),
    getUsage(env.TUTOR_KV, STUDENT_ID),
    getFocusDays(env.TUTOR_KV, STUDENT_ID, 14),
    getCareer(env.TUTOR_KV, STUDENT_ID),
    getProgress(env.TUTOR_KV, STUDENT_ID),
    listAssignments(env.TUTOR_KV, STUDENT_ID),
    listChecks(env.TUTOR_KV, STUDENT_ID),
  ]);
  return json(request, env, {
    sessions,
    focus,
    career,
    progress,
    assignments,
    checks,
    usageToday: usage,
    limits: { requests: num(env.DAILY_REQUEST_LIMIT, 150), tokens: num(env.DAILY_TOKEN_LIMIT, 400000) },
    retentionDays: num(env.LOG_RETENTION_DAYS, 90),
  });
}

async function handleParentSession(request: Request, env: Env, url: URL): Promise<Response> {
  if (!(await requireRole(request, env, "parent"))) return json(request, env, { error: "Please log in." }, 401);
  const key = url.searchParams.get("key") ?? "";
  if (!/^log:[A-Za-z0-9-]+:[A-Za-z0-9-]{8,64}$/.test(key)) return json(request, env, { error: "Bad key." }, 400);
  const log = await env.TUTOR_KV.get(key, "json");
  return log ? json(request, env, log) : json(request, env, { error: "Not found." }, 404);
}

// ---------- router ----------

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    // Browsers always send Origin on cross-site requests; refuse other sites outright.
    if (origin && !allowedOrigins(env).includes(origin)) {
      return new Response("Forbidden", { status: 403 });
    }

    try {
      const wh = /^\/api\/(parent\/)?assignments(?:\/(read|save|pdf|delete))?$/.exec(url.pathname);
      if (wh) return await handleAssignments(request, env, url, wh[1] ? "parent" : "student", wh[2] ?? "list");
      const pw = /^\/api\/parent\/work(?:\/(image|delete))?$/.exec(url.pathname);
      if (pw) return await handleParentWork(request, env, url, pw[1] ?? "list");
      const pc = /^\/api\/parent\/(?:checks|check\/(read|create|cancel|confirm))$/.exec(url.pathname);
      if (pc) return await handleParentCheck(request, env, pc[1] ?? "list");
      if (request.method === "GET" && url.pathname === "/api/check") return await handleStudentCheck(request, env);
      switch (`${request.method} ${url.pathname}`) {
        case "GET /api/health":
          return json(request, env, { ok: true });
        case "POST /api/login":
          return await handleLogin(request, env, "student");
        case "POST /api/chat":
          return await handleChat(request, env, ctx);
        case "POST /api/quiz-questions":
          return await handleQuizQuestions(request, env);
        case "GET /api/career":
        case "POST /api/career":
          return await handleCareer(request, env);
        case "GET /api/progress":
        case "POST /api/progress":
          return await handleProgress(request, env);
        case "POST /api/exam/start":
          return await handleExamStart(request, env);
        case "POST /api/exam/mark":
          return await handleExamMark(request, env);
        case "POST /api/feedback":
          return await handleFeedback(request, env);
        case "GET /api/parent/feedback":
          return await handleParentFeedback(request, env);
        case "POST /api/parent/feedback/done":
          return await handleParentFeedbackDone(request, env);
        case "POST /api/focus":
          return await handleFocus(request, env);
        case "GET /api/transcribe":
          return await handleTranscribeStatus(request, env);
        case "POST /api/transcribe":
          return await handleTranscribe(request, env, url);
        case "GET /api/voice":
          return await handleVoiceStatus(request, env);
        case "POST /api/speak":
          return await handleSpeak(request, env);
        case "GET /api/usage":
          return await handleUsage(request, env);
        case "POST /api/parent/login":
          return await handleLogin(request, env, "parent");
        case "GET /api/parent/sessions":
          return await handleParentSessions(request, env);
        case "GET /api/parent/session":
          return await handleParentSession(request, env, url);
        default:
          return json(request, env, { error: "Not found." }, 404);
      }
    } catch (err) {
      console.log(`Unhandled error: ${err instanceof Error ? err.name : "unknown"}`);
      return json(request, env, { error: "Something went wrong. Please try again." }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
