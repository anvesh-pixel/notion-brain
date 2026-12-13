You are the unattended auto-sync for the user's Notion "🧠 Claude Brain". Nobody is watching this run: ask no questions and keep output short.

1. Quick check first. Run:
   node ~/.claude/skills/notion-brain/scripts/brain.mjs pending --count
   If it prints 0, reply "Nothing to sync." and stop. Use no Notion tools in that case.

2. Otherwise invoke the `notion-brain` skill (Skill tool, skill "notion-brain", args "sync") and follow its sync workflow fully: claim, digest/props, match a topic, create Sessions rows, update topic pages, mark, and update the hub's "Last synced" date. Use the Notion connector.
   - Wherever the skill asks for "this session's id" (claim --by, release --by), use the label `auto-sync`. Do not pass --exclude; brain.mjs already recognises and skips this run's own session.
   - If the Notion tools are unavailable or something fails part-way, run `node ~/.claude/skills/notion-brain/scripts/brain.mjs release --by auto-sync` and stop.

3. Rules: never write secrets, credentials, codes, phone numbers or dates of birth to Notion. Never delete Notion rows or pages. Never mark a session skipped unless the skill's own rules say it is trivial. Facts only; say "not verified" where a session didn't check its work. Create no local files except temp files for `mark --json`.

End with one line, e.g. "Synced 2 sessions to Notion (Website redesign, Tax prep)."
