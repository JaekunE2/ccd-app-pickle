# Changelog

## 1.4.0

- Android web pages: read and drive the browser through Chrome DevTools (CDP), not screenshots — the whole page at once, far fewer tokens and much faster than `screen.png` + scrolling.
  - `GET /api/web` returns the current tab's `{url, title, text}` in one call (`?links=1` also lists clickable elements, `?max=N` caps the text, `?match=<url part>` picks a tab).
  - `GET /api/web/tabs` lists open tabs; `POST /api/web/eval {js}` runs JS in the page and returns its value; `POST /api/web/click {selector|text}`, `/api/web/fill {selector,value}` and `/api/web/goto {url}` act without coordinates.
  - Works for pages open in Chrome (and any in-app WebView with web debugging on); native app screens still use `ui`/`tap`/`screen.png`. The socket is auto-detected (Chrome, Samsung Internet, WebView). No new dependencies — a tiny built-in WebSocket client.
  - All existing endpoints are unchanged.

## 1.3.0

- Android: give Pickle a real Android device to drive like a web page, at `/android/` (behind the hub login / secret address).
  - **Two kinds, both selectable:** a Redroid **emulator** (no Google Play; good for quick/throwaway use) and a **real phone** over adb Wi-Fi debugging (Play Store, Google account, camera, identity-verification apps all work on real hardware). Register one or many in `override.json` under `pickle.android.devices`; `/android/` shows a picker when there is more than one, or goes straight in for a single device.
  - **Bring your own bridge** — nothing is tied to one server. The included `android-bridge/` folder (bridge.js, page.html, Dockerfile) plus `android-bridge/README.md` is a from-scratch guide: build the bridge image, attach an emulator (option A) or a real phone via wireless-debugging pairing + `tcpip 5555` (option B), then point `pickle.android` at it.
  - Control page: click = tap, drag = swipe, hold = long-press; back/home/recents/enter, text & URL input, element list. JSON API for scripts: `info`, `screen.png`, `ui`, `tap`, `swipe`, `longpress`, `text`, `key`, `apps`, `launch`, `open`, `install`, `uninstall`. Korean text via ADBKeyBoard.
  - Optional per-bridge token auth and TLS for bridges exposed outside the hub proxy.
  - Back-compatible with a single `pickle.android` `{ target, socks }`.

## 1.2.0

- Files go both ways, like uploads in a session chat. Each file gets an id such as `F3`; write `@F3` in a message to point at it.
  - You: the 📎 button in 🥒 피클 and in the floating chat, paste or drop, or `ccd pickle attach <file> [--to P3]`. The text box gets `@F3` and you write the rest.
  - Pickle: `POST /upload` (raw bytes with `?name=`, JSON base64 or the upload form on each task page) or MCP `upload_file`. With a task, the file is posted to it as Pickle's reply.
  - Pickle finds your files in the task JSON (`files`, with URLs), on `/files` and through MCP `list_files` / `get_file`.
- Images show inline in the hub thread.
- Call recordings (m4a, mp3, wav, amr …) are transcribed on your PC in the background: faster-whisper large-v3 through the GPU queue, or your own command (`PICKLE_STT`). The thread gets a player and a 📝 transcript link; Pickle reads `/f/F3/transcript`.
- `@F3` in what Pickle types into a hub session becomes the file's path on this PC (and its transcript's), so the session can open it. `ccd pickle show` lists the paths of the files a task mentions; `ccd pickle files` lists them all.
- Downloads are served with `nosniff`, a sandbox CSP, and as attachments unless they are images, audio, PDF or plain text. Up to 50 MB per file.
- Pickle's guide explains how to upload and mention files.
- New settings: `PICKLE_STT` (auto, off or a command), `PICKLE_PYTHON`, `PICKLE_STT_LANG`.

## 1.1.2

- New setting `PICKLE_PUBLIC_MODE` sets the port of the public address: auto (default), 443 or any.
  - Pickle's scripts can reach only port 443. On 443, Pickle checks every 5 minutes.
  - On any other port, Pickle can check only in its browser, every 30–60 minutes.
- The "Connect public address" action now picks the way that suits each PC for the chosen mode:
  - Cloudflare Tunnel or Tailscale Funnel (443 out of the box);
  - an existing relay, with an optional forward from 443;
  - the PC's own public IP.
  - It checks that inbound 443 is open and that form posts pass a relay's Origin check. Admin passwords are typed by the user only.
- The note for Pickle and Pickle's guide page follow the address. A 443 address asks for a script check of `/tasks` every 5 minutes; other addresses ask for a browser check every 30–60 minutes.
- 🥒 → 피클 연결 shows which of the two applies. It warns when the setting asks for 443 but the address is on another port.

## 1.1.1

- Share all: one switch, the setting `PICKLE_SHARE_ALL`, or `ccd pickle share --all`, lets Pickle see all your running Claude and Codex sessions.
  - Pickle can list them, send them messages and read their answers.
  - Plain shells are not included.
  - Pickle can still close only the sessions it opened.

## 1.1.0

- The 🥒 피클 view looks like a session chat. Your messages are on the right and Pickle's on the left with its avatar. The view has day lines and the same input box.
- A floating 🥒 button on every hub view opens a small chat with Pickle. Drag it anywhere. A red count shows unread replies and session requests.
- When Pickle writes, the hub alerts you in three ways:
  - a toast;
  - the window title;
  - a taskbar badge in the desktop app. This needs a desktop build with `notify_attention`.
- Pickle can start a conversation itself (`/new`, MCP `new_message`), for example to ask you something.
- Pickle may also open hub sessions and work in them. This is optional: the setting PICKLE_SESSIONS (or 🥒 → 🖥 피클 세션) is off, ask or on.
  - With ask, each session waits for your OK in the hub or on the control bot.
  - Pickle only reaches sessions it opened or you shared.
  - Everything it types is prefixed [Pickle] and logged in a thread.
  - New sessions use the Claude account with the most headroom.
- Fix: replying through an HTTPS relay was blocked with "Cross-site request blocked".
  - The pages sent `Referrer-Policy: no-referrer`, so browsers posted forms with `Origin: null`.
  - The login form behind a relay was refused for the same reason.

## 1.0.2

- Reply notices also reach the session that restarted the hub. Before, ccd send saw that session as itself and refused.

## 1.0.1

- The session notice and CLI hints are in English, so they read the same on every hub.

## 1.0.0

- First release.
- The 🥒 피클 view is a chat: a thread per task, Enter sends, and it updates live.
- The asking session gets a notice for each reply. Commands: `ccd pickle watch`, `ccd pickle wait`.
- Pickle signs in on a login page; a secret address and MCP are also available.
- The public address can be recorded at runtime with `ccd pickle config --public-url`. The agent actions "Connect public address" and "Check connection" use it.
