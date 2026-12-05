---
name: pals-cli
description: Create and manage Pals assistants, PR/release watchers, scheduled rituals, and memory blocks from any BB session via the bb pals CLI.
---

# Manage Pals with `bb pals`

Use this skill when the user asks to create a new assistant or bot (especially a PR or release watcher), add a routine to an existing Pal, test a watcher safely, or save a durable note in a Pal's memory.

## Workflow

1. Inspect existing Pals before creating anything:

   ```sh
   bb pals list --json
   ```

   Reuse a suitable existing Pal instead of creating a duplicate. Use `bb pals show <palId> --json` when you need its instructions, preferences, routines, active memory, or read-only `allowedTellThreads` list.

2. Create and start a new Pal when no suitable one exists:

   ```sh
   bb pals create --name "Release watcher" \
     --instructions "Watch the requested repositories, summarize actionable release and PR changes, and escalate only important findings." \
     --start --json
   ```

   Keep the returned `id`, `rootThreadId`, `settingsPath`, and `autonomyNote`. If `--start` cannot infer the project, machine, or model, retry with explicit `--project`, `--host`, `--provider`, `--model`, and `--reasoning` values. For an existing draft Pal, use:

   ```sh
   bb pals start <palId> --json
   ```

   The first user message is a short neutral handshake by default; pass `--message "<text>"` to `create --start` or `start` when the user explicitly wants a custom first instruction. The Pal SOP is stored as instructions, not copied into that first message.

3. Add or inspect routines on the chosen Pal:

   ```sh
   bb pals routine list <palId> --json
   bb pals routine add-watcher <palId> --name "bb PR watch" \
     --prs owner/repo#123 --releases owner/repo \
     --schedule "*/30 * * * *" --timezone "UTC" --json
   bb pals routine add-ritual <palId> --name "Morning review" \
     --prompt "Review open pull requests and report blockers." \
     --schedule "30 8 * * *" --timezone "UTC" --json
   ```

   At least one target is required for a watcher (`--releases`, `--prs`, `--tags`, `--repo-prs`, or `--branches`). Use `--disabled` when the user wants the routine prepared but inactive.

4. Verify a watcher without delivering notifications or changing its snapshot:

   ```sh
   bb pals routine dry-run <palId> <routineId> --json
   ```

5. Save durable Pal-specific facts as memory:

   ```sh
   bb pals memory add <palId> --key release-rules --title "Release rules" \
     --content "Escalate only stable releases and PRs with failing checks." --pinned --json
   ```


## Full management surface

Profile lifecycle:

```sh
bb pals update <palId> [--name <name>] [--instructions <text> | --instructions-file <path>] [--project <id>] [--host <id>] [--provider <id> --model <name> --reasoning <level>] [--json]
bb pals archive <palId> [--json]
bb pals delete <palId> --yes [--json]   # irreversible; refuses active, non-archived Pals
bb pals unarchive <palId> [--json]
bb pals session <palId> [--clear] [--json]
```

Memory:

```sh
bb pals memory list <palId> [--json]
bb pals memory set <palId> --key <key> --title <title> (--body <text> | --body-file <path>) [--active | --inactive] [--pinned | --unpinned] [--json]
bb pals memory remove <palId> <keyOrBlockId> [--json]
```

Routines:

```sh
bb pals routine add-watcher <palId> --name <name> [--releases owner/repo] [--tags owner/repo] [--prs owner/repo#123] [--repo-prs owner/repo] [--branches owner/repo@branch] [--schedule "*/30 * * * *"] [--timezone UTC] [--disabled] [--json]
bb pals routine show <palId> <routineId> [--json]
bb pals routine runs <palId> <routineId> [--limit 20] [--json]
bb pals routine run <palId> <routineId> [--json]
bb pals routine enable <palId> <routineId> [--json]
bb pals routine disable <palId> <routineId> [--json]
bb pals routine retry <palId> <routineId> [--json]
bb pals routine sync-model <palId> <routineId> [--json]
bb pals routine delete <palId> <routineId> [--json]
```

`--repo-prs`, `--tags`, or `--branches` creates watcher config version 2. Using only `--releases` and `--prs` keeps backward-compatible version 1. A watcher is a deterministic zero-LLM GitHub script; a ritual is a scheduled LLM turn in the Pal root chat.

`bb pals watch run` is the live BB Automations entrypoint for SQLite watcher routines. The obsolete pre-0.6 `watch-ingest` pilot entrypoint was removed in Pals 0.9.1; do not use it in new automations.

Inbox:

```sh
bb pals inbox list [<palId>] [--status open|snoozed|resolved] [--kind event|launch_proposal|work_result] [--limit 30] [--json]
bb pals inbox show <itemId> [--json]
bb pals inbox resolve <itemId> [--json]
```

## Explicit Autonomy Escalation Notice

Pals created through `bb pals` always start at safe autonomy level **L1 (Propose only)**. The CLI intentionally cannot raise autonomy to **L2** or **L3**.

If the user's task requires autonomous git-worktree diagnostics (**L2**) or approval-based commit/PR actions (**L3**), explicitly tell the user in chat which Pal was created and that they must manually switch that Pal's autonomy level to **L2** or **L3** in its settings in the **Pals** UI. Include the Pal name and the returned `settingsPath` when available.

## Reporting to an Orchestrator Thread from L1

An L1 Pal can use `bb thread tell <thr_...>` only when that exact target thread ID is listed in its **Allowed target threads** autonomy setting. The CLI can display this list with `bb pals show <palId> --json`, but intentionally cannot edit it.

If an L1 Pal needs to report to an orchestrator thread, do not try to bypass the dispatch guard and do not create the Pal again. Tell the user the exact `<thr_...>` ID and ask them to open the Pal's Autonomy settings in the **Pals** UI, add that thread under **Allowed target threads**, and save. This works even when the Pal's project is not a Git workspace. Emergency Pause still blocks every autonomous message.


## Portable templates

- `bb pals template export <templateId> [--json]` prints a portable `.pals.json` payload.
- `bb pals template import (--file <path> | --input <json>) [--json]` imports it; relative `--file` paths resolve against the caller working directory, input is limited to 256 KiB, malformed JSON and secrets are rejected.
