const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  loadSchema,
  compileSchema,
  validateDocument,
  formatValidationErrors
} = require('../scripts/lib/extraction/schema_validator');
const { loadRuleBundle } = require('../scripts/lib/extraction/rule_loader');
const {
  extractCandidates,
  main,
  parseArgs,
  sourceRefFor,
  writeRun
} = require('../scripts/extract_candidates');

const schemaDir = path.join(__dirname, '..', 'knowledge', 'datasets', 'schemas');
const PRIVATE_TEXT = 'ส่งที่บ้านเลขที่ลับ';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'extract-candidates-'));
}

function writeJson(directory, fileName, value) {
  const filePath = path.join(directory, fileName);
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return filePath;
}

function record(sourceRef, messages, status = 'normalized') {
  return {
    id: `processed_conversation_${sha256(sourceRef).slice(0, 24)}`,
    schema_version: '1.0',
    source_ref: sourceRef,
    source_path: sourceRef,
    content_sha256: sha256(messages.map(message => message.text).join('\n')),
    normalized_at: '2026-12-10T00:00:00.000Z',
    status,
    messages
  };
}

function processedDocument() {
  return {
    schema_version: '1.0',
    items: [
      record('2026/chat_b.txt', [
        { index: 0, speaker: 'customer', text: `ป้ายหินราคาเท่าไหร่ ${PRIVATE_TEXT}` },
        { index: 1, speaker: 'agent', text: 'ขนาด 40x60 ราคา 3,500 บาท' }
      ]),
      record('2026/chat_a.txt', [
        { index: 0, speaker: 'customer', text: 'สอบถามราคาป้ายสุสาน' }
      ]),
      record('2026/chat_empty.txt', [], 'empty'),
      record('2026/chat_unparsed.txt', [
        { index: 0, speaker: 'customer', text: 'ราคา' }
      ], 'unparsed')
    ]
  };
}

function intentBundle(overrides = {}) {
  return {
    schema_version: '1.0',
    dataset: 'intents',
    rules: [
      {
        rule_id: 'intent_price_question',
        rule_version: 1,
        kind: 'keyword_any',
        enabled: true,
        match: { speaker: 'customer', keywords: ['ราคา'] },
        emit: { intent: 'ask_price' }
      }
    ],
    ...overrides
  };
}

function quotationBundle() {
  return {
    schema_version: '1.0',
    dataset: 'quotations',
    rules: [
      {
        rule_id: 'quote_thb_amount',
        rule_version: 1,
        kind: 'numeric_pattern',
        enabled: true,
        match: { speaker: 'agent', number_pattern: 'grouped', units: ['บาท'] },
        emit: { field: 'quoted_price_thb' }
      }
    ]
  };
}

function loadBundles(directory, documents) {
  return documents.map((document, index) =>
    loadRuleBundle(writeJson(directory, `bundle_${index}.json`, document)));
}

function validator(fileName) {
  return compileSchema(loadSchema(path.join(schemaDir, fileName)));
}

test('extractCandidates emits schema-valid candidates with opaque source refs', () => {
  const directory = tempDir();
  const bundles = loadBundles(directory, [intentBundle(), quotationBundle()]);
  const result = extractCandidates({
    processed: processedDocument(),
    inputSha256: 'a'.repeat(64),
    bundles
  });

  assert.match(result.runId, /^run_[a-f0-9]{16}$/);
  assert.deepEqual(result.candidateFiles.map(file => file.dataset), ['intents', 'quotations']);
  assert.deepEqual(result.identity.requested_datasets, ['intents', 'quotations']);
  assert.equal(result.identity.rule_bundles.intents.rule_count, 1);

  const validate = validator('candidate_file.schema.json');
  for (const file of result.candidateFiles) {
    const validation = validateDocument(file.document, validate);
    assert.equal(validation.valid, true, formatValidationErrors(validation.errors));
  }

  const intents = result.candidateFiles[0].document.candidates;
  // Only the two normalized conversations match; empty/unparsed are skipped.
  assert.equal(intents.length, 2);
  assert.deepEqual(
    intents.map(candidate => candidate.source_ref).sort(),
    [sourceRefFor('2026/chat_a.txt'), sourceRefFor('2026/chat_b.txt')].sort()
  );
  for (const candidate of intents) {
    assert.match(candidate.source_ref, /^src_[a-f0-9]{16}$/);
    assert.deepEqual(candidate.payload, {
      captures: { matched_keywords: ['ราคา'] },
      emit: { intent: 'ask_price' }
    });
  }

  const quotes = result.candidateFiles[1].document.candidates;
  assert.equal(quotes.length, 1);
  assert.deepEqual(quotes[0].message_indexes, [1]);
  assert.deepEqual(quotes[0].payload.captures, { literal: '3,500 บาท', number: '3,500', unit: 'บาท' });

  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('.txt'), 'source paths must not leak into candidates');
  assert.ok(!serialized.includes(PRIVATE_TEXT), 'message text must not leak into candidates');
});

test('extractCandidates is deterministic and candidate ids survive input file changes', () => {
  const directory = tempDir();
  const bundles = loadBundles(directory, [intentBundle()]);
  const first = extractCandidates({ processed: processedDocument(), inputSha256: 'a'.repeat(64), bundles });
  const second = extractCandidates({ processed: processedDocument(), inputSha256: 'a'.repeat(64), bundles });
  assert.deepEqual(second, first);

  const otherInput = extractCandidates({ processed: processedDocument(), inputSha256: 'b'.repeat(64), bundles });
  assert.notEqual(otherInput.runId, first.runId);
  assert.deepEqual(
    otherInput.candidateFiles[0].document.candidates.map(candidate => candidate.candidate_id),
    first.candidateFiles[0].document.candidates.map(candidate => candidate.candidate_id)
  );

  const changedBundle = loadBundles(directory, [intentBundle({
    rules: [{ ...intentBundle().rules[0], rule_version: 2 }]
  })]);
  const changed = extractCandidates({
    processed: processedDocument(),
    inputSha256: 'a'.repeat(64),
    bundles: changedBundle
  });
  assert.notEqual(changed.runId, first.runId);
  assert.notDeepEqual(
    changed.candidateFiles[0].document.candidates.map(candidate => candidate.candidate_id),
    first.candidateFiles[0].document.candidates.map(candidate => candidate.candidate_id)
  );
});

test('extractCandidates collapses identical matches into one candidate', () => {
  const directory = tempDir();
  const bundles = loadBundles(directory, [quotationBundle()]);
  const processed = {
    schema_version: '1.0',
    items: [record('dup.txt', [
      { index: 0, speaker: 'agent', text: '500 บาท หรือ 500 บาท' }
    ])]
  };
  const result = extractCandidates({ processed, inputSha256: 'c'.repeat(64), bundles });
  assert.equal(result.candidateFiles[0].document.candidates.length, 1);
});

test('extractCandidates rejects bad inputs', () => {
  const directory = tempDir();
  const [bundle] = loadBundles(directory, [intentBundle()]);
  const processed = processedDocument();

  assert.throws(() => extractCandidates({ processed, inputSha256: 'a'.repeat(64), bundles: [] }),
    /At least one rule bundle/);
  assert.throws(() => extractCandidates({ processed, inputSha256: 'a'.repeat(64), bundles: [bundle, bundle] }),
    /More than one rule bundle targets dataset "intents"/);
  assert.throws(() => extractCandidates({ processed, inputSha256: 'nope', bundles: [bundle] }),
    /inputSha256/);
  assert.throws(() => extractCandidates({
    processed: { schema_version: '1.0', items: [{ bad: true }] },
    inputSha256: 'a'.repeat(64),
    bundles: [bundle]
  }), /Processed conversations failed schema validation/);

  const duplicate = processedDocument();
  duplicate.items.push(duplicate.items[0]);
  assert.throws(() => extractCandidates({ processed: duplicate, inputSha256: 'a'.repeat(64), bundles: [bundle] }),
    /Duplicate processed conversation source_ref/);
});

test('writeRun writes candidates and a matching manifest, and refuses silent rewrites', () => {
  const directory = tempDir();
  const outputDir = path.join(directory, 'out');
  const bundles = loadBundles(directory, [intentBundle(), quotationBundle()]);
  const result = extractCandidates({ processed: processedDocument(), inputSha256: 'a'.repeat(64), bundles });
  const generatedAt = new Date('2026-12-10T01:02:03.004Z');

  const written = writeRun(result, { outputDir, generatedAt });
  assert.equal(written.runDir, path.join(outputDir, result.runId));

  const manifest = JSON.parse(fs.readFileSync(written.manifestPath, 'utf8'));
  const validation = validateDocument(manifest, validator('run_manifest.schema.json'));
  assert.equal(validation.valid, true, formatValidationErrors(validation.errors));
  assert.equal(manifest.info.generated_at, '2026-12-10T01:02:03.004Z');
  assert.deepEqual(manifest.identity, result.identity);

  for (const entry of manifest.info.candidate_files) {
    const bytes = fs.readFileSync(path.join(written.runDir, ...entry.path.split('/')));
    assert.equal(entry.sha256, sha256(bytes));
    assert.equal(JSON.parse(bytes.toString('utf8')).candidates.length, entry.candidate_count);
  }

  assert.throws(() => writeRun(result, { outputDir }), /already exists; pass --force/);
  assert.doesNotThrow(() => writeRun(result, { outputDir, force: true }));
  assert.deepEqual(
    fs.readdirSync(path.join(written.runDir, 'candidates')).sort(),
    ['intents.json', 'quotations.json']
  );
});

test('writeRun refuses output inside knowledge/processed or knowledge/raw', () => {
  const directory = tempDir();
  const bundles = loadBundles(directory, [intentBundle()]);
  const result = extractCandidates({ processed: processedDocument(), inputSha256: 'a'.repeat(64), bundles });
  for (const forbidden of ['processed', 'raw']) {
    assert.throws(
      () => writeRun(result, { outputDir: path.join(__dirname, '..', 'knowledge', forbidden, 'extraction') }),
      /forbidden directory/
    );
  }
});

test('main supports dry runs and never logs conversation text', () => {
  const directory = tempDir();
  const inputPath = writeJson(directory, 'processed.json', processedDocument());
  const bundlePath = writeJson(directory, 'intents.json', intentBundle());
  const outputDir = path.join(directory, 'out');
  const logs = [];

  const dry = main(['--bundle', bundlePath, '--input', inputPath, '--output-dir', outputDir, '--dry-run'],
    line => logs.push(line));
  assert.equal(fs.existsSync(outputDir), false);
  assert.match(logs[0], /^Dry run run_[a-f0-9]{16}: intents=2\. Nothing written\.$/);

  const real = main(['--bundle', bundlePath, '--input', inputPath, '--output-dir', outputDir],
    line => logs.push(line));
  assert.equal(real.runId, dry.runId);
  // run_id hashes the exact input bytes.
  assert.equal(real.identity.input_sha256, sha256(fs.readFileSync(inputPath)));
  assert.ok(fs.existsSync(path.join(outputDir, real.runId, 'manifest.json')));
  assert.ok(logs.every(line => !line.includes(PRIVATE_TEXT) && !line.includes('ป้ายหิน')));
});

test('main does not echo file content when input JSON is invalid', () => {
  const directory = tempDir();
  const inputPath = path.join(directory, 'broken.json');
  fs.writeFileSync(inputPath, `{"secret": "${PRIVATE_TEXT}"`, 'utf8');
  const bundlePath = writeJson(directory, 'intents.json', intentBundle());
  assert.throws(
    () => main(['--bundle', bundlePath, '--input', inputPath], () => {}),
    error => /not valid JSON/.test(error.message) && !error.message.includes(PRIVATE_TEXT)
  );
});

test('parseArgs validates arguments', () => {
  assert.throws(() => parseArgs([]), /--bundle/);
  assert.throws(() => parseArgs(['--bundle']), /--bundle requires a value/);
  assert.throws(() => parseArgs(['--bundle', 'a.json', '--wat']), /Unknown argument: --wat/);
  const options = parseArgs(['--bundle', 'a.json', '--bundle', 'b.json', '--force']);
  assert.deepEqual(options.bundles, ['a.json', 'b.json']);
  assert.equal(options.force, true);
  assert.equal(options.dryRun, false);
});
