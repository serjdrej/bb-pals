import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { collectPluginAppRegistrations } from '@get-bb/plugin-sdk/internal/plugin-app-collector';

const ROOT = path.resolve(import.meta.dirname, '..');
const VALID_ID = /^[a-zA-Z0-9_-]+$/;

function transpileAppDefinition(directory) {
  const source = readFileSync(path.join(ROOT, 'app.tsx'), 'utf8');
  let output = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    fileName: 'app.tsx',
  }).outputText;

  // Registration collection is synchronous: lazy dynamic imports never execute. Local UI modules
  // only provide values passed by reference, so they are replaced with one explicit test double.
  output = output.replace(/from '\.\/[^']+\.tsx?'/g, "from './app-test-stubs.mjs'");
  output = output.replace(/^import '\.\/panel\.css';\n/m, '');
  writeFileSync(path.join(directory, 'app-under-test.mjs'), output);

  writeFileSync(path.join(directory, 'app-test-stubs.mjs'), `
    export const currentLocale = () => 'en';
    export const openHandoff = () => {};
    export const assistantsThreadTabRef = {
      id: 'pals',
      context: { kind: 'thread' },
      availability: 'fixed',
      experimental_target: { validate: () => true },
    };
    export const t = (_locale, key) => key;
    export const approvalRendererId = 'pals-approval';
    export const useAssistantsBadge = () => undefined;
    export const useAssistantsTabVisible = () => true;
    export const useMessageHandoffData = () => undefined;
    export const usePalContextVisible = () => false;
    export const usePalRowMetadataData = () => undefined;
    export const usePalsPageTitle = () => undefined;
    export const useThreadHandoffData = () => undefined;
    export const requestPauseConfirm = () => 0;
    export const toggleTodayView = () => {};
    export const handoffMenuPanel = () => undefined;
    export const handoffMessageSource = () => null;
  `);
}

test('collectPluginAppRegistrations accepts every app registration without warnings', async () => {
  const directory = mkdtempSync(path.join(ROOT, '.test-registrations-'));
  try {
    transpileAppDefinition(directory);
    globalThis.__bbPluginRuntime = {
      pluginSdkApp: {
        experimental_lazy: () => function TestLazyComponent() { return null; },
      },
    };
    const module = await import(pathToFileURL(path.join(directory, 'app-under-test.mjs')).href);
    assert.equal(typeof module.default?.setup, 'function', 'app.tsx must export definePluginApp(...)');

    const warnings = [];
    const collected = collectPluginAppRegistrations(module.default, message => warnings.push(message));
    assert.deepEqual(warnings, []);

    const commandIds = collected.commandPaletteActions
      .filter(action => action.target === 'app')
      .map(action => action.id)
      .sort();
    assert.deepEqual(commandIds, [
      'emergency-pause', 'new-pal', 'open-decisions', 'open-inbox', 'open-today', 'toggle-view',
    ]);

    const registrationsWithIds = [
      ...collected.homepageSections,
      ...collected.settingsSections,
      ...collected.appOverlays,
      ...collected.navPanels,
      ...collected.tabs,
      ...collected.threadContextItems,
      ...collected.threadInfoRows,
      ...collected.threadRowMetadata,
      ...collected.pendingInteractions,
      ...collected.commandPaletteActions,
      ...collected.messageActions,
      ...collected.threadActions,
    ];
    assert.ok(registrationsWithIds.length >= 17, 'expected all app surfaces and actions to be collected');
    for (const registration of registrationsWithIds) {
      assert.match(registration.id, VALID_ID, `invalid registration id ${registration.id}`);
    }
    for (const group of [collected.homepageSections, collected.settingsSections, collected.appOverlays,
      collected.navPanels, collected.tabs, collected.threadContextItems, collected.threadInfoRows,
      collected.threadRowMetadata, collected.pendingInteractions, collected.commandPaletteActions,
      collected.messageActions, collected.threadActions]) {
      assert.equal(new Set(group.map(registration => registration.id)).size, group.length,
        'registration ids must be unique within each slot namespace');
    }
  } finally {
    delete globalThis.__bbPluginRuntime;
    rmSync(directory, { recursive: true, force: true });
  }
});
