/**
 * Study progress across the whole app: sessions and marks per topic (from the tutor, quizzes,
 * the arcade and spoken explanations). Kept on the device and on the Worker, and merged so
 * nothing is lost. Shared by the web app, the parent view and the Worker.
 *
 * It holds progress only: dates, counts and marks. Never anything he typed or said.
 *
 * summarize() turns it (with the Dispatches career) into a per-subject picture: syllabus
 * coverage, strengths, areas to develop, "do this next" suggestions, and whether this week's
 * spoken explanation is done.
 */
import { SYLLABUSES, type Syllabus } from "../syllabus/index";
import type { Career } from "./career";
import { topicMarks, type Assignment } from "./assignments";

export interface ScoreRecord {
  at: string;
  /** learn | practise | mark | quiz | explain | arcade | … */
  mode: string;
  got: number;
  max: number;
  /** He answered out loud (voice) in that session. */
  spoken?: boolean;
}

export interface TopicProgress {
  code: string;
  topicId: string;
  topicTitle: string;
  subject: string;
  sessions: number;
  lastStudied: string;
  scores: ScoreRecord[];
}

export interface ProgressData {
  v: 1;
  /** Keyed by `${code}:${topicId}`. */
  topics: Record<string, TopicProgress>;
}

export const MAX_SCORES_PER_TOPIC = 40;
/** Spoken explanations wanted per subject per week. */
export const SPOKEN_PER_WEEK = 1;

const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : NaN);

export function emptyProgress(): ProgressData {
  return { v: 1, topics: {} };
}

function cleanScore(raw: unknown): ScoreRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const got = num(r.got);
  const max = num(r.max);
  if (typeof r.at !== "string" || !ISO.test(r.at) || typeof r.mode !== "string" || !(max > 0) || !(got >= 0) || got > max) return null;
  return { at: r.at, mode: r.mode.slice(0, 20), got, max, ...(r.spoken === true ? { spoken: true } : {}) };
}

/** Validate a progress record from the device or storage; unknown topics are dropped. */
export function cleanProgress(raw: unknown): ProgressData | null {
  if (!raw || typeof raw !== "object") return null;
  const topics = (raw as { topics?: unknown }).topics;
  if (!topics || typeof topics !== "object") return null;
  const out = emptyProgress();
  for (const [key, value] of Object.entries(topics as Record<string, unknown>)) {
    const [code, topicId] = key.split(":");
    const s = SYLLABUSES.find((x) => x.code === code);
    const topic = s?.sections.flatMap((sec) => sec.topics).find((t) => t.id === topicId);
    if (!s || !topic || !value || typeof value !== "object") continue;
    const v = value as Record<string, unknown>;
    const lastStudied = typeof v.lastStudied === "string" && ISO.test(v.lastStudied) ? v.lastStudied : new Date(0).toISOString();
    const scores = (Array.isArray(v.scores) ? v.scores : []).map(cleanScore).filter((x): x is ScoreRecord => Boolean(x));
    out.topics[key] = {
      code,
      topicId,
      topicTitle: topic.title,
      subject: s.subject,
      sessions: Math.max(0, Math.floor(num(v.sessions)) || 0),
      lastStudied,
      scores: scores.sort((a, b) => a.at.localeCompare(b.at)).slice(-MAX_SCORES_PER_TOPIC),
    };
  }
  return out;
}

/** Combine two copies (device and Worker): every mark from either, the higher session count, the later date. */
export function mergeProgress(a: ProgressData | null, b: ProgressData | null): ProgressData {
  const out = emptyProgress();
  for (const side of [a, b]) {
    for (const [key, t] of Object.entries(side?.topics ?? {})) {
      const prev = out.topics[key];
      if (!prev) {
        out.topics[key] = { ...t, scores: [...t.scores] };
        continue;
      }
      const seen = new Set(prev.scores.map((s) => `${s.at}|${s.mode}|${s.got}|${s.max}`));
      const scores = [...prev.scores, ...t.scores.filter((s) => !seen.has(`${s.at}|${s.mode}|${s.got}|${s.max}`))];
      out.topics[key] = {
        ...prev,
        sessions: Math.max(prev.sessions, t.sessions),
        lastStudied: prev.lastStudied > t.lastStudied ? prev.lastStudied : t.lastStudied,
        scores: scores.sort((x, y) => x.at.localeCompare(y.at)).slice(-MAX_SCORES_PER_TOPIC),
      };
    }
  }
  return out;
}

// ---------------- the per-subject picture ----------------

export interface TopicStat {
  code: string;
  topicId: string;
  title: string;
  /** Recent performance 0–1 (latest marks count most), or null if never marked. */
  performance: number | null;
  /** How many marks it's based on. */
  evidence: number;
  lastStudied: string | null;
}

export interface Suggestion {
  code: string;
  topicId: string;
  title: string;
  /** Which mode to open it in. */
  mode: "learn" | "practise" | "explain";
  reason: string;
}

export interface SubjectSummary {
  code: string;
  subject: string;
  topics: number;
  started: number;
  /** Share of the syllabus started, 0–1. */
  coverage: number;
  /** Average recent performance over marked topics, or null. */
  performance: number | null;
  strengths: TopicStat[];
  develop: TopicStat[];
  next: Suggestion[];
  /** Spoken explanations (Explain it, answered out loud, marked) since Monday. */
  spokenThisWeek: number;
  spokenTarget: number;
}

/** Monday 00:00 (local time) of the week containing `now`. */
export function weekStart(now = new Date()): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

/** Recent performance: the last 6 marks, later ones weighted more. */
export function performanceOf(scores: Array<{ got: number; max: number }>): number | null {
  const recent = scores.slice(-6);
  if (!recent.length) return null;
  let w = 0;
  let sum = 0;
  recent.forEach((s, i) => {
    const weight = i + 1;
    sum += (s.got / s.max) * weight;
    w += weight;
  });
  return sum / w;
}

const DAY = 86400000;
const STRONG = 0.75;
const WEAK = 0.6;

function visibleTopics(s: Syllabus, tier: string | null) {
  const t = s.tiers ? (tier && s.tiers.includes(tier) ? tier : s.defaultTier) : null;
  return s.sections.flatMap((sec) => sec.topics).filter((topic) => !(topic.tier === "extended" && t === "Core"));
}

/**
 * The per-subject picture. `tiers` gives the tier chosen per subject (Core/Extended), if any.
 * The career adds Dispatches runs and Editor's desk marks as evidence; Wolsey Hall marked
 * assignments add their marks (counted twice: they are real teacher assessments).
 */
export function summarize(
  progress: ProgressData,
  career: Career | null,
  now = new Date(),
  tiers: Record<string, string | null> = {},
  assignments: Assignment[] = [],
): SubjectSummary[] {
  const monday = weekStart(now).getTime();
  // Wolsey Hall marks per topic: { at, got, max } (and which assignment, for suggestions).
  const whMarks = new Map<string, Array<{ at: string; got: number; max: number; title: string }>>();
  for (const a of assignments) {
    for (const m of topicMarks(a)) {
      const key = `${a.code}:${m.topicId}`;
      whMarks.set(key, [...(whMarks.get(key) ?? []), { at: a.returned, got: m.got, max: m.max, title: a.title }]);
    }
  }
  return SYLLABUSES.map((s) => {
    const stats: TopicStat[] = visibleTopics(s, tiers[s.code] ?? null).map((topic) => {
      const key = `${s.code}:${topic.id}`;
      const p = progress.topics[key];
      const c = career?.topics[key];
      const marks: Array<{ at: string; got: number; max: number }> = [...(p?.scores ?? [])];
      // A Dispatches run counts as one mark at its last score; an Editor's desk best as another.
      if (c && c.runs > 0) marks.push({ at: c.last, got: c.lastScore, max: 1 });
      if (c?.exam !== undefined) marks.push({ at: c.last, got: c.exam, max: 1 });
      const wh = whMarks.get(key) ?? [];
      for (const m of wh) marks.push(m, m);
      marks.sort((x, y) => x.at.localeCompare(y.at));
      const dates = [p?.lastStudied, c && c.runs > 0 ? c.last : undefined, ...wh.map((m) => m.at)].filter(
        (d): d is string => Boolean(d) && d! > "1971",
      );
      return {
        code: s.code,
        topicId: topic.id,
        title: topic.title,
        performance: performanceOf(marks),
        evidence: marks.length,
        lastStudied: dates.length ? dates.sort().at(-1)! : null,
      };
    });

    const started = stats.filter((t) => t.lastStudied || t.evidence > 0);
    const marked = stats.filter((t) => t.performance !== null);
    const strengths = marked
      .filter((t) => t.performance! >= STRONG && (t.evidence >= 2 || (career?.topics[`${s.code}:${t.topicId}`]?.grade ?? 0) >= 3))
      .sort((a, b) => b.performance! - a.performance!);
    const develop = marked.filter((t) => t.performance! < WEAK).sort((a, b) => a.performance! - b.performance!);

    const spokenThisWeek = Object.values(progress.topics)
      .filter((t) => t.code === s.code)
      .flatMap((t) => t.scores)
      .filter((r) => (r.mode === "explain" || r.mode === "check") && r.spoken && new Date(r.at).getTime() >= monday).length;

    // "Do this next": at most three, most useful first.
    const next: Suggestion[] = [];
    const add = (sg: Suggestion) => {
      if (next.length < 3 && !next.some((n) => n.topicId === sg.topicId)) next.push(sg);
    };
    const daysSince = (d: string | null) => (d ? Math.floor((now.getTime() - new Date(d).getTime()) / DAY) : Infinity);
    const stale = started
      .filter((t) => daysSince(t.lastStudied) >= 21)
      .sort((a, b) => (a.lastStudied ?? "").localeCompare(b.lastStudied ?? ""))[0];
    const staleWeeks = stale ? `not revisited for ${Math.floor(daysSince(stale.lastStudied) / 7)} weeks` : "";
    // Wolsey Hall feedback not yet worked on: marks lost on a topic he hasn't studied in the app since.
    const whDue = stats
      .map((t) => {
        const latest = (whMarks.get(`${s.code}:${t.topicId}`) ?? []).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
        const studied = progress.topics[`${s.code}:${t.topicId}`]?.lastStudied ?? "";
        return latest && latest.got / latest.max < 0.8 && studied < latest.at ? { t, latest } : null;
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .sort((a, b) => a.latest.got / a.latest.max - b.latest.got / b.latest.max)[0];
    const whNote = whDue ? `Wolsey Hall ${whDue.latest.title}: ${whDue.latest.got}/${whDue.latest.max} here` : "";
    if (spokenThisWeek < SPOKEN_PER_WEEK) {
      // Best recall practice: explain a topic from a while ago; otherwise the latest one studied.
      const recent = [...started].sort((a, b) => (b.lastStudied ?? "").localeCompare(a.lastStudied ?? ""))[0];
      const pick = stale ?? recent;
      if (pick) {
        const why = whDue?.t.topicId === pick.topicId ? ` (${whNote})` : pick === stale ? ` (${staleWeeks})` : "";
        add({ code: s.code, topicId: pick.topicId, title: pick.title, mode: "explain", reason: `This week's spoken explanation${why}` });
      } else if (stats[0]) {
        // Nothing studied yet: he can't explain a topic he hasn't met, so learn one first.
        add({ code: s.code, topicId: stats[0].topicId, title: stats[0].title, mode: "learn", reason: "Start here, then explain it out loud this week" });
      }
    }
    if (whDue) {
      add({
        code: s.code,
        topicId: whDue.t.topicId,
        title: whDue.t.title,
        mode: "practise",
        reason: `${whNote}, so go over the feedback`,
      });
    }
    const weakDue = develop.find((t) => daysSince(t.lastStudied) >= 2);
    if (weakDue) add({ code: s.code, topicId: weakDue.topicId, title: weakDue.title, mode: "practise", reason: `${Math.round(weakDue.performance! * 100)}% last time: practise it again` });
    if (stale) add({ code: s.code, topicId: stale.topicId, title: stale.title, mode: "explain", reason: `${staleWeeks[0].toUpperCase()}${staleWeeks.slice(1)}: explain it to keep it fresh` });
    const fresh = stats.find((t) => !t.lastStudied && t.evidence === 0);
    if (fresh) add({ code: s.code, topicId: fresh.topicId, title: fresh.title, mode: "learn", reason: "Not started yet" });

    return {
      code: s.code,
      subject: s.subject,
      topics: stats.length,
      started: started.length,
      coverage: stats.length ? started.length / stats.length : 0,
      performance: marked.length ? marked.reduce((n, t) => n + t.performance!, 0) / marked.length : null,
      strengths: strengths.slice(0, 3),
      develop: develop.slice(0, 3),
      next,
      spokenThisWeek,
      spokenTarget: SPOKEN_PER_WEEK,
    };
  });
}
