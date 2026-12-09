#!/usr/bin/env node

'use strict';

// Applies human review decisions for one extraction run to the curated
// datasets. Accepted candidates contribute their rule `emit` object as the
// record; edited candidates contribute the reviewer's `final_payload`. Match
// captures (which can hold chat snippets) are never written. Every record is
// written as `status: "draft"`: owner approval is a separate, manual step.

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const {
  loadSchema,
  compileSchema,
  validateDocument,
  formatValidationErrors
} = require('./lib/extraction/schema_validator');
const { sha256Hex } = require('./lib/extraction/hashing');
const { assertNoSymlink, assertOutside } = require('./lib/extraction/path_safety');
const { buildChatIndex } = require('./build_chat_index');
const { sourceRefFor, DEFAULT_INPUT_PATH } = require('./extract_candidates');

const WORKSPACE_DIR = path.resolve(__dirname, '..');
const RAW_DIR = path.join(WORKSPACE_DIR, 'knowledge', 'raw');
const PROCESSED_DIR = path.join(WORKSPACE_DIR, 'knowledge', 'processed');
const SCHEMA_DIR = path.join(WORKSPACE_DIR, 'knowledge', 'datasets', 'schemas');
const DEFAULT_DATASETS_DIR = path.join(WORKSPACE_DIR, 'knowledge', 'datasets');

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

function readBytes(filePath, label) {
  const resolved = path.resolve(filePath);
  assertOutside(resolved, [RAW_DIR]);
  assertNoSymlink(resolved);
  try {
    return fs.readFileSync(resolved);
  } catch (error) {
    throw new Error(`Cannot read ${label}: ${filePath}`);
  }
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    // Parser messages can quote file content, so they are never forwarded.
    throw new Error(`${label} is not valid JSON`);
  }
}

// Loads a run and proves its candidate files are the ones the manifest
// describes, so a review is never applied to edited or stale candidates.
function loadRun(runDir) {
  const manifest = validateWith(
    'run_manifest.schema.json',
    parseJson(readBytes(path.join(runDir, 'manifest.json'), 'run manifest'), 'Run manifest'),
    'Run manifest'
  );
  const candidates = new Map();
  for (const entry of manifest.info.candidate_files) {
    const bytes = readBytes(path.join(runDir, ...entry.path.split(/[/\\]/)), 'candidate file');
    if (sha256Hex(bytes) !== entry.sha256) {
      throw new Error(`Candidate file ${entry.path} does not match the run manifest`);
    }
    const document = validateWith(
      'candidate_file.schema.json',
      parseJson(bytes, `Candidate file ${entry.path}`),
      `Candidate file ${entry.path}`
    );
    if (document.run_id !== manifest.run_id) {
      throw new Error(`Candidate file ${entry.path} belongs to a different run`);
    }
    for (const candidate of document.candidates) {
      candidates.set(candidate.candidate_id, candidate);
    }
  }
  return { manifest, candidates };
}

// Maps opaque `src_` refs back to processed sources so quotation records can
// carry the evidence pointer the quotations schema requires. The processed
// file must be byte-identical to the run's input.
function buildEvidenceResolver(processedBytes, manifest) {
  if (processedBytes === undefined) {
    return () => {
      throw new Error('Quotation records need --input <processed_conversations.json> to resolve evidence');
    };
  }
  if (sha256Hex(processedBytes) !== manifest.identity.input_sha256) {
    throw new Error('Processed conversations file does not match the run input');
  }
  const index = buildChatIndex(parseJson(processedBytes, 'Processed conversations'));
  const bySourceRef = new Map(index.items.map(item => [sourceRefFor(item.source_ref), item]));
  return candidate => {
    const chunk = bySourceRef.get(candidate.source_ref);
    if (!chunk) {
      throw new Error(`Candidate ${candidate.candidate_id} references an unknown source`);
    }
    return {
      source_ref: chunk.source_ref,
      chunk_id: chunk.id,
      message_range: {
        start: Math.min(...candidate.message_indexes),
        end: Math.max(...candidate.message_indexes)
      }
    };
  };
}

function recordFor(candidate, decision, resolveEvidence) {
  const base = decision.decision === 'edit' ? decision.final_payload : candidate.payload.emit;
  if (base === null || typeof base !== 'object' || Array.isArray(base)) {
    throw new Error(`Candidate ${candidate.candidate_id} has no record object to apply`);
  }
  const record = { ...structuredClone(base), status: 'draft' };
  if (candidate.dataset === 'quotations' && record.evidence === undefined) {
    record.evidence = resolveEvidence(candidate);
    if (record.classification === undefined) record.classification = 'observed_quote';
  }
  try {
    validateWith(`${candidate.dataset}.schema.json`, { schema_version: '1.0', items: [record] }, 'Record');
  } catch (error) {
    throw new Error(`Candidate ${candidate.candidate_id}: ${error.message}`);
  }
  return record;
}

function applyReview({ run, review, processedBytes, datasets = {} }) {
  validateWith('review_decisions.schema.json', review, 'Review decisions');
  if (review.run_id !== run.manifest.run_id) {
    throw new Error(`Review is for ${review.run_id}, not ${run.manifest.run_id}`);
  }

  const resolveEvidence = buildEvidenceResolver(processedBytes, run.manifest);
  const seenDecisions = new Set();
  const additions = new Map();
  const counts = { accept: 0, edit: 0, reject: 0 };

  for (const decision of review.decisions) {
    if (seenDecisions.has(decision.candidate_id)) {
      throw new Error(`Duplicate decision for candidate ${decision.candidate_id}`);
    }
    seenDecisions.add(decision.candidate_id);
    const candidate = run.candidates.get(decision.candidate_id);
    if (!candidate) {
      throw new Error(`Candidate ${decision.candidate_id} is not part of ${run.manifest.run_id}`);
    }
    counts[decision.decision] += 1;
    if (decision.decision === 'reject') continue;

    const record = recordFor(candidate, decision, resolveEvidence);
    const byId = additions.get(candidate.dataset) || new Map();
    additions.set(candidate.dataset, byId);
    const previous = byId.get(record.id);
    if (previous && !isDeepStrictEqual(previous, record)) {
      throw new Error(`Decisions produce conflicting ${candidate.dataset} records for id "${record.id}"`);
    }
    byId.set(record.id, record);
  }

  const updated = {};
  const summary = {};
  for (const [dataset, byId] of [...additions].sort(([left], [right]) => compareCodeUnits(left, right))) {
    const current = structuredClone(datasets[dataset] || { schema_version: '1.0', items: [] });
    validateWith(`${dataset}.schema.json`, current, `Dataset ${dataset}`);
    const existing = new Map(current.items.map(item => [item.id, item]));
    let added = 0;
    let unchanged = 0;
    for (const id of [...byId.keys()].sort(compareCodeUnits)) {
      const record = byId.get(id);
      if (existing.has(id)) {
        // An owner may already have promoted or deprecated the record; that is
        // not a conflict, and its status is left as the owner set it.
        if (!isDeepStrictEqual({ ...existing.get(id), status: 'draft' }, record)) {
          throw new Error(`Dataset ${dataset} already has a different record "${id}"; resolve it by hand`);
        }
        unchanged += 1;
        continue;
      }
      current.items.push(record);
      added += 1;
    }
    validateWith(`${dataset}.schema.json`, current, `Dataset ${dataset}`);
    updated[dataset] = current;
    summary[dataset] = { added, unchanged };
  }

  return { decisions: counts, datasets: updated, summary };
}

function writeFileAtomic(filePath, content) {
  const outputPath = assertOutside(filePath, [RAW_DIR, PROCESSED_DIR]);
  assertNoSymlink(outputPath, { checkAncestors: true });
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

function datasetPath(datasetsDir, dataset) {
  return path.join(datasetsDir, `${dataset}.json`);
}

function loadDatasets(datasetsDir, names) {
  const datasets = {};
  for (const name of names) {
    const filePath = datasetPath(datasetsDir, name);
    if (fs.existsSync(filePath)) {
      datasets[name] = parseJson(readBytes(filePath, `dataset ${name}`), `Dataset ${name}`);
    }
  }
  return datasets;
}

function parseArgs(argv) {
  const options = { run: undefined, review: undefined, input: DEFAULT_INPUT_PATH, datasetsDir: DEFAULT_DATASETS_DIR, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const takeValue = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case '--run': options.run = takeValue(); break;
      case '--review': options.review = takeValue(); break;
      case '--input': options.input = takeValue(); break;
      case '--datasets-dir': options.datasetsDir = takeValue(); break;
      case '--dry-run': options.dryRun = true; break;
      default: throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!options.run) throw new Error('--run <extraction run directory> is required');
  if (!options.review) throw new Error('--review <review_decisions.json> is required');
  return options;
}

function main(argv = process.argv.slice(2), log = console.log) {
  const options = parseArgs(argv);
  const run = loadRun(options.run);
  const review = parseJson(readBytes(options.review, 'review decisions'), 'Review decisions');
  const processedBytes = fs.existsSync(options.input) ? readBytes(options.input, 'processed conversations') : undefined;
  const datasets = loadDatasets(options.datasetsDir, run.manifest.identity.requested_datasets);
  const result = applyReview({ run, review, processedBytes, datasets });

  const { accept, edit, reject } = result.decisions;
  const perDataset = Object.entries(result.summary)
    .map(([name, { added, unchanged }]) => `${name} +${added} (=${unchanged})`)
    .join(', ') || 'no dataset changes';
  const prefix = options.dryRun ? 'Dry run' : 'Applied';
  log(`${prefix} ${run.manifest.run_id}: accept=${accept} edit=${edit} reject=${reject}; ${perDataset}.`);

  if (!options.dryRun) {
    for (const [name, document] of Object.entries(result.datasets)) {
      writeFileAtomic(datasetPath(options.datasetsDir, name), `${JSON.stringify(document, null, 2)}\n`);
    }
  }
  return result;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Review apply error: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  applyReview,
  loadRun,
  main,
  parseArgs
};
