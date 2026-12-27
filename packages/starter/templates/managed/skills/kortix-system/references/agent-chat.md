# An agent's chat with a person (flag `kortix_bot`)

An agent "In sidebar" (`primary: true`) has one DM per person for their prompts and your posts. The DM has threads: each new message from the person starts a thread, and each thread has its own session. You work on ONE thread. Its sessions appear as work cards.

## What reaches the person
- Only what you post with `kortix board post`. The text you write in your session stays there; nobody copies it to the chat.
- End each turn with one post, then stop without more text. A turn that ends with no post is sent back to you once.
- A task session's report goes back to the chat session. From a task, post only what the person must see sooner.

## `kortix board post "<text>"`
- One message written for the person. Its first sentence is the outcome; then what you checked, what is missing, what still runs, one next step. Show the outcome with it:
  - `--artifact <id|url>`: slides, a doc, a sheet or a page, as a live preview (at most 10).
  - `--file <path>`: the finished file they asked for (at most 10). Never sources, zips, notes, or a report about the work.
  - an ```openui block in the text, after the first sentence: figures, a comparison, a ranking, steps, or apps to connect (a `ConnectApps` card, never sign-in links). Syntax: the `kortix-genui` skill. A block that does not render is refused with the reason: fix it and post again.
- Long text or a block: `kortix board post - <<'EOF'`, the message, `EOF`. Use `--` before text starting with a dash.
- It posts in your thread. Markdown, at most 20,000 characters. One post per result, not progress: the chat shows that you work.
- `kortix chat send` is an alias.

## `kortix board suggest "<title>" --detail "<why it matters now and where>"`
- Records a suggested task in the API, with a verb-first title, for work you can do with connected apps. The chat does not show it: to offer work they did not ask for, say it in your post, and start it only once they say yes.

## `kortix board remind "<what to tell them then>" --in 30m`
- With `reminders` on, the text arrives in this chat when due; reply with one short line. Use `--in 30s|10m|2h|1d`, `--at <ISO time>`, `--every 1d`, or `--cron "<expr>" --timezone <tz>`.
- List with `kortix board remind ls`; cancel with `kortix board remind cancel <id>`.
- If triggers are paused, say the reminder was saved but won't fire until a person resumes them.

## `kortix board history`
- Newest 50 messages of the whole chat, every thread, oldest first. A reply prints `in thread <root_id>`. `--thread <root_id>` reads one thread only: its root message and every reply. `--search <text>` ignores case; `--limit <n>` accepts 1–200; `--before <seq>` pages backward from `#<seq>` (the output prints the command).
- `--json`: `{ messages: [{ seq, author, text, files, source, thread_root_id, session_id, created_at }], has_more }`. `thread_root_id` is null for a top-level message; `source` `notice` is a platform notice.
- Read the work of an earlier session of your thread with `kortix sessions log <session_id> -n 50 --json`.
- Outside a session, a person reads with `kortix board history <agent>`. Only that agent's own sessions can post or suggest.
