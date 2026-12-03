# Changelog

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
