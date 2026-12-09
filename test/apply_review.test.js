const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const extract = require('../scripts/extract_candidates');
const { applyReview, loadRun, main, parseArgs } = require('../scripts/apply_review');

const PRIVATE_TEXT = 'บ้านเลขที่ลับ';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return filePath;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function record(sourceRef, messages) {
  return {
    id: `processed_conversation_${sha256(sourceRef).slice(0, 24)}`,
    schema_version: '1.0',
    source_ref: sourceRef,
    source_path: sourceRef,
    content_sha256: sha256(messages.map(message => message.text).join('\n')),
    normalized_at: '2026-12-10T00:00:00.000Z',
    status: 'normalized',
    messages
  };
}

const INTENT_EMIT = {
  id: 'ask_price',
  label_th: 'ถามราคา',
  description: 'Customer asks for a price',
  examples: []
};
const QUOTE_EMIT = {
  id: 'quote_stone_sign',
  product_type: 'ป้ายหิน',
  requirements: [],
  outcome: 'quoted'
};

// Builds a real extraction run on disk so the tests exercise the same files
// a reviewer would receive.
function setup() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-review-'));
  const inputPath = writeJson(path.join(directory, 'processed.json'), {
    schema_version: '1.0',
    items: [
      record('chat_a.txt', [
        { index: 0, speaker: 'customer', text: `ราคาป้ายหินเท่าไหร่ ${PRIVATE_TEXT}` },
        { index: 1, speaker: 'agent', text: 'ราคา 3,500 บาท' }
      ]),
      record('chat_b.txt', [
        { index: 0, speaker: 'customer', text: 'ขอราคาหน่อย' }
      ])
    ]
  });
  const intentsBundle = writeJson(path.join(directory, 'intents.bundle.json'), {
    schema_version: '1.0',
    dataset: 'intents',
    rules: [{
      rule_id: 'intent_price_question',
      rule_version: 1,
      kind: 'keyword_any',
      enabled: true,
      match: { speaker: 'customer', keywords: ['ราคา'] },
      emit: INTENT_EMIT
    }]
  });
  const quotesBundle = writeJson(path.join(directory, 'quotations.bundle.json'), {
    schema_version: '1.0',
    dataset: 'quotations',
    rules: [{
      rule_id: 'quote_thb_amount',
      rule_version: 1,
      kind: 'numeric_pattern',
      enabled: true,
      match: { speaker: 'agent', number_pattern: 'grouped', units: ['บาท'] },
      emit: QUOTE_EMIT
    }]
  });
  const extractionDir = path.join(directory, 'extraction');
  const result = extract.main([
    '--bundle', intentsBundle, '--bundle', quotesBundle,
    '--input', inputPath, '--output-dir', extractionDir
  ], () => {});
  const runDir = path.join(extractionDir, result.runId);
  const candidates = Object.fromEntries(result.candidateFiles.map(file => [file.dataset, file.document.candidates]));
  const datasetsDir = path.join(directory, 'datasets');
  fs.mkdirSync(datasetsDir);
  return { directory, inputPath, runDir, runId: result.runId, candidates, datasetsDir };
}

function review(ctx, decisions) {
  return { schema_version: '1.0', run_id: ctx.runId, reviewed_by: 'synthetic-reviewer', decisions };
}

function writeReview(ctx, decisions) {
  return writeJson(path.join(ctx.directory, `review-${crypto.randomUUID()}.json`), review(ctx, decisions));
}

function runMain(ctx, reviewPath, extra = []) {
  const logs = [];
  const result = main([
    '--run', ctx.runDir, '--review', reviewPath,
    '--input', ctx.inputPath, '--datasets-dir', ctx.datasetsDir, ...extra
  ], line => logs.push(line));
  return { result, logs };
}

test('accepted and edited candidates become draft dataset records with evidence', () => {
  const ctx = setup();
  assert.equal(ctx.candidates.intents.length, 2);
  assert.equal(ctx.candidates.quotations.length, 1);
  const quote = ctx.candidates.quotations[0];
  const reviewPath = writeReview(ctx, [
    { candidate_id: ctx.candidates.intents[0].candidate_id, decision: 'accept' },
    { candidate_id: ctx.candidates.intents[1].candidate_id, decision: 'accept' },
    {
      candidate_id: quote.candidate_id,
      decision: 'edit',
      final_payload: { ...QUOTE_EMIT, material: 'granite', quoted_price_thb: 3500, status: 'approved' }
    }
  ]);

  const { logs } = runMain(ctx, reviewPath);
  assert.match(logs[0], /accept=2 edit=1 reject=0; intents \+1 \(=0\), quotations \+1 \(=0\)\.$/);

  const intents = readJson(path.join(ctx.datasetsDir, 'intents.json'));
  assert.deepEqual(intents, { schema_version: '1.0', items: [{ ...INTENT_EMIT, status: 'draft' }] });

  const quotations = readJson(path.join(ctx.datasetsDir, 'quotations.json'));
  assert.deepEqual(quotations.items, [{
    ...QUOTE_EMIT,
    material: 'granite',
    quoted_price_thb: 3500,
    // Reviewer-supplied "approved" is downgraded: owner approval is separate.
    status: 'draft',
    evidence: {
      source_ref: 'chat_a.txt',
      chunk_id: 'chat_a.txt:0001',
      message_range: { start: 1, end: 1 }
    },
    classification: 'observed_quote'
  }]);

  const written = fs.readFileSync(path.join(ctx.datasetsDir, 'quotations.json'), 'utf8')
    + fs.readFileSync(path.join(ctx.datasetsDir, 'intents.json'), 'utf8');
  assert.ok(!written.includes(PRIVATE_TEXT));
  assert.ok(!written.includes('3,500 บาท'), 'captures must never reach datasets');
  assert.ok(logs.every(line => !line.includes(PRIVATE_TEXT)));
});

test('dry run and reject-only reviews write nothing', () => {
  const ctx = setup();
  const acceptPath = writeReview(ctx, [{ candidate_id: ctx.candidates.intents[0].candidate_id, decision: 'accept' }]);
  const { logs } = runMain(ctx, acceptPath, ['--dry-run']);
  assert.match(logs[0], /^Dry run /);
  assert.deepEqual(fs.readdirSync(ctx.datasetsDir), []);

  const rejectPath = writeReview(ctx, [{ candidate_id: ctx.candidates.intents[0].candidate_id, decision: 'reject', reason: 'noise' }]);
  const rejected = runMain(ctx, rejectPath);
  assert.match(rejected.logs[0], /reject=1; no dataset changes\.$/);
  assert.deepEqual(fs.readdirSync(ctx.datasetsDir), []);
});

test('re-applying is idempotent and keeps an owner-set status', () => {
  const ctx = setup();
  const reviewPath = writeReview(ctx, [{ candidate_id: ctx.candidates.intents[0].candidate_id, decision: 'accept' }]);
  runMain(ctx, reviewPath);
  const datasetFile = path.join(ctx.datasetsDir, 'intents.json');
  const approved = readJson(datasetFile);
  approved.items[0].status = 'approved';
  writeJson(datasetFile, approved);

  const { logs } = runMain(ctx, reviewPath);
  assert.match(logs[0], /intents \+0 \(=1\)\.$/);
  assert.equal(readJson(datasetFile).items[0].status, 'approved');
});

test('conflicting records are refused instead of overwritten', () => {
  const ctx = setup();
  const datasetFile = writeJson(path.join(ctx.datasetsDir, 'intents.json'), {
    schema_version: '1.0',
    items: [{ ...INTENT_EMIT, description: 'Owner wording', status: 'approved' }]
  });
  const before = fs.readFileSync(datasetFile, 'utf8');
  const reviewPath = writeReview(ctx, [{ candidate_id: ctx.candidates.intents[0].candidate_id, decision: 'accept' }]);
  assert.throws(() => runMain(ctx, reviewPath), /already has a different record "ask_price"; resolve it by hand/);
  assert.equal(fs.readFileSync(datasetFile, 'utf8'), before);

  const batchPath = writeReview(ctx, [
    { candidate_id: ctx.candidates.intents[0].candidate_id, decision: 'accept' },
    { candidate_id: ctx.candidates.intents[1].candidate_id, decision: 'edit', final_payload: { ...INTENT_EMIT, examples: ['x'] } }
  ]);
  fs.rmSync(datasetFile);
  assert.throws(() => runMain(ctx, batchPath), /conflicting intents records for id "ask_price"/);
});

test('reviews must match the run and its candidates', () => {
  const ctx = setup();
  const run = loadRun(ctx.runDir);
  const processedBytes = fs.readFileSync(ctx.inputPath);
  const id = ctx.candidates.intents[0].candidate_id;

  assert.throws(() => applyReview({ run, processedBytes, review: { ...review(ctx, []), run_id: 'run_ffffffffffffffff' } }),
    /Review is for run_ffffffffffffffff/);
  assert.throws(() => applyReview({ run, processedBytes, review: review(ctx, [{ candidate_id: `cand_${'f'.repeat(24)}`, decision: 'accept' }]) }),
    /is not part of/);
  assert.throws(() => applyReview({ run, processedBytes, review: review(ctx, [{ candidate_id: id, decision: 'accept' }, { candidate_id: id, decision: 'reject' }]) }),
    /Duplicate decision/);
  assert.throws(() => applyReview({ run, processedBytes, review: review(ctx, [{ candidate_id: id, decision: 'edit', final_payload: { id: 'ask_price' } }]) }),
    new RegExp(`Candidate ${id}: Record failed schema validation`));
  assert.throws(() => applyReview({ run, processedBytes, review: { schema_version: '1.0' } }),
    /Review decisions failed schema validation/);
});

test('quotation evidence requires the exact processed input of the run', () => {
  const ctx = setup();
  const run = loadRun(ctx.runDir);
  const decisions = review(ctx, [{ candidate_id: ctx.candidates.quotations[0].candidate_id, decision: 'accept' }]);

  assert.throws(() => applyReview({ run, review: decisions }), /need --input/);
  assert.throws(() => applyReview({ run, review: decisions, processedBytes: Buffer.from('{}') }),
    /does not match the run input/);
  // Intent-only reviews do not need the processed file.
  assert.doesNotThrow(() => applyReview({
    run,
    review: review(ctx, [{ candidate_id: ctx.candidates.intents[0].candidate_id, decision: 'accept' }])
  }));
});

test('a candidate file edited after extraction is rejected', () => {
  const ctx = setup();
  const filePath = path.join(ctx.runDir, 'candidates', 'intents.json');
  const document = readJson(filePath);
  document.candidates[0].payload.emit.label_th = 'แก้ไขเอง';
  writeJson(filePath, document);
  assert.throws(() => loadRun(ctx.runDir), /does not match the run manifest/);
});

test('parseArgs validates arguments', () => {
  assert.throws(() => parseArgs([]), /--run/);
  assert.throws(() => parseArgs(['--run', 'x']), /--review/);
  assert.throws(() => parseArgs(['--run', 'x', '--review', 'y', '--what']), /Unknown argument: --what/);
  assert.equal(parseArgs(['--run', 'x', '--review', 'y', '--dry-run']).dryRun, true);
});
