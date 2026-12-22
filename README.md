<p align="center"><img src="docs/banner.svg" width="100%" alt="Notion Brain: a diary of everything you do with Claude"></p>

# notion-brain

A [Claude Code](https://claude.com/claude-code) skill that keeps a **second brain in Notion** up to date with everything you do in Claude Code.

Every session becomes one row in a **Sessions** database, and the **Topic** page it belongs to gets a dated timeline entry, a refreshed "current state" and "next steps", and the decisions that were made. You end up with one living page per project, written for you to read later, plus dashboards of where your time went.

- **Covers every session on the machine**: it reads every transcript in `~/.claude/projects`, so CLI, desktop app and phone-started sessions across all projects.
- **Automatic**: a `UserPromptSubmit` hook notices finished, unsynced sessions and asks Claude to sync them at the end of your next turn. An optional scheduled task syncs every few hours even when you're not prompting.
- **Safe by default**: `brain.mjs` redacts keys, tokens, passwords and one-time codes before anything reaches the model or Notion. It never deletes Notion pages.
- **No dependencies**: one Node script (Node 18+), plus the Notion connector for Claude.

## How it works

```mermaid
flowchart LR
  T[~/.claude/projects/*.jsonl] --> B[brain.mjs<br/>index · digest · props]
  H[UserPromptSubmit hook] -->|"N sessions pending"| C[Claude + notion-brain skill]
  S[Scheduled task, optional] --> C
  B --> C
  C -->|Notion connector| N[🧠 Claude Brain<br/>Sessions + Topics]
  C -->|mark synced| ST[state.json]
```

`brain.mjs` does the bookkeeping with no network access: it summarises transcripts (prompts, files touched, active time with idle gaps removed, cost), groups forks of the same conversation, skips trivial sessions (`/usage`-only, empty, automated probes), and tracks what has already been synced. Claude does the judgement part: which topic a session belongs to, what came out of it, and how the topic page should change.

A session counts as finished once its last message is more than 30 minutes old. Sessions you continue later are synced again when they get new prompts.

## Install

1. **Copy the skill** into your Claude Code skills folder:

   ```sh
   git clone https://github.com/anvesh-pixel/notion-brain
   cp -r notion-brain/skills/notion-brain ~/.claude/skills/
   ```

2. **Connect Notion** to Claude (the Notion connector / MCP server) so Claude can create and edit pages.

3. **Set up the hub.** In Claude Code, say *"set up my notion brain"*. The skill's Setup section has Claude create the hub page, the `Topics` and `Sessions` databases with the right properties, and save their IDs to `~/.claude/notion-brain/config.json`. You'll be asked for your Areas (your main projects or life areas).

   To wire up an existing hub by hand instead:

   ```sh
   node ~/.claude/skills/notion-brain/scripts/brain.mjs config \
     hubUrl=https://www.notion.so/<hub-id> hubId=<hub-id> dataPageId=<data-page-id> \
     topicsDb=<topics-db-id> topicsDs=collection://<topics-data-source-id> \
     sessionsDb=<sessions-db-id> sessionsDs=collection://<sessions-data-source-id>
   ```

4. **Add the hook** to `~/.claude/settings.json` (merge it with any hooks you already have). See [`examples/settings-hook.json`](examples/settings-hook.json):

   ```json
   {
     "type": "command",
     "command": "node \"$HOME/.claude/skills/notion-brain/scripts/brain.mjs\" hook",
     "timeout": 10
   }
   ```

5. **First sync.** Say *"sync to notion"*. The first run works through your backlog 15 sessions at a time.

### Optional: scheduled auto-sync

The hook only fires when you send a prompt. To also sync on a timer, create a scheduled task in the Claude desktop app (for example every 3 hours) with the prompt in [`examples/auto-sync-prompt.md`](examples/auto-sync-prompt.md). Runs that find nothing pending stop after one quick check. `brain.mjs` recognises the task's own runs and never logs them as work.

## The Notion side

| Database | One row per | Key properties |
| --- | --- | --- |
| **Topics** | project or piece of work | Topic, Area, Status, Summary, Next step, Keywords, Paths, Links, Sessions (relation) |
| **Sessions** | Claude Code conversation (forks share a row) | Session, Date, Active hours, Prompts, Files changed, Source, Result, Area, Outcome, Project folder, Session ID, Topic (relation) |

Each topic page follows the same layout: a TL;DR callout, then 📍 Current state, ⏭️ Next steps, 🔁 How it ran (a small mermaid diagram), 📊 Time spent, 🧭 Timeline, 🧠 Decisions & why, 📁 Where things live.

## Commands

```text
node brain.mjs index   [--all] [--since YYYY-MM-DD] [--include-active] [--json]
node brain.mjs digest  <id|prefix>... [--full] [--max N]
node brain.mjs props   <id|prefix>...           ready-made Sessions row properties
node brain.mjs pending [--exclude <sid>] [--include-active] [--count]
node brain.mjs claim   --by <sid> [--exclude <sid>] [--limit N] [--include-active]
node brain.mjs mark    <id|prefix>... --status synced|skipped [--topic "Name"] [--url <notion-url>]
node brain.mjs mark    --json <file>            bulk mark: [{id,status,topic,url}]
node brain.mjs release --by <sid>
node brain.mjs current                          newest transcript
node brain.mjs config  [key=value ...]          read / set the Notion IDs
node brain.mjs hook                             UserPromptSubmit hook (JSON on stdin)
```

## Configuration

| Env var | Default | Purpose |
| --- | --- | --- |
| `NOTION_BRAIN_DISABLE` | unset | Set to `1` to silence the hook |
| `NOTION_BRAIN_DIR` | `~/.claude/notion-brain` | Where config, state and the index cache live |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Where Claude Code transcripts are read from |

Local files (all outside the repo): `config.json` (Notion IDs), `state.json` (what's synced, claims), `index-cache.json` (transcript summaries, keyed by file size).

## Privacy

Transcripts can contain anything you've pasted into Claude. `brain.mjs` redacts common secret formats (API keys, tokens, passwords, OTPs) from everything it prints, and the skill tells Claude never to copy credentials or personal details such as phone numbers into Notion. Redaction is pattern-based, so treat your Notion brain as private, and review it if you work with sensitive data.

## License

[MIT](LICENSE)

---

Made by [Anveshh](https://github.com/anvesh-pixel). See my other little helpers there.
