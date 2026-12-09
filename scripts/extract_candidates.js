#!/usr/bin/env node

'use strict';

// Deterministic extraction runner: evaluates reviewed rule bundles against
// normalized, de-identified conversations and writes candidate files plus a
// run manifest for human review. No AI/LLM, no network, and console output
// never includes conversation text.

const fs = require('node:fs');
const path = require('node:path');
const {
  loadSchema,
  compileSchema,
  validateDocument,
  formatValidationErrors
} = require('./lib/extraction/schema_validator');
const { sha256Hex, hashId } = require('./lib/extraction/hashing');
const { canonicalize } = require('./lib/extraction/canonical_json');
const { loadRuleBundle } = require('./lib/extraction/rule_loader');
const { evaluateBundle } = require('./lib/extraction/rule_engine');
const { assertNoSymlink, assertOutside } = require('./lib/extraction/path_safety');

const PIPELINE_VERSION = '2.0';
const EXTRACTOR_VERSION = '1.0.0';

const WORKSPACE_DIR = path.resolve(__dirname, '..');
const RAW_DIR = path.join(WORKSPACE_DIR, 'knowledge', 'raw');
const PROCESSED_DIR = path.join(WORKSPACE_DIR, 'knowledge', 'processed');
const SCHEMA_DIR = path.join(WORKSPACE_DIR, 'knowledge', 'datasets', 'schemas');
const DEFAULT_INPUT_PATH = path.join(
  WORKSPACE_DIR, 'knowledge', 'datasets', 'drafts', 'processed_conversations.json'
);
const DEFAULT_OUTPUT_DIR = path.join(WORKSPACE_DIR, 'knowledge', 'datasets', 'drafts', 'extraction');

const SOURCE_REF_DOMAIN = 'src:v1:';
const RUN_ID_DOMAIN = 'run:v1:';
const CANDIDATE_ID_DOMAIN = 'cand:v1:';

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validateWith(schemaName, document, label) {
  const validator = compileSchema(loadSchema(path.join(SCHEMA_DIR, schemaName)));
  const result = validateDocument(document, validator);
  if (!result.valid) {
    throw new Error(`${label} failed schema validation: ${formatValidationErrors(result.errors)}`);
  }
  return document;
}

// Opaque, stable reference to a processed source file. The candidate contract
// never carries the original .txt path, so a candidate file can be shared for
// review without revealing how source exports were named.
function sourceRefFor(processedSourceRef) {
  return hashId('src_', SOURCE_REF_DOMAIN, processedSourceRef, 16);
}

function buildRunIdentity({ inputSha256, bundles }) {
  const ruleBundles = {};
  for (const bundle of bundles) {
    ruleBundles[bundle.dataset] = {
      sha256: bundle.bundle_sha256,
      rule_count: bundle.rules.length
    };
  }
  return {
    pipeline_version: PIPELINE_VERSION,
    extractor_version: EXTRACTOR_VERSION,
    input_sha256: inputSha256,
    requested_datasets: bundles.map(bundle => bundle.dataset).sort(compareCodeUnits),
    rule_bundles: ruleBundles
  };
}

function extractCandidates({ processed, inputSha256, bundles }) {
  if (!/^[a-f0-9]{64}$/.test(inputSha256 || '')) {
    throw new TypeError('inputSha256 must be a lowercase SHA-256 hex digest');
  }
  if (!Array.isArray(bundles) || bundles.length === 0) {
    throw new Error('At least one rule bundle is required');
  }
  const seenDatasets = new Set();
  for (const bundle of bundles) {
    if (seenDatasets.has(bundle.dataset)) {
      throw new Error(`More than one rule bundle targets dataset "${bundle.dataset}"`);
    }
    seenDatasets.add(bundle.dataset);
  }
  validateWith('processed_conversations.schema.json', processed, 'Processed conversations');

  const seenSourceRefs = new Set();
  const conversations = [];
  for (const record of processed.items) {
    if (seenSourceRefs.has(record.source_ref)) {
      throw new Error(`Duplicate processed conversation source_ref: ${record.source_ref}`);
    }
    seenSourceRefs.add(record.source_ref);
    if (record.status === 'normalized' && record.messages.length > 0) {
      conversations.push(record);
    }
  }

  const identity = buildRunIdentity({ inputSha256, bundles });
  const runId = hashId('run_', RUN_ID_DOMAIN, identity, 16);

  const sortedBundles = [...bundles].sort((left, right) => compareCodeUnits(left.dataset, right.dataset));
  const candidateFiles = sortedBundles.map(bundle => {
    const byId = new Map();
    for (const conversation of conversations) {
      const sourceRef = sourceRefFor(conversation.source_ref);
      for (const { rule, matches } of evaluateBundle(bundle.rules, conversation)) {
        for (const match of matches) {
          const payload = { emit: rule.emit, captures: match.captures };
          const candidateId = hashId('cand_', CANDIDATE_ID_DOMAIN, {
            dataset: bundle.dataset,
            rule_id: rule.rule_id,
            rule_version: rule.rule_version,
            source_ref: sourceRef,
            content_sha256: conversation.content_sha256,
            message_indexes: match.message_indexes,
            payload
          }, 24);
          // Identical evidence (same rule, messages, and captures) collapses to
          // one candidate so a reviewer never decides the same thing twice.
          if (!byId.has(candidateId)) {
            byId.set(candidateId, {
              candidate_id: candidateId,
              dataset: bundle.dataset,
              rule_id: rule.rule_id,
              rule_version: rule.rule_version,
              source_ref: sourceRef,
              message_indexes: [...match.message_indexes],
              payload: JSON.parse(canonicalize(payload))
            });
          }
        }
      }
    }
    const candidates = [...byId.values()]
      .sort((left, right) => compareCodeUnits(left.candidate_id, right.candidate_id));
    const document = {
      schema_version: '1.0',
      run_id: runId,
      dataset: bundle.dataset,
      candidates
    };
    validateWith('candidate_file.schema.json', document, `Candidate file for ${bundle.dataset}`);
    return { dataset: bundle.dataset, path: `candidates/${bundle.dataset}.json`, document };
  });

  return { runId, identity, candidateFiles };
}

function serialize(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

function buildManifest({ runId, identity, candidateFiles }, { generatedAt = new Date() } = {}) {
  const manifest = {
    schema_version: '1.0',
    run_id: runId,
    identity,
    info: {
      generated_at: generatedAt.toISOString(),
      node_version: process.version,
      candidate_files: candidateFiles.map(file => ({
        path: file.path,
        sha256: sha256Hex(serialize(file.document)),
        candidate_count: file.document.candidates.length
      }))
    }
  };
  return validateWith('run_manifest.schema.json', manifest, 'Run manifest');
}

function safeOutputPath(filePath) {
  const resolved = assertOutside(filePath, [RAW_DIR, PROCESSED_DIR]);
  assertNoSymlink(resolved, { checkAncestors: true });
  return resolved;
}

function writeFileAtomic(filePath, content) {
  const outputPath = safeOutputPath(filePath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tempPath = path.join(path.dirname(outputPath), `.${path.basename(outputPath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tempPath, outputPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

// Candidate files are written first and the manifest last, so a manifest on
// disk always describes a complete run.
function writeRun(result, { outputDir = DEFAULT_OUTPUT_DIR, force = false, generatedAt } = {}) {
  const runDir = safeOutputPath(path.join(outputDir, result.runId));
  const manifestPath = path.join(runDir, 'manifest.json');
  if (fs.existsSync(manifestPath) && !force) {
    throw new Error(`Run ${result.runId} already exists; pass --force to rewrite it`);
  }
  for (const file of result.candidateFiles) {
    writeFileAtomic(path.join(runDir, ...file.path.split('/')), serialize(file.document));
  }
  const manifest = buildManifest(result, { generatedAt });
  writeFileAtomic(manifestPath, serialize(manifest));
  return { runDir, manifestPath, manifest };
}

function readInput(inputPath) {
  const resolved = path.resolve(inputPath);
  assertOutside(resolved, [RAW_DIR]);
  assertNoSymlink(resolved);
  let bytes;
  try {
    bytes = fs.readFileSync(resolved);
  } catch (error) {
    throw new Error(`Cannot read processed conversations: ${inputPath}`);
  }
  let document;
  try {
    document = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    // The parser message can quote file content, so it is never forwarded.
    throw new Error(`Processed conversations file is not valid JSON: ${inputPath}`);
  }
  return { document, sha256: sha256Hex(bytes) };
}

function parseArgs(argv) {
  const options = {
    bundles: [],
    input: DEFAULT_INPUT_PATH,
    outputDir: DEFAULT_OUTPUT_DIR,
    force: false,
    dryRun: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const takeValue = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${arg} requires a value`);
      }
      index += 1;
      return value;
    };
    switch (arg) {
      case '--bundle': options.bundles.push(takeValue()); break;
      case '--input': options.input = takeValue(); break;
      case '--output-dir': options.outputDir = takeValue(); break;
      case '--force': options.force = true; break;
      case '--dry-run': options.dryRun = true; break;
      default: throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (options.bundles.length === 0) {
    throw new Error('At least one --bundle <rule_bundle.json> is required');
  }
  return options;
}

function main(argv = process.argv.slice(2), log = console.log) {
  const options = parseArgs(argv);
  const input = readInput(options.input);
  const bundles = options.bundles.map(bundlePath => loadRuleBundle(bundlePath));
  const result = extractCandidates({
    processed: input.document,
    inputSha256: input.sha256,
    bundles
  });
  const counts = result.candidateFiles
    .map(file => `${file.dataset}=${file.document.candidates.length}`)
    .join(', ');
  if (options.dryRun) {
    log(`Dry run ${result.runId}: ${counts}. Nothing written.`);
    return result;
  }
  const written = writeRun(result, { outputDir: options.outputDir, force: options.force });
  log(`Run ${result.runId}: ${counts}. Manifest: ${path.relative(WORKSPACE_DIR, written.manifestPath)}`);
  return result;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Extraction error: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_INPUT_PATH,
  DEFAULT_OUTPUT_DIR,
  EXTRACTOR_VERSION,
  PIPELINE_VERSION,
  buildManifest,
  extractCandidates,
  main,
  parseArgs,
  sourceRefFor,
  writeRun
};
