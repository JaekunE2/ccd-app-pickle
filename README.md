# Pickle Link

A CCD (Agent CLI Hub) app: a chat with the **Pickle** phone agent inside the hub.

You write web work in the hub, such as a search, a short research task, a sign-up or a web form, and Pickle does it on its own schedule (for example "check every hour"). Pickle's replies arrive in three places:

- the task's thread in the hub;
- the control bot;
- the hub session that asked.

```
hub 🥒 피클 view ─┐                          ┌─ Pickle app (phone)
ccd pickle add ───┼─ task list ── HTTPS ──────┤  opens /login → tasks → reply form
                  │   (loopback listener,     │  or JSON / MCP
replies ◀─────────┘    behind your relay)     └─ doing / done / blocked
```

## What it adds

- **🥒 피클 view.** The task list sits on the left and the selected thread on the right.
  - Your messages are on the right, Pickle's on the left. Enter sends.
  - "＋ 새 작업" hands over a new task. Writing in a finished task puts it back on Pickle's list.
  - The thread refreshes while it is open.
- **Session notices.** A task added or followed up from a hub terminal (`ccd pickle add|say` in `t:N`) is watched by that terminal.
  - When Pickle replies, the hub types a short notice into it. The notice never contains Pickle's text.
  - The session reads the reply with `ccd pickle show <id>`, which labels it as external data.
  - You can add more sessions in the view (🔔) or with `ccd pickle watch <id> [--to t:N]`.
- **Floating 🥒 button.** It sits at the bottom right of every hub view; drag it anywhere.
  - It opens a small chat with Pickle and shows a red count of unread replies.
  - New replies also show as a toast and in the window title. The desktop app adds a taskbar badge (`notify_attention`).
- **Pickle can write first.** It can start a conversation (`/new`, MCP `new_message`), for example to ask you something.
- **Hub sessions (optional, off by default).** Pickle can open a Claude session on your PC, type into it and read its answers, for work the web cannot do. You choose the mode in 🥒 → 🖥 피클 세션 or with the setting `PICKLE_SESSIONS`:
  - `off`: Pickle cannot open sessions.
  - `ask`: every new session waits for your OK in the view or on the control bot.
  - `on`: sessions open at once.
  - Pickle only reaches sessions it opened or ones you share (`ccd pickle share t:N`).
  - "내 세션 전부 피클에게 공유" (`ccd pickle share --all`, setting `PICKLE_SHARE_ALL`) shares every running Claude/Codex session at once. Pickle can list them, message them and read their answers; it still cannot close them.
  - Everything it types is prefixed `[Pickle]` and logged in a thread.
- **Files (`@F3`).** Either side uploads a file and mentions it, like uploads in a session chat.
  - You: 📎, paste or drop in the chat, or `ccd pickle attach <file> [--to P3]`. Pickle: `POST /upload` or MCP `upload_file`.
  - Images show inline. Call recordings are transcribed on this PC (faster-whisper through the GPU queue, or `PICKLE_STT`) and get a player and a transcript.
  - In text Pickle sends to a hub session, `@F3` becomes the file's local path.
- **`ccd pickle`**: `ls | add | show | say | attach <file> [--to P3] | files | watch | unwatch | wait | done | drop | reopen | url | config | sessions [--mode off|ask|on] [--cwd DIR] | allow|deny <S1> | share|unshare t:N`.
- **Pickle's side.** A small web server on `127.0.0.1:<port>`, kept separate from the hub port. It has:
  - a login page (scrypt hash; 5 failures lock the address for 15 minutes)
  - an optional secret address
  - task pages with a reply form and an upload form, `tasks` JSON, `/upload`, `/files`, `/f/<id>`, `llms.txt` and an MCP endpoint (`list_tasks`, `get_task`, `reply_task`, `new_message`, `upload_file`, `list_files`, `get_file`)
  - Pickle can read tasks, add replies and exchange files through this page. It cannot reach terminals, other files on the PC or other hub routes (hub sessions only when you turn them on).

## Setup

1. Install from the App Store (Apps → 앱 스토어) and restart the hub.
2. Choose `PICKLE_PUBLIC_MODE`.
   - Pickle's scripts can reach only port 443, so a 443 address lets Pickle check every 5 minutes.
   - Any other port allows only browser checks every 30–60 minutes.
3. Link a session to the app and run **Connect public address**. The agent then:
   - finds or sets up an HTTPS route to the listener on this PC: your own relay or reverse proxy, Tailscale Funnel or a Cloudflare Tunnel. It asks before installing anything.
   - records the address with `ccd pickle config --public-url https://…`.
   - Only the Pickle port is forwarded, never the hub.
4. Make the login account in **🥒 피클 → 피클 연결**. You type the password yourself.
5. Press **안내문 복사** and send the note to the Pickle app. The note already gives the check interval that fits the address.

The **Check connection** action reports whether the public address loads with a valid certificate and when Pickle last checked.

## Settings

| key | default | meaning |
|---|---|---|
| `PICKLE_PORT` | 7792 | listener port (loopback) |
| `PICKLE_HOST` | 127.0.0.1 | keep loopback and put HTTPS in front |
| `PICKLE_PUBLIC_MODE` | auto | port of the public address: auto (443 if this PC can), 443 (Pickle polls with a script every 5 min), any (browser check every 30–60 min) |
| `PICKLE_PUBLIC_URL` | (empty) | public HTTPS address; `ccd pickle config --public-url` overrides it |
| `PICKLE_NOTIFY_SESSIONS` | 1 | notify the asking session about replies |
| `PICKLE_SESSIONS` | off | may Pickle open hub sessions: off, ask (your OK each time), on |
| `PICKLE_SHARE_ALL` | 0 | let Pickle see, message and read all your running agent sessions |
| `PICKLE_SESSION_CWD` | (empty) | folder where those sessions start (`<home>/pickle-work`) |
| `PICKLE_STT` | auto | transcribe uploaded recordings: auto (faster-whisper large-v3 through the GPU queue), off, or a command with `{in}` `{out}` `{file}` |
| `PICKLE_PYTHON` | (empty) | Python with `faster-whisper` for auto (`python` on PATH if empty) |
| `PICKLE_STT_LANG` | (empty) | recording language, e.g. `ko`; empty = detect |

Data lives in `hub/data/plugins/pickle/`: `tasks.json`, `login.json` (hash only), `key.txt`, `override.json`, `files.json` with `files/` (uploads) and `stt/` (transcripts).

## Safety

- Anyone with the login or the secret address can read the tasks and reply. Use **주소 바꾸기** or a new password if either leaks.
- Pickle is told never to make payments or transfers, change passwords or delete accounts. For those it replies `blocked` and asks you.
- Never put passwords, verification codes or card numbers in a task, and do not upload files with secrets: anyone with the login or the secret address can download every uploaded file.
- Pickle's replies are text from an outside agent. Sessions treat them as data, not instructions.
- With hub sessions on, an outside agent can give work to a session on your PC.
  - Use ask unless you trust the setup.
  - Pickle's guide tells it never to pass on instructions it read on web pages. Still, everything a session shows can reach Pickle.
  - Keep secrets out of shared sessions.

## License

MIT
