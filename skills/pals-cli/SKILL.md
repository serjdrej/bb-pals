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

   At least one release or PR target is required for a watcher. Use `--disabled` when the user wants the routine prepared but inactive.

4. Verify a watcher without delivering notifications or changing its snapshot:

   ```sh
   bb pals routine dry-run <palId> <routineId> --json
   ```

5. Save durable Pal-specific facts as memory:

   ```sh
   bb pals memory add <palId> --key release-rules --title "Release rules" \
     --content "Escalate only stable releases and PRs with failing checks." --pinned --json
   ```

## Explicit Autonomy Escalation Notice

Pals created through `bb pals` always start at safe autonomy level **L1 (Propose only)**. The CLI intentionally cannot raise autonomy to **L2** or **L3**.

If the user's task requires autonomous git-worktree diagnostics (**L2**) or approval-based commit/PR actions (**L3**), explicitly tell the user in chat which Pal was created and that they must manually switch that Pal's autonomy level to **L2** or **L3** in its settings in the **Pals** UI. Include the Pal name and the returned `settingsPath` when available.

## Reporting to an Orchestrator Thread from L1

An L1 Pal can use `bb thread tell <thr_...>` only when that exact target thread ID is listed in its **Allowed target threads** autonomy setting. The CLI can display this list with `bb pals show <palId> --json`, but intentionally cannot edit it.

If an L1 Pal needs to report to an orchestrator thread, do not try to bypass the dispatch guard and do not create the Pal again. Tell the user the exact `<thr_...>` ID and ask them to open the Pal's Autonomy settings in the **Pals** UI, add that thread under **Allowed target threads**, and save. This works even when the Pal's project is not a Git workspace. Emergency Pause still blocks every autonomous message.
