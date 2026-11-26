import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyThreadRole } from '../thread-roles.ts';
import { rootToolNames, toolNames, workRoles, workToolNames } from '../work-roles.ts';
import { toolNames as legacyToolNames } from '../assistant-tools.ts';
import { assistantId } from './fixtures.mjs';
import { harness, makeThread } from './server-fixture.mjs';

const plugin = 'bb-assistants';
const work = { role: 'work', assistantId, requestId: 'request' };
const none = { role: 'none' };
const claim = { kind: 'launched-thread', requestId: work.requestId, sourceAssistantId: assistantId };

test('root and pending grants retain the root tools, unrelated roles have no grant', t => {
  const { db, warn } = harness(t, { legacy: true });
  const { grantFor } = workRoles(db, plugin, warn);
  const thread = makeThread('thr_candidate');
  const meta = { kind: 'assistant-root', assistantId, startNonce: 'nonce' };
  for (const binding of [{ boundAssistantId: assistantId }, { pendingNonce: 'nonce' }]) {
    const role = classifyThreadRole({ thread, pluginMetadata: meta, pluginOrigin: true, knownWork: false, ...binding });
    assert.deepEqual(grantFor(role, thread, meta, plugin), { role: 'root', assistantId });
  }
  for (const role of ['foreign','legacy','unavailable','work'])
    assert.deepEqual(grantFor({ role, assistantId }, thread, {}, plugin), none);
  assert.strictEqual(toolNames, rootToolNames);
  assert.strictEqual(legacyToolNames, rootToolNames);
  assert.deepEqual(workToolNames, ['bb_assistants_work_report']);
  assert.ok(rootToolNames.every(name => !workToolNames.includes(name)));
});

test('submitting requires host origin and exact launch metadata, linked uses the local id', t => {
  const { db, warn } = harness(t, { legacy: true });
  const { confirmedWork, grantFor } = workRoles(db, plugin, warn);
  const thread = makeThread('thr_work');
  const role = { role: 'work' };
  const grant = (meta = claim, origin = plugin, patch = {}) => grantFor(role, { ...thread, ...patch }, meta, origin);
  assert.deepEqual(grant(), none);
  db.prepare(`INSERT INTO assistant_work_launches
    (request_id,assistant_id,kind,project_id,request_hash,state,created_at,updated_at)
    VALUES ('request',?,'launched-thread','p','h','reserved',1,1)`).run(assistantId);
  assert.deepEqual(grant(), none);
  db.exec("UPDATE assistant_work_launches SET state='submitting'");
  assert.deepEqual(grant(), work);
  for (const patch of [{ kind: 'work-thread' }, { requestId: 'fake' }, { sourceAssistantId: 'other' },
    { inboxItemId: 'other' }, { sourceAssistantId: {} }, { inboxItemId: [] }])
    assert.deepEqual(grant({ ...claim, ...patch }), none);
  assert.deepEqual(grant(claim, 'other-plugin'), none);
  db.prepare(`INSERT INTO assistant_inbox_items VALUES
    ('card',?,'watch','event','key','t','e','{}',NULL,'normal','open',NULL,NULL,1,1,1,0,NULL)`).run(assistantId);
  db.exec("UPDATE assistant_work_launches SET kind='work-thread', inbox_item_id='card'");
  const cardClaim = { ...claim, kind: 'work-thread', inboxItemId: 'card' };
  assert.deepEqual(grant(cardClaim), work);
  assert.deepEqual(grant({ ...cardClaim, inboxItemId: null }), none);
  for (const patch of [{ parentThreadId: 'parent' }, { sourceThreadId: 'source' }])
    assert.deepEqual(grant(cardClaim, plugin, patch), none);
  db.exec("UPDATE assistant_work_launches SET state='linked', observe_state='working', thread_id='thr_work'");
  assert.deepEqual(grant(null, null), work);
  assert.deepEqual(confirmedWork(thread, {}, plugin), { assistantId, requestId: work.requestId });
  for (const patch of [{ id: 'other' }, { parentThreadId: 'parent' }, { sourceThreadId: 'source' }, { deletedAt: 15 }])
    assert.deepEqual(grant(cardClaim, plugin, patch), none);
  db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(thread.id, assistantId);
  assert.deepEqual(grant(), none);
  assert.equal(warn.mock.callCount(), 1);
  db.exec("UPDATE assistant_work_launches SET observe_state='gone'");
  assert.equal(confirmedWork(thread, cardClaim, plugin), null);
  assert.deepEqual(grant(), none);
});

test('a bound interview cannot inherit a work grant even when its metadata becomes work metadata', t => {
  const { db, warn } = harness(t, { legacy: true });
  const { confirmedWork, grantFor } = workRoles(db, plugin, warn);
  const thread = makeThread('thr_conflict');
  const architect = { role: 'architect', interviewId: 'interview', pending: false };
  const metadata = { kind: 'assistant-architect', interviewId: 'interview', nonce: 'nonce' };
  db.prepare(`INSERT INTO assistant_interviews
    (interview_id,request_id,request_hash,project_id,nonce,thread_id,state,created_at,updated_at)
    VALUES ('interview','start','hash',?,'nonce',?,'open',1,1)`).run(thread.projectId, thread.id);
  assert.deepEqual(grantFor(architect, thread, metadata, plugin), architect);
  db.prepare(`INSERT INTO assistant_work_launches
    (request_id,assistant_id,kind,project_id,request_hash,state,thread_id,created_at,updated_at,observe_state)
    VALUES ('request',?,'launched-thread',?,'h','linked',?,1,1,'linked')`).run(assistantId, thread.projectId, thread.id);
  assert.equal(confirmedWork(thread, claim, plugin), null);
  assert.deepEqual(grantFor(architect, thread, metadata, plugin), none);
  assert.deepEqual(grantFor({ role: 'foreign' }, thread, claim, plugin), none);
  db.exec('DELETE FROM assistant_work_launches');
  db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(thread.id, assistantId);
  assert.deepEqual(grantFor(architect, thread, metadata, plugin), none);
});
