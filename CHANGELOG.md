# Changelog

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
