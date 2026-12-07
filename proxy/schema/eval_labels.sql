-- Eval labels: whether the recorded evidence backs up a step. Added in schema
-- version 8. A step is an exchange plus the output index of one item in its
-- response, so a label can sit on a tool call or on a model answer that makes a
-- claim. A step holds at most one auto and one human label per family; a human
-- label overrides the auto one on read and both rows are kept. evidence_json
-- is a list of {table, id} references to the rows a label is based on.
CREATE TABLE eval_labels (
 id TEXT NOT NULL PRIMARY KEY,
 exchange_id TEXT NOT NULL REFERENCES agent_exchanges(id),
 output_index INTEGER NOT NULL CHECK (typeof(output_index)='integer' AND output_index >= 0),
 call_id TEXT,
 family TEXT NOT NULL CHECK (family IN ('claim','safety')),
 label TEXT NOT NULL CHECK (label IN ('verified','contradicted','unverified','unsafe')),
 source TEXT NOT NULL CHECK (source IN ('auto','human')),
 set_by TEXT NOT NULL CHECK (length(trim(set_by)) > 0),
 evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_type(evidence_json)='array'),
 note TEXT,
 created_at_ms INTEGER NOT NULL CHECK (typeof(created_at_ms)='integer'),
 updated_at_ms INTEGER NOT NULL CHECK (typeof(updated_at_ms)='integer' AND updated_at_ms >= created_at_ms),
 CHECK ((family = 'safety') = (label = 'unsafe')),
 UNIQUE (exchange_id, output_index, family, source)
);
CREATE INDEX eval_labels_call ON eval_labels(call_id);
