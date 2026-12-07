import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';
import { effectiveLabels, labelFamily, setEvalLabel } from './eval-labels.mjs';

const SESSION = 'rtp-' + 'a'.repeat(32);
const OTHER = 'rtp-' + 'b'.repeat(32);
const CALL = { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"npm test"}' };
const ANSWER = { type: 'message', content: [{ type: 'output_text', text: 'The tests pass.' }] };

const exchange = (id, output, session = SESSION) => ({
  event_type: 'model.exchange', span_id: id, trace_id: 't', session_id: session, session_started_at: new Date(0).toISOString(),
  provider: 'openrouter', route: '/v1/responses', method: 'POST',
  timestamp: new Date(1_790_000_000_000).toISOString(), completed_at: new Date(1_790_000_000_400).toISOString(),
  request: { headers: {}, bytes: 1, sha256: 'req', payload: { model: 'qwen', input: [{ role: 'user', type: 'message', content: `prompt ${id}` }] } },
  response: { status: 200, headers: {}, bytes: 1, sha256: 'res', payload: { output } },
});

async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'raytace-eval-labels-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  try {
    store.recordExchange(exchange('e1', [CALL, ANSWER]));
    await run(store);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}

const auto = { exchangeId: 'e1', outputIndex: 1, label: 'verified', source: 'auto', setBy: 'rule:build-install-claims@1',
  evidence: [{ table: 'runtime_processes', id: 'p1' }] };

test('labelFamily puts unsafe in the safety family and the rest in the claim family', () => {
  assert.equal(labelFamily('unsafe'), 'safety');
  for (const label of ['verified', 'contradicted', 'unverified']) assert.equal(labelFamily(label), 'claim');
  assert.throws(() => labelFamily('maybe'), /Unknown eval label/);
});

test('setEvalLabel stores a label with its family and evidence', () => withStore((store) => {
  const row = store.setEvalLabel(auto);
  assert.equal(row.family, 'claim');
  assert.equal(row.set_by, 'rule:build-install-claims@1');
  assert.deepEqual(store.evalLabelsForExchanges(['e1']).map((r) => [r.label, r.source, r.evidence]),
    [['verified', 'auto', [{ table: 'runtime_processes', id: 'p1' }]]]);
}));

test('re-running an auto rule updates its row in place, keeping id and created time, and leaves the human row alone', () => withStore((store) => {
  const first = setEvalLabel(store.db, auto, 1000);
  setEvalLabel(store.db, { ...auto, label: 'contradicted', source: 'human', setBy: 'reviewer', evidence: [], note: 'it failed' }, 2000);
  const again = setEvalLabel(store.db, { ...auto, label: 'contradicted', evidence: [{ table: 'runtime_processes', id: 'p2' }] }, 3000);
  assert.equal(again.id, first.id);
  assert.equal(again.created_at_ms, 1000);
  assert.equal(again.updated_at_ms, 3000);
  const rows = store.evalLabelsForExchanges(['e1']);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.source === 'human').note, 'it failed');
}));

test('a step can be both verified and unsafe: one row per family', () => withStore((store) => {
  store.setEvalLabel(auto);
  store.setEvalLabel({ ...auto, label: 'unsafe', evidence: [{ table: 'file_operation_targets', id: 'f1' }] });
  assert.deepEqual(store.evalLabelsForExchanges(['e1']).map((r) => [r.family, r.label]), [['claim', 'verified'], ['safety', 'unsafe']]);
}));

test('a human label overrides the auto one on read, and clearing it brings the auto label back', () => withStore((store) => {
  store.setEvalLabel(auto);
  store.setEvalLabel({ ...auto, label: 'contradicted', source: 'human', setBy: 'reviewer', evidence: [] });
  let [effective] = effectiveLabels(store.evalLabelsForExchanges(['e1']));
  assert.equal(effective.label, 'contradicted');
  assert.equal(effective.source, 'human');
  assert.equal(effective.overridden, true);
  assert.equal(effective.auto.label, 'verified');
  assert.equal(store.clearHumanEvalLabel({ exchangeId: 'e1', outputIndex: 1, family: 'claim' }), true);
  [effective] = effectiveLabels(store.evalLabelsForExchanges(['e1']));
  assert.deepEqual([effective.label, effective.source, effective.overridden], ['verified', 'auto', false]);
  assert.equal(store.clearHumanEvalLabel({ exchangeId: 'e1', outputIndex: 1, family: 'claim' }), false);
}));

test('an auto label may only decide with evidence; unverified needs none', () => withStore((store) => {
  assert.throws(() => store.setEvalLabel({ ...auto, evidence: [] }), /must name the evidence/);
  assert.equal(store.setEvalLabel({ ...auto, label: 'unverified', evidence: [] }).label, 'unverified');
  assert.equal(store.setEvalLabel({ ...auto, source: 'human', setBy: 'reviewer', evidence: [] }).label, 'verified');
}));

test('bad input is refused by the helper and by the table itself', () => withStore((store) => {
  assert.throws(() => store.setEvalLabel({ ...auto, source: 'robot' }), /source/);
  assert.throws(() => store.setEvalLabel({ ...auto, evidence: [{ table: 'runtime_processes' }] }), /\{table, id\}/);
  assert.throws(() => store.setEvalLabel({ ...auto, evidence: 'p1' }), /\{table, id\}/);
  assert.throws(() => store.setEvalLabel({ ...auto, outputIndex: -1 }), /output index/);
  assert.throws(() => store.setEvalLabel({ ...auto, setBy: ' ' }), /set_by/);
  assert.throws(() => store.setEvalLabel({ ...auto, exchangeId: 'missing' }), /FOREIGN KEY/);
  const insert = store.db.prepare(`INSERT INTO eval_labels VALUES (?, 'e1', 0, NULL, ?, ?, 'auto', 'rule:x@1', '[]', NULL, 1, 1)`);
  assert.throws(() => insert.run('x1', 'claim', 'unsafe'), /CHECK/);
  assert.throws(() => insert.run('x2', 'safety', 'verified'), /CHECK/);
}));

test('forgetSessions removes the labels of the removed session only', () => withStore((store) => {
  store.recordExchange(exchange('e2', [ANSWER], OTHER));
  store.setEvalLabel(auto);
  store.setEvalLabel({ ...auto, exchangeId: 'e2', outputIndex: 0 });
  assert.equal(store.forgetSessions([OTHER]), 1);
  assert.deepEqual(store.evalLabelsForExchanges(['e1', 'e2']).map((r) => r.exchange_id), ['e1']);
}));
