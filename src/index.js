/**
 * Creator AI (academy-mcp) v0.3 - remote MCP server for Canvas LMS
 * Runs on Cloudflare Workers. Zero dependencies, single file.
 * Paste into the Cloudflare dashboard editor and deploy.
 *
 * Variables / secrets (Settings -> Variables and Secrets):
 *   CANVAS_BASE_URL  e.g. https://canvas.launchpad-studio.co.za
 *   CANVAS_TOKEN     Canvas access token (secret)
 *   MCP_KEY          secret that protects this endpoint (secret)
 *   READ_ONLY        optional, "true" blocks every write (grading, comments, creating content)
 *   CANVAS_ACCOUNT_ID optional, account used by create_course / find_users / create_user (default 1)
 *   EXTRA_INSTRUCTIONS optional, extra school rules appended to INSTRUCTIONS.md
 *   DISABLE_DELETE   optional, "true" blocks delete_item and permanent enrolment deletes
 *
 * Endpoint: POST https://<your-worker>/mcp?key=<MCP_KEY>
 *           (or send header Authorization: Bearer <MCP_KEY>)
 */

import INSTRUCTIONS_MD from "../INSTRUCTIONS.md";

const SERVER_INFO = { name: "creator-ai", version: "0.5.0" };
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
      ...(c.outcome_id ? { learning_outcome_id: c.outcome_id } : {}),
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
const themeProp = { type: "object", description: "Optional look: { accent: '#RRGGBB', font: 'sans'|'serif' }" };
const blocksProp = { type: "array", description: "Styled content blocks (see get_style_guide).", items: { type: "object" } };
const rubricProp = {
  type: "object",
  description: "Rubric: { title, use_for_grading (default true), criteria: [{ description, long_description?, points, outcome_id? (links a learning outcome), ratings?: [{ description, points }] }] }. Ratings default to Full/Partly/No marks.",
};
const peerProp = { type: "object", description: "Peer review settings: { enabled, automatic (Canvas assigns reviewers), count (reviews per student, automatic only), anonymous, assign_at (ISO time automatic assignment happens), intra_group }" };
const peerFields = (p) =>
  p
    ? defined({
        peer_reviews: p.enabled !== false,
        automatic_peer_reviews: p.automatic,
        peer_review_count: p.count,
        anonymous_peer_reviews: p.anonymous,
        peer_reviews_assign_at: p.assign_at,
        intra_group_peer_reviews: p.intra_group,
      })
    : {};

const moduleProps = {
  module_id: idProp2("Optional: add the new item to this module right away"),
  indent: { type: "integer", description: "Optional module item indent 0-5" },
};

const WRITE = { readOnlyHint: false, destructiveHint: false };

const CREATOR_TOOLS = [
  {
    name: "get_style_guide",
    description:
      "Read after get_instructions and before building styled pages. Block types, their fields, theme options and what Canvas allows.",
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
        ...pick(m, ["id", "name", "position", "published", "prerequisite_module_ids", "require_sequential_progress", "requirement_count"]),
        items: (m.items || []).map((i) => pick(i, ["id", "title", "type", "content_id", "page_url", "indent", "published", "completion_requirement"])),
      }));
    },
  },
  {
    name: "create_course",
    description:
      "WRITES TO CANVAS. Create a new course as an unpublished draft. Needs a token with permission to create courses. Call get_instructions first and plan with the teacher.",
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
      "WRITES TO CANVAS. Create a styled wiki page (unpublished). Use `blocks` for a designed page (see get_style_guide; follow get_instructions). Optionally add it to a module.",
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
      "WRITES TO CANVAS. Create an assignment (unpublished), optionally with a rubric used for grading, optionally inside a module. The description can be styled blocks. Follow get_instructions section 6.",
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
        peer_reviews: peerProp,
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
              ...peerFields(a.peer_reviews),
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
      "WRITES TO CANVAS. Create a Classic quiz (unpublished) with questions, optionally inside a module. Types: multiple_choice, multiple_answers, true_false, short_answer, essay, text. Up to 25 questions per call. Follow get_instructions section 7.",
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
      "WRITES TO CANVAS. Publish or unpublish a course, module, page, assignment, quiz or discussion. ONLY call this when the teacher has explicitly asked to publish; set confirm:true to acknowledge that.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        kind: { type: "string", enum: ["course", "module", "page", "assignment", "quiz", "discussion"] },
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
        discussion: [`/courses/${c}/discussion_topics/${id}`, { published: on }],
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

/* ===================== v0.3: EDIT, DELETE, PEOPLE, FILES, CALENDAR ===================== */
/* Marking is NOT done here (that is Assignment AI). Grades can only be viewed. */

const MAX_UPLOAD = 10 * 1024 * 1024;
const ROLE_TYPES = {
  student: "StudentEnrollment",
  teacher: "TeacherEnrollment",
  ta: "TaEnrollment",
  observer: "ObserverEnrollment",
  designer: "DesignerEnrollment",
};
const MIME_BY_EXT = {
  txt: "text/plain", md: "text/markdown", csv: "text/csv", html: "text/html", htm: "text/html",
  json: "application/json", pdf: "application/pdf", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  zip: "application/zip", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

const htmlFrom = (a, textKey, blocksKey) =>
  a[blocksKey]
    ? buildHtml({ blocks: a[blocksKey], css: a.css, theme: a.theme })
    : a[textKey] ? plainToHtml(a[textKey]) : undefined;

const pickKeys = (o, keys) => defined(Object.fromEntries(keys.map((k) => [k, o?.[k]])));

function guardDelete(env) {
  if (String(env.DISABLE_DELETE).toLowerCase() === "true") {
    throw new Error("Deleting is switched off on this Worker (DISABLE_DELETE=true).");
  }
}

async function searchAccountUsers(env, term, accountId, courseId) {
  const acct = accountId || env.CANVAS_ACCOUNT_ID || "1";
  try {
    const { data } = await canvasReq(env, `/accounts/${enc(acct)}/users`, { query: { search_term: term, per_page: 20 } });
    return data;
  } catch (e) {
    if (courseId && /Canvas (401|403)/.test(String(e.message))) {
      const { data } = await canvasReq(env, `/courses/${enc(courseId)}/users`, { query: { search_term: term, per_page: 20 } });
      return data;
    }
    throw e;
  }
}

const slimUser = (u) => pick(u, ["id", "name", "sortable_name", "login_id", "email"]);

async function postQuestions(env, courseId, quizId, mapped) {
  let n = 0;
  for (const q of mapped) {
    await canvasReq(env, `/courses/${enc(courseId)}/quizzes/${enc(quizId)}/questions`, { method: "POST", body: { question: q } });
    n++;
  }
  return n;
}

async function uploadToCanvas(env, a) {
  requireArgs(a, ["course_id", "name"]);
  let bytes;
  let mime = a.content_type;
  if (a.text !== undefined && a.text !== null) {
    bytes = new TextEncoder().encode(String(a.text));
  } else if (a.content_base64) {
    const bin = atob(String(a.content_base64));
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } else if (a.url) {
    const u = new URL(a.url);
    if (u.protocol !== "https:") throw new Error("url must be https.");
    const res = await fetch(u.toString(), { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Could not download the url (${res.status}).`);
    const buf = await res.arrayBuffer();
    bytes = new Uint8Array(buf);
    mime = mime || res.headers.get("content-type")?.split(";")[0];
  } else {
    throw new Error("Provide text, content_base64, or url.");
  }
  if (bytes.length > MAX_UPLOAD) throw new Error("File is over 10 MB.");
  const ext = (/\.([a-z0-9]+)$/i.exec(a.name) || [])[1]?.toLowerCase();
  mime = mime || MIME_BY_EXT[ext] || "application/octet-stream";

  const { data: slot } = await canvasReq(env, `/courses/${enc(a.course_id)}/files`, {
    method: "POST",
    body: {
      name: a.name,
      size: bytes.length,
      content_type: mime,
      parent_folder_path: a.folder_path || "/",
      on_duplicate: a.on_duplicate === "overwrite" ? "overwrite" : "rename",
    },
  });
  if (!slot?.upload_url) throw new Error("Canvas did not return an upload slot.");

  const form = new FormData();
  for (const [k, v] of Object.entries(slot.upload_params || {})) form.append(k, String(v));
  form.append("file", new Blob([bytes], { type: mime }), a.name);
  // No Authorization header here: the upload URL carries its own credentials.
  const up = await fetch(slot.upload_url, { method: "POST", body: form, redirect: "manual" });

  let file;
  if (up.status >= 300 && up.status < 400) {
    const loc = new URL(up.headers.get("location") || "", slot.upload_url).toString();
    ({ data: file } = await canvasReq(env, loc));
  } else if (up.status === 200 || up.status === 201) {
    file = await up.json().catch(() => null);
  } else {
    throw new Error(`File upload failed (${up.status}).`);
  }
  if (!file?.id) throw new Error("Upload finished but Canvas returned no file.");
  return file;
}

const DELETE_PATHS = {
  module: (c, id) => `/courses/${c}/modules/${id}`,
  module_item: (c, id, x) => `/courses/${c}/modules/${enc(x.module_id)}/items/${id}`,
  page: (c, id) => `/courses/${c}/pages/${id}`,
  assignment: (c, id) => `/courses/${c}/assignments/${id}`,
  quiz: (c, id) => `/courses/${c}/quizzes/${id}`,
  quiz_question: (c, id, x) => `/courses/${c}/quizzes/${enc(x.quiz_id)}/questions/${id}`,
  discussion: (c, id) => `/courses/${c}/discussion_topics/${id}`,
  event: (c, id) => `/calendar_events/${id}`,
  file: (c, id) => `/files/${id}`,
  section: (c, id) => `/sections/${id}`,
  group: (c, id) => `/groups/${id}`,
  group_category: (c, id) => `/group_categories/${id}`,
};

const V3_TOOLS = [
  /* ------------------------------- reading ------------------------------- */
  {
    name: "list_course_items",
    description:
      "List things in a course: pages, discussions, announcements, sections, people (roster), groups, group_categories, files, events (calendar), quiz_questions, assignment_groups. Gives ids needed by the edit/delete tools.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        kind: {
          type: "string",
          enum: ["pages", "discussions", "announcements", "sections", "people", "groups", "group_categories", "files", "events", "quiz_questions", "assignment_groups", "syllabus", "settings", "late_policy", "tabs", "grading_standards", "outcomes", "question_banks", "bank_questions", "peer_reviews", "page_revisions", "page_revision"],
        },
        role: { type: "string", enum: ["student", "teacher", "ta", "observer", "designer"], description: "For people (default student)" },
        search_term: { type: "string", description: "For pages/files" },
        quiz_id: idProp2("Required for quiz_questions"),
        assignment_id: idProp2("Required for peer_reviews"),
        page_url: { type: "string", description: "Required for page_revisions / page_revision" },
        revision_id: idProp2("For page_revision (default latest)"),
        bank_id: idProp2("Required for bank_questions"),
        start_date: { type: "string", description: "For events, YYYY-MM-DD" },
        end_date: { type: "string", description: "For events, YYYY-MM-DD" },
      },
      required: ["course_id", "kind"],
    },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["course_id", "kind"]);
      const c = enc(a.course_id);
      const list = async (path, q, keys) => {
        const { items, truncated } = await canvasAll(env, path, q);
        return { truncated, items: items.map((i) => pick(i, keys)) };
      };
      switch (a.kind) {
        case "pages":
          return list(`/courses/${c}/pages`, { sort: "title", search_term: a.search_term }, ["url", "title", "published", "front_page", "updated_at"]);
        case "discussions":
          return list(`/courses/${c}/discussion_topics`, {}, ["id", "title", "published", "discussion_type", "delayed_post_at", "lock_at", "assignment_id"]);
        case "announcements":
          return list(`/courses/${c}/discussion_topics`, { only_announcements: true }, ["id", "title", "posted_at", "delayed_post_at"]);
        case "sections":
          return list(`/courses/${c}/sections`, { include: ["total_students"] }, ["id", "name", "start_at", "end_at", "total_students"]);
        case "people": {
          const type = ROLE_TYPES[a.role || "student"];
          const { items, truncated } = await canvasAll(env, `/courses/${c}/enrollments`, { type: [type], state: ["active", "invited"] }, 10);
          return {
            truncated,
            items: items.map((e) => ({
              enrollment_id: e.id, user_id: e.user_id, name: e.user?.name, login_id: e.user?.login_id,
              section_id: e.course_section_id, state: e.enrollment_state,
            })),
          };
        }
        case "groups":
          return list(`/courses/${c}/groups`, {}, ["id", "name", "members_count", "group_category_id"]);
        case "group_categories":
          return list(`/courses/${c}/group_categories`, {}, ["id", "name", "self_signup", "group_limit"]);
        case "files":
          return list(`/courses/${c}/files`, { search_term: a.search_term }, ["id", "display_name", "size", "content-type", "folder_id", "locked", "hidden"]);
        case "events":
          return list(`/calendar_events`, { context_codes: [`course_${a.course_id}`], type: "event", start_date: a.start_date, end_date: a.end_date }, ["id", "title", "start_at", "end_at", "location_name", "all_day"]);
        case "assignment_groups":
          return list(`/courses/${c}/assignment_groups`, {}, ["id", "name", "position", "group_weight"]);
        case "syllabus": {
          const { data } = await canvasReq(env, `/courses/${c}`, { query: { include: ["syllabus_body"] } });
          const b = String(data.syllabus_body || "");
          return { length: b.length, syllabus_body: trunc(b, 8000) };
        }
        case "settings": {
          const [{ data: course }, { data: settings }] = await Promise.all([canvasReq(env, `/courses/${c}`), canvasReq(env, `/courses/${c}/settings`)]);
          return { course: pick(course, COURSE_READ), settings };
        }
        case "late_policy":
          try {
            const { data } = await canvasReq(env, `/courses/${c}/late_policy`);
            return data.late_policy || data;
          } catch (e) {
            if (/Canvas 404/.test(String(e.message))) return { late_policy: null };
            throw e;
          }
        case "tabs":
          return list(`/courses/${c}/tabs`, {}, ["id", "label", "position", "hidden", "visibility", "type"]);
        case "grading_standards":
          return list(`/courses/${c}/grading_standards`, {}, ["id", "title", "context_type", "grading_scheme"]);
        case "outcomes": {
          const [links, groups] = await Promise.all([
            canvasAll(env, `/courses/${c}/outcome_group_links`, { outcome_style: "full" }),
            canvasAll(env, `/courses/${c}/outcome_groups`),
          ]);
          return {
            groups: groups.items.map((g) => ({ id: g.id, title: g.title, parent: g.parent_outcome_group?.id })),
            outcomes: links.items.map((l) => ({
              id: l.outcome?.id, title: l.outcome?.title, group_id: l.outcome_group?.id,
              mastery_points: l.outcome?.mastery_points, points_possible: l.outcome?.points_possible,
              calculation_method: l.outcome?.calculation_method,
            })),
          };
        }
        case "question_banks":
          return list(`/question_banks`, { context_type: "Course", context_id: a.course_id, include_question_count: true }, ["id", "title", "context_type", "context_id", "question_count"]);
        case "bank_questions": {
          requireArgs(a, ["bank_id"]);
          const { items } = await canvasAll(env, `/question_banks/${enc(a.bank_id)}/questions`);
          return { items: items.map((q) => ({ id: q.id, name: q.question_name, type: q.question_type, points: q.points_possible, text: trunc(stripHtml(q.question_text), 200) })) };
        }
        case "peer_reviews":
          requireArgs(a, ["assignment_id"]);
          return list(`/courses/${c}/assignments/${enc(a.assignment_id)}/peer_reviews`, {}, ["id", "assessor_id", "user_id", "asset_id", "workflow_state"]);
        case "page_revisions":
          requireArgs(a, ["page_url"]);
          return list(`/courses/${c}/pages/${enc(a.page_url)}/revisions`, {}, ["revision_id", "updated_at", "latest", "edited_by"]);
        case "page_revision": {
          requireArgs(a, ["page_url"]);
          const { data } = await canvasReq(env, `/courses/${c}/pages/${enc(a.page_url)}/revisions/${enc(a.revision_id || "latest")}`);
          return { ...pick(data, ["revision_id", "title", "updated_at", "latest"]), body: trunc(String(data.body || ""), 6000) };
        }
        case "quiz_questions": {
          requireArgs(a, ["quiz_id"]);
          const { items } = await canvasAll(env, `/courses/${c}/quizzes/${enc(a.quiz_id)}/questions`);
          return {
            items: items.map((q) => ({
              id: q.id, position: q.position, name: q.question_name, type: q.question_type,
              points: q.points_possible, text: trunc(stripHtml(q.question_text), 300),
              answers: (q.answers || []).map((x) => ({ text: x.text ?? x.html, weight: x.weight })),
            })),
          };
        }
        default:
          throw new Error("Unknown kind.");
      }
    },
  },
  {
    name: "get_page",
    description: "Read one page (title, published state, HTML body). Use before editing a page.",
    inputSchema: {
      type: "object",
      properties: { course_id: idProp2("Canvas course id"), page_url: { type: "string", description: "Page slug from list_course_items" }, full: { type: "boolean", description: "Return up to 60,000 characters instead of 6,000" } },
      required: ["course_id", "page_url"],
    },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["course_id", "page_url"]);
      const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/pages/${enc(a.page_url)}`);
      const body = String(data.body || "");
      return { ...pick(data, ["url", "title", "published", "updated_at"]), body_length: body.length, body: trunc(body, a.full ? 60000 : 6000) };
    },
  },
  {
    name: "find_users",
    description: "Search for people by name, email or login so you can enrol them. Needs an account-admin token for site-wide search; otherwise searches the course.",
    inputSchema: {
      type: "object",
      properties: { search_term: { type: "string" }, account_id: idProp2("Optional account id"), course_id: idProp2("Optional fallback course") },
      required: ["search_term"],
    },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["search_term"]);
      return (await searchAccountUsers(env, a.search_term, a.account_id, a.course_id)).map(slimUser);
    },
  },

  /* ------------------------------ announcements ----------------------------- */
  {
    name: "create_announcement",
    description:
      "WRITES TO CANVAS. Canvas announcements go to students IMMEDIATELY (they have no draft state). So you must either set delayed_post_at (scheduled) or set confirm:true after the teacher explicitly said to post it now.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        title: { type: "string" },
        message: { type: "string", description: "Plain text or HTML" },
        message_blocks: blocksProp,
        theme: themeProp,
        css: { type: "string" },
        delayed_post_at: { type: "string", description: "ISO 8601 time to post it (keeps it from going out now)" },
        confirm: { type: "boolean", description: "true only if the teacher explicitly asked to post now" },
      },
      required: ["course_id", "title"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "title"]);
      if (!a.delayed_post_at && a.confirm !== true) {
        throw new Error("Not posted: announcements go live at once. Ask the teacher, then call again with confirm:true, or set delayed_post_at.");
      }
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/discussion_topics`, {
          method: "POST",
          body: defined({ title: a.title, message: htmlFrom(a, "message", "message_blocks"), is_announcement: true, delayed_post_at: a.delayed_post_at }),
        });
        return { id: data.id, title: data.title, url: data.html_url, delayed_post_at: data.delayed_post_at || null };
      } catch (e) { throw writeHint(e); }
    },
  },

  /* ------------------------------- discussions ------------------------------ */
  {
    name: "create_discussion",
    description: "WRITES TO CANVAS. Create a discussion topic (unpublished draft), optionally graded and optionally inside a module.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        title: { type: "string" },
        message: { type: "string", description: "Plain text or HTML" },
        message_blocks: blocksProp,
        theme: themeProp,
        css: { type: "string" },
        discussion_type: { type: "string", enum: ["threaded", "side_comment"] },
        require_initial_post: { type: "boolean", description: "Students must post before seeing replies" },
        delayed_post_at: { type: "string" },
        lock_at: { type: "string" },
        graded: { type: "object", description: "Optional: { points_possible, due_at, grading_type }", properties: { points_possible: { type: "number" }, due_at: { type: "string" }, grading_type: { type: "string" } } },
        ...moduleProps,
      },
      required: ["course_id", "title"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "title"]);
      const out = {};
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/discussion_topics`, {
          method: "POST",
          body: defined({
            title: a.title,
            message: htmlFrom(a, "message", "message_blocks"),
            discussion_type: a.discussion_type,
            require_initial_post: a.require_initial_post,
            delayed_post_at: a.delayed_post_at,
            lock_at: a.lock_at,
            published: false,
            assignment: a.graded
              ? defined({ name: a.title, points_possible: a.graded.points_possible, due_at: a.graded.due_at, grading_type: a.graded.grading_type || "points", submission_types: ["discussion_topic"] })
              : undefined,
          }),
        });
        Object.assign(out, { id: data.id, title: data.title, url: data.html_url, published: Boolean(data.published) });
        if (a.module_id) {
          out.module_item = await addItem(env, a.course_id, a.module_id, { type: "Discussion", title: a.title, content_id: data.id, indent: a.indent });
        }
        return out;
      } catch (e) {
        const err = writeHint(e);
        if (out.id) err.message += ` (The discussion WAS created: id ${out.id}.)`;
        throw err;
      }
    },
  },
  {
    name: "update_discussion",
    description: "WRITES TO CANVAS. Edit a discussion or announcement's title, message or dates. Does not change published state.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        topic_id: idProp2("Discussion/announcement id"),
        title: { type: "string" },
        message: { type: "string" },
        message_blocks: blocksProp,
        theme: themeProp,
        css: { type: "string" },
        delayed_post_at: { type: "string" },
        lock_at: { type: "string" },
        require_initial_post: { type: "boolean" },
      },
      required: ["course_id", "topic_id"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "topic_id"]);
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/discussion_topics/${enc(a.topic_id)}`, {
          method: "PUT",
          body: defined({ title: a.title, message: htmlFrom(a, "message", "message_blocks"), delayed_post_at: a.delayed_post_at, lock_at: a.lock_at, require_initial_post: a.require_initial_post }),
        });
        return { id: data.id, title: data.title, url: data.html_url, published: data.published };
      } catch (e) { throw writeHint(e); }
    },
  },

  /* ------------------------- editing existing content ------------------------ */
  {
    name: "update_page",
    description:
      "WRITES TO CANVAS. Rewrite an existing page's title and/or content (blocks or html). Note: if the page is published, students see the change immediately. Does not change published state.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        page_url: { type: "string", description: "Page slug" },
        title: { type: "string" },
        blocks: blocksProp,
        html: { type: "string" },
        css: { type: "string" },
        theme: themeProp,
      },
      required: ["course_id", "page_url"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "page_url"]);
      const body = a.blocks || a.html ? buildHtml(a) : undefined;
      if (!a.title && body === undefined) throw new Error("Nothing to change: give a title and/or blocks/html.");
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/pages/${enc(a.page_url)}`, {
          method: "PUT",
          body: { wiki_page: defined({ title: a.title, body }) },
        });
        return { page_url: data.url, title: data.title, url: data.html_url, published: Boolean(data.published) };
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "update_assignment",
    description:
      "WRITES TO CANVAS. Edit an existing assignment (name, description, points, submission types, dates, attempts). Can replace its rubric. If it is published, students see changes immediately. Does not change published state.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        assignment_id: idProp2("Assignment id"),
        name: { type: "string" },
        description: { type: "string" },
        description_blocks: blocksProp,
        theme: themeProp,
        css: { type: "string" },
        points_possible: { type: "number" },
        submission_types: { type: "array", items: { type: "string", enum: ["online_text_entry", "online_upload", "online_url", "media_recording", "on_paper", "none"] } },
        allowed_extensions: { type: "array", items: { type: "string" } },
        grading_type: { type: "string", enum: ["points", "percent", "letter_grade", "pass_fail", "not_graded"] },
        due_at: { type: "string" },
        unlock_at: { type: "string" },
        lock_at: { type: "string" },
        allowed_attempts: { type: "integer" },
        assignment_group_id: idProp2("Assignment group"),
        peer_reviews: peerProp,
        rubric: rubricProp,
      },
      required: ["course_id", "assignment_id"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "assignment_id"]);
      const fields = defined({
        name: a.name,
        description: htmlFrom(a, "description", "description_blocks"),
        points_possible: a.points_possible,
        submission_types: a.submission_types,
        allowed_extensions: a.allowed_extensions,
        grading_type: a.grading_type,
        due_at: a.due_at,
        unlock_at: a.unlock_at,
        lock_at: a.lock_at,
        allowed_attempts: a.allowed_attempts,
        assignment_group_id: a.assignment_group_id,
        ...peerFields(a.peer_reviews),
      });
      if (!Object.keys(fields).length && !a.rubric) throw new Error("Nothing to change.");
      try {
        const out = {};
        if (Object.keys(fields).length) {
          const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/assignments/${enc(a.assignment_id)}`, { method: "PUT", body: { assignment: fields } });
          Object.assign(out, { assignment_id: data.id, name: data.name, points_possible: data.points_possible, url: data.html_url, published: Boolean(data.published) });
        }
        if (a.rubric) out.rubric = await createRubric(env, a.course_id, a.assignment_id, a.rubric);
        return out;
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "update_quiz",
    description: "WRITES TO CANVAS. Edit a quiz's settings, title or description (not its questions; see add_quiz_questions / update_item kind quiz_question). Does not change published state.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        quiz_id: idProp2("Quiz id"),
        title: { type: "string" },
        description: { type: "string" },
        description_blocks: blocksProp,
        theme: themeProp,
        quiz_type: { type: "string", enum: ["assignment", "practice_quiz", "graded_survey", "survey"] },
        time_limit: { type: "integer" },
        allowed_attempts: { type: "integer" },
        shuffle_answers: { type: "boolean" },
        show_correct_answers: { type: "boolean" },
        due_at: { type: "string" },
      },
      required: ["course_id", "quiz_id"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "quiz_id"]);
      const fields = defined({
        title: a.title, description: htmlFrom(a, "description", "description_blocks"), quiz_type: a.quiz_type,
        time_limit: a.time_limit, allowed_attempts: a.allowed_attempts, shuffle_answers: a.shuffle_answers,
        show_correct_answers: a.show_correct_answers, due_at: a.due_at,
      });
      if (!Object.keys(fields).length) throw new Error("Nothing to change.");
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/quizzes/${enc(a.quiz_id)}`, { method: "PUT", body: { quiz: fields } });
        return { quiz_id: data.id, title: data.title, url: data.html_url, published: Boolean(data.published) };
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "add_quiz_questions",
    description: "WRITES TO CANVAS. Add up to 25 questions to an existing quiz (same question format as create_quiz).",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        quiz_id: idProp2("Quiz id"),
        group_id: idProp2("Optional: put these questions in a quiz group (create_quiz_group)"),
        questions: { type: "array", description: "Same format as create_quiz questions", items: { type: "object", properties: { type: { type: "string", enum: Object.keys(QTYPES) }, text: { type: "string" } }, required: ["type", "text"] } },
      },
      required: ["course_id", "quiz_id", "questions"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "quiz_id"]);
      if (!Array.isArray(a.questions) || !a.questions.length) throw new Error("Provide questions.");
      if (a.questions.length > 25) throw new Error("Max 25 questions per call.");
      const mapped = a.questions.map(mapQuestion);
      if (a.group_id) mapped.forEach((q) => { q.quiz_group_id = a.group_id; });
      let done = 0;
      try {
        done = await postQuestions(env, a.course_id, a.quiz_id, mapped);
        return { quiz_id: a.quiz_id, questions_added: done };
      } catch (e) {
        const err = writeHint(e);
        err.message += ` (${done} of ${mapped.length} questions were added before the error.)`;
        throw err;
      }
    },
  },
  {
    name: "update_item",
    description:
      "WRITES TO CANVAS. Edit a module, module_item, quiz_question, event (calendar) or section by id. `fields` depends on kind: module {name, position, unlock_at, require_sequential_progress, prerequisite_module_ids}; module_item (needs module_id) {title, position, indent, new_tab, external_url, module_id to MOVE it}; quiz_question (needs quiz_id) uses the create_quiz question format and replaces the question; event {title, description, start_at, end_at, location_name, all_day}; section {name, start_at, end_at}.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        kind: { type: "string", enum: ["module", "module_item", "quiz_question", "event", "section"] },
        id: idProp2("Id of the thing to edit"),
        module_id: idProp2("Needed for module_item"),
        quiz_id: idProp2("Needed for quiz_question"),
        fields: { type: "object" },
      },
      required: ["course_id", "kind", "id", "fields"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "kind", "id", "fields"]);
      const c = enc(a.course_id), id = enc(a.id), f = a.fields || {};
      let path, body;
      switch (a.kind) {
        case "module":
          path = `/courses/${c}/modules/${id}`;
          body = { module: pickKeys(f, ["name", "position", "unlock_at", "require_sequential_progress", "prerequisite_module_ids"]) };
          break;
        case "module_item":
          requireArgs(a, ["module_id"]);
          path = `/courses/${c}/modules/${enc(a.module_id)}/items/${id}`;
          body = { module_item: pickKeys(f, ["title", "position", "indent", "new_tab", "external_url", "module_id"]) };
          if (body.module_item.external_url) body.module_item.external_url = safeUrl(body.module_item.external_url);
          break;
        case "quiz_question":
          requireArgs(a, ["quiz_id"]);
          path = `/courses/${c}/quizzes/${enc(a.quiz_id)}/questions/${id}`;
          body = { question: mapQuestion(f, 0) };
          break;
        case "event":
          path = `/calendar_events/${id}`;
          body = { calendar_event: pickKeys(f, ["title", "description", "start_at", "end_at", "location_name", "all_day"]) };
          break;
        case "section":
          path = `/sections/${id}`;
          body = { course_section: pickKeys(f, ["name", "start_at", "end_at"]) };
          break;
        default:
          throw new Error("Unknown kind.");
      }
      if (a.kind !== "quiz_question" && !Object.keys(Object.values(body)[0]).length) throw new Error("fields had nothing this kind can change.");
      try {
        const { data } = await canvasReq(env, path, { method: "PUT", body });
        return { updated: a.kind, ...pick(data || {}, ["id", "name", "title", "position", "indent", "start_at", "end_at"]) };
      } catch (e) { throw writeHint(e); }
    },
  },

  /* --------------------------------- delete --------------------------------- */
  {
    name: "delete_item",
    description:
      "WRITES TO CANVAS, HARD TO UNDO. Delete a module, module_item, page, assignment, quiz, quiz_question, discussion/announcement, event, file, section, group or group_category. Ask the teacher first and name exactly what will be deleted; then call with confirm:true. Courses cannot be deleted here.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        kind: { type: "string", enum: Object.keys(DELETE_PATHS) },
        id: idProp2("Id (page slug for pages)"),
        module_id: idProp2("Needed for module_item"),
        quiz_id: idProp2("Needed for quiz_question"),
        confirm: { type: "boolean", description: "Must be true, only after the teacher explicitly agreed" },
      },
      required: ["course_id", "kind", "id", "confirm"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    run: async (env, a) => {
      guardWrite(env);
      guardDelete(env);
      requireArgs(a, ["course_id", "kind", "id"]);
      if (a.confirm !== true) throw new Error("Not deleted: tell the teacher exactly what will be deleted, get a yes, then call again with confirm:true.");
      const build = DELETE_PATHS[a.kind];
      if (!build) throw new Error("Unknown kind.");
      if (a.kind === "module_item") requireArgs(a, ["module_id"]);
      if (a.kind === "quiz_question") requireArgs(a, ["quiz_id"]);
      try {
        await canvasReq(env, build(enc(a.course_id), enc(a.id), a), { method: "DELETE" });
        return { deleted: a.kind, id: a.id };
      } catch (e) { throw writeHint(e); }
    },
  },

  /* ------------------------------ people & groups ----------------------------- */
  {
    name: "enroll_users",
    description:
      "WRITES TO CANVAS. Enrol up to 25 people in a course. Each entry is { user_id } or { search } (name/email/login; must match exactly one person). Role default student. Enrolments are active straight away and no email is sent.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        users: { type: "array", items: { type: "object", properties: { user_id: idProp2("Canvas user id"), search: { type: "string" } } } },
        role: { type: "string", enum: Object.keys(ROLE_TYPES) },
        section_id: idProp2("Optional section"),
        notify: { type: "boolean", description: "Send Canvas's email notification (default false)" },
      },
      required: ["course_id", "users"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "users"]);
      if (!Array.isArray(a.users) || !a.users.length) throw new Error("Provide users.");
      if (a.users.length > 25) throw new Error("Max 25 people per call.");
      const type = ROLE_TYPES[a.role || "student"];
      if (!type) throw new Error("Unknown role.");
      const results = [];
      for (const u of a.users) {
        const label = u.user_id || u.search;
        try {
          let uid = u.user_id;
          let name;
          if (!uid) {
            if (!u.search) throw new Error("Needs user_id or search.");
            const found = await searchAccountUsers(env, u.search, null, a.course_id);
            if (found.length !== 1) throw new Error(found.length ? `${found.length} people match, be more specific` : "nobody matched");
            uid = found[0].id;
            name = found[0].name;
          }
          const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/enrollments`, {
            method: "POST",
            body: { enrollment: defined({ user_id: uid, type, enrollment_state: "active", course_section_id: a.section_id, notify: a.notify === true }) },
          });
          results.push({ ok: true, user_id: uid, name, enrollment_id: data.id });
        } catch (e) {
          results.push({ ok: false, who: label, error: trunc(String(e.message || e), 200) });
        }
      }
      return { enrolled: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
    },
  },
  {
    name: "remove_enrollment",
    description:
      "WRITES TO CANVAS. Remove someone from a course. task: conclude (default, keeps their work, reversible), deactivate, or delete (permanent). Ask the teacher first, then confirm:true.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        enrollment_id: idProp2("From list_course_items kind people"),
        task: { type: "string", enum: ["conclude", "deactivate", "delete"] },
        confirm: { type: "boolean" },
      },
      required: ["course_id", "enrollment_id", "confirm"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "enrollment_id"]);
      if (a.task === "delete") guardDelete(env);
      if (a.confirm !== true) throw new Error("Not done: ask the teacher, then call again with confirm:true.");
      try {
        await canvasReq(env, `/courses/${enc(a.course_id)}/enrollments/${enc(a.enrollment_id)}`, { method: "DELETE", query: { task: a.task || "conclude" } });
        return { removed: a.enrollment_id, task: a.task || "conclude" };
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "create_user",
    description:
      "WRITES TO CANVAS. Create a new user account (needs an account-admin token). No password is set here: Canvas emails them to set one (email must be working on your Canvas).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        email: { type: "string" },
        login_id: { type: "string", description: "Defaults to the email" },
        send_confirmation: { type: "boolean", description: "Email the registration link (default true)" },
        account_id: idProp2("Optional account id"),
      },
      required: ["name", "email"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["name", "email"]);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a.email)) throw new Error("That email address looks wrong.");
      const acct = a.account_id || env.CANVAS_ACCOUNT_ID || "1";
      try {
        const { data } = await canvasReq(env, `/accounts/${enc(acct)}/users`, {
          method: "POST",
          body: {
            user: { name: a.name },
            pseudonym: { unique_id: a.login_id || a.email, send_confirmation: a.send_confirmation !== false },
            communication_channel: { type: "email", address: a.email, skip_confirmation: false },
          },
        });
        return slimUser(data);
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "create_section",
    description: "WRITES TO CANVAS. Create a section in a course.",
    inputSchema: {
      type: "object",
      properties: { course_id: idProp2("Canvas course id"), name: { type: "string" }, start_at: { type: "string" }, end_at: { type: "string" } },
      required: ["course_id", "name"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "name"]);
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/sections`, {
          method: "POST",
          body: { course_section: defined({ name: a.name, start_at: a.start_at, end_at: a.end_at }) },
        });
        return pick(data, ["id", "name", "start_at", "end_at"]);
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "create_group_category",
    description: "WRITES TO CANVAS. Create a group set (e.g. 'Project teams'), optionally with N empty groups already made.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        name: { type: "string" },
        self_signup: { type: "string", enum: ["enabled", "restricted"], description: "Let students join groups themselves" },
        group_limit: { type: "integer", description: "Max members per group" },
        create_group_count: { type: "integer", description: "Make this many empty groups" },
      },
      required: ["course_id", "name"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "name"]);
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/group_categories`, {
          method: "POST",
          body: defined({ name: a.name, self_signup: a.self_signup, group_limit: a.group_limit, create_group_count: a.create_group_count }),
        });
        return pick(data, ["id", "name", "self_signup", "group_limit"]);
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "create_groups",
    description: "WRITES TO CANVAS. Create named groups inside a group set (up to 20).",
    inputSchema: {
      type: "object",
      properties: { group_category_id: idProp2("From create_group_category / list_course_items group_categories"), names: { type: "array", items: { type: "string" } } },
      required: ["group_category_id", "names"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["group_category_id", "names"]);
      if (!Array.isArray(a.names) || !a.names.length || a.names.length > 20) throw new Error("Give 1-20 names.");
      const made = [];
      try {
        for (const name of a.names) {
          const { data } = await canvasReq(env, `/group_categories/${enc(a.group_category_id)}/groups`, { method: "POST", body: { name } });
          made.push(pick(data, ["id", "name"]));
        }
        return { groups: made };
      } catch (e) {
        const err = writeHint(e);
        err.message += ` (${made.length} groups were created before the error.)`;
        throw err;
      }
    },
  },
  {
    name: "add_group_members",
    description: "WRITES TO CANVAS. Put students into groups. Up to 40 memberships per call.",
    inputSchema: {
      type: "object",
      properties: {
        groups: { type: "array", items: { type: "object", properties: { group_id: idProp2("Group id"), user_ids: { type: "array", items: { type: ["string", "integer"] } } }, required: ["group_id", "user_ids"] } },
      },
      required: ["groups"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      if (!Array.isArray(a.groups) || !a.groups.length) throw new Error("Provide groups.");
      const total = a.groups.reduce((t, g) => t + (g.user_ids?.length || 0), 0);
      if (!total || total > 40) throw new Error("Give between 1 and 40 memberships per call.");
      const results = [];
      for (const g of a.groups) {
        for (const uid of g.user_ids || []) {
          try {
            await canvasReq(env, `/groups/${enc(g.group_id)}/memberships`, { method: "POST", body: { user_id: uid } });
            results.push({ ok: true, group_id: g.group_id, user_id: uid });
          } catch (e) {
            results.push({ ok: false, group_id: g.group_id, user_id: uid, error: trunc(String(e.message || e), 160) });
          }
        }
      }
      return { added: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results: results.filter((r) => !r.ok) };
    },
  },

  /* ------------------------------ files & calendar ----------------------------- */
  {
    name: "upload_file",
    description:
      "WRITES TO CANVAS. Upload a file to a course's Files (up to 10 MB). Give the content as `text` (html, csv, txt, md...), `content_base64`, or a public https `url`. Optionally add it to a module.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        name: { type: "string", description: "File name with extension, e.g. handout.pdf" },
        text: { type: "string" },
        content_base64: { type: "string" },
        url: { type: "string", description: "Public https link to fetch the file from" },
        content_type: { type: "string" },
        folder_path: { type: "string", description: "Default /" },
        on_duplicate: { type: "string", enum: ["rename", "overwrite"] },
        ...moduleProps,
      },
      required: ["course_id", "name"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      try {
        const file = await uploadToCanvas(env, a);
        const out = { file_id: file.id, name: file.display_name || a.name, size: file.size, url: file.url };
        if (a.module_id) out.module_item = await addItem(env, a.course_id, a.module_id, { type: "File", title: out.name, content_id: file.id, indent: a.indent });
        return out;
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "create_event",
    description: "WRITES TO CANVAS. Add a calendar event to a course, optionally repeating.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        title: { type: "string" },
        start_at: { type: "string", description: "ISO 8601" },
        end_at: { type: "string", description: "ISO 8601" },
        description: { type: "string" },
        location_name: { type: "string" },
        all_day: { type: "boolean" },
        repeat: { type: "object", description: "{ frequency: 'daily'|'weekly'|'monthly', count: number of extra repeats (max 52) }", properties: { frequency: { type: "string", enum: ["daily", "weekly", "monthly"] }, count: { type: "integer" } } },
      },
      required: ["course_id", "title", "start_at"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "title", "start_at"]);
      const ev = defined({
        context_code: `course_${a.course_id}`, title: a.title, start_at: a.start_at, end_at: a.end_at,
        description: a.description ? plainToHtml(a.description) : undefined, location_name: a.location_name, all_day: a.all_day,
      });
      if (a.repeat) {
        const count = Math.min(Math.max(Number(a.repeat.count) || 0, 1), 52);
        ev.duplicates = { count, interval: 1, frequency: a.repeat.frequency || "weekly" };
      }
      try {
        const { data } = await canvasReq(env, "/calendar_events", { method: "POST", body: { calendar_event: ev } });
        const first = Array.isArray(data) ? data[0] : data;
        return { ...pick(first || {}, ["id", "title", "start_at", "end_at", "html_url"]), repeats_created: a.repeat ? ev.duplicates.count : 0 };
      } catch (e) { throw writeHint(e); }
    },
  },

  /* ------------------------------ publish a whole module ------------------------------ */
  {
    name: "publish_module",
    description:
      "WRITES TO CANVAS, GOES LIVE. Publish a module and (by default) every item inside it so students can see it. Up to 40 items. ONLY when the teacher explicitly asked to publish; confirm:true required.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        module_id: idProp2("Module id"),
        include_items: { type: "boolean", description: "Also publish its items (default true)" },
        confirm: { type: "boolean" },
      },
      required: ["course_id", "module_id", "confirm"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "module_id"]);
      if (a.confirm !== true) throw new Error("Not done: ask the teacher whether to publish, then call again with confirm:true.");
      const c = enc(a.course_id), m = enc(a.module_id);
      try {
        await canvasReq(env, `/courses/${c}/modules/${m}`, { method: "PUT", body: { module: { published: true } } });
        const out = { module_published: true, items_published: 0, items_failed: [] };
        if (a.include_items !== false) {
          const { items } = await canvasAll(env, `/courses/${c}/modules/${m}/items`);
          if (items.length > 40) throw new Error(`Module has ${items.length} items (max 40). The module itself is published; publish items individually.`);
          for (const it of items) {
            try {
              await canvasReq(env, `/courses/${c}/modules/${m}/items/${enc(it.id)}`, { method: "PUT", body: { module_item: { published: true } } });
              out.items_published++;
            } catch (e) {
              out.items_failed.push({ title: it.title, error: trunc(String(e.message || e), 120) });
            }
          }
        }
        return out;
      } catch (e) { throw writeHint(e); }
    },
  },
];

/* ===================== v0.4: INSTRUCTIONS, HOME PAGE, COURSE AUDIT ===================== */

const HOME_VIEWS = ["wiki", "modules", "assignments", "syllabus", "feed"];
const HOME_LABEL = { wiki: "a page (front page)", modules: "Modules", assignments: "Assignments", syllabus: "Syllabus", feed: "Recent activity" };

const wordCount = (html) => stripHtml(String(html || "")).split(/\s+/).filter(Boolean).length;

function fullInstructions(env) {
  const extra = env.EXTRA_INSTRUCTIONS ? `\n\n## Extra instructions from this school\n\n${String(env.EXTRA_INSTRUCTIONS)}` : "";
  return `${INSTRUCTIONS_MD}${extra}`;
}

async function auditCourse(env, a) {
  requireArgs(a, ["course_id"]);
  const c = enc(a.course_id);
  const front = canvasReq(env, `/courses/${c}/front_page`).then((r) => r.data).catch(() => null);
  const [course, mods, pages, asg, quizzes, frontPage] = await Promise.all([
    canvasReq(env, `/courses/${c}`).then((r) => r.data),
    canvasAll(env, `/courses/${c}/modules`, { include: ["items"] }),
    canvasAll(env, `/courses/${c}/pages`, { include: ["body"] }),
    canvasAll(env, `/courses/${c}/assignments`),
    canvasAll(env, `/courses/${c}/quizzes`),
    front,
  ]);
  const issues = [];
  const add = (severity, where, problem) => issues.push({ severity, where, problem });

  // Home
  if (course.default_view !== "wiki") add("info", "Home", `Students land on ${HOME_LABEL[course.default_view] || course.default_view}. Use set_home_page to make a designed page the home.`);
  else if (!frontPage || !frontPage.url) add("fix", "Home", "Home is set to a page but no front page exists.");
  else if (frontPage.published === false) add("fix", "Home", `Front page "${frontPage.title}" is unpublished.`);

  // Modules
  if (!mods.items.length) add("fix", "Course", "The course has no modules.");
  let draftItems = 0;
  for (const m of mods.items) {
    const items = m.items || [];
    const real = items.filter((i) => i.type !== "SubHeader");
    if (!real.length) add("fix", `Module "${m.name}"`, "Module has no content items.");
    else if (real.length === 1) add("check", `Module "${m.name}"`, "Module has only one item. Does it need an overview, practice and assessment?");
    if (!items.some((i) => i.type === "Page")) if (real.length) add("check", `Module "${m.name}"`, "No page in this module (no overview or lesson text).");
    if (m.published === false) add("info", `Module "${m.name}"`, "Module is unpublished (students can't see it).");
    draftItems += items.filter((i) => i.published === false).length;
  }

  // Pages
  for (const p of pages.items) {
    const body = String(p.body || "");
    const words = wordCount(body);
    const where = `Page "${p.title}"`;
    if (/lorem ipsum|\bTODO\b|\bTBD\b|\[insert|add content here|placeholder/i.test(stripHtml(body))) add("fix", where, "Contains placeholder text.");
    if (words < 60) add("check", where, `Very short (${words} words).`);
    else if (words > 1500) add("check", where, `Very long (${words} words). Consider splitting it.`);
    if (words > 300 && !/<h[2-4]\b/i.test(body)) add("check", where, "Long page with no headings.");
    const imgs = body.match(/<img\b[^>]*>/gi) || [];
    const noAlt = imgs.filter((t) => !/\balt\s*=\s*"[^"]+"/i.test(t)).length;
    if (noAlt) add("fix", where, `${noAlt} image(s) without alt text.`);
    if (p.published === false) draftItems++;
  }

  // Assignments
  for (const x of asg.items) {
    const where = `Assignment "${x.name}"`;
    const graded = !["not_graded"].includes(x.grading_type) && !(x.submission_types || []).includes("none");
    if (graded && !(Number(x.points_possible) > 0)) add("fix", where, "Graded but worth 0 points.");
    if (wordCount(x.description) < 25) add("fix", where, "Instructions are missing or very short.");
    if (graded && !x.rubric?.length && !(x.quiz_id || x.discussion_topic)) add("check", where, "No rubric.");
    if (graded && !x.due_at && !x.quiz_id && !x.discussion_topic) add("info", where, "No due date.");
  }

  // Quizzes
  for (const q of quizzes.items) {
    const where = `Quiz "${q.title}"`;
    if (!(Number(q.question_count) > 0)) add("fix", where, "Quiz has no questions.");
    else if (q.quiz_type !== "survey" && Number(q.question_count) < 5) add("check", where, `Only ${q.question_count} question(s).`);
    if (q.quiz_type === "assignment" && !q.due_at) add("info", where, "Graded quiz with no due date.");
  }

  const order = { fix: 0, check: 1, info: 2 };
  issues.sort((x, y) => order[x.severity] - order[y.severity]);
  return {
    summary: {
      modules: mods.items.length,
      pages: pages.items.length,
      assignments: asg.items.length,
      quizzes: quizzes.items.length,
      unpublished_items: draftItems,
      to_fix: issues.filter((i) => i.severity === "fix").length,
      to_check: issues.filter((i) => i.severity === "check").length,
    },
    issues: issues.slice(0, 60),
    truncated: issues.length > 60,
  };
}

const V4_TOOLS = [
  {
    name: "get_instructions",
    description:
      "READ THIS FIRST, once per conversation, before creating, editing or planning any course content. It is the quality standard for school-level courses (what to ask, structure, writing, assignments, quizzes, safety).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: async (env) => ({ instructions: fullInstructions(env) }),
  },
  {
    name: "audit_course",
    description:
      "Read-only quality check of a course: empty or thin modules, placeholder text, images without alt text, assignments without instructions or rubric, quizzes without questions, unpublished items, and home page problems. Run it after building and fix every 'fix' item.",
    inputSchema: { type: "object", properties: { course_id: idProp2("Canvas course id") }, required: ["course_id"] },
    annotations: { readOnlyHint: true },
    run: async (env, a) => auditCourse(env, a),
  },
  {
    name: "get_home",
    description: "Show what students see first when they open the course (home view, and the front page if it is a page).",
    inputSchema: { type: "object", properties: { course_id: idProp2("Canvas course id") }, required: ["course_id"] },
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      requireArgs(a, ["course_id"]);
      const c = enc(a.course_id);
      const { data: course } = await canvasReq(env, `/courses/${c}`);
      const out = { home_view: course.default_view, shows: HOME_LABEL[course.default_view] || course.default_view };
      if (course.default_view === "wiki") {
        try {
          const { data } = await canvasReq(env, `/courses/${c}/front_page`);
          out.page = pick(data, ["url", "title", "published"]);
        } catch {
          out.page = null;
        }
      }
      return out;
    },
  },
  {
    name: "set_home_page",
    description:
      "WRITES TO CANVAS, STUDENT-VISIBLE. Make any page the course home page, so opening the course opens that page. Canvas requires the front page to be published, so this PUBLISHES the page and changes what students see first. Ask the teacher, then confirm:true.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        page_url: { type: "string", description: "Page slug from create_page / list_course_items" },
        confirm: { type: "boolean", description: "true only after the teacher agreed to publish this page and make it the home page" },
      },
      required: ["course_id", "page_url", "confirm"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "page_url"]);
      if (a.confirm !== true) {
        throw new Error("Not done: this publishes the page and changes what students see first. Ask the teacher, then call again with confirm:true.");
      }
      const c = enc(a.course_id);
      const state = {};
      try {
        const { data: page } = await canvasReq(env, `/courses/${c}/pages/${enc(a.page_url)}`, {
          method: "PUT",
          body: { wiki_page: { front_page: true, published: true } },
        });
        Object.assign(state, { page_url: page.url, title: page.title, front_page: Boolean(page.front_page), page_published: Boolean(page.published) });
        const { data: course } = await canvasReq(env, `/courses/${c}`, { method: "PUT", body: { course: { default_view: "wiki" } } });
        state.home_view = course?.default_view || "wiki";
        state.course_published = course?.workflow_state === "available";
        if (!state.course_published) state.note = "The course itself is still unpublished, so students cannot open it yet.";
        return state;
      } catch (e) {
        const err = writeHint(e);
        if (state.page_url) err.message += ` (The page "${state.title}" WAS made the front page, but the course home view was not switched. Use set_home_view with wiki.)`;
        throw err;
      }
    },
  },
  {
    name: "set_home_view",
    description: "WRITES TO CANVAS. Choose what students see first when opening the course: wiki (the front page), modules, assignments, syllabus or feed. To make a particular page the home page use set_home_page instead.",
    inputSchema: {
      type: "object",
      properties: { course_id: idProp2("Canvas course id"), view: { type: "string", enum: HOME_VIEWS } },
      required: ["course_id", "view"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "view"]);
      if (!HOME_VIEWS.includes(a.view)) throw new Error(`view must be one of ${HOME_VIEWS.join(", ")}.`);
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}`, { method: "PUT", body: { course: { default_view: a.view } } });
        return { home_view: data?.default_view || a.view, shows: HOME_LABEL[a.view] };
      } catch (e) { throw writeHint(e); }
    },
  },
];

/* ===================== v0.5: SETTINGS, REQUIREMENTS, GROUPS, OUTCOMES, HISTORY, ANY-API ===================== */

const COURSE_READ = [
  "id", "name", "course_code", "workflow_state", "start_at", "end_at", "time_zone", "license", "is_public",
  "is_public_to_auth_users", "public_description", "default_view", "hide_final_grades",
  "apply_assignment_group_weights", "restrict_enrollments_to_course_dates", "grading_standard_id",
];
const COURSE_WRITE = [
  "name", "course_code", "start_at", "end_at", "time_zone", "license", "is_public", "is_public_to_auth_users",
  "public_description", "hide_final_grades", "apply_assignment_group_weights", "restrict_enrollments_to_course_dates",
];
const SETTINGS_WRITE = [
  "allow_student_discussion_topics", "allow_student_forum_attachments", "allow_student_discussion_editing",
  "allow_student_discussion_reporting", "allow_student_anonymous_discussion_topics", "filter_speed_grader_by_student_group",
  "hide_distribution_graphs", "hide_final_grades", "hide_sections_on_course_users_page", "lock_all_announcements",
  "restrict_student_future_view", "restrict_student_past_view", "show_announcements_on_home_page",
  "home_page_announcement_limit", "syllabus_course_summary", "usage_rights_required",
];
const REQ_TYPES = ["must_view", "must_submit", "must_contribute", "min_score", "must_mark_done", "none"];
const CALC_METHODS = ["decaying_average", "n_mastery", "latest", "highest", "average"];

const inRange = (n, lo, hi, label) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`${label} must be between ${lo} and ${hi}.`);
  return v;
};

/* ---------------------------- canvas_request guardrails ---------------------------- */

const CR_WRITE_PREFIXES = [
  "/courses/", "/sections/", "/groups/", "/group_categories/", "/calendar_events", "/files/", "/folders/",
  "/outcome_groups/", "/outcomes/", "/grading_standards",
];

function checkCanvasRequest(method, path, body) {
  if (!/^\/[A-Za-z0-9_\-./:%~@+]*$/.test(path) || path.includes("..") || path.includes("//")) {
    throw new Error("path must look like /courses/123/pages (no query string, no full URL). Use `query` for parameters.");
  }
  if (method === "GET") return;
  if (!CR_WRITE_PREFIXES.some((p) => path.startsWith(p))) {
    throw new Error("Blocked: changes are only allowed under courses, sections, groups, calendar events, files, folders and outcomes. Account-, user- and login-level changes are not available here.");
  }
  if (/^\/courses\/[^/]+\/reset_content/.test(path)) throw new Error("Blocked: that wipes the whole course.");
  if (/^\/courses\/[^/]+$/.test(path)) {
    if (method === "DELETE") throw new Error("Blocked: courses cannot be deleted here.");
    if (body?.course?.event) throw new Error("Blocked: publishing or concluding a course goes through set_published.");
  }
  if (/\/submissions(\/|$)/.test(path) && !/peer_reviews/.test(path)) {
    throw new Error("Blocked: marking and grades are handled in Assignment AI, not here.");
  }
}

/* ----------------------------------- tools ----------------------------------- */

const V5_TOOLS = [
  {
    name: "update_syllabus",
    description:
      "WRITES TO CANVAS. Replace the course syllabus (styled blocks, html or plain text). Read the current one first with list_course_items kind syllabus. If the course is published, students see the change at once.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        blocks: blocksProp,
        html: { type: "string" },
        text: { type: "string", description: "Plain text alternative" },
        css: { type: "string" },
        theme: themeProp,
      },
      required: ["course_id"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id"]);
      const body = a.blocks || a.html ? buildHtml(a) : a.text ? plainToHtml(a.text) : undefined;
      if (!body) throw new Error("Provide blocks, html or text.");
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}`, { method: "PUT", body: { course: { syllabus_body: body } } });
        return { updated: "syllabus", course_id: data.id, url: courseUrl(env, data.id, "/assignments/syllabus") };
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "update_course_settings",
    description:
      "WRITES TO CANVAS. Change course details and settings. `course`: name, course_code, start_at, end_at, time_zone, license, is_public, is_public_to_auth_users, public_description, hide_final_grades, apply_assignment_group_weights, restrict_enrollments_to_course_dates. `settings`: allow_student_discussion_topics, allow_student_forum_attachments, lock_all_announcements, restrict_student_future_view, restrict_student_past_view, show_announcements_on_home_page, home_page_announcement_limit, hide_distribution_graphs, hide_final_grades, syllabus_course_summary, usage_rights_required and similar. Making a course public needs confirm:true. Publishing is set_published, home is set_home_view.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        course: { type: "object" },
        settings: { type: "object" },
        confirm: { type: "boolean", description: "Required only when making the course public" },
      },
      required: ["course_id"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id"]);
      const c = enc(a.course_id);
      const course = pickKeys(a.course || {}, COURSE_WRITE);
      const settings = pickKeys(a.settings || {}, SETTINGS_WRITE);
      if (!Object.keys(course).length && !Object.keys(settings).length) throw new Error("Nothing to change. Check the field names in the description.");
      if ((course.is_public === true || course.is_public_to_auth_users === true) && a.confirm !== true) {
        throw new Error("Not done: this makes the course visible to people outside it. Ask the teacher, then call again with confirm:true.");
      }
      const out = {};
      try {
        if (Object.keys(course).length) {
          const { data } = await canvasReq(env, `/courses/${c}`, { method: "PUT", body: { course } });
          out.course = pick(data, COURSE_READ);
        }
        if (Object.keys(settings).length) {
          const { data } = await canvasReq(env, `/courses/${c}/settings`, { method: "PUT", body: settings });
          out.settings = pickKeys(data || {}, Object.keys(settings));
        }
        return out;
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "set_module_requirements",
    description:
      "WRITES TO CANVAS. Set how students move through a module: prerequisite modules, sequential progress, how many requirements are needed, and per-item completion requirements (must_view, must_submit, must_contribute, min_score with min_score, must_mark_done, or none to remove). Up to 30 items per call.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        module_id: idProp2("Module id"),
        require_sequential_progress: { type: "boolean", description: "Items must be done in order" },
        requirement_count: { type: "integer", description: "1 = students need only ONE requirement; omit for all" },
        prerequisite_module_ids: { type: "array", items: { type: ["string", "integer"] }, description: "Modules to finish first (replaces the list)" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { item_id: idProp2("Module item id"), type: { type: "string", enum: REQ_TYPES }, min_score: { type: "number" } },
            required: ["item_id", "type"],
          },
        },
      },
      required: ["course_id", "module_id"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "module_id"]);
      const items = a.items || [];
      if (items.length > 30) throw new Error("Max 30 items per call.");
      for (const it of items) {
        if (!REQ_TYPES.includes(it.type)) throw new Error(`Unknown requirement type "${it.type}".`);
        if (it.type === "min_score" && !(Number(it.min_score) >= 0)) throw new Error("min_score items need a min_score.");
      }
      const c = enc(a.course_id), m = enc(a.module_id);
      const moduleFields = pickKeys(a, ["require_sequential_progress", "requirement_count", "prerequisite_module_ids"]);
      if (!Object.keys(moduleFields).length && !items.length) throw new Error("Nothing to change.");
      const out = { module_updated: false, items_updated: 0, items_failed: [] };
      try {
        if (Object.keys(moduleFields).length) {
          await canvasReq(env, `/courses/${c}/modules/${m}`, { method: "PUT", body: { module: moduleFields } });
          out.module_updated = true;
        }
        for (const it of items) {
          try {
            const cr = it.type === "none" ? { type: "" } : defined({ type: it.type, min_score: it.type === "min_score" ? Number(it.min_score) : undefined });
            await canvasReq(env, `/courses/${c}/modules/${m}/items/${enc(it.item_id)}`, { method: "PUT", body: { module_item: { completion_requirement: cr } } });
            out.items_updated++;
          } catch (e) {
            out.items_failed.push({ item_id: it.item_id, error: trunc(String(e.message || e), 140) });
          }
        }
        return out;
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "save_assignment_group",
    description:
      "WRITES TO CANVAS. Create an assignment group (like 'Tests' or 'Homework'), or update one if group_id is given. Optional weight (percent) and rules (drop_lowest, drop_highest, never_drop). Move an assignment into a group with update_assignment.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        group_id: idProp2("Give to update an existing group"),
        name: { type: "string" },
        position: { type: "integer" },
        group_weight: { type: "number", description: "Percent of the final grade (only counts if weights are applied)" },
        drop_lowest: { type: "integer" },
        drop_highest: { type: "integer" },
        never_drop: { type: "array", items: { type: ["string", "integer"] }, description: "Assignment ids that are never dropped" },
      },
      required: ["course_id"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id"]);
      if (!a.group_id && !a.name) throw new Error("A new group needs a name.");
      const rules = defined({ drop_lowest: a.drop_lowest, drop_highest: a.drop_highest, never_drop: a.never_drop });
      const body = defined({
        name: a.name, position: a.position,
        group_weight: a.group_weight === undefined ? undefined : inRange(a.group_weight, 0, 100, "group_weight"),
        rules: Object.keys(rules).length ? rules : undefined,
      });
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/assignment_groups${a.group_id ? `/${enc(a.group_id)}` : ""}`, { method: a.group_id ? "PUT" : "POST", body });
        return pick(data, ["id", "name", "position", "group_weight", "rules"]);
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "set_group_weights",
    description:
      "WRITES TO CANVAS, CHANGES GRADES. Set the percentage weight of several assignment groups at once and switch weighting on or off. Weights must total 100 when applied. Ask the teacher first; confirm:true required.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        weights: { type: "array", items: { type: "object", properties: { group_id: idProp2("Group id"), weight: { type: "number" } }, required: ["group_id", "weight"] } },
        apply_weights: { type: "boolean", description: "Turn weighted grading on (default true)" },
        confirm: { type: "boolean" },
      },
      required: ["course_id", "weights", "confirm"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id"]);
      if (a.confirm !== true) throw new Error("Not done: weights change every student's final grade. Ask the teacher, then call again with confirm:true.");
      const w = a.weights || [];
      if (!w.length || w.length > 20) throw new Error("Give 1-20 weights.");
      const apply = a.apply_weights !== false;
      const total = w.reduce((t, x) => t + inRange(x.weight, 0, 100, "weight"), 0);
      if (apply && Math.abs(total - 100) > 0.01) throw new Error(`Weights total ${total}, but they must total 100.`);
      const done = [];
      try {
        for (const x of w) {
          await canvasReq(env, `/courses/${enc(a.course_id)}/assignment_groups/${enc(x.group_id)}`, { method: "PUT", body: { group_weight: Number(x.weight) } });
          done.push(x.group_id);
        }
        await canvasReq(env, `/courses/${enc(a.course_id)}`, { method: "PUT", body: { course: { apply_assignment_group_weights: apply } } });
        return { groups_updated: done.length, weights_applied: apply, total };
      } catch (e) {
        const err = writeHint(e);
        err.message += ` (${done.length} of ${w.length} group weights were set before the error.)`;
        throw err;
      }
    },
  },
  {
    name: "update_tabs",
    description:
      "WRITES TO CANVAS. Show/hide and reorder the course navigation menu (see list_course_items kind tabs for ids). Home cannot be hidden. Up to 20 tabs per call.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        tabs: { type: "array", items: { type: "object", properties: { tab_id: { type: "string" }, hidden: { type: "boolean" }, position: { type: "integer" } }, required: ["tab_id"] } },
      },
      required: ["course_id", "tabs"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "tabs"]);
      if (!Array.isArray(a.tabs) || !a.tabs.length || a.tabs.length > 20) throw new Error("Give 1-20 tabs.");
      const results = [];
      for (const t of a.tabs) {
        const body = defined({ hidden: t.hidden, position: t.position });
        if (!Object.keys(body).length) { results.push({ tab_id: t.tab_id, ok: false, error: "nothing to change" }); continue; }
        try {
          const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/tabs/${enc(t.tab_id)}`, { method: "PUT", body });
          results.push({ tab_id: t.tab_id, ok: true, ...pick(data, ["label", "position", "hidden"]) });
        } catch (e) {
          results.push({ tab_id: t.tab_id, ok: false, error: trunc(String(e.message || e), 140) });
        }
      }
      return { updated: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
    },
  },
  {
    name: "set_late_policy",
    description:
      "WRITES TO CANVAS, CHANGES GRADES. Create or update the course late policy: automatic deduction for missing work (default score) and late work (percent per day/hour, with a floor). Read it first with list_course_items kind late_policy. Ask the teacher; confirm:true required.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        missing_submission_deduction_enabled: { type: "boolean" },
        missing_submission_deduction: { type: "number", description: "Percent taken off a missing submission (100 = zero)" },
        late_submission_deduction_enabled: { type: "boolean" },
        late_submission_deduction: { type: "number", description: "Percent taken off per interval" },
        late_submission_interval: { type: "string", enum: ["day", "hour"] },
        late_submission_minimum_percent_enabled: { type: "boolean" },
        late_submission_minimum_percent: { type: "number", description: "Lowest score a late submission can drop to" },
        confirm: { type: "boolean" },
      },
      required: ["course_id", "confirm"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id"]);
      if (a.confirm !== true) throw new Error("Not done: a late policy changes student grades. Ask the teacher, then call again with confirm:true.");
      const p = pickKeys(a, [
        "missing_submission_deduction_enabled", "missing_submission_deduction", "late_submission_deduction_enabled",
        "late_submission_deduction", "late_submission_interval", "late_submission_minimum_percent_enabled", "late_submission_minimum_percent",
      ]);
      if (!Object.keys(p).length) throw new Error("Nothing to set.");
      for (const k of ["missing_submission_deduction", "late_submission_deduction", "late_submission_minimum_percent"]) {
        if (p[k] !== undefined) p[k] = inRange(p[k], 0, 100, k);
      }
      const c = enc(a.course_id);
      let exists = true;
      try {
        await canvasReq(env, `/courses/${c}/late_policy`);
      } catch (e) {
        if (/Canvas 404/.test(String(e.message))) exists = false;
        else throw e;
      }
      try {
        const { data } = await canvasReq(env, `/courses/${c}/late_policy`, { method: exists ? "PATCH" : "POST", body: { late_policy: p } });
        return data.late_policy || data;
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "set_grading_scheme",
    description:
      "WRITES TO CANVAS, CHANGES HOW GRADES DISPLAY. Create a grading scheme (for example A 80+, B 70+...) and, by default, use it for the course. scale is highest first, each with a minimum percent, ending at 0. Ask the teacher; confirm:true required.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        title: { type: "string" },
        scale: { type: "array", items: { type: "object", properties: { name: { type: "string" }, min_percent: { type: "number" } }, required: ["name", "min_percent"] } },
        use_for_course: { type: "boolean", description: "Default true" },
        confirm: { type: "boolean" },
      },
      required: ["course_id", "title", "scale", "confirm"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "title"]);
      if (a.confirm !== true) throw new Error("Not done: ask the teacher, then call again with confirm:true.");
      const s = a.scale || [];
      if (s.length < 2 || s.length > 20) throw new Error("A scale needs 2-20 grades.");
      s.forEach((x, i) => {
        if (!x.name) throw new Error(`Grade ${i + 1} needs a name.`);
        inRange(x.min_percent, 0, 100, `min_percent for ${x.name}`);
        if (i > 0 && !(Number(x.min_percent) < Number(s[i - 1].min_percent))) throw new Error("Scale must go from highest to lowest minimum percent, with no repeats.");
      });
      if (Number(s[s.length - 1].min_percent) !== 0) throw new Error("The last grade must start at 0 so every score gets a grade.");
      const c = enc(a.course_id);
      try {
        const { data } = await canvasReq(env, `/courses/${c}/grading_standards`, {
          method: "POST",
          body: { title: a.title, grading_scheme_entry: s.map((x) => ({ name: x.name, value: Number(x.min_percent) })) },
        });
        const out = { grading_standard_id: data.id, title: data.title, stored_scheme: data.grading_scheme };
        if (a.use_for_course !== false) {
          await canvasReq(env, `/courses/${c}`, { method: "PUT", body: { course: { grading_standard_id: data.id } } });
          out.used_for_course = true;
        }
        return out;
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "assign_peer_reviews",
    description:
      "WRITES TO CANVAS. Manually assign peer reviewers: pairs of { author_user_id, reviewer_user_id } (up to 20). The assignment must have peer reviews switched on (peer_reviews in create_assignment / update_assignment). For automatic assignment use peer_reviews.automatic instead.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        assignment_id: idProp2("Assignment id"),
        pairs: { type: "array", items: { type: "object", properties: { author_user_id: idProp2("Student whose work is reviewed"), reviewer_user_id: idProp2("Student who reviews") }, required: ["author_user_id", "reviewer_user_id"] } },
      },
      required: ["course_id", "assignment_id", "pairs"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "assignment_id", "pairs"]);
      if (!Array.isArray(a.pairs) || !a.pairs.length || a.pairs.length > 20) throw new Error("Give 1-20 pairs.");
      if (a.pairs.some((p) => String(p.author_user_id) === String(p.reviewer_user_id))) throw new Error("Nobody can review their own work.");
      const base = `/courses/${enc(a.course_id)}/assignments/${enc(a.assignment_id)}`;
      const results = [];
      for (const p of a.pairs) {
        try {
          const { data: sub } = await canvasReq(env, `${base}/submissions/${enc(p.author_user_id)}`);
          await canvasReq(env, `${base}/submissions/${enc(sub.id)}/peer_reviews`, { method: "POST", body: { user_id: p.reviewer_user_id } });
          results.push({ ok: true, author: p.author_user_id, reviewer: p.reviewer_user_id });
        } catch (e) {
          results.push({ ok: false, author: p.author_user_id, reviewer: p.reviewer_user_id, error: trunc(String(e.message || e), 140) });
        }
      }
      return { assigned: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok), };
    },
  },
  {
    name: "create_outcome",
    description:
      "WRITES TO CANVAS. Create a learning outcome in a course (default: root group; or give group_id, or new_group_title to make a group first). Ratings default to a 4-level scale with mastery at 3. Link an outcome to a rubric criterion with outcome_id in the rubric.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        title: { type: "string" },
        description: { type: "string" },
        group_id: idProp2("Outcome group id (see list_course_items kind outcomes)"),
        new_group_title: { type: "string", description: "Create this group under the root and put the outcome in it" },
        mastery_points: { type: "number" },
        calculation_method: { type: "string", enum: CALC_METHODS },
        calculation_int: { type: "integer", description: "Needed for decaying_average (1-99, default 65) and n_mastery (default 5)" },
        ratings: { type: "array", items: { type: "object", properties: { description: { type: "string" }, points: { type: "number" } }, required: ["description", "points"] } },
      },
      required: ["course_id", "title"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "title"]);
      const ratings = (a.ratings?.length ? a.ratings : [
        { description: "Exceeds expectations", points: 4 }, { description: "Meets expectations", points: 3 },
        { description: "Approaching", points: 2 }, { description: "Beginning", points: 1 },
      ]).map((r) => ({ description: String(r.description), points: Number(r.points) })).sort((x, y) => y.points - x.points);
      const mastery = a.mastery_points !== undefined ? Number(a.mastery_points) : ratings.length >= 3 ? ratings[1].points : ratings[0].points;
      if (mastery > ratings[0].points) throw new Error("mastery_points cannot be above the top rating.");
      const method = a.calculation_method || "decaying_average";
      if (!CALC_METHODS.includes(method)) throw new Error("Unknown calculation_method.");
      const calcInt = method === "decaying_average" ? a.calculation_int ?? 65 : method === "n_mastery" ? a.calculation_int ?? 5 : undefined;
      const c = enc(a.course_id);
      try {
        let gid = a.group_id;
        if (!gid) {
          const { data: root } = await canvasReq(env, `/courses/${c}/root_outcome_group`);
          gid = root.id;
          if (a.new_group_title) {
            const { data: g } = await canvasReq(env, `/courses/${c}/outcome_groups/${enc(root.id)}/subgroups`, { method: "POST", body: { title: a.new_group_title } });
            gid = g.id;
          }
        }
        const { data } = await canvasReq(env, `/courses/${c}/outcome_groups/${enc(gid)}/outcomes`, {
          method: "POST",
          body: defined({
            title: a.title,
            description: a.description ? plainToHtml(a.description) : undefined,
            mastery_points: mastery,
            ratings,
            calculation_method: method,
            calculation_int: calcInt,
          }),
        });
        const o = data.outcome || data;
        return { outcome_id: o.id, title: o.title, group_id: gid, mastery_points: o.mastery_points, calculation_method: o.calculation_method };
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "create_quiz_group",
    description:
      "WRITES TO CANVAS. Add a question group to a Classic quiz so each student gets a random pick: either from a question bank (assessment_question_bank_id, see list_course_items kind question_banks) or from questions you add with add_quiz_questions using group_id. Canvas's public API cannot create question banks themselves.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: idProp2("Canvas course id"),
        quiz_id: idProp2("Quiz id"),
        name: { type: "string" },
        pick_count: { type: "integer", description: "How many questions each student gets" },
        question_points: { type: "number", description: "Points per question in this group" },
        assessment_question_bank_id: idProp2("Optional: draw from this bank"),
      },
      required: ["course_id", "quiz_id", "name", "pick_count"],
    },
    annotations: WRITE,
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "quiz_id", "name", "pick_count"]);
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/quizzes/${enc(a.quiz_id)}/groups`, {
          method: "POST",
          body: { quiz_groups: [defined({ name: a.name, pick_count: Number(a.pick_count), question_points: a.question_points, assessment_question_bank_id: a.assessment_question_bank_id })] },
        });
        const g = (data.quiz_groups || [data])[0] || {};
        return pick(g, ["id", "name", "pick_count", "question_points", "assessment_question_bank_id"]);
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "revert_page",
    description:
      "WRITES TO CANVAS. Restore a page to an earlier version (see list_course_items kind page_revisions). If the page is published students see the old version at once; the current version stays in history. confirm:true required.",
    inputSchema: {
      type: "object",
      properties: { course_id: idProp2("Canvas course id"), page_url: { type: "string" }, revision_id: idProp2("Revision to restore"), confirm: { type: "boolean" } },
      required: ["course_id", "page_url", "revision_id", "confirm"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    run: async (env, a) => {
      guardWrite(env);
      requireArgs(a, ["course_id", "page_url", "revision_id"]);
      if (a.confirm !== true) throw new Error("Not done: ask the teacher, then call again with confirm:true.");
      try {
        const { data } = await canvasReq(env, `/courses/${enc(a.course_id)}/pages/${enc(a.page_url)}/revisions/${enc(a.revision_id)}`, { method: "POST" });
        return { reverted_to: data.revision_id ?? a.revision_id, title: data.title };
      } catch (e) { throw writeHint(e); }
    },
  },
  {
    name: "canvas_request",
    description:
      "ESCAPE HATCH for any Canvas REST action that has no dedicated tool (path is relative to /api/v1, e.g. /courses/12/pages). Prefer the dedicated tools. GET is read-only. POST/PUT/PATCH/DELETE need confirm:true and are limited to courses, sections, groups, calendar events, files, folders and outcomes. Blocked even with confirm: deleting courses, resetting content, grades/submissions, account/user/login changes. Say what you are about to change before calling.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
        path: { type: "string", description: "e.g. /courses/12/announcements" },
        query: { type: "object", description: "Query parameters; arrays are sent as name[]" },
        body: { type: "object", description: "JSON body" },
        all_pages: { type: "boolean", description: "GET only: follow pagination (up to 5 pages)" },
        confirm: { type: "boolean", description: "Required for anything except GET" },
      },
      required: ["method", "path"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    run: async (env, a) => {
      const method = String(a.method || "GET").toUpperCase();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Error("Unknown method.");
      const path = String(a.path || "");
      checkCanvasRequest(method, path, a.body);
      if (method !== "GET") {
        guardWrite(env);
        if (method === "DELETE") guardDelete(env);
        if (a.confirm !== true) throw new Error("Not done: this changes Canvas. Tell the teacher exactly what will change, get a yes, then call again with confirm:true.");
      }
      try {
        let data;
        if (method === "GET" && a.all_pages) {
          const r = await canvasAll(env, path, a.query || {}, 5);
          data = { items: r.items, truncated: r.truncated };
        } else {
          ({ data } = await canvasReq(env, path, { method, query: a.query, body: a.body }));
        }
        const text = JSON.stringify(data);
        return text && text.length > 20000 ? { truncated_at_chars: 20000, partial_json: text.slice(0, 20000) } : data ?? { ok: true };
      } catch (e) { throw method === "GET" ? e : writeHint(e); }
    },
  },
];

const ALL_TOOLS = [...TOOLS, ...CREATOR_TOOLS, ...V3_TOOLS, ...V4_TOOLS, ...V5_TOOLS];

/* ------------------------------- MCP layer ------------------------------- */

const INSTRUCTIONS =
  "Creator AI builds and manages Canvas courses. BEFORE creating, editing or planning anything, call get_instructions once and follow it: it is the school-quality standard (ask the teacher first, plan, build module by module, verify with audit_course). " +
  "Marking is done in Assignment AI, never here; grades are view-only. " +
  "Everything you create is a DRAFT. Never publish, post an announcement now, delete, remove people, create accounts or set the home page unless the teacher explicitly asked. " +
  "Find ids with list_courses, list_modules, list_course_items. Policies that change grades (late policy, grading scheme, group weights) and anything that goes live or deletes need the teacher's explicit yes (confirm:true). canvas_request is a last resort for actions with no dedicated tool.";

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
