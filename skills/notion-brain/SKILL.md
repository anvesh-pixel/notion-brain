---
name: notion-brain
description: Keep the user's Notion "🧠 Claude Brain" current. It logs every Claude Code session as one row in the Sessions DB and updates the matching Topic page with what changed. Use it when the UserPromptSubmit hook says sessions are pending, when the user says "sync to notion", "update my brain" or "log this in notion", when they ask what they worked on, or when they ask to set the brain up.
---

# notion-brain

The hub is a Notion page called **🧠 Claude Brain**. It holds dashboard charts and a Topics gallery, plus a `Data` page that contains two DBs:

- **Topics**: one living page per piece of work, e.g. "Website redesign".
- **Sessions**: one row per piece of work. Forks and moves share a row, and the row's `Session ID` lists every id, comma-joined.

The IDs live in `~/.claude/notion-brain/config.json` (`node $B config` prints them). Sync state is kept in `~/.claude/notion-brain/state.json`.

`B=~/.claude/skills/notion-brain/scripts/brain.mjs`. Run it with node; `node $B help` lists every command.

If `config.json` has no `hubUrl`, run **Setup** first.

## Setup (first run only)

Needs the Notion connector. Ask the user where the hub should live (or create it as a private page), then:

1. Create the hub page **🧠 Claude Brain** with a short intro callout and a line `**Last synced:** <date> · by Claude`.
2. Under it create a page **Data**, and in it two databases:
   - **Topics**: `Topic` (title), `Area` (select), `Status` (select: Idea, Active, Paused, Done, Dropped), `Summary`, `Next step`, `Keywords`, `Paths`, `Links` (text).
   - **Sessions**: `Session` (title), `Date` (date), `Active hours`, `Prompts`, `Files changed` (number), `Source` (select: Desktop, Phone, CLI, Automated), `Result` (select: Done, Partial, Blocked, Exploration, Q&A), `Area` (select, same options as Topics), `Outcome`, `Project folder`, `Session ID` (text), and `Topic` (relation to Topics, two-way, shown on Topics as `Sessions`).
   - Optional rollups on Topics: `Session count`, `Hours` (sum of Active hours), `First worked` / `Last worked` (earliest/latest Date).
   - Ask the user for their Area options (their main projects or life areas), and add a catch-all topic such as **Small tools & experiments**.
3. Save the IDs: `node $B config hubUrl=<url> hubId=<id> dataPageId=<id> topicsDb=<id> topicsDs=collection://<id> sessionsDb=<id> sessionsDs=collection://<id>`.
4. Optionally add dashboard views to the hub (sessions per week, hours per Area, a Topics gallery).

## Sync workflow (`sync [--exclude <current-session-id>]`)

1. **Claim.** Run `node $B claim --by <this-session-id> --exclude <this-session-id> --limit 15`. Claims stop two sessions from syncing the same work. Trivial sessions (`/usage`-only, empty, probes, auto-sync runs) are auto-skipped. A fork group comes back as a single primary.
2. **Read.** Run `node $B digest <id>...` for what was asked, done and decided, and `node $B props <id>...` for ready-made row properties (dates in local time, active hours, prompts, files, Source, Session ID).
3. **Match a topic.** Fetch Topics and compare the session against each topic's `Keywords`, `Paths` and `Summary`. A cwd under a project folder that a topic lists in `Paths` is a strong match.
   - If nothing fits and the work is substantial (more than ~20 min, or files changed), create a new Topic. Fill Area, Status, Summary, Keywords, Paths and Next step, and give the page the standard layout below.
   - If nothing fits and the work is small, use the catch-all topic.
4. **Create the Sessions row.** Use parent `data_source_id`, the props from step 2, and these fields:
   - `Area`: same options as the Topics Area.
   - `Result`: one of `Done`, `Partial`, `Blocked`, `Exploration`, `Q&A`.
   - `Outcome`: 1–2 plain sentences.
   - `Topic`: `[topicPageId]`.
   - Page `icon`: the Result emoji (✅ Done · 🟡 Partial · ⛔ Blocked · 🔭 Exploration · 💬 Q&A).
   - Page `content`: the **Session page body** below.

   Batch up to ~20 rows per create call.
5. **Update the topic page.** Fetch it, then make small `update_content` edits rather than replacing it:
   - Add a dated line at the top of **🧭 Timeline**.
   - Refresh **📍 Current state** and **⏭️ Next steps** (checkboxes).
   - Add a row to **📊 Time spent** if it's a new phase.
   - Add a callout to **🧠 Decisions & why** when a real decision was made.
   - Update the `Summary` / `Next step` / `Status` properties if they changed.
   - If the page still has the old layout (Current state and Next steps as plain stacked sections), convert it to the layout below while you're there.
6. **Mark.** Write `[{id,status:"synced",topic,url}]` to a temp file, then run `node $B mark --json <file>`. Use the row's `www.notion.so/<id>` url. Fork-group members are included automatically. To skip a session, use `node $B mark <id> --status skipped --reason "..."`.
7. **Hub.** Set the `Last synced:` date on the hub page to today. If you're running from the hook, end the reply with one short line such as "Synced 3 sessions to Notion (Website redesign, Tax prep)".

If something fails part-way, run `node $B release --by <this-session-id>`. That way a later turn can retry.

## Topic page layout

The page's stats (Status, Area, Freshness, Time bar, Session count, Last worked) are pinned under the title by the database layout, and its sessions show in a tab next to the content. Don't repeat those numbers in the body. Every topic page body follows this layout, in Notion-flavored Markdown:

````
<callout icon="🎯" color="blue_bg">
<b>TL;DR</b> — one or two sentences: what this is and where it stands.
</callout>

<columns>
<column ratio="58">
## 📍 Current state

- <b>Thing:</b> fact, with the exact file / URL / branch.
</column>
<column ratio="42">
## ⏭️ Next steps

<callout icon="👉" color="yellow_bg">
- [ ] The single most useful next action
- [ ] …
</callout>
</column>
</columns>

## 🔁 How it ran
(a small mermaid `flowchart LR` of the phases, 4–7 nodes)

## 📊 Time spent
| Phase | Dates | Hours |  |
| --- | --- | --- | --- |
| Phase name | 12 Nov | 2.0 | ████ |   (one █ per 0.5 h, max 10)

## 🧭 Timeline
- <date start="YYYY-MM-DD" /> — what happened (newest first)

## 🧠 Decisions & why
<callout icon="⚖️" color="purple_bg">
<b>The decision.</b> Why, in one line.
</callout>

## 📁 Where things live
- `path` or link, one per line
````

New topics also get a page `icon` (an emoji for the subject) and the Area's `cover`:

| Area | Cover |
| --- | --- |
| first area | `https://www.notion.so/images/page-cover/gradients_8.png` |
| …each Area gets its own `gradients_2` … `gradients_11` | |

Reuse the cover already used by other topics in the same Area (fetch one to check).

## Session page body

Short and scannable; the Outcome property already sits under the title.

````
<callout icon="🗣️" color="gray_bg">
<b>Asked:</b> the user's request in one line.
</callout>

### ✅ Done
- what was built, changed or answered (3–6 bullets, facts only)

### 📁 Files & links
- `path/to/file` · [link](url)   (omit the section if none)

### ⏭️ Left open
- anything unfinished or not verified   (omit if nothing)
````

Keep it visual and short. Write it for the user to read later, not as a transcript dump.

## Rules

- **Secrets never go to Notion.** brain.mjs already redacts keys, tokens, passwords and OTPs. Never un-redact them, and never copy credentials, codes or recovery info into a row or page, even when a transcript shows them. Write "account set up" rather than writing the value.
- Phone number, date of birth and similar personal details stay out unless the user has explicitly said to store them.
- Facts only. Write "deployed to a preview", not "deployed", unless it reached production. Write "not verified" when a session ended without checking.
- Do not ask the user questions during a hook-triggered sync. Finish their request first and sync last.
- Never delete Notion rows or pages. To fix a wrong row, update it and re-mark.

## Hook

The `UserPromptSubmit` entry in `~/.claude/settings.json` runs `node ~/.claude/skills/notion-brain/scripts/brain.mjs hook`. It speaks at most once per session, and only when other sessions are pending, more than 30 minutes since their last message, and unclaimed. To silence it, set the env var `NOTION_BRAIN_DISABLE=1`.
