/**
 * Creator AI (academy-mcp) v0.2 - remote MCP server for Canvas LMS
 * Runs on Cloudflare Workers. Zero dependencies, single file.
 * Paste into the Cloudflare dashboard editor and deploy.
 *
 * Variables / secrets (Settings -> Variables and Secrets):
 *   CANVAS_BASE_URL  e.g. https://canvas.launchpad-studio.co.za
 *   CANVAS_TOKEN     Canvas access token (secret)
 *   MCP_KEY          secret that protects this endpoint (secret)
 *   READ_ONLY        optional, "true" blocks every write (grading, comments, creating content)
 *   CANVAS_ACCOUNT_ID optional, account used by create_course (default 1)
 *
 * Endpoint: POST https://<your-worker>/mcp?key=<MCP_KEY>
 *           (or send header Authorization: Bearer <MCP_KEY>)
 */

const SERVER_INFO = { name: "creator-ai", version: "0.2.0" };
const DEFAULT_PROTOCOL = "2025-03-26";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, OPTIONS",
  "access-control-allow-headers":
    "content-type, authorization, mcp-session-id, mcp-protocol-version",
};

/* ----------------------------- small helpers ----------------------------- */

const trunc = (s, n = 1500) =>
  typeof s === "string" && s.length > n ? s.slice(0, n) + "…[truncated]" : s;

const stripHtml = (h) =>
  typeof h === "string"
    ? h
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/\s+/g, " ")
        .trim()
    : h;

const pick = (o, keys) =>
  Object.fromEntries(
    keys.filter((k) => o && o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]])
  );

const enc = (v) => encodeURIComponent(String(v));

function requireArgs(args, names) {
  for (const n of names) {
    if (args[n] === undefined || args[n] === null || args[n] === "") {
      throw new Error(`Missing required argument: ${n}`);
    }
  }
}

function addQuery(url, query) {
  if (!query) return;
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(`${k}[]`, String(x)));
    else url.searchParams.set(k, String(v));
  }
}

/* ------------------------------ Canvas client ----------------------------- */

function canvasBase(env) {
  if (!env.CANVAS_BASE_URL || !env.CANVAS_TOKEN) {
    throw new Error("CANVAS_BASE_URL and CANVAS_TOKEN are not configured on the Worker.");
  }
  return env.CANVAS_BASE_URL.replace(/\/+$/, "");
}

function parseNext(link) {
  if (!link) return null;
  const m = link.match(/<([^>]+)>;\s*rel="next"/);
  return m ? m[1] : null;
}

async function canvasReq(env, pathOrUrl, { method = "GET", query, body } = {}) {
  const base = canvasBase(env);
  let url;
  if (pathOrUrl.startsWith("http")) {
    if (!pathOrUrl.startsWith(base)) throw new Error("Refusing to follow a foreign pagination URL.");
    url = new URL(pathOrUrl);
  } else {
    url = new URL(`${base}/api/v1${pathOrUrl}`);
  }
  addQuery(url, query);

  const headers = { Authorization: `Bearer ${env.CANVAS_TOKEN}`, Accept: "application/json" };
  const init = { method, headers };
  if (body) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  const res = await fetch(url.toString(), init);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Canvas ${res.status} on ${method} ${url.pathname}: ${trunc(text, 300)}`);
  }
  return { data: text ? JSON.parse(text) : null, next: parseNext(res.headers.get("link")) };
}

async function canvasAll(env, path, query, maxPages = 5) {
  const items = [];
  let { data, next } = await canvasReq(env, path, { query: { per_page: 100, ...query } });
  items.push(...(Array.isArray(data) ? data : []));
  let pages = 1;
  while (next && pages < maxPages) {
    ({ data, next } = await canvasReq(env, next));
    items.push(...(Array.isArray(data) ? data : []));
    pages++;
  }
  return { items, truncated: Boolean(next) };
}

/* ------------------------------- slimmers -------------------------------- */

const slimSubmission = (s, full = false) => {
  const o = pick(s, [
    "user_id", "workflow_state", "score", "grade", "submitted_at", "graded_at",
    "late", "missing", "excused", "attempt", "submission_type", "url",
  ]);
  if (s.user?.name) o.name = s.user.name;
  if (s.body) o.body = trunc(stripHtml(s.body), full ? 4000 : 300);
  if (s.attachments?.length) {
    o.attachments = s.attachments.map((a) => ({
      name: a.display_name, type: a["content-type"], url: a.url,
    }));
  }
  if (s.media_comment?.url) o.media = { type: s.media_comment.media_type, url: s.media_comment.url };
  const comments = s.submission_comments || [];
  if (full) {
    o.comments = comments.map((c) => ({
      author: c.author_name, at: c.created_at, text: trunc(c.comment, 1000),
    }));
    if (s.rubric_assessment) o.rubric_assessment = s.rubric_assessment;
  } else if (comments.length) {
    o.comment_count = comments.length;
  }
  return o;
};

/* --------------------------------- tools --------------------------------- */

const idProp = (desc) => ({ type: ["string", "integer"], description: desc });

function guardWrite(env) {
  if (String(env.READ_ONLY).toLowerCase() === "true") {
    throw new Error("Worker is in READ_ONLY mode. All writes to Canvas are disabled.");
  }
}

async function putSubmission(env, a, body) {
  const { data } = await canvasReq(
    env,
    `/courses/${enc(a.course_id)}/assignments/${enc(a.assignment_id)}/submissions/${enc(a.user_id)}`,
    { method: "PUT", body }
  );
  return slimSubmission(data, true);
}

const TOOLS = [
  {
    name: "list_courses",
    description: "List the courses the token owner is enrolled in or teaches (active by default).",
    inputSchema: {
      type: "object",
      properties: {
        enrollment_state: {
          type: "string", enum: ["active", "invited_or_pending", "completed"],
          description: "Default: active",
        },
      },
    },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const { items } = await canvasAll(env, "/courses", {
        enrollment_state: a.enrollment_state || "active",
      });
      return items.map((c) =>
        pick(c, ["id", "name", "course_code", "workflow_state", "start_at", "end_at"])
      );
    },
  },
  {
    name: "list_assignments",
    description:
      "List assignments in a course, including how many submissions still need grading.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp("Canvas course id"),
        search_term: { type: "string", description: "Filter by name" },
        bucket: {
          type: "string",
          enum: ["past", "overdue", "undated", "ungraded", "unsubmitted", "upcoming", "future"],
          description: "Optional Canvas bucket filter",
        },
      },
      required: ["course_id"],
    },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["course_id"]);
      const { items, truncated } = await canvasAll(env, `/courses/${enc(a.course_id)}/assignments`, {
        search_term: a.search_term,
        bucket: a.bucket,
      });
      return {
        truncated,
        assignments: items.map((x) =>
          pick(x, [
            "id", "name", "due_at", "points_possible", "grading_type",
            "submission_types", "published", "needs_grading_count",
          ])
        ),
      };
    },
  },
  {
    name: "get_assignment",
    description: "Get one assignment with its instructions and rubric.",
    inputSchema: {
      type: "object",
      properties: { course_id: idProp("Canvas course id"), assignment_id: idProp("Assignment id") },
      required: ["course_id", "assignment_id"],
    },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["course_id", "assignment_id"]);
      const { data } = await canvasReq(
        env,
        `/courses/${enc(a.course_id)}/assignments/${enc(a.assignment_id)}`
      );
      const o = pick(data, [
        "id", "name", "due_at", "points_possible", "grading_type",
        "submission_types", "published", "needs_grading_count", "rubric_settings",
      ]);
      if (data.description) o.description = trunc(stripHtml(data.description), 3000);
      if (data.rubric) {
        o.rubric = data.rubric.map((r) => ({
          id: r.id,
          description: r.description,
          long_description: trunc(r.long_description, 400),
          points: r.points,
          ratings: (r.ratings || []).map((x) => ({
            id: x.id, points: x.points, description: x.description,
          })),
        }));
      }
      return o;
    },
  },
  {
    name: "list_submissions",
    description:
      "List all student submissions for an assignment. Use only_needs_grading to see the marking queue.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp("Canvas course id"),
        assignment_id: idProp("Assignment id"),
        only_needs_grading: {
          type: "boolean",
          description: "Only submissions that are submitted/pending review and not yet graded",
        },
        max_pages: { type: "integer", description: "Pages of 100 to fetch (default 5)" },
      },
      required: ["course_id", "assignment_id"],
    },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["course_id", "assignment_id"]);
      const { items, truncated } = await canvasAll(
        env,
        `/courses/${enc(a.course_id)}/assignments/${enc(a.assignment_id)}/submissions`,
        { include: ["user", "submission_comments"] },
        Math.min(Number(a.max_pages) || 5, 20)
      );
      let subs = items;
      if (a.only_needs_grading) {
        subs = subs.filter(
          (s) => s.workflow_state === "pending_review" ||
                 (s.workflow_state === "submitted" && s.score == null)
        );
      }
      return { truncated, count: subs.length, submissions: subs.map((s) => slimSubmission(s)) };
    },
  },
  {
    name: "get_submission",
    description:
      "Get one student's full submission: text, attachments, media, comments and rubric assessment.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp("Canvas course id"),
        assignment_id: idProp("Assignment id"),
        user_id: idProp("Student's Canvas user id"),
      },
      required: ["course_id", "assignment_id", "user_id"],
    },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["course_id", "assignment_id", "user_id"]);
      const { data } = await canvasReq(
        env,
        `/courses/${enc(a.course_id)}/assignments/${enc(a.assignment_id)}/submissions/${enc(a.user_id)}`,
        { query: { include: ["user", "submission_comments", "rubric_assessment"] } }
      );
      return slimSubmission(data, true);
    },
  },
  {
    name: "get_course_grades",
    description: "Course gradebook overview: current and final score for every active student.",
    inputSchema: {
      type: "object",
      properties: { course_id: idProp("Canvas course id") },
      required: ["course_id"],
    },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["course_id"]);
      const { items, truncated } = await canvasAll(
        env,
        `/courses/${enc(a.course_id)}/enrollments`,
        { type: ["StudentEnrollment"], state: ["active"], include: ["grades"] }
      );
      return {
        truncated,
        students: items.map((e) => ({
          user_id: e.user_id,
          name: e.user?.name,
          current_score: e.grades?.current_score ?? null,
          current_grade: e.grades?.current_grade ?? null,
          final_score: e.grades?.final_score ?? null,
          final_grade: e.grades?.final_grade ?? null,
        })),
      };
    },
  },
  {
    name: "get_student_grades",
    description: "One student's overall grade plus a per-assignment score breakdown in a course.",
    inputSchema: {
      type: "object",
      properties: { course_id: idProp("Canvas course id"), user_id: idProp("Student's user id") },
      required: ["course_id", "user_id"],
    },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["course_id", "user_id"]);
      const [enr, subs] = await Promise.all([
        canvasReq(env, `/courses/${enc(a.course_id)}/enrollments`, {
          query: { user_id: a.user_id, type: ["StudentEnrollment"], include: ["grades"] },
        }),
        canvasAll(env, `/courses/${enc(a.course_id)}/students/submissions`, {
          student_ids: [a.user_id],
          include: ["assignment"],
        }),
      ]);
      const e = Array.isArray(enr.data) ? enr.data[0] : null;
      return {
        overall: e
          ? pick(e.grades || {}, ["current_score", "current_grade", "final_score", "final_grade"])
          : null,
        assignments: subs.items.map((s) => ({
          assignment_id: s.assignment_id,
          name: s.assignment?.name,
          points_possible: s.assignment?.points_possible,
          score: s.score,
          grade: s.grade,
          workflow_state: s.workflow_state,
          late: s.late,
          missing: s.missing,
          excused: s.excused,
        })),
      };
    },
  },
  {
    name: "grade_submission",
    description:
      "WRITES TO CANVAS. Set a grade on a submission (points, percent like '85%', letter, or pass/fail), " +
      "optionally with a comment, an excuse, or per-criterion rubric points.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp("Canvas course id"),
        assignment_id: idProp("Assignment id"),
        user_id: idProp("Student's Canvas user id"),
        grade: { type: ["string", "number"], description: "e.g. 85, '85%', 'A', 'complete'" },
        comment: { type: "string", description: "Optional feedback shown to the student" },
        excused: { type: "boolean", description: "Excuse the student instead of grading" },
        rubric_assessment: {
          type: "object",
          description:
            "Optional. Map of criterion_id -> { points: number, comments?: string, rating_id?: string }",
        },
      },
      required: ["course_id", "assignment_id", "user_id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "assignment_id", "user_id"]);
      if (a.grade === undefined && !a.excused && !a.rubric_assessment) {
        throw new Error("Provide grade, excused, or rubric_assessment.");
      }
      const body = {};
      const submission = {};
      if (a.grade !== undefined) submission.posted_grade = String(a.grade);
      if (a.excused) submission.excuse = true;
      if (Object.keys(submission).length) body.submission = submission;
      if (a.comment) body.comment = { text_comment: a.comment };
      if (a.rubric_assessment) body.rubric_assessment = a.rubric_assessment;
      return await putSubmission(env, a, body);
    },
  },
  {
    name: "add_submission_comment",
    description: "WRITES TO CANVAS. Leave feedback on a submission without changing the grade.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp("Canvas course id"),
        assignment_id: idProp("Assignment id"),
        user_id: idProp("Student's Canvas user id"),
        comment: { type: "string", description: "Feedback text" },
      },
      required: ["course_id", "assignment_id", "user_id", "comment"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "assignment_id", "user_id", "comment"]);
      return await putSubmission(env, a, { comment: { text_comment: a.comment } });
    },
  },
];

/* ===================== v0.2: CREATE COURSES, PAGES, ASSIGNMENTS ===================== */
/* Everything below creates DRAFTS (unpublished). Only set_published (with confirm) goes live. */

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const unesc = (s) =>
  s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function safeUrl(u) {
  const s = String(u || "").trim();
  if (/^https?:\/\//i.test(s) || /^mailto:/i.test(s) || (s.startsWith("/") && !s.startsWith("//"))) return s;
  throw new Error(`Invalid or unsafe URL: ${trunc(s, 60)}`);
}

const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mixWhite = (h, w) =>
  "#" + hexRgb(h).map((c) => Math.round(c * (1 - w) + 255 * w).toString(16).padStart(2, "0")).join("");
const luminance = (h) => {
  const [r, g, b] = hexRgb(h).map((c) => {
    c /= 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const onColor = (h) => (luminance(h) > 0.4 ? "#111827" : "#ffffff");

function makeTheme(t = {}) {
  const accent = /^#[0-9a-f]{6}$/i.test(t.accent || "") ? t.accent : "#4f46e5";
  return {
    accent,
    font:
      t.font === "serif"
        ? "Georgia, 'Times New Roman', serif"
        : "'Helvetica Neue', Helvetica, Arial, sans-serif",
    ink: "#1f2937",
    muted: "#4b5563",
    line: "#d1d5db",
    soft: mixWhite(accent, 0.9),
  };
}

/** Tiny inline markdown: **bold**, *italic*, `code`, [text](url). Input is escaped first. */
function inline(text, th) {
  let s = esc(text);
  s = s.replace(
    /`([^`]+)`/g,
    (_, c) =>
      `<code style="background-color:#f3f4f6;padding:1px 5px;border:1px solid ${th.line};font-family:Consolas,Menlo,monospace;font-size:0.92em;">${c}</code>`
  );
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    try {
      return `<a href="${esc(safeUrl(unesc(url)))}" style="color:${th.accent};text-decoration:underline;">${label}</a>`;
    } catch {
      return label;
    }
  });
  return s;
}

const paras = (text, th) =>
  String(text ?? "")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p style="margin:0 0 14px 0;">${inline(p, th).replace(/\n/g, "<br>")}</p>`)
    .join("");

const CALLOUTS = {
  info: { c: "#1d4ed8", label: "Note" },
  tip: { c: "#047857", label: "Tip" },
  warning: { c: "#b45309", label: "Heads up" },
  success: { c: "#15803d", label: "Nice work" },
};

const BLOCK_TYPES = [
  "hero", "heading", "text", "list", "steps", "callout", "code", "checklist",
  "cards", "table", "quote", "button", "image", "divider",
];

function renderBlock(b, th) {
  switch (b.type) {
    case "hero": {
      const fg = onColor(th.accent);
      return `<div style="background-color:${th.accent};color:${fg};padding:28px 26px;margin:0 0 22px 0;"><h2 style="margin:0 0 6px 0;color:${fg};font-size:30px;line-height:1.2;">${esc(b.title)}</h2>${
        b.subtitle ? `<p style="margin:0;color:${fg};font-size:17px;">${esc(b.subtitle)}</p>` : ""
      }</div>`;
    }
    case "heading": {
      const h3 = Number(b.level) === 3;
      return `<h${h3 ? 3 : 2} style="color:${th.ink};font-size:${h3 ? 19 : 24}px;margin:${h3 ? 20 : 28}px 0 10px 0;${
        h3 ? "" : `border-bottom:3px solid ${th.accent};padding-bottom:6px;`
      }">${inline(b.text, th)}</h${h3 ? 3 : 2}>`;
    }
    case "text":
      return paras(b.text, th);
    case "list": {
      const tag = b.ordered ? "ol" : "ul";
      return `<${tag} style="margin:0 0 16px 0;padding-left:26px;">${(b.items || [])
        .map((i) => `<li style="margin:0 0 6px 0;">${inline(i, th)}</li>`)
        .join("")}</${tag}>`;
    }
    case "steps": {
      const fg = onColor(th.accent);
      return (b.items || [])
        .map(
          (s, i) =>
            `<table style="width:100%;border-collapse:collapse;margin:0 0 12px 0;"><tr><td style="width:46px;vertical-align:top;padding:0;"><div style="background-color:${th.accent};color:${fg};width:34px;height:34px;line-height:34px;text-align:center;font-weight:bold;font-size:17px;">${i + 1}</div></td><td style="vertical-align:top;padding:0;"><strong>${inline(s.title, th)}</strong>${
              s.text ? `<br>${inline(s.text, th)}` : ""
            }</td></tr></table>`
        )
        .join("");
    }
    case "callout": {
      const k = CALLOUTS[b.kind] || CALLOUTS.info;
      return `<div style="background-color:${mixWhite(k.c, 0.92)};border-left:6px solid ${k.c};padding:12px 16px;margin:0 0 16px 0;"><strong style="color:${k.c};">${esc(b.title || k.label)}</strong><br>${inline(b.text, th).replace(/\n/g, "<br>")}</div>`;
    }
    case "code":
      return `${
        b.caption ? `<div style="font-size:13px;color:${th.muted};margin:0 0 4px 0;">${esc(b.caption)}</div>` : ""
      }<pre style="background-color:#111827;color:#e5e7eb;padding:14px 16px;margin:0 0 16px 0;font-family:Consolas,Menlo,monospace;font-size:14px;line-height:1.5;white-space:pre-wrap;"><code>${esc(b.code)}</code></pre>`;
    case "checklist":
      return `<div style="margin:0 0 16px 0;">${(b.items || [])
        .map((i) => `<p style="margin:0 0 6px 0;">&#9744;&nbsp; ${inline(i, th)}</p>`)
        .join("")}</div>`;
    case "cards": {
      const cols = Math.min(Math.max(Number(b.columns) || 2, 1), 3);
      const items = b.items || [];
      const rows = [];
      for (let i = 0; i < items.length; i += cols) rows.push(items.slice(i, i + cols));
      return `<table style="width:100%;border-collapse:separate;border-spacing:10px;margin:0 0 12px 0;">${rows
        .map(
          (r) =>
            `<tr>${r
              .map(
                (c) =>
                  `<td style="width:${Math.floor(100 / cols)}%;vertical-align:top;border:1px solid ${th.line};border-top:5px solid ${th.accent};background-color:${th.soft};padding:14px;"><strong>${inline(c.title, th)}</strong>${
                    c.text ? `<br>${inline(c.text, th)}` : ""
                  }</td>`
              )
              .join("")}</tr>`
        )
        .join("")}</table>`;
    }
    case "table": {
      const fg = onColor(th.accent);
      return `<table style="width:100%;border-collapse:collapse;margin:0 0 16px 0;"><thead><tr>${(b.headers || [])
        .map(
          (h) =>
            `<th style="background-color:${th.accent};color:${fg};text-align:left;padding:8px 10px;border:1px solid ${th.line};">${inline(h, th)}</th>`
        )
        .join("")}</tr></thead><tbody>${(b.rows || [])
        .map(
          (r) =>
            `<tr>${r
              .map((c) => `<td style="padding:8px 10px;border:1px solid ${th.line};vertical-align:top;">${inline(c, th)}</td>`)
              .join("")}</tr>`
        )
        .join("")}</tbody></table>`;
    }
    case "quote":
      return `<blockquote style="border-left:5px solid ${th.accent};margin:0 0 16px 0;padding:6px 16px;color:${th.muted};font-style:italic;">${inline(b.text, th)}${
        b.by ? `<br><span style="font-style:normal;font-size:14px;">${esc(b.by)}</span>` : ""
      }</blockquote>`;
    case "button": {
      const fg = onColor(th.accent);
      return `<p style="margin:0 0 16px 0;"><a href="${esc(safeUrl(b.url))}" style="display:inline-block;background-color:${th.accent};color:${fg};padding:11px 22px;text-decoration:none;font-weight:bold;">${esc(b.label)}</a></p>`;
    }
    case "image": {
      if (!/^https:\/\//i.test(b.url || "")) throw new Error("Image URL must start with https://");
      if (!b.alt) throw new Error("Image blocks need alt text (accessibility).");
      return `<p style="margin:0 0 16px 0;"><img src="${esc(b.url)}" alt="${esc(b.alt)}" style="max-width:100%;height:auto;">${
        b.caption ? `<br><span style="font-size:13px;color:${th.muted};">${esc(b.caption)}</span>` : ""
      }</p>`;
    }
    case "divider":
      return `<hr style="border:0;border-top:2px solid ${th.line};margin:26px 0;">`;
    default:
      throw new Error(`Unknown block type "${b.type}". Allowed: ${BLOCK_TYPES.join(", ")}`);
  }
}

function cleanCss(css) {
  const c = String(css || "");
  if (c.length > 20000) throw new Error("css is too long (max 20,000 characters).");
  return c.replace(/<\/?style[^>]*>/gi, "").replace(/<[^>]*>/g, "").replace(/@import[^;]*;?/gi, "");
}

/** Build page/description HTML from blocks (preferred) or raw html, with optional css. */
function buildHtml({ blocks, html, css, theme }) {
  const th = makeTheme(theme);
  let body;
  if (Array.isArray(blocks) && blocks.length) {
    if (blocks.length > 80) throw new Error("Too many blocks (max 80 per page).");
    body = `<div style="font-family:${th.font};color:${th.ink};line-height:1.6;font-size:16px;max-width:860px;">${blocks
      .map((b) => renderBlock(b, th))
      .join("")}</div>`;
  } else if (typeof html === "string" && html.trim()) {
    if (html.length > 200000) throw new Error("html is too long.");
    body = html.replace(/<script[\s\S]*?<\/script>/gi, "");
  } else {
    throw new Error("Provide blocks (recommended) or html.");
  }
  return (css ? `<style>${cleanCss(css)}</style>` : "") + body;
}

const plainToHtml = (t) =>
  /<[a-z][\s\S]*>/i.test(t)
    ? t.replace(/<script[\s\S]*?<\/script>/gi, "")
    : String(t)
        .split(/\n{2,}/)
        .map((p) => `<p>${esc(p.trim()).replace(/\n/g, "<br>")}</p>`)
        .join("");

/* ------------------------------- Canvas writers ------------------------------ */

const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ""));
const courseUrl = (env, id, tail = "") => `${canvasBase(env)}/courses/${id}${tail}`;

function writeHint(err) {
  const m = String(err?.message || err);
  return /Canvas (401|403)/.test(m)
    ? new Error(m + " (This action needs a Canvas token whose user has permission to create/edit it, e.g. an account admin for new courses.)")
    : err;
}

async function addItem(env, cid, mid, it) {
  const need = { Page: "page_url", ExternalUrl: "external_url", Assignment: "content_id", Quiz: "content_id", File: "content_id", Discussion: "content_id" };
  if (!it.type) throw new Error("Module item needs a type.");
  if (it.type !== "SubHeader" && !it[need[it.type]]) throw new Error(`${it.type} items need ${need[it.type]}.`);
  if (!it.title) throw new Error("Module item needs a title.");
  const { data } = await canvasReq(env, `/courses/${enc(cid)}/modules/${enc(mid)}/items`, {
    method: "POST",
    body: {
      module_item: defined({
        title: it.title,
        type: it.type,
        content_id: it.content_id,
        page_url: it.page_url,
        external_url: it.external_url,
        new_tab: it.type === "ExternalUrl" ? true : undefined,
        indent: it.indent,
        position: it.position,
      }),
    },
  });
  return pick(data, ["id", "title", "type", "position", "indent", "published"]);
}

const defaultRatings = (pts) => [
  { description: "Full marks", points: pts },
  { description: "Partly there", points: Math.round(pts * 0.5 * 100) / 100 },
  { description: "No marks", points: 0 },
];

async function createRubric(env, cid, assignmentId, r) {
  if (!Array.isArray(r?.criteria) || !r.criteria.length) throw new Error("Rubric needs at least one criterion.");
  const criteria = {};
  r.criteria.forEach((c, i) => {
    const pts = Number(c.points);
    if (!c.description || !Number.isFinite(pts) || pts <= 0) {
      throw new Error(`Criterion ${i + 1} needs a description and positive points.`);
    }
    const ratings = (c.ratings?.length ? c.ratings : defaultRatings(pts))
      .map((x) => ({ description: x.description, long_description: x.long_description || "", points: Number(x.points) }))
      .sort((a, b) => b.points - a.points);
    if (ratings.some((x) => !x.description || !Number.isFinite(x.points) || x.points > pts)) {
      throw new Error(`Criterion "${c.description}": ratings need descriptions and points no higher than ${pts}.`);
    }
    criteria[String(i)] = {
      description: c.description,
      long_description: c.long_description || "",
      points: pts,
      ratings: Object.fromEntries(ratings.map((x, j) => [String(j), x])),
    };
  });
  const { data } = await canvasReq(env, `/courses/${enc(cid)}/rubrics`, {
    method: "POST",
    body: {
      rubric: { title: r.title || "Rubric", free_form_criterion_comments: false, criteria },
      rubric_association: {
        association_id: assignmentId,
        association_type: "Assignment",
        use_for_grading: r.use_for_grading !== false,
        purpose: "grading",
      },
    },
  });
  const rub = data.rubric || data;
  return {
    rubric_id: rub.id,
    points_possible: rub.points_possible,
    criteria: (rub.data || []).map((c) => ({ id: c.id, description: c.description, points: c.points })),
  };
}

const QTYPES = {
  multiple_choice: "multiple_choice_question",
  multiple_answers: "multiple_answers_question",
  true_false: "true_false_question",
  short_answer: "short_answer_question",
  essay: "essay_question",
  text: "text_only_question",
};

function mapQuestion(q, i) {
  const type = QTYPES[q?.type];
  const label = `Question ${i + 1}`;
  if (!type) throw new Error(`${label}: unknown type "${q?.type}". Use ${Object.keys(QTYPES).join(", ")}.`);
  if (!q.text) throw new Error(`${label}: text is required.`);
  const out = {
    question_name: q.name || label,
    question_text: plainToHtml(q.text),
    question_type: type,
    points_possible: q.type === "text" ? 0 : Number(q.points ?? 1),
  };
  if (q.correct_comment) out.correct_comments = q.correct_comment;
  if (q.incorrect_comment) out.incorrect_comments = q.incorrect_comment;
  const answers = q.answers || [];
  if (q.type === "multiple_choice" || q.type === "multiple_answers") {
    const correct = answers.filter((a) => a.correct).length;
    if (answers.length < 2) throw new Error(`${label}: needs at least 2 answers.`);
    if (q.type === "multiple_choice" && correct !== 1) throw new Error(`${label}: multiple_choice needs exactly one correct answer.`);
    if (q.type === "multiple_answers" && correct < 1) throw new Error(`${label}: mark at least one answer correct.`);
    out.answers = answers.map((a) => defined({ answer_text: a.text, answer_weight: a.correct ? 100 : 0, answer_comments: a.comment }));
  } else if (q.type === "true_false") {
    if (typeof q.answer !== "boolean") throw new Error(`${label}: true_false needs "answer": true or false.`);
    out.answers = [
      { answer_text: "True", answer_weight: q.answer ? 100 : 0 },
      { answer_text: "False", answer_weight: q.answer ? 0 : 100 },
    ];
  } else if (q.type === "short_answer") {
    const accepted = (q.accepted || []).map(String).filter(Boolean);
    if (!accepted.length) throw new Error(`${label}: short_answer needs accepted: ["answer", ...].`);
    out.answers = accepted.map((t) => ({ answer_text: t, answer_weight: 100 }));
  }
  return out;
}

const idProp2 = (d) => ({ type: ["string", "integer"], description: d });
const themeProp = {
  type: "object",
  description: "Optional look: { accent: '#RRGGBB', font: 'sans' | 'serif' }",
  properties: { accent: { type: "string" }, font: { type: "string", enum: ["sans", "serif"] } },
};
const blocksProp = {
  type: "array",
  description: "Styled content blocks. Call get_style_guide for the block types and fields.",
  items: { type: "object", properties: { type: { type: "string", enum: BLOCK_TYPES } }, required: ["type"] },
};
const rubricProp = {
  type: "object",
  description: "Rubric: { title, use_for_grading (default true), criteria: [{ description, long_description?, points, ratings?: [{ description, points }] }] }. Ratings default to Full/Partly/No marks.",
};
const moduleProps = {
  module_id: idProp2("Optional: add the new item to this module right away"),
  indent: { type: "integer", description: "Optional module item indent 0-5" },
};

const WRITE = { readOnlyHint: false, destructiveHint: false };

const CREATOR_TOOLS = [
  {
    name: "get_style_guide",
    description:
      "Read this before building styled pages. Block types, their fields, theme options and what Canvas allows.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: async () => ({
      how_it_works:
        "Pass `blocks` to create_page / create_assignment / create_quiz. Creator AI renders them to accessible, inline-styled HTML that survives Canvas's editor. Text supports **bold**, *italic*, `code`, [link](https://url).",
      blocks: {
        hero: "{type:'hero', title, subtitle?}  big coloured banner, use once at the top",
        heading: "{type:'heading', text, level?: 2|3}  (page title is already h1, start at 2)",
        text: "{type:'text', text}  blank line = new paragraph",
        list: "{type:'list', items:[...], ordered?:boolean}",
        steps: "{type:'steps', items:[{title, text?}]}  numbered steps",
        callout: "{type:'callout', kind:'info'|'tip'|'warning'|'success', title?, text}",
        code: "{type:'code', code, caption?}  dark code box, content is escaped",
        checklist: "{type:'checklist', items:[...]}",
        cards: "{type:'cards', columns?:1-3, items:[{title, text?}]}",
        table: "{type:'table', headers:[...], rows:[[...]]}",
        quote: "{type:'quote', text, by?}",
        button: "{type:'button', label, url}",
        image: "{type:'image', url(https), alt(required), caption?}",
        divider: "{type:'divider'}",
      },
      theme: "{accent:'#RRGGBB', font:'sans'|'serif'}. Text colour on the accent is picked automatically for contrast.",
      canvas_limits: [
        "Canvas removes <script> and many CSS properties (border-radius, flex, grid, gradients are unreliable). Blocks avoid them.",
        "Optional `css` is embedded in a <style> tag. Canvas keeps it when uploaded via the API, but strips it if someone later saves the page in the Rich Content Editor.",
        "Raw `html` is accepted but blocks are safer and consistent.",
      ],
      workflow:
        "create_course -> create_module (per week/topic) -> create_page / create_assignment / create_quiz with module_id. Everything is created as a DRAFT. Use set_published only when the teacher says so.",
    }),
  },
  {
    name: "list_modules",
    description: "List a course's modules and their items (use it to see what exists and get ids).",
    inputSchema: { type: "object", properties: { course_id: idProp2("Canvas course id") }, required: ["course_id"] },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["course_id"]);
      const { items } = await canvasAll(env, `/courses/${enc(a.course_id)}/modules`, { include: ["items"] });
      return items.map((m) => ({
        ...pick(m, ["id", "name", "position", "published"]),
        items: (m.items || []).map((i) => pick(i, ["id", "title", "type", "content_id", "page_url", "indent", "published"])),
      }));
    },
  },
  {
    name: "create_course",
    description:
      "WRITES TO CANVAS. Create a new course as an unpublished draft. Needs a token with permission to create courses.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        course_code: { type: "string", description: "Short code, e.g. WEB101" },
        account_id: idProp2("Canvas account id (default: CANVAS_ACCOUNT_ID setting, else 1)"),
        enroll_me: { type: "boolean", description: "Enroll the token owner as teacher (default true) so you can see it" },
      },
      required: ["name"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["name"]);
      const acct = a.account_id || env.CANVAS_ACCOUNT_ID || "1";
      try {
        const { data } = await canvasReq(env, `/accounts/${enc(acct)}/courses`, {
          method: "POST",
          body: { course: defined({ name: a.name, course_code: a.course_code }), enroll_me: a.enroll_me !== false, offer: false },
        });
        return {
          id: data.id,
          name: data.name,
          course_code: data.course_code,
          workflow_state: data.workflow_state,
          url: courseUrl(env, data.id),
          note: "Created as an unpublished draft.",
        };
      } catch (e) {
        throw writeHint(e);
      }
    },
  },
  {
    name: "create_module",
    description: "WRITES TO CANVAS. Create a module (unpublished) in a course.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        name: { type: "string" },
        position: { type: "integer" },
        unlock_at: { type: "string", description: "ISO 8601 date-time" },
        require_sequential_progress: { type: "boolean" },
        prerequisite_module_ids: { type: "array", items: { type: ["string", "integer"] } },
      },
      required: ["course_id", "name"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "name"]);
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/modules`, {
          method: "POST",
          body: {
            module: defined({
              name: a.name,
              position: a.position,
              unlock_at: a.unlock_at,
              require_sequential_progress: a.require_sequential_progress,
              prerequisite_module_ids: a.prerequisite_module_ids,
            }),
          },
        });
        return { ...pick(data, ["id", "name", "position", "published"]), url: courseUrl(env, a.course_id, `/modules#module_${data.id}`) };
      } catch (e) {
        throw writeHint(e);
      }
    },
  },
  {
    name: "add_module_item",
    description:
      "WRITES TO CANVAS. Add an item to a module: a SubHeader, an ExternalUrl, or an existing Page/Assignment/Quiz/File/Discussion.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        module_id: idProp2("Module id"),
        type: { type: "string", enum: ["SubHeader", "ExternalUrl", "Page", "Assignment", "Quiz", "File", "Discussion"] },
        title: { type: "string" },
        content_id: idProp2("Id of the assignment/quiz/file/discussion"),
        page_url: { type: "string", description: "Page slug (the page_url returned by create_page)" },
        external_url: { type: "string" },
        indent: { type: "integer" },
        position: { type: "integer" },
      },
      required: ["course_id", "module_id", "type", "title"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "module_id", "type", "title"]);
      if (a.type === "ExternalUrl") a.external_url = safeUrl(a.external_url);
      try {
        return await addItem(env, a.course_id, a.module_id, a);
      } catch (e) {
        throw writeHint(e);
      }
    },
  },
  {
    name: "create_page",
    description:
      "WRITES TO CANVAS. Create a styled wiki page (unpublished). Use `blocks` for a designed page (see get_style_guide). Optionally add it to a module.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        title: { type: "string" },
        blocks: blocksProp,
        html: { type: "string", description: "Raw HTML alternative to blocks" },
        css: { type: "string", description: "Optional custom CSS, embedded in a <style> tag" },
        theme: themeProp,
        ...moduleProps,
      },
      required: ["course_id", "title"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "title"]);
      const body = buildHtml(a);
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/pages`, {
          method: "POST",
          body: { wiki_page: { title: a.title, body, published: false } },
        });
        const out = { page_url: data.url, page_id: data.page_id, title: data.title, url: data.html_url, published: Boolean(data.published) };
        if (a.module_id) {
          out.module_item = await addItem(env, a.course_id, a.module_id, {
            type: "Page", title: a.title, page_url: data.url, indent: a.indent,
          });
        }
        return out;
      } catch (e) {
        throw writeHint(e);
      }
    },
  },
  {
    name: "create_assignment",
    description:
      "WRITES TO CANVAS. Create an assignment (unpublished), optionally with a rubric used for grading, optionally inside a module. The description can be styled blocks.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        name: { type: "string" },
        description: { type: "string", description: "Plain text or HTML. Ignored if description_blocks is given." },
        description_blocks: blocksProp,
        theme: themeProp,
        css: { type: "string" },
        points_possible: { type: "number", description: "Ignored when a rubric is used for grading (the rubric total is used)." },
        submission_types: {
          type: "array",
          items: { type: "string", enum: ["online_text_entry", "online_upload", "online_url", "media_recording", "on_paper", "none"] },
          description: "Default: online_text_entry",
        },
        allowed_extensions: { type: "array", items: { type: "string" }, description: "e.g. ['pdf','png'] for online_upload" },
        grading_type: { type: "string", enum: ["points", "percent", "letter_grade", "pass_fail", "not_graded"] },
        due_at: { type: "string" },
        unlock_at: { type: "string" },
        lock_at: { type: "string" },
        allowed_attempts: { type: "integer", description: "-1 = unlimited" },
        assignment_group_id: idProp2("Optional assignment group"),
        rubric: rubricProp,
        ...moduleProps,
      },
      required: ["course_id", "name"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "name"]);
      const description = a.description_blocks
        ? buildHtml({ blocks: a.description_blocks, css: a.css, theme: a.theme })
        : a.description ? plainToHtml(a.description) : undefined;
      const rubricTotal = a.rubric?.criteria?.reduce((t, c) => t + (Number(c.points) || 0), 0);
      const useRubric = a.rubric && a.rubric.use_for_grading !== false;
      const points = useRubric && rubricTotal ? rubricTotal : a.points_possible;
      const out = {};
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/assignments`, {
          method: "POST",
          body: {
            assignment: defined({
              name: a.name,
              description,
              points_possible: points,
              submission_types: a.submission_types?.length ? a.submission_types : ["online_text_entry"],
              allowed_extensions: a.allowed_extensions,
              grading_type: a.grading_type,
              due_at: a.due_at,
              unlock_at: a.unlock_at,
              lock_at: a.lock_at,
              allowed_attempts: a.allowed_attempts,
              assignment_group_id: a.assignment_group_id,
              published: false,
            }),
          },
        });
        Object.assign(out, {
          assignment_id: data.id,
          name: data.name,
          points_possible: data.points_possible,
          url: data.html_url,
          published: Boolean(data.published),
        });
        if (a.rubric) out.rubric = await createRubric(env, a.course_id, data.id, a.rubric);
        if (a.module_id) {
          out.module_item = await addItem(env, a.course_id, a.module_id, {
            type: "Assignment", title: a.name, content_id: data.id, indent: a.indent,
          });
        }
        if (useRubric && a.points_possible && rubricTotal && Number(a.points_possible) !== rubricTotal) {
          out.note = `points_possible set to the rubric total (${rubricTotal}), not ${a.points_possible}.`;
        }
        return out;
      } catch (e) {
        // Report what already exists so nothing is created twice on retry.
        const err = writeHint(e);
        err.message += out.assignment_id ? ` (The assignment itself WAS created: id ${out.assignment_id}. Use add_rubric / add_module_item to finish it.)` : "";
        throw err;
      }
    },
  },
  {
    name: "add_rubric",
    description: "WRITES TO CANVAS. Create a rubric and attach it to an existing assignment (used for grading by default).",
    inputSchema: {
      type: "object",
      properties: { course_id: idProp2("Canvas course id"), assignment_id: idProp2("Assignment id"), rubric: rubricProp },
      required: ["course_id", "assignment_id", "rubric"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "assignment_id", "rubric"]);
      try {
        return await createRubric(env, a.course_id, a.assignment_id, a.rubric);
      } catch (e) {
        throw writeHint(e);
      }
    },
  },
  {
    name: "create_quiz",
    description:
      "WRITES TO CANVAS. Create a Classic quiz (unpublished) with questions, optionally inside a module. Types: multiple_choice, multiple_answers, true_false, short_answer, essay, text. Up to 25 questions per call.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        title: { type: "string" },
        description: { type: "string", description: "Plain text or HTML. Ignored if description_blocks is given." },
        description_blocks: blocksProp,
        theme: themeProp,
        quiz_type: { type: "string", enum: ["assignment", "practice_quiz", "graded_survey", "survey"], description: "Default: assignment (graded)" },
        time_limit: { type: "integer", description: "Minutes" },
        allowed_attempts: { type: "integer", description: "-1 = unlimited" },
        shuffle_answers: { type: "boolean" },
        show_correct_answers: { type: "boolean" },
        due_at: { type: "string" },
        questions: {
          type: "array",
          description:
            "Each: { type, text, points?, name?, answers?: [{ text, correct, comment? }] (multiple_choice / multiple_answers), answer?: boolean (true_false), accepted?: [strings] (short_answer), correct_comment?, incorrect_comment? }",
          items: { type: "object", properties: { type: { type: "string", enum: Object.keys(QTYPES) }, text: { type: "string" } }, required: ["type", "text"] },
        },
        ...moduleProps,
      },
      required: ["course_id", "title", "questions"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "title"]);
      if (!Array.isArray(a.questions) || !a.questions.length) throw new Error("Provide at least one question.");
      if (a.questions.length > 25) throw new Error("Max 25 questions per call. Create the quiz first, then add more in a second quiz or ask for a split.");
      const mapped = a.questions.map(mapQuestion); // validate everything before creating anything
      const description = a.description_blocks
        ? buildHtml({ blocks: a.description_blocks, theme: a.theme })
        : a.description ? plainToHtml(a.description) : undefined;
      const out = {};
      try {
        const { data: quiz } = await canvasReq(env, `/courses/${enc(a.course_id)}/quizzes`, {
          method: "POST",
          body: {
            quiz: defined({
              title: a.title,
              description,
              quiz_type: a.quiz_type || "assignment",
              time_limit: a.time_limit,
              allowed_attempts: a.allowed_attempts,
              shuffle_answers: a.shuffle_answers,
              show_correct_answers: a.show_correct_answers,
              due_at: a.due_at,
              published: false,
            }),
          },
        });
        Object.assign(out, { quiz_id: quiz.id, title: quiz.title, url: quiz.html_url, published: Boolean(quiz.published), questions_created: 0 });
        for (const q of mapped) {
          await canvasReq(env, `/courses/${enc(a.course_id)}/quizzes/${enc(quiz.id)}/questions`, {
            method: "POST",
            body: { question: q },
          });
          out.questions_created++;
        }
        out.points_possible = mapped.reduce((t, q) => t + (q.points_possible || 0), 0);
        if (a.module_id) {
          out.module_item = await addItem(env, a.course_id, a.module_id, {
            type: "Quiz", title: a.title, content_id: quiz.id, indent: a.indent,
          });
        }
        return out;
      } catch (e) {
        const err = writeHint(e);
        err.message += out.quiz_id
          ? ` (The quiz WAS created: id ${out.quiz_id} with ${out.questions_created} of ${mapped.length} questions. Fix it in Canvas or delete it; do not recreate blindly.)`
          : "";
        throw err;
      }
    },
  },
  {
    name: "set_published",
    description:
      "WRITES TO CANVAS. Publish or unpublish a course, module, page, assignment or quiz. ONLY call this when the teacher has explicitly asked to publish; set confirm:true to acknowledge that.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        kind: { type: "string", enum: ["course", "module", "page", "assignment", "quiz"] },
        id: idProp2("Course/module/assignment/quiz id, or the page_url slug for a page"),
        published: { type: "boolean" },
        confirm: { type: "boolean", description: "Must be true. Only set after the teacher explicitly asked." },
      },
      required: ["course_id", "kind", "id", "published", "confirm"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "kind", "id"]);
      if (typeof a.published !== "boolean") throw new Error("published must be true or false.");
      if (a.confirm !== true) {
        throw new Error("Not done: ask the teacher whether to publish, then call again with confirm:true.");
      }
      const c = enc(a.course_id), id = enc(a.id), on = a.published;
      const calls = {
        course: [`/courses/${c}`, { course: { event: on ? "offer" : "claim" } }],
        module: [`/courses/${c}/modules/${id}`, { module: { published: on } }],
        page: [`/courses/${c}/pages/${id}`, { wiki_page: { published: on } }],
        assignment: [`/courses/${c}/assignments/${id}`, { assignment: { published: on } }],
        quiz: [`/courses/${c}/quizzes/${id}`, { quiz: { published: on } }],
      };
      const call = calls[a.kind];
      if (!call) throw new Error("Unknown kind.");
      try {
        const { data } = await canvasReq(env, call[0], { method: "PUT", body: call[1] });
        return { kind: a.kind, id: a.id, published: data?.published ?? data?.workflow_state === "available" ?? on };
      } catch (e) {
        throw writeHint(e);
      }
    },
  },
];

const ALL_TOOLS = [...TOOLS, ...CREATOR_TOOLS];

/* ------------------------------- MCP layer ------------------------------- */

const INSTRUCTIONS =
  "Creator AI: Canvas LMS grading and course-building tools. " +
  "GRADING: list_courses -> list_assignments -> list_submissions; read a submission fully before grading. " +
  "BUILDING: call get_style_guide first, then create_course -> create_module -> create_page / create_assignment / create_quiz (pass module_id). " +
  "Everything you create is a DRAFT. Never call set_published unless the teacher explicitly asks to publish. " +
  "Tools that write to Canvas: confirm with the teacher before writing unless they already told you to.";

const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleRpc(msg, env) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize":
      return ok(id, {
        protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });

    case "ping":
      return ok(id, {});

    case "tools/list":
      return ok(id, {
        tools: ALL_TOOLS.map(({ name, description, inputSchema, annotations }) => ({
          name, description, inputSchema, annotations,
        })),
      });

    case "tools/call": {
      const tool = ALL_TOOLS.find((t) => t.name === params?.name);
      if (!tool) return fail(id, -32602, `Unknown tool: ${params?.name}`);
      try {
        const result = await tool.run(env, params.arguments || {});
        return ok(id, {
          content: [{ type: "text", text: JSON.stringify(result) }],
        });
      } catch (err) {
        return ok(id, {
          isError: true,
          content: [{ type: "text", text: String(err?.message || err) }],
        });
      }
    }

    default:
      if (isNotification) return null; // e.g. notifications/initialized
      return fail(id, -32601, `Method not found: ${method}`);
  }
}

function authorized(request, env, url) {
  if (!env.MCP_KEY) return false; // refuse to run wide open
  const header = request.headers.get("authorization") || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  const key = bearer || url.searchParams.get("key") || "";
  return key.length > 0 && key === env.MCP_KEY;
}

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...CORS },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === "/" || url.pathname === "/health") {
      return jsonResponse({ ...SERVER_INFO, status: "alive", mcp: "/mcp" });
    }

    if (url.pathname !== "/mcp") return jsonResponse({ error: "Not found" }, 404);

    if (!authorized(request, env, url)) {
      return jsonResponse(
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } },
        401
      );
    }

    // Streamable HTTP: we don't offer a server-initiated SSE stream.
    if (request.method === "GET") return new Response("Use POST", { status: 405, headers: CORS });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });

    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse(fail(null, -32700, "Parse error"), 400);
    }

    if (Array.isArray(payload)) {
      const results = (await Promise.all(payload.map((m) => handleRpc(m, env)))).filter(Boolean);
      return results.length
        ? jsonResponse(results)
        : new Response(null, { status: 202, headers: CORS });
    }

    const result = await handleRpc(payload, env);
    return result ? jsonResponse(result) : new Response(null, { status: 202, headers: CORS });
  },
};
