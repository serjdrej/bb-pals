# Pals

Pals gives you persistent, named AI assistants in BB. Each Pal has its own chat, standard operating procedure (SOP), curated memory, and scheduled routines. Open **Today** to see what is running, what needs a decision, and what finished.

![Studio in the dark BB theme, with Pal cards, an approval, routines, and results](docs/pals-studio-dark.png)

![Studio on a calm day in the light BB theme, with Pal cards and upcoming routines](docs/pals-studio-calm.png)

> Current release: **1.0.3** — Today puts replies and decisions first on busy days and your team first on quiet days. Pulse shows one schedule. Each pane uses its available header space to keep Stop visible. Look under More for the Inbox filter in narrow panes.

## Install in BB

```sh
bb plugin install git:https://github.com/serjdrej/bb-pals.git@semver:^1.0.0
```

Open **Pals** in BB, select **New Pal**, and start with a template or use the Assistant Constructor.

### Build and install from a checkout

Run these commands from the repository root.

```sh
npm ci --ignore-scripts
npm run build
bb plugin install .
```

## Create Pals from any session (`bb pals` CLI)

Agents and users can manage Pals without opening the panel. The CLI always creates assistants at safe autonomy level **L1**; switch a Pal to L2 or L3 manually in its Pals settings when the task requires that level.

```sh
bb pals list --json
bb pals create --name "bb PR watcher" \
  --instructions "Watch the requested PR, summarize actionable changes, and escalate only important findings." \
  --start --json
bb pals routine add-watcher <palId> --name "bb PR #123" \
  --prs get-bb/bb#123 --schedule "*/30 * * * *" --json
bb pals routine dry-run <palId> <routineId> --json
```

The CLI also supports `show`, `start`, scheduled rituals, memory blocks, and the live `watch run` automation entrypoint. `bb pals show` includes the read-only `allowedTellThreads` autonomy list; users edit that list only in the Pals UI.

## Key capabilities

- **Bilingual English and Russian UI.** Choose `Auto | EN | RU` in Settings. Auto uses Russian for Russian locales and defaults to English for other locales. The six built-in templates and server messages follow the selected language.
- **Native BB 0.51 shell.** The Pal directory lives in BB's native left section sidebar, while breadcrumbs, page titles, unified header actions, and the global Emergency Pause control live in the host title bar. Command Palette/keyboard shortcuts use the valid command IDs `open-today` (`t`), `open-inbox` (`i`), `open-decisions` (`d`), `new-pal` (`c`), `toggle-view` (`v`), and `emergency-pause`.
- **Today Command Center.** Switch instantly between **Studio** for cards and pending decisions and **Pulse** for a team table and horizontal schedule. A 7-day operational activity summary reports launches, completions, approvals, egress decisions, watcher events, and the most active Pals.
- **Portable templates.** Import and export `.pals.json` templates with idempotency protection, size validation, and preview/adaptation flows.
- **Persistent Pals.** Each Pal has a hidden root chat. Reach it from BB's native left section sidebar (`experimental_sidebar`) or the fixed **Pals** thread inspector tab. Hand off a message or thread with context, or use the native `@Pals` mention provider.
- **Assistant Constructor.** Open `/new` to build a Pal or adapt a profile from one of six built-in templates or your own. The model advisor helps you choose an available provider and model.
- **SOP and curated memory.** Curate up to 32 memory blocks. The injected memory budget is 3,000 UTF-16 code units, with 8,192 for the SOP and memory combined. Applying changes to an existing root chat can require a confirmed BB `clearContext` reset. Pals reports whether session freshness is confirmed.
- **SQLite routines and watchers.** Schedule rituals or GitHub watchers, edit release and PR targets, preview changes with a dry run, and read hourly/daily/weekday/weekly schedules in localized human form. BB Automations invokes watcher runs through `bb pals watch run`.
- **Controlled autonomy and hardening.** Wave 5A defenses include migration-verified checkpoint compatibility, idempotent launch/approval inputs, loop and egress guards, exact concurrency revision checks, and localized server faults. L0 observes, L1 proposes, and L2 runs bounded diagnostics through a two-stage claim in an isolated `git-worktree`. On L1, a Pal may use `bb thread tell` only with target thread IDs explicitly approved under **Allowed target threads** in its autonomy settings or with direct child threads spawned by the Pal, even in a non-Git project. The `worktree-guard` tripwire detects changes outside the permitted scope. L3 uses `action-approval` for scoped Git and PR actions, including commits. Emergency Pause blocks every autonomous message while leaving manual chats available, and the Decision Journal records autonomy decisions.

![Pulse in the dark BB theme, showing active Pals, decision counts, and a horizontal routine schedule](docs/pals-pulse-dark.png)

![Curated memory for a Pal in the dark BB theme, with pinned notes, suggestions, and memory budgets](docs/pals-memory-dark.png)

![Studio in the light BB theme showing an L3 approval with a PR and head SHA, an active L2 diagnostic, and a completed result with a PR](docs/pals-studio-active.png)

![Pulse in the light BB theme showing active Pals, decision counts, and a horizontal routine schedule](docs/pals-pulse-active.png)

## Requirements

- BB 0.51.0 or newer
- `@get-bb/plugin-sdk` 0.6.216 or newer
- Node.js 24 or newer for local development
- GitHub CLI (`gh`) with access to the relevant repositories for GitHub watchers and PR actions

Before upgrading, make a consistent copy of the plugin database using the [SQLite Online Backup API](https://www.sqlite.org/backup.html).

## License and release history

[MIT](LICENSE) · [Changelog](CHANGELOG.md)


## Pals 0.9 CLI and watcher v2

`bb pals` now manages the full Pal lifecycle: `update`, `archive`, `unarchive`, `session --clear`, `memory list|set|remove`, routine inspection/control commands, and `inbox list|show|resolve`. Watchers can track releases, tags, individual PRs, the 15 most recently updated repository PRs, and branch commits with `--releases`, `--tags`, `--prs`, `--repo-prs`, and `--branches`. The CLI never raises autonomy above L1 and never edits `allowedTellThreads`.
