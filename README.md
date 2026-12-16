# Creator AI

Remote [MCP](https://modelcontextprotocol.io) server that lets an AI assistant grade work **and build courses** in Canvas LMS. Runs on Cloudflare Workers. One file, zero dependencies.

## Making the AI better: INSTRUCTIONS.md

`INSTRUCTIONS.md` is the quality standard the AI must follow: what to ask the teacher first, how to plan, how to structure a course, how to write lessons, assignments, rubrics and quizzes, accessibility, safety, and how to check its own work. The AI is told to read it (the `get_instructions` tool) before building anything.

- **Change it:** open `INSTRUCTIONS.md` in your GitHub repo, click the pencil, edit, **Commit changes**. Cloudflare redeploys and the AI follows the new version.
- **School-specific extras without touching the file:** add a variable `EXTRA_INSTRUCTIONS` in Cloudflare (for example `Our school uses CAPS. Write in English and Afrikaans.`). It is added to the end.
- **Check its work:** `audit_course` is a read-only quality check (empty modules, placeholder text, images without alt text, assignments without instructions or rubric, quizzes without questions, unpublished items, home page problems).

## Tools

Creator AI **builds and manages** courses. It does **not** mark work: grades can only be *viewed* here. Marking and posting grades is Assignment AI's job.

**Viewing (read-only):** `get_instructions`, `audit_course`, `get_home`, `list_courses`, `list_assignments`, `get_assignment` (with rubric), `list_submissions`, `get_submission`, `get_course_grades`, `get_student_grades`, `list_modules`, `list_course_items` (pages, discussions, announcements, sections, people, groups, files, events, quiz questions...), `get_page`, `find_users`, `get_style_guide`.

**Building (everything is created as an unpublished draft):**

| Tool | Does |
|---|---|
| `create_course`, `create_module`, `add_module_item` | Course structure |
| `create_page` | Styled page from blocks (hero, steps, callouts, code, cards, tables...) |
| `create_assignment`, `add_rubric` | Assignment with styled description and optional graded rubric |
| `create_quiz`, `add_quiz_questions` | Classic quiz, 25 questions per call |
| `create_discussion` | Discussion, optionally graded, optionally in a module |
| `create_announcement` | Goes live at once in Canvas, so it needs `delayed_post_at` or `confirm:true` |
| `upload_file` | Upload to Course Files (10 MB) from text, base64 or a public https link |
| `create_event` | Calendar event, optionally repeating |
| `create_section`, `create_group_category`, `create_groups`, `add_group_members` | Sections and groups |
| `find_users`, `enroll_users`, `create_user` | People: enrol up to 25 per call, no emails by default |

**Editing:** `update_page`, `update_assignment`, `update_quiz`, `update_discussion`, and `update_item` (module, module item, quiz question, event, section). Editing never changes published state, but editing something that is already published changes what students see.

**Home page:** `set_home_page` makes any page the course home, so opening the course opens that page. Canvas requires a front page to be published, so this publishes the page and needs `confirm:true`. `set_home_view` switches the home to Modules, Assignments, Syllabus or Activity instead. `get_home` shows the current setting.

**Course setup and policies (v0.5):**

| Tool | Does |
|---|---|
| `update_syllabus` | Replace the syllabus with a designed page (read it first with `list_course_items` kind `syllabus`) |
| `update_course_settings` | Course name, code, dates, visibility, discussion and announcement settings. Making a course public needs `confirm:true` |
| `set_module_requirements` | Prerequisite modules, sequential progress, and per-item completion rules (view, submit, contribute, min score, mark done) |
| `save_assignment_group`, `set_group_weights` | Groups like Tests/Homework with drop rules, and percentage weights that must total 100 |
| `update_tabs` | Show, hide and reorder the course navigation menu |
| `set_late_policy`, `set_grading_scheme` | Late and missing work deductions; grading scale (A/B/C...). Both change grades, so both need `confirm:true` |
| `assign_peer_reviews` | Manual reviewer pairs. Peer review settings (automatic, count, anonymous) live on `create_assignment` / `update_assignment` as `peer_reviews` |
| `create_outcome` | Learning outcomes with ratings and mastery; rubric criteria can link to one with `outcome_id` |
| `create_quiz_group` | Random pick of questions per student, from a bank or from questions added with `group_id` |
| `revert_page` | Restore an earlier version of a page (history via `list_course_items` kind `page_revisions`) |
| `canvas_request` | **Escape hatch** for any other Canvas action. Reads are open. Changes need `confirm:true` and are limited to courses, sections, groups, calendar events, files, folders and outcomes. Blocked even with confirm: deleting courses, resetting content, grades/submissions, account/user/login changes |

More reads now live inside `list_course_items`: `syllabus`, `settings`, `late_policy`, `tabs`, `grading_standards`, `outcomes`, `question_banks`, `bank_questions`, `peer_reviews`, `page_revisions`, `page_revision`.

Canvas's public API can list question banks and their questions, but it cannot create a bank. Create the bank in Canvas, then have the AI draw from it with `create_quiz_group`.

**Going live and deleting (both need `confirm:true`, so the AI must ask you first):** `set_published`, `publish_module` (module plus its items), `set_home_page`, `delete_item`, `remove_enrollment` (defaults to *conclude*, which is reversible). Courses can't be deleted. Set `DISABLE_DELETE=true` to turn deleting off entirely.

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
| `CANVAS_ACCOUNT_ID` | optional, account for new courses and user search (default `1`) |
| `EXTRA_INSTRUCTIONS` | optional, school rules added to INSTRUCTIONS.md |
| `DISABLE_DELETE` | optional, `true` blocks delete tools |

5. Add a custom connector in your AI app pointing at `https://<worker>.workers.dev/mcp?key=<MCP_KEY>`.

Deploy from GitHub (as above). The AI's quality guide, `INSTRUCTIONS.md`, is a separate file that is bundled in during the build, so pasting `src/index.js` alone into the dashboard editor will not work.

## Security

- The key sits in the URL because some AI apps cannot send headers. Treat the URL like a password. Clients that can send headers may use `Authorization: Bearer <MCP_KEY>`.
- Grading and building tools write to Canvas. Use `READ_ONLY=true` while testing.
- 57 tools is a lot for an AI to carry around. If your AI app complains or gets confused, say what you want in plain words and it will pick the right one.
- Each tool call is its own Worker request. Quizzes are capped at 25 questions per call to stay inside the free plan's 50-subrequest limit.
- Creating courses needs a token from an account admin; creating content inside a course needs teacher rights.

## Roadmap

OAuth per user, New Quizzes support, shifting all due dates for a new term, copying a course, per-student due-date overrides, inbox messages.
