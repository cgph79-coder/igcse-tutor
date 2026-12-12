/**
 * Parent view: "Prove it" checks. Photograph a question he has answered, let the AI read it and
 * suggest probing questions, edit them, then set it up; he starts it on his own device and answers
 * out loud with the tutor while the parent watches. Results (per question, with the session log)
 * appear here, and the parent can confirm them with a note.
 */
import { errorFrom } from "./api";
import { WORKER_URL } from "./config";
import { readAttachment } from "./attachments";
import { el } from "./ui";
import { MAX_PROBES, MIN_PROBES, OVERALL_LABEL, VERDICT_LABEL, cleanChecks, type CheckBrief, type CheckRecord } from "../../shared/checks";
import { SYLLABUSES, findSyllabus, findTopic } from "../../syllabus/index";

export interface ChecksApi {
  token: () => string | null;
  onAuthLost: () => void;
  /** Open the conversation behind a check. */
  openSession: (key: string) => void;
}

const MAX_IMAGES = 4;
const fmt = (iso?: string) => (iso ? new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "");

async function post<T>(api: ChecksApi, path: string, body: unknown): Promise<T> {
  const res = await fetch(WORKER_URL + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${api.token() ?? ""}` },
    body: JSON.stringify(body),
  });
  if (res.status === 401) api.onAuthLost();
  if (!res.ok) throw await errorFrom(res);
  return res.json() as Promise<T>;
}

export function checksPanel(api: ChecksApi, initial?: unknown): HTMLElement {
  const box = el("div", { class: "checks" });
  const form = el("div", { class: "card check-setup" });
  const list = el("div", { class: "check-list" });
  box.append(
    el("p", { class: "meta" },
      "Check he really understands an answer he's written. Photograph the question and his answer; the tutor suggests a few probing questions. " +
      "He then starts the check on his device and explains his answer out loud while you watch. No hints are given until the end."),
    form, list,
  );

  let checks: CheckRecord[] = cleanChecks(initial);
  const showList = () => {
    list.replaceChildren(...checks.slice().reverse().map((c) => checkCard(api, c, (next) => { checks = next; showList(); })));
    if (!checks.length) list.append(el("p", { class: "meta" }, "No checks yet."));
  };
  showList();
  if (initial === undefined) {
    // Older Worker deploys don't send checks with the sessions: ask directly.
    fetch(`${WORKER_URL}/api/parent/checks`, { headers: { Authorization: `Bearer ${api.token() ?? ""}` } })
      .then(async (r) => (r.ok ? ((await r.json()) as { checks: unknown }).checks : []))
      .then((raw) => { checks = cleanChecks(raw); showList(); })
      .catch(() => {});
  }

  const startForm = () => {
    const subject = el("select", {}, ...SYLLABUSES.map((s) => el("option", { value: s.code }, s.subject))) as HTMLSelectElement;
    const file = el("input", { type: "file", accept: "image/*,application/pdf,.pdf", multiple: "", "aria-label": "Photos of the question and answer" }) as HTMLInputElement;
    const status = el("p", { class: "meta", role: "status" });
    const readBtn = el("button", { type: "button", class: "send-btn" }, "Read photos") as HTMLButtonElement;
    const typeBtn = el("button", { type: "button", class: "icon-btn" }, "Type it instead");
    let images: string[] = [];
    file.addEventListener("change", async () => {
      images = [];
      status.textContent = "Preparing…";
      try {
        for (const f of Array.from(file.files ?? [])) {
          for (const a of await readAttachment(f)) if (a.kind === "image") images.push(a.dataUrl);
        }
        if (images.length > MAX_IMAGES) {
          images = images.slice(0, MAX_IMAGES);
          status.textContent = `Only the first ${MAX_IMAGES} pages or photos will be used.`;
        } else status.textContent = images.length ? `${images.length} photo(s) ready.` : "No photos found in that file.";
      } catch (ex) {
        status.textContent = ex instanceof Error ? ex.message : "Couldn't read that file.";
      }
    });
    readBtn.addEventListener("click", async () => {
      if (!images.length) return void (status.textContent = "Add a photo of the question and his answer first.");
      readBtn.disabled = true;
      status.textContent = "Reading the question and his answer… (this can take up to a minute)";
      try {
        const { brief } = await post<{ brief: CheckBrief }>(api, "/api/parent/check/read", { code: subject.value, images });
        editBrief(brief);
      } catch (ex) {
        status.textContent = ex instanceof Error ? ex.message : "Couldn't read the photos.";
        readBtn.disabled = false;
      }
    });
    typeBtn.addEventListener("click", () => {
      const s = findSyllabus(subject.value)!;
      editBrief({ code: s.code, topicId: s.sections[0].topics[0].id, question: "", answer: "", probes: [], keyPoints: [] });
    });
    const fromWork = async (w: WorkRecord, button: HTMLButtonElement) => {
      button.disabled = true;
      status.textContent = "Reading his work… (this can take up to a minute)";
      try {
        const { brief } = await post<{ brief: CheckBrief }>(api, "/api/parent/check/read", { workId: w.id });
        editBrief(brief);
      } catch (ex) {
        status.textContent = ex instanceof Error ? ex.message : "Couldn't read that work.";
        button.disabled = false;
      }
    };
    form.replaceChildren(
      el("strong", {}, "Set up a check"),
      recentWork(api, fromWork),
      el("strong", { class: "check-or" }, "Or use new photos"),
      el("label", { class: "field" }, "Subject", subject),
      el("label", { class: "field" }, `Photos of the question and his answer (up to ${MAX_IMAGES})`, file),
      el("div", { class: "row" }, readBtn, typeBtn),
      status,
    );
  };

  /** Let the parent correct what was read and adjust the probing questions before setting it up. */
  const editBrief = (brief: CheckBrief) => {
    const s = findSyllabus(brief.code)!;
    const topic = el("select", {},
      ...s.sections.map((sec) => el("optgroup", { label: sec.title },
        ...sec.topics.map((t) => el("option", { value: t.id, ...(t.id === brief.topicId ? { selected: "" } : {}) }, t.title))))) as HTMLSelectElement;
    const area = (value: string, rows: number, label: string) => {
      const t = el("textarea", { rows: String(rows), "aria-label": label }) as HTMLTextAreaElement;
      t.value = value;
      return t;
    };
    const question = area(brief.question, 3, "Question");
    const answer = area(brief.answer, 4, "His answer");
    const probes = area(brief.probes.join("\n"), 5, "Probing questions");
    const keyPoints = area(brief.keyPoints.join("\n"), 3, "What a secure answer includes");
    const status = el("p", { class: "meta", role: "status" });
    const create = el("button", { type: "button", class: "send-btn" }, "Set up the check") as HTMLButtonElement;
    const cancel = el("button", { type: "button", class: "icon-btn" }, "Start again");
    cancel.addEventListener("click", startForm);
    const lines = (t: HTMLTextAreaElement) => t.value.split("\n").map((l) => l.trim()).filter(Boolean);
    create.addEventListener("click", async () => {
      const p = lines(probes);
      if (!question.value.trim()) return void (status.textContent = "Please add the question.");
      if (p.length < MIN_PROBES || p.length > MAX_PROBES) return void (status.textContent = `Please give ${MIN_PROBES} to ${MAX_PROBES} probing questions, one per line.`);
      create.disabled = true;
      status.textContent = "Setting up…";
      try {
        const res = await post<{ checks: unknown }>(api, "/api/parent/check/create", {
          brief: { code: s.code, topicId: topic.value, question: question.value, answer: answer.value, probes: p, keyPoints: lines(keyPoints) },
        });
        checks = cleanChecks(res.checks);
        showList();
        startForm();
        form.append(el("p", { class: "ok" },
          "✅ Ready. On his device, open the tutor: a \"Prove it check\" card appears at the top (within a minute if it's already open). He taps Start and talks it through while you watch."));
      } catch (ex) {
        status.textContent = ex instanceof Error ? ex.message : "Couldn't set it up.";
        create.disabled = false;
      }
    });
    form.replaceChildren(
      el("strong", {}, `Check: ${s.subject}`),
      el("p", { class: "meta" }, "Check what was read and edit anything that's wrong. He won't see the probing questions in advance."),
      el("label", { class: "field" }, "Topic", topic),
      el("label", { class: "field" }, "Question", question),
      el("label", { class: "field" }, "His answer (as written)", answer),
      el("label", { class: "field" }, `Probing questions (${MIN_PROBES}–${MAX_PROBES}, one per line)`, probes),
      el("label", { class: "field" }, "What a secure understanding includes (for the tutor; optional, one per line)", keyPoints),
      el("div", { class: "row" }, create, cancel),
      status,
    );
  };

  startForm();
  return box;
}

export interface WorkRecord {
  id: string;
  at: string;
  code: string;
  topicId: string;
  mode: string;
  photos: number;
  note: string;
  marking: string;
  got?: number;
  max?: number;
}

/** An image the Worker only gives with the parent's login, as a local URL for an <img>. */
async function imageUrl(api: ChecksApi, id: string, n: number): Promise<string | null> {
  const res = await fetch(`${WORKER_URL}/api/parent/work/image?id=${encodeURIComponent(id)}&n=${n}`, {
    headers: { Authorization: `Bearer ${api.token() ?? ""}` },
  });
  return res.ok ? URL.createObjectURL(await res.blob()) : null;
}

/** Work he has sent to the tutor with photos in the last 30 days: pick one to check instead of photographing it again. */
function recentWork(api: ChecksApi, pick: (w: WorkRecord, button: HTMLButtonElement) => void): HTMLElement {
  const box = el("div", { class: "work-list" }, el("p", { class: "meta" }, "Loading his recent work…"));
  const show = (work: WorkRecord[], all = false) => {
    const newest = work.slice().reverse();
    box.replaceChildren(
      el("p", { class: "meta" }, newest.length
        ? "His work from the last 30 days that he sent to the tutor with photos (e.g. to check before submitting). Pick one, or use new photos below."
        : "Work he sends to the tutor with photos (e.g. to check before submitting) will appear here for 30 days, so you can pick it without photographing it again."),
    );
    for (const w of all ? newest : newest.slice(0, 6)) {
      const s = findSyllabus(w.code);
      const topic = s ? findTopic(s, w.topicId)?.topic.title ?? "" : "";
      const thumb = el("img", { class: "work-thumb", alt: "His work", loading: "lazy" }) as HTMLImageElement;
      const open = el("a", { class: "work-thumb-link", target: "_blank", rel: "noopener", title: "Open the photo" }, thumb);
      void imageUrl(api, w.id, 0).then((url) => {
        if (url) {
          thumb.src = url;
          open.setAttribute("href", url);
        } else open.replaceChildren(el("span", { class: "meta" }, "Photo gone"));
      });
      const use = el("button", { type: "button", class: "send-btn" }, "Prove it from this") as HTMLButtonElement;
      use.addEventListener("click", () => pick(w, use));
      const del = el("button", { type: "button", class: "icon-btn" }, "Delete") as HTMLButtonElement;
      del.addEventListener("click", async () => {
        if (!confirm("Delete this work and its photos now?")) return;
        del.disabled = true;
        try {
          show((await post<{ work: WorkRecord[] }>(api, "/api/parent/work/delete", { id: w.id })).work, all);
        } catch (ex) {
          del.disabled = false;
          alert(ex instanceof Error ? ex.message : "Couldn't delete.");
        }
      });
      const details = el("details", { class: "work-marking" }, el("summary", {}, "Tutor's marking"), el("p", {}, w.marking));
      box.append(el("div", { class: "work-row" },
        open,
        el("div", { class: "work-info" },
          el("strong", {}, `${s?.subject ?? w.code}: ${topic}`),
          el("span", { class: "meta" }, `${fmt(w.at)} · ${w.photos} photo${w.photos === 1 ? "" : "s"}${w.max ? ` · ${w.got}/${w.max}` : ""}`),
          details,
          el("div", { class: "row" }, use, del),
        ),
      ));
    }
    if (!all && newest.length > 6) {
      const more = el("button", { type: "button", class: "icon-btn" }, `Show all ${newest.length}`);
      more.addEventListener("click", () => show(work, true));
      box.append(more);
    }
  };
  fetch(`${WORKER_URL}/api/parent/work`, { headers: { Authorization: `Bearer ${api.token() ?? ""}` } })
    .then(async (r) => {
      if (r.status === 401) return api.onAuthLost();
      // An older Worker without this feature: just leave the list out.
      if (!r.ok) return void box.replaceChildren();
      show(((await r.json()) as { work: WorkRecord[] }).work ?? []);
    })
    .catch(() => box.replaceChildren());
  return box;
}

const STATUS_LABEL: Record<CheckRecord["status"], string> = {
  ready: "Waiting for him to start",
  started: "Under way",
  done: "Finished",
  cancelled: "Cancelled",
};

function checkCard(api: ChecksApi, c: CheckRecord, update: (checks: CheckRecord[]) => void): HTMLElement {
  const s = findSyllabus(c.brief.code);
  const topicTitle = s ? findTopic(s, c.brief.topicId)?.topic.title ?? "" : "";
  const r = c.result;
  const card = el("div", { class: `card check-card status-${c.status}` },
    el("div", { class: "subject-head" },
      el("strong", {}, `${s?.subject ?? c.brief.code}: ${topicTitle}`),
      r ? el("span", { class: `verdict-chip overall-${r.overall}` }, OVERALL_LABEL[r.overall]) : el("span", { class: "meta" }, STATUS_LABEL[c.status]),
    ),
    el("div", { class: "meta" }, `Set up ${fmt(c.createdAt)}${c.finishedAt ? ` · finished ${fmt(c.finishedAt)}` : ""}${r?.max ? ` · ${r.got}/${r.max}` : ""}`),
    el("p", { class: "check-question" }, c.brief.question),
  );
  const probes = el("ol", { class: "check-probes" });
  c.brief.probes.forEach((p, i) => {
    const v = r?.probes[i];
    probes.append(el("li", {}, p, v ? el("span", { class: `verdict-chip v-${v}` }, VERDICT_LABEL[v]) : null));
  });
  card.append(probes);

  const actions = el("div", { class: "row" });
  if (c.sessionId) {
    const open = el("button", { type: "button", class: "icon-btn" }, "Read the conversation");
    open.addEventListener("click", () => api.openSession(`log:student:${c.sessionId}`));
    actions.append(open);
  }
  if (c.status === "ready" || c.status === "started") {
    const cancel = el("button", { type: "button", class: "icon-btn" }, "Cancel check") as HTMLButtonElement;
    cancel.addEventListener("click", async () => {
      if (!confirm("Cancel this check?")) return;
      cancel.disabled = true;
      try {
        update(cleanChecks((await post<{ checks: unknown }>(api, "/api/parent/check/cancel", { id: c.id })).checks));
      } catch (ex) {
        cancel.disabled = false;
        alert(ex instanceof Error ? ex.message : "Couldn't cancel.");
      }
    });
    actions.append(cancel);
  }
  if (actions.childElementCount) card.append(actions);

  if (c.status === "done") {
    if (c.confirmedAt) {
      card.append(el("p", { class: "ok" }, `✔ You confirmed this ${fmt(c.confirmedAt)}${c.note ? `: ${c.note}` : ""}`));
    } else {
      const note = el("input", { type: "text", maxlength: "500", placeholder: "Your note (optional), e.g. explained it confidently", "aria-label": "Your note" }) as HTMLInputElement;
      const confirmBtn = el("button", { type: "button", class: "send-btn" }, "Confirm I watched it") as HTMLButtonElement;
      confirmBtn.addEventListener("click", async () => {
        confirmBtn.disabled = true;
        try {
          update(cleanChecks((await post<{ checks: unknown }>(api, "/api/parent/check/confirm", { id: c.id, note: note.value })).checks));
        } catch (ex) {
          confirmBtn.disabled = false;
          alert(ex instanceof Error ? ex.message : "Couldn't save.");
        }
      });
      card.append(el("div", { class: "row check-confirm" }, note, confirmBtn));
    }
  }
  return card;
}
