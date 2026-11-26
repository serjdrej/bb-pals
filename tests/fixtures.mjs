export const assistantId = 'asst_3fc3b2fa-04e5-4b41-82dc-d981cf45afb0';
export const avatar = { v: 1, kind: 'preset', presetId: 'watch-robot', color: 'ocean-blue' };
export const profileInput = {
  id: assistantId,
  name: 'bb Watch',
  instructions: 'Check releases and pull requests.',
  preferences: { projectId: null, hostId: null, model: null },
};

export const composerRequest = {
  projectId: 'proj_test',
  providerId: 'codex',
  model: 'test-model',
  reasoningLevel: 'provider-specific:extra-deep',
  permissionMode: 'auto',
  serviceTier: 'fast',
  sessionOptions: { approval: 'on-demand', summaries: false },
  executionInputSources: { reasoningLevel: 'explicit' },
  environment: { type: 'host', hostId: 'host_test', workspace: { type: 'unmanaged', path: null } },
  input: [
    { type: 'text', text: 'Check the release.', mentions: [] },
    { type: 'localImage', path: '/tmp/checks.png', hostId: 'host_source', sourceProjectId: 'proj_source' },
    { type: 'localFile', path: '/tmp/report.pdf', hostId: 'host_source', sourceProjectId: 'proj_source',
      mimeType: 'application/pdf', name: 'report.pdf', sizeBytes: 3456 },
  ],
  sendAt: 1_800_000_000_000,
};

export const architectWatcher = {
  kind: 'watcher', name: 'Watch releases', projectId: 'proj_test', enabled: true,
  trigger: { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'UTC' },
  watchConfig: { version: 1, releases: ['sample/visible-repo'], pulls: [{ repo: 'sample/hidden-pr', number: 27 }] },
};
export const architectRitual = {
  kind: 'ritual', name: 'Weekly summary', projectId: 'proj_test', enabled: true,
  trigger: { triggerType: 'schedule', cron: '0 8 * * 1', timezone: 'UTC' }, prompt: 'private ritual prompt',
};
export const architectBlueprint = {
  version: 1, outcome: 'new_assistant', rationale: 'Keep release review with one owner.',
  profile: { name: 'Release review', instructions: 'Review release notes.', avatar, preferences: profileInput.preferences },
  memory: [{ key: 'cadence', title: 'Cadence', body: 'Review on Monday', pinned: true, active: true }],
  push: { mode: 'off', timezone: 'UTC', quietHours: null, dailyLimit: 10 },
  routines: [architectWatcher, architectRitual],
};
