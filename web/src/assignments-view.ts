/**
 * Wolsey Hall marked work: upload marked PDFs (several at once), check what the AI read, save.
 * Used on the student's Progress page and in the parent view (which acts for the student).
 *
 * On the device: the PDF's typed text is read (subject, assignment number, paper total) and
 * pages 2 onwards become images. The cover page has his name on it, so it never leaves the device
 * as an image. The Worker sends the pages to the image-reading model, which reads the marks and
 * the tutor's handwritten comments. Whoever uploads checks the total, can paste in the overall
 * comments, and saves; a copy of the PDF is kept as evidence.
 */
import { ApiError, errorFrom } from "./api";
import { canvasToJpeg } from "./attachments";
import { WORKER_URL } from "./config";
import { el } from "./ui";
import {
  detectPaper,
  newAssignmentId,
  questionTotal,
  type Assignment,
  type PaperInfo,
  type QuestionMark,
} from "../../shared/assignments";
import { SYLLABUSES, findSyllabus } from "../../syllabus/index";

export interface AssignmentsApi {
  /** "/api" for the student, "/api/parent" for the parent. */
  base: "/api" | "/api/parent";
  token: () => string | null;
  onAuthLost: () => void;
  /** Called whenever the saved list changes (and once loaded). */
  onChange?: (list: Assignment[]) => void;
}

const MAX_PAGES = 16;
const CACHE_KEY = "igcse-tutor:assignments:v1";

/** The last list seen on this device, so progress can use it straight away. */
export function cachedAssignments(): Assignment[] {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) ?? "[]") as Assignment[];
  } catch {
    return [];
  }
}
function cache(list: Assignment[]) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(list));
  } catch {
    /* full or private mode: fine */
  }
}

async function call<T>(api: AssignmentsApi, path: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData;
  const res = await fetch(WORKER_URL + api.base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${api.token() ?? ""}`,
      ...(body === undefined || isForm ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: isForm ? body : JSON.stringify(body) }),
  });
  if (!res.ok) throw await errorFrom(res);
  return res.json() as Promise<T>;
}

// ---------------- reading the PDF on the device ----------------

interface Prepared {
  info: PaperInfo;
  text: string;
  pages: string[];
  numPages: number;
}

async function preparePdf(file: File, progress: (msg: string) => void): Promise<Prepared> {
  const pdfjs = await import("pdfjs-dist");
  const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const pageText = async (i: number) =>
    (await (await doc.getPage(i)).getTextContent()).items.map((it) => ("str" in it ? it.str : "")).join(" ");
  const cover = await pageText(1);
  const info = detectPaper(cover, file.name);
  // The cover (with his name) stays on the device, unless the file has no cover page.
  const first = /STUDENT NAME|ASSIGNMENT BRIEF/i.test(cover) && doc.numPages > 1 ? 2 : 1;
  const last = Math.min(doc.numPages, first + MAX_PAGES - 1);
  const pages: string[] = [];
  let text = "";
  for (let i = first; i <= last; i++) {
    progress(`Preparing page ${i} of ${doc.numPages}…`);
    const page = await doc.getPage(i);
    text += (await pageText(i)) + "\n\n";
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport }).promise;
    pages.push(canvasToJpeg(canvas, canvas.width, canvas.height));
  }
  return { info, text, pages, numPages: doc.numPages };
}

// ---------------- the panel ----------------

const pct = (got: number, max: number) => `${Math.round((got / max) * 100)}%`;
const dateLabel = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
/** "annotated-%5BA04%5D%20IG%20Computer%20Science.pdf" → "[A04] IG Computer Science.pdf". */
function displayName(name: string): string {
  let n = name.replace(/^annotated-/i, "");
  try {
    n = decodeURIComponent(n);
  } catch {
    /* keep as is */
  }
  return n;
}
const subjectName = (code: string) => findSyllabus(code)?.subject ?? code;

export function assignmentsPanel(api: AssignmentsApi): HTMLElement {
  let saved: Assignment[] = cachedAssignments();
  let reading = true;
  const queue = el("div", { class: "wh-queue" });
  const listBox = el("div", { class: "wh-list" });
  const notice = el("p", { class: "meta" });

  const input = el("input", { type: "file", accept: "application/pdf,.pdf", multiple: "", hidden: "" }) as HTMLInputElement;
  const addBtn = el("button", { class: "send-btn wh-add" }, "📄 Add marked PDFs");
  addBtn.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    const files = [...(input.files ?? [])];
    input.value = "";
    void runQueue(files);
  });

  const setSaved = (list: Assignment[]) => {
    saved = list;
    cache(list);
    renderList();
    api.onChange?.(list);
  };

  const fail = (ex: unknown) => {
    if (ex instanceof ApiError && ex.status === 401) api.onAuthLost();
    return ex instanceof Error ? ex.message : "Something went wrong.";
  };

  function renderList() {
    listBox.replaceChildren();
    if (!saved.length) {
      listBox.append(el("p", { class: "meta" }, "No marked work added yet."));
      return;
    }
    for (const s of SYLLABUSES) {
      const mine = saved.filter((a) => a.code === s.code).sort((a, b) => (b.number ?? 0) - (a.number ?? 0) || b.returned.localeCompare(a.returned));
      if (!mine.length) continue;
      const avg = mine.reduce((n, a) => n + a.got / a.max, 0) / mine.length;
      listBox.append(el("h3", { class: "wh-subject" }, `${s.subject} · ${mine.length} marked · average ${Math.round(avg * 100)}%`));
      for (const a of mine) listBox.append(savedCard(a));
    }
  }

  function savedCard(a: Assignment): HTMLElement {
    const open = el("button", { class: "icon-btn" }, "Open PDF");
    open.addEventListener("click", () => void openPdf(a));
    const del = el("button", { class: "icon-btn" }, "Delete");
    del.addEventListener("click", async () => {
      if (!confirm(`Delete ${a.title} and its stored copy?`)) return;
      try {
        setSaved((await call<{ assignments: Assignment[] }>(api, "/assignments/delete", { id: a.id })).assignments);
      } catch (ex) {
        alert(fail(ex));
      }
    });
    const commented = a.questions.filter((q) => q.comment || (q.got !== null && q.got < q.max));
    return el("details", { class: "card wh-card" },
      el("summary", {},
        el("strong", {}, a.title),
        el("span", { class: "wh-mark" }, `${a.got}/${a.max} · ${pct(a.got, a.max)}`),
        el("div", { class: "meta" }, `Returned ${dateLabel(a.returned)}${a.addedBy === "parent" ? " · added by a parent" : ""}`),
      ),
      a.wentWell.length ? el("div", { class: "subject-row" }, el("span", { class: "meta" }, "Went well"), el("span", {}, a.wentWell.join(" · "))) : null,
      a.toImprove.length ? el("div", { class: "subject-row" }, el("span", { class: "meta" }, "To improve"), el("span", {}, a.toImprove.join(" · "))) : null,
      a.overall ? el("blockquote", { class: "wh-overall" }, a.overall) : null,
      commented.length
        ? el("ul", { class: "wh-questions" },
            ...commented.map((q) =>
              el("li", {}, `Q${q.q}${q.about ? ` ${q.about}` : ""}: ${q.got ?? "?"}/${q.max}`, q.comment ? el("em", {}, ` "${q.comment}"`) : null)))
        : null,
      el("div", { class: "wh-actions" }, open, del),
    );
  }

  async function openPdf(a: Assignment) {
    // Open the tab straight away (inside the tap), or phones block it as a pop-up.
    const win = window.open("", "_blank");
    try {
      const res = await fetch(`${WORKER_URL}${api.base}/assignments/pdf?id=${encodeURIComponent(a.id)}`, {
        headers: { Authorization: `Bearer ${api.token() ?? ""}` },
      });
      if (!res.ok) throw await errorFrom(res);
      const url = URL.createObjectURL(await res.blob());
      if (win) win.location.href = url;
      else {
        const link = el("a", { href: url, download: a.fileName }) as HTMLAnchorElement;
        link.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (ex) {
      win?.close();
      alert(fail(ex));
    }
  }

  async function runQueue(files: File[]) {
    const pdfs = files.filter((f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf"));
    if (!pdfs.length) return;
    // One at a time: each read takes up to a minute, and the review cards appear as they're ready.
    const cards = pdfs.map((f) => {
      const status = el("p", { class: "meta" }, "Waiting…");
      const card = el("div", { class: "card wh-review" }, el("strong", {}, displayName(f.name)), status);
      queue.append(card);
      return { f, card, status };
    });
    for (const c of cards) await readOne(c.f, c.card, c.status);
  }

  async function readOne(file: File, card: HTMLElement, status: HTMLElement) {
    const say = (m: string) => (status.textContent = m);
    let prepared: Prepared;
    try {
      prepared = await preparePdf(file, say);
    } catch {
      say("Couldn't open that PDF. Is it the marked assignment downloaded from Wolsey Hall?");
      return addSkip(card);
    }
    let code = prepared.info.code;
    if (!code) {
      // Ask which subject, then carry on.
      code = await new Promise<string>((resolve) => {
        const pick = el("select", {}, ...SYLLABUSES.map((s) => el("option", { value: s.code }, s.subject))) as HTMLSelectElement;
        const go = el("button", { class: "send-btn" }, "Read it");
        go.addEventListener("click", () => {
          pickRow.remove();
          resolve(pick.value);
        });
        const pickRow = el("div", { class: "wh-row" }, el("span", { class: "meta" }, "Which subject is this?"), pick, go);
        card.append(pickRow);
      });
    }
    if (prepared.info.number) {
      const dup = saved.find((a) => a.code === code && a.number === prepared.info.number);
      if (dup) say(`${subjectName(code)} Assignment ${prepared.info.number} is already saved; saving this will replace it.`);
    }
    say(`Reading the marking on ${prepared.pages.length} pages (about a minute)…`);
    let draft: { title: string; questions: QuestionMark[]; wentWell: string[]; toImprove: string[] };
    try {
      draft = (await call<{ draft: typeof draft }>(api, "/assignments/read", {
        code,
        pages: prepared.pages,
        text: prepared.text,
        paperTotal: prepared.info.paperTotal,
        module: prepared.info.module,
      })).draft;
    } catch (ex) {
      say(fail(ex));
      const retry = el("button", { class: "icon-btn" }, "Try again");
      retry.addEventListener("click", () => {
        card.replaceChildren(el("strong", {}, displayName(file.name)), status);
        void readOne(file, card, status);
      });
      card.append(el("div", { class: "wh-actions" }, retry));
      return addSkip(card);
    }
    reviewCard(card, file, code, prepared, draft);
  }

  function addSkip(card: HTMLElement) {
    const skip = el("button", { class: "icon-btn" }, "Remove");
    skip.addEventListener("click", () => card.remove());
    (card.querySelector(".wh-actions") ?? card.appendChild(el("div", { class: "wh-actions" }))).append(skip);
  }

  function reviewCard(
    card: HTMLElement,
    file: File,
    code: string,
    prepared: Prepared,
    draft: { title: string; questions: QuestionMark[]; wentWell: string[]; toImprove: string[] },
  ) {
    const s = findSyllabus(code)!;
    const topics = s.sections.flatMap((sec) => sec.topics);
    const questions = draft.questions.map((q) => ({ ...q }));
    const sum = questionTotal(questions);
    const paperMax = prepared.info.paperTotal ?? sum?.max ?? 0;

    const title = el("input", { type: "text", value: draft.title }) as HTMLInputElement;
    const returned = el("input", { type: "date", value: new Date().toISOString().slice(0, 10), max: new Date().toISOString().slice(0, 10) }) as HTMLInputElement;
    // Only fill in the total when every question's mark was read; otherwise someone must type it.
    const complete = Boolean(sum) && !questions.some((q) => q.got === null) && (!prepared.info.paperTotal || sum!.max === prepared.info.paperTotal);
    const got = el("input", { type: "number", min: "0", value: complete ? String(sum!.got) : "", inputmode: "numeric", class: "wh-num", placeholder: "?" }) as HTMLInputElement;
    const max = el("input", { type: "number", min: "1", value: String(paperMax || ""), inputmode: "numeric", class: "wh-num" }) as HTMLInputElement;
    const unread = questions.filter((q) => q.got === null).length;
    const sumNote = el("p", { class: "meta" },
      sum
        ? `Added up from the marks in the margin: ${sum.got} out of ${sum.max}${unread ? ` (${unread} question${unread === 1 ? "" : "s"} had no mark the AI could read)` : ""}.` +
          (complete ? " If Wolsey Hall gave a different overall mark, change it here." : " Please type in the overall mark from Wolsey Hall.")
        : "No marks could be read, so please type in the overall mark.");
    if (sum && paperMax && sum.max !== paperMax) {
      sumNote.append(` The questions found add up to ${sum.max} marks but the paper is out of ${paperMax}, so a question may have been missed.`);
    }
    const overall = el("textarea", { rows: "3", placeholder: "Paste the overall comments from Wolsey Hall here (optional)", class: "wh-text" }) as HTMLTextAreaElement;

    const rows = questions.map((q) => {
      const sel = el("select", { class: "wh-topic" },
        el("option", { value: "" }, "No syllabus topic"),
        ...topics.map((t) => el("option", { value: t.id }, t.title))) as HTMLSelectElement;
      sel.value = q.topicId ?? "";
      sel.addEventListener("change", () => (q.topicId = sel.value || null));
      const mark = el("input", { type: "number", min: "0", max: String(q.max), value: q.got === null ? "" : String(q.got), class: "wh-num", "aria-label": `Marks for question ${q.q}` }) as HTMLInputElement;
      mark.addEventListener("input", () => {
        const v = Number(mark.value);
        q.got = mark.value === "" || !(v >= 0) ? null : Math.min(v, q.max);
        const t = questionTotal(questions);
        if (t && !questions.some((x) => x.got === null) && (!prepared.info.paperTotal || t.max === prepared.info.paperTotal)) got.value = String(t.got);
      });
      return el("li", { class: "wh-q" },
        el("div", {}, el("strong", {}, `Q${q.q}`), ` ${q.about}`, " · ", mark, ` / ${q.max}`),
        sel,
        q.comment ? el("em", { class: "meta" }, `Tutor wrote: "${q.comment}"`) : null,
      );
    });

    const saveBtn = el("button", { class: "send-btn" }, "Save");
    const skipBtn = el("button", { class: "icon-btn" }, "Don't save");
    const err = el("p", { class: "wh-error" });
    skipBtn.addEventListener("click", () => card.remove());
    saveBtn.addEventListener("click", async () => {
      const g = Number(got.value);
      const m = Number(max.value);
      if (!(m > 0) || !(g >= 0) || g > m || got.value === "") {
        err.textContent = "Please enter the overall mark, e.g. 38 out of 40.";
        return;
      }
      const a: Assignment = {
        id: newAssignmentId(),
        code,
        title: title.value.trim() || draft.title,
        number: prepared.info.number,
        returned: new Date(`${returned.value || new Date().toISOString().slice(0, 10)}T12:00:00Z`).toISOString(),
        uploaded: new Date().toISOString(),
        got: g,
        max: m,
        questions,
        ...(overall.value.trim() ? { overall: overall.value.trim() } : {}),
        wentWell: draft.wentWell,
        toImprove: draft.toImprove,
        fileName: file.name,
        pdfBytes: file.size,
        addedBy: api.base === "/api/parent" ? "parent" : "student",
      };
      saveBtn.setAttribute("disabled", "");
      saveBtn.textContent = "Saving…";
      try {
        const form = new FormData();
        form.set("assignment", JSON.stringify(a));
        form.set("pdf", file, file.name);
        const res = await call<{ assignment: Assignment; assignments: Assignment[] }>(api, "/assignments/save", form);
        setSaved(res.assignments);
        card.replaceChildren(el("p", {}, `✓ Saved ${res.assignment.title}: ${res.assignment.got}/${res.assignment.max} (${pct(res.assignment.got, res.assignment.max)})`));
        card.classList.add("wh-done");
      } catch (ex) {
        err.textContent = fail(ex);
        saveBtn.removeAttribute("disabled");
        saveBtn.textContent = "Save";
      }
    });

    card.replaceChildren(
      el("div", { class: "subject-head" }, el("strong", {}, subjectName(code)), el("span", { class: "meta" }, displayName(file.name))),
      el("label", { class: "field" }, el("span", {}, "Title"), title),
      el("div", { class: "wh-row" },
        el("label", { class: "field" }, el("span", {}, "Date it came back"), returned),
        el("div", { class: "field" }, el("span", {}, "Overall mark"), el("div", {}, got, " out of ", max))),
      sumNote,
      ...(draft.toImprove.length ? [el("div", { class: "subject-row" }, el("span", { class: "meta" }, "To improve"), el("span", {}, draft.toImprove.join(" · ")))] : []),
      el("details", {}, el("summary", {}, `Check the ${questions.length} questions (marks, topics and comments)`), el("ul", { class: "wh-questions" }, ...rows)),
      el("label", { class: "field" }, el("span", {}, "Overall comments"), overall),
      err,
      el("div", { class: "wh-actions" }, saveBtn, skipBtn),
    );
  }

  const panel = el("div", { class: "wh-panel" },
    el("p", { class: "meta" },
      api.base === "/api/parent"
        ? "Add his marked PDFs from Wolsey Hall (several at once is fine). The AI reads the marks and his tutor's handwritten comments; you check the overall mark and can paste in the overall comments. " +
          "The marks count towards his progress, the tutor uses the comments when he studies those topics, and a copy of each PDF is kept."
        : "Add the marked PDFs from Wolsey Hall. The AI reads the marks and your tutor's comments; you check the overall mark and can paste in the overall comments. " +
          "The marks count towards your progress, the tutor uses the comments when you study those topics, and a copy of each PDF is kept."),
    el("div", { class: "wh-actions" }, addBtn),
    input,
    notice,
    queue,
    listBox,
  );
  renderList();
  call<{ assignments: Assignment[]; reading: boolean }>(api, "/assignments")
    .then((r) => {
      reading = r.reading;
      if (!reading) {
        notice.textContent = "Reading marked work needs photo checking switched on (see the README). Until then, PDFs can't be read.";
        addBtn.setAttribute("disabled", "");
      }
      setSaved(r.assignments);
    })
    .catch((ex) => {
      notice.textContent = fail(ex);
    });
  return panel;
}
