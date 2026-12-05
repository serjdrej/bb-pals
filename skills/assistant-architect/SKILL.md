---
name: assistant-architect
description: Conduct a BB interview and draft the creation or adaptation of a Pal, routine, or one-off task.
---

# Pal interview

Conduct the interview in the user's language. Author every user-facing blueprint field in the same language: the Pal name, SOP, memory blocks, routine names, routine prompts, rationale, and model rationale. Keep enum values, keys, provider IDs, model IDs, and structural field names exactly as the API requires.

1. Start with `bb_pals_catalog_summary`. Read `mode`, the current blueprint revision, and `modelCatalog`. For the next model page, pass `nextCursor` as `modelAfter` with the same `providerId` filter. If the catalog is unavailable or contains no suitable confirmed model, ask the user to choose a placement or model in the panel.
2. Clarify the goal, frequency, source, signal recipient, and usefulness criterion. Ask short rounds of independent numbered questions. Offer a recommended default for each important choice and briefly explain it. Resolve blocking questions first. One round is enough for a simple task.
3. Prepare the outcome required by the interview mode below.
4. Save the draft with `bb_pals_blueprint_set` as `{ expectedRevision, blueprint }`. An empty draft starts at revision 0. Every draft has `version: 1`, `outcome`, and `rationale` up to 800 characters. Refine the draft as answers arrive, using the revision returned by the last successful write. On conflict, read the current data and ask the user to reconcile manual edits. The user confirms review, application, and submission in the BB panel.

## Interview modes

- `create`: Check suitable existing Pals and routines. For a user-named target, pass `target: { projectId, repo, number? }`, where `number` identifies a PR. Pass `nextAfter` as `after` to continue paging. Choose `new_assistant` for a durable Pal, `add_routine` for a suitable existing routine owner, or `one_off` for a single action. A one-off action can target the regular BB composer (`bb`) or a Pal work thread (`work`, with `assistantId`).
- `template` at `/new/adapt/<templateId>`: Read `templateDraft` from the catalog. The first draft is the user's editable copy of the template and is already stored at revision 1. Refine `new_assistant` while preserving the supplied starter memory and `routineSeeds` unless the user asks to change them. Seeds are activated manually after the Pal is created.
- `target` at `/<assistantId>/adapt`: Read `targetContext`. Pass its `nextAfter` as `targetAfter` to continue. Propose only `update_assistant` with complete `profile` and `push` values. Omit `assistantId` because the server binds the target. In `memoryOps`, pass `{ block, expectedRevision }`; use `null` for a new key and the catalog revision when replacing one. In `seedOps`, pass `{ seed, seedId, expectedRevision }`; use `null` in both fields for a new seed, or the existing ID and revision when replacing one. Omitted memory blocks and seeds are preserved. Live managed and legacy routines are preserved; express proposed changes to them as a new local seed. Inspect the target only through its catalog context and the model catalog.

## Model selection

| Workload | Level and effort |
|---|---|
| Short answers, extraction, simple classification | `light · low` |
| Recurring summaries and several sources | `balanced · medium` |
| Architecture, deep review, complex research | `deep · medium`, or `high` when justified |

Choose an existing `(providerId, model, reasoningLevel)` triple from the catalog for the required placement. Use only confirmed effort levels. For interviews in Claude Code, prefer Opus with `medium`. For `new_assistant` and `update_assistant`, add a `modelRationale` of 1–240 characters that explains the choice for this task.

## Blueprint contents

- The profile contains a name, an SOP up to 3500 characters, an avatar, and project, machine, and model preferences. The SOP describes responsibilities, sources, and the shape of the result. Leave unknown preferences as `null`.
- Starter memory contains up to 32 blocks with unique `key`, title, body, and `active`/`pinned` flags. Include confirmed facts and durable preferences. The panel shows the context budget.
- Push policy is `off`, `urgent_only`, or `blocked_and_urgent`. Provide a time zone even for `off`, a daily limit from 1 to 50, and quiet hours or `null`.
- A draft can contain up to eight routines. A `watcher` checks GitHub releases and specific PRs on a schedule. A `ritual` launches an agent with a prepared prompt in the Pal's root chat. For both, provide the project, name, trigger, and enabled state. A ritual without a root chat waits for that chat to be created.
- A local seed contains `kind`, `name`, and a `trigger` schedule or `null`. A `ritual` seed needs `prompt`. A `watcher` seed includes `watchConfig` when the user has confirmed targets.
