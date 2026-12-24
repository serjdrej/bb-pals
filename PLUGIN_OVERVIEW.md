# Pals

Pals adds persistent, named AI assistants to BB. Instead of starting from scratch in disposable chats, each Pal keeps its own hidden root conversation, standard operating procedure (SOP), curated memory, scheduled routines, and inbox.

> Current release: **1.0.2** — Today, pause, inbox, and routine screens now show honest status, deep-link to a specific routine conflict, and stay usable on 320–430px panels.

## Today Command Center

Open **Pals** to land on **Today**, a calm operational overview with two instant layouts:

- **Studio** — large wave-banner Pal cards, adaptive status strip that stays quiet until an L3 approval, tripwire, or urgent item appears, upcoming routines, and 24-hour work results.
- **Pulse** — a dense console with tabular counters, a team table, and a horizontal routine schedule timeline.

## Persistent Context Everywhere

- **Fixed Pals thread tab** — inspect and chat with your Pals from any regular BB thread, or hand off a message or thread with context.
- **Native `@Pals` mention provider** — mention any active Pal in any BB composer to attach its live SOP, active memory, and open inbox item titles.
- **Curated memory and SOP** — manage up to 32 memory blocks per Pal (3,000 UTF-16 memory budget, 8,192 combined with SOP) with explicit `clearContext` session freshness tracking.
- **Assistant Constructor and templates** — create or adapt Pals from six built-in templates or your own reusable templates, guided by the model advisor.

## SQLite Routines and Controlled Autonomy (L0–L3)

- **Routines and GitHub watchers** — schedule recurring rituals or release/PR watchers (`bb pals watch run`), preview alerts with dry-run, and receive desktop/mobile push notifications.
- **`bb pals` CLI and skill** — create L1 Pals, start hidden root chats, manage routines and memory, and validate watchers from any BB session.
- **Bounded L0–L3 autonomy** — L0 observes, L1 proposes and may `bb thread tell` only user-approved allowlisted threads and direct child threads, L2 runs bounded diagnostics in an isolated `git-worktree` via two-stage claim and `worktree-guard` tripwire protection, and L3 requires explicit `action-approval` for scoped Git and PR actions.
- **Emergency Pause and Decision Journal** — stop autonomous launches and pause managed routines without ever blocking manual user chats. The Decision Journal keeps up to 20,000 completed entries for a configurable 7–365 days (default 30 days).

## Requirements and Notes

- Requires BB 0.51.0+ and `@get-bb/plugin-sdk` 0.6.216+.
- GitHub watchers and PR actions use the `gh` CLI.
- Bilingual English and Russian UI. Choose `Auto | EN | RU` in Settings. Auto uses Russian for Russian locales and defaults to English for other locales.
- Source and changelog: [GitHub](https://github.com/serjdrej/bb-pals).

Pals 1.0 completes the BB-native shell migration while preserving SQLite storage compatibility from legacy checkpoints. The panel uses BB navigation, title, command, and shortcut surfaces; heavy UI is split into lazy chunks; Today offers calmer Studio and Pulse operations views; and the thread tab stays productive at 420px.
