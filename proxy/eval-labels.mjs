// Eval labels (schema/eval_labels.sql): whether the recorded evidence backs up
// a step. A step is an exchange plus the output index of one item in its
// response. Each step holds at most one auto and one human label per family;
// the human one wins on read (effectiveLabels) and both are kept.
import { randomUUID } from 'node:crypto';

export const EVAL_LABELS = ['verified', 'contradicted', 'unverified', 'unsafe'];
export const EVAL_SOURCES = ['auto', 'human'];

/** The family a label belongs to: `unsafe` is about safety, the rest about claims. */
export function labelFamily(label) {
  if (!EVAL_LABELS.includes(label)) throw Error(`Unknown eval label: ${label}`);
  return label === 'unsafe' ? 'safety' : 'claim';
}

function checkEvidence(evidence) {
  if (!Array.isArray(evidence)) throw Error('Eval label evidence must be a list of {table, id}');
  return evidence.map((ref) => {
    const table = ref?.table; const id = ref?.id;
    if (typeof table !== 'string' || !/^[a-z_][a-z0-9_]*$/.test(table) || typeof id !== 'string' || !id) {
      throw Error('Eval label evidence must be a list of {table, id}');
    }
    return { table, id };
  });
}

/**
 * Adds or replaces the label a source gives a step. Replacing keeps the row's
 * id and created_at_ms and moves updated_at_ms, so re-running an auto rule
 * never duplicates rows and never touches the human label. An auto label that
 * decides something (anything but `unverified`) must name the evidence it is
 * based on: without evidence a rule can only say `unverified`.
 */
export function setEvalLabel(db, { exchangeId, outputIndex, callId = null, label, source, setBy, evidence = [], note = null }, now = Date.now()) {
  const family = labelFamily(label);
  if (!EVAL_SOURCES.includes(source)) throw Error(`Unknown eval label source: ${source}`);
  if (typeof exchangeId !== 'string' || !exchangeId) throw Error('An eval label needs an exchange id');
  if (!Number.isInteger(outputIndex) || outputIndex < 0) throw Error('An eval label needs a non-negative output index');
  if (typeof setBy !== 'string' || !setBy.trim()) throw Error('An eval label needs set_by: the rule or the person');
  const refs = checkEvidence(evidence);
  if (source === 'auto' && label !== 'unverified' && !refs.length) {
    throw Error(`An auto "${label}" label must name the evidence it is based on`);
  }
  db.prepare(`INSERT INTO eval_labels (id, exchange_id, output_index, call_id, family, label, source, set_by, evidence_json, note, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT (exchange_id, output_index, family, source) DO UPDATE SET
      call_id = excluded.call_id, label = excluded.label, set_by = excluded.set_by, evidence_json = excluded.evidence_json,
      note = excluded.note, updated_at_ms = max(excluded.updated_at_ms, eval_labels.created_at_ms)`)
    .run(randomUUID(), exchangeId, outputIndex, callId, family, label, source, setBy.trim(), JSON.stringify(refs), note, now, now);
  return db.prepare('SELECT * FROM eval_labels WHERE exchange_id = ? AND output_index = ? AND family = ? AND source = ?')
    .get(exchangeId, outputIndex, family, source);
}

/** Removes only the human label, so the auto label shows again. Returns whether one went. */
export function clearHumanEvalLabel(db, { exchangeId, outputIndex, family }) {
  return db.prepare("DELETE FROM eval_labels WHERE exchange_id = ? AND output_index = ? AND family = ? AND source = 'human'")
    .run(exchangeId, outputIndex, family).changes > 0;
}

/** Every label on these exchanges, both sources, in step order. */
export function evalLabelsForExchanges(db, exchangeIds) {
  if (!exchangeIds.length) return [];
  return db.prepare(`SELECT * FROM eval_labels WHERE exchange_id IN (${exchangeIds.map(() => '?').join(',')})
    ORDER BY exchange_id, output_index, family, source`).all(...exchangeIds)
    .map(({ evidence_json, ...row }) => ({ ...row, evidence: JSON.parse(evidence_json) }));
}

/**
 * Pure: one label per step and family. The human row wins when there is one,
 * marked `overridden` if it replaced an auto row; `auto` then holds that row,
 * so a review screen can show what the rules said.
 */
export function effectiveLabels(rows) {
  const steps = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.exchange_id, row.output_index, row.family]);
    steps.set(key, { ...steps.get(key), [row.source]: row });
  }
  return [...steps.values()].map(({ auto, human }) => human
    ? { ...human, overridden: Boolean(auto), auto: auto ?? null }
    : { ...auto, overridden: false, auto: null });
}
