# Creator AI

Remote [MCP](https://modelcontextprotocol.io) server that lets an AI assistant grade work **and build courses** in Canvas LMS. Runs on Cloudflare Workers. One file, zero dependencies.

## Tools

**Grading:** `list_courses`, `list_assignments`, `get_assignment` (with rubric), `list_submissions` (marking-queue filter), `get_submission`, `get_course_grades`, `get_student_grades`, `grade_submission` (writes), `add_submission_comment` (writes).

**Building (v0.2):** everything is created as an **unpublished draft**.

| Tool | Does |
|---|---|
| `get_style_guide` | Block types and Canvas limits, read before styling |
| `list_modules` | See what already exists in a course |
| `create_course` | New draft course (needs a token that may create courses) |
| `create_module`, `add_module_item` | Modules, headers, links, and putting things inside them |
| `create_page` | Styled page from blocks (hero, steps, callouts, code, cards, tables...), optional custom CSS |
| `create_assignment` | Assignment with styled description and an optional graded rubric, optionally inside a module |
| `add_rubric` | Rubric on an existing assignment |
| `create_quiz` | Classic quiz with up to 25 questions (multiple choice/answers, true/false, short answer, essay) |
| `set_published` | The only way to go live. Requires `confirm:true`, so the AI must ask you first |

Pages use accessible inline-styled HTML (Canvas strips most layout CSS, so blocks avoid flex/grid/rounded corners and pick readable text colours automatically). Optional `css` goes in a `<style>` tag, which Canvas keeps when uploaded via the API but strips if someone re-saves the page in the Rich Content Editor.

Quizzes use Classic Quizzes, which is what a self-hosted Canvas has. New Quizzes is a separate Instructure service.

## Deploy (browser only)

1. In Canvas: **Account → Settings → New Access Token**.
2. Push this repo to GitHub.
3. Cloudflare dashboard: **Workers & Pages → Create → Import a repository** → pick this repo → Deploy.
4. Worker → **Settings → Variables and Secrets** → add as *Secrets*:

| Name | Value |
|---|---|
| `CANVAS_BASE_URL` | your Canvas URL, no trailing slash |
| `CANVAS_TOKEN` | the Canvas token |
| `MCP_KEY` | long random string protecting the endpoint |
| `READ_ONLY` | optional, `true` blocks every write |
| `CANVAS_ACCOUNT_ID` | optional, account for new courses (default `1`) |

5. Add a custom connector in your AI app pointing at `https://<worker>.workers.dev/mcp?key=<MCP_KEY>`.

Prefer not to use Git? Paste `src/index.js` into a new Worker in the dashboard editor instead.

## Security

- The key sits in the URL because some AI apps cannot send headers. Treat the URL like a password. Clients that can send headers may use `Authorization: Bearer <MCP_KEY>`.
- Grading and building tools write to Canvas. Use `READ_ONLY=true` while testing.
- Each tool call is its own Worker request. Quizzes are capped at 25 questions per call to stay inside the free plan's 50-subrequest limit.
- Creating courses needs a token from an account admin; creating content inside a course needs teacher rights.

## Roadmap

OAuth per user, bulk grading, editing existing pages and items, New Quizzes support.
