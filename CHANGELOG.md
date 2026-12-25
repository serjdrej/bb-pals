# Changelog

## [1.0.3]

### Changed

- Today separates replies from running work, brings the team forward on quiet days and offers expandable schedule and result previews.
- Pulse uses one run list and spaces timeline labels for narrow panels.
- Each pane adapts to BB window controls. Narrow headers keep Stop visible and move the Inbox filter into More. Profile tabs move into the panel when space is limited.
- Today flags unavailable chat checks, groups completed decisions below replies and restores focus after slow schedule loads.
- Improved keyboard focus, button contrast, popover labels and localized counts. Pal chat and schedule links have independent targets.
- Inbox offers a search reset. Onboarding highlights templates, and template exports moved to the actions menu.
- Routine comparisons group unchanged fields and keep reconciliation actions compact.

## [1.0.2]

### Changed

- Today reads operational blocks first: pause, needs-attention, upcoming runs, in-progress work, and recent results, with Pal catalog and 7-day activity below.
- Pause, sidebar, and schedule states stay honest when counts, checks, or snapshots are missing, and routine links open `<assistantId>/routines/<routineId>`.
- Conflicted routines show a field-by-field Saved in Pals vs Active in Automations diff with confirmed reconcile actions.
- Inbox uses Close notification / Close non-urgent on this page, kind filters before pagination, and an accessible bulk-close dialog.
- Narrow 320–430px panels keep Stop visible, move secondary actions into More, and keep 40–44px touch targets.

## [1.0.1]

### Changed

- Refreshed the marketplace gallery with six authentic BB 0.51 Light and Dark screenshots rendered from the compiled Pals 1.0 UI: Studio, Pulse, calm and active operational states, and curated memory.
- Refined compact Today and results layouts: recent-result owner metadata stacks without avatar collisions, calm states omit redundant pause and New Pal chrome, Studio card footers keep Open chat aligned, and the Studio/Pulse segmented control stays clearly visible in Dark Mode.
- Updated release metadata and documentation for the expanded six-image marketplace listing.

## [1.0.0]

### Added

- **Wave 5C native BB 0.51 shell:** native left Pal directory through `experimental_sidebar`, host breadcrumbs/page titles, unified title-bar actions, global Emergency Pause, and `experimental_lazy` code-split UI surfaces.
- Command Palette and keyboard commands with valid host IDs: `open-today` (`t`), `open-inbox` (`i`), `open-decisions` (`d`), `new-pal` (`c`), `toggle-view` (`v`), and `emergency-pause`.
- **Wave 5B operational scaling:** host design tokens and `@bb/*` primitives, fleet-scale batching for badges and eligibility, `.pals.json` template import/export, responsive Studio/Pulse metadata, and the 7-day operational activity summary.
- Studio 2.0 and Pulse 2.0 operation views with compact Pal cards, responsive tables, structured results with Pal identity, project/model/next-run metadata, and a compact 420px thread-tab launch card.
- SQLite checkpoint compatibility tests covering legacy v1, pre-autonomy v5, v10, and v12 databases through migration 13, including foreign-key integrity and exact representative column-value preservation.

### Changed

- Today view state is shared between the panel, header segmented control, and `toggle-view`; plugin-local UI preferences are scoped by plugin id with legacy fallback.
- Duplicate in-panel navigation, sidebar chrome, import buttons, and headers were removed in favor of BB shell surfaces; creation and adaptation CTAs are clearer for first-run and narrow-thread contexts.
- **Wave 5A hardening:** idempotent launch, approval, template-import, session-apply, and autonomy inputs; exact revision conflicts; bot-loop and egress protections; sanitized diagnostics; and localized server faults.

### Fixed

- Root panel routes render Today on desktop and mobile; Emergency Pause confirmation survives cross-page remounts; archived Pal search expands matches; recent results identify their owning Pal; legacy desktop Pulse grid rules no longer distort the native shell.

## [0.9.2]

### Added

- Native BB 0.51 UI-kit integration: searchable allowed-target-thread picker, `experimental_Diff` rendering for approval excerpts and blueprint text changes, voice input for long-form text areas, host-mediated external links, clipboard writes, and error toasts.
- Container-aware panel responsiveness, Profile/Autonomy/Notifications sub-tabs, focused first-run onboarding on Today, live timezone selector previews, and provider-quota visibility near quota-floor controls and on Today.

### Changed

- Human-readable hourly, daily, weekday, and weekly schedule summaries in English and Russian; one-time schedules render in the browser's local timezone instead of fixed UTC.

### Fixed

- Indexed memory-block deletion labels, missing template-editor cancellation, missing Today button types, and preservation of unsaved autonomy/notification edits while switching settings tabs.

## [0.9.1]

### Added

- Migration 13 converts any remaining pre-0.6 bb Watch profile binding into a first-class SQLite routine (`kind=legacy`) and clears the obsolete profile binding columns.
- Regression coverage for assistant deletion while work launches are uncertain, bot-to-bot first replies, session digest backfill, migration 13, and the extracted cross-platform GitHub CLI runner.

### Changed

- Renamed the remaining routine-facing RPCs to `routineBadges` and `routineCandidates`; badges and automation candidates now come only from `assistant_routines` and live BB Automations.
- Requires BB 0.51.0 and uses the stable `ctx.panel` API without the deprecated experimental fallback.

### Removed

- The dead 0.5.0 bb Watch pilot control plane, including `watch-service`, the legacy Watch panel, eight obsolete watch RPCs, the `watch-ingest` CLI entrypoint, and the old profile preset selector.
- Empty legacy `automation/` and `scripts/` directories.

### Fixed

- Assistant deletion checks uncertain work launches before deleting external BB Automations and rechecks them inside the final transaction.
- Bot-to-bot loop protection evaluates only prior messages, allowing the first reply while still blocking ping-pong.
- Pre-upgrade fresh sessions backfill their content digest together with the desired digest and fresh status.
- Added missing English translations for assistant-deletion routine conflicts.

## [0.9.0]

- Added Watcher v2 targets for tags, repository pull requests, and branch commits, including precise partial GraphQL error reporting and stale snapshot pruning.
- Expanded `bb pals` with profile update/archive/session, memory list/set/remove, routine show/runs/run/enable/disable/retry/sync-model/delete, inbox list/show/resolve, and v2 watcher target flags.
- Upgraded the routine editor with all five GitHub watcher target types and clearer watcher-versus-ritual copy.
- Added neutral pending memory-suggestion and routine-seed indicators across Studio, Pulse, and the sidebar.

All notable changes to Pals are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.8.4] - 2026-12-04

### Added

- Transparent routine run diagnostics with sanitized failure excerpts and links to BB run threads.
- Ritual execution synchronization with the Pal root chat's current provider and model.
- Cross-platform GitHub CLI execution for watchers, dry-runs, and PR actions, including Windows.
- CLI inspection now reports routine bindings, health, memory budget omissions, suggestions, and routine seeds.

### Fixed

- GitHub watchers treat an existing repository without releases as an empty baseline instead of failing the whole batch, while still reporting the exact missing target.
- Routine seed activation preserves the seed if automation creation fails or remains uncertain.
- PR enrichment refreshes stale negative lookups quickly and after newly linked work reports.
- Today and sidebar health surface failed, uncertain, unavailable, and waiting routines without counting intentionally paused routines as failures; archived Pals are excluded.
- Fixed panel navigation redirects, target-entry keyboard handling, pending allowed-thread validation, L1 tell guidance, and memory budget visibility.

## [0.8.3] - 2026-12-03


### Added

- L1 Pals can message explicitly approved orchestrator or target threads with `bb thread tell` through the editable **Allowed target threads** autonomy setting, including in non-Git projects.
- `bb pals show` reports the read-only `allowedTellThreads` list, and the `pals-cli` skill explains how users approve an orchestrator thread in the Pals UI.

### Fixed

- Handoff actions open in panel mode on BB 0.50.x hosts that expose the panel controller as `experimental_panel`.
- Automatic CLI model selection handles models with an empty reasoning-level list.
- `bb pals create --start` startup failures name the saved draft Pal ID for a safe retry with `bb pals start <id>`.
- Routine commands require `--project` when the target project cannot be inferred unambiguously.

## [0.8.2] - 2026-12-03

### Added

- Full `bb pals` CLI for listing and inspecting Pals, creating L1 assistants, starting hidden root chats, managing routines and memory, and running safe watcher dry-runs.
- Built-in `pals-cli` skill with guidance for creating PR and release watchers from any BB session, including the explicit manual L2/L3 autonomy escalation notice.
- English documentation for creating a PR watcher through `bb pals`.

### Changed

- The existing `bb pals watch run` and `bb pals watch-ingest` automation entrypoints now live in the dedicated CLI module with unchanged behavior.
- Synchronized the Plugin SDK surface with BB SDK 0.6.216.

## [0.8.1] - 2026-11-29

### Added

- Studio cards and Pulse rows show chats waiting for a reply, unread replies, live activity, and links to each Pal’s open Inbox items in English and Russian.

### Fixed

- Today’s status strip links to chats that need attention when no approvals, urgent items, tripwires, or active work take priority.

## [0.8.0] - 2026-11-28

### Added

- Full English and Russian localization with an `Auto | EN | RU` switcher in Settings. Auto defaults to English for non-Russian locales.
- Six built-in templates in both languages, including instructions, memory, and routine seeds.
- Localized server messages, Decision Journal reasons, Push notifications, and `@Pals` context.

### Changed

- Updated the Studio and Pulse screenshots with English demo data.

## [0.7.0] - 2026-11-28

First public release of Pals for BB.

### Added

- MIT license, English documentation, Studio and Pulse screenshots, and Node.js 24 CI.

### Changed

- The legacy bb Watch pilot requires explicit configuration. SQLite-backed watchers remain available from Routines.

## [0.6.5] - 2026-11-28

### Fixed

- Addressed audit findings in mention visibility, session freshness, autonomy admission, approval handling, dispatch, and routines.

## [0.6.4] - 2026-11-27

### Fixed

- Corrected Today card navigation and the narrow-screen Pulse layout.

## [0.6.3] - 2026-11-27

### Added

- Redesigned Today with Studio cards and a Pulse dashboard with a horizontal routine timeline.

## [0.6.2] - 2026-11-27

### Added

- Native `@Pals` mentions with scoped context injection.

### Changed

- Renamed Assistants to Pals.

## [0.6.0] - 2026-11-27

### Added

- Introduced L0–L3 controlled autonomy, isolated diagnostic worktrees, action approvals, Emergency Pause, and a Decision Journal.

## [0.5.5] - 2026-11-26

### Added

- Right rail, dedicated thread inspector tab, and message or thread handoff.

## [0.5.4] - 2026-11-26

### Added

- Built-in and custom templates, profile adaptation, and a model advisor.

## [0.5.3] - 2026-11-26

### Added

- The Assistant Constructor and SQLite-backed routines for rituals and GitHub watchers.

## [0.5.2] - 2026-11-26

### Added

- WorkResult reports with PR links and optional Push notifications.

## [0.5.1] - 2026-11-25

### Added

- Shared Inbox, work proposals, editable SOP, and curated memory.

## [0.5.0] - 2026-11-25

### Added

- Watch panel with automation binding, run history, dry runs, and a GitHub release and PR target editor.
