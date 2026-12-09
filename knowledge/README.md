# Knowledge Pipeline v2

Knowledge Pipeline v2 converts approved, de-identified customer-chat insights into reusable business knowledge. It does not connect to Facebook or LINE and does not process chat files automatically.

## Folder tree

```text
knowledge/
├── raw/                 # Private source exports; ignored by Git
├── processed/           # Private de-identified review output; ignored by Git
├── datasets/
│   ├── schemas/         # JSON Schema contracts
│   └── README.md        # Dataset conventions
└── docs/
    ├── templates/       # Markdown rendering templates
    └── README.md        # Documentation conventions
```

## Data flow

```mermaid
flowchart LR
    A[Raw customer-chat export] --> B[Deterministic de-identification]
    B --> C[Manual review]
    C --> D[Processed conversation records]
    D --> E[Curated JSON datasets]
    E --> F[Markdown knowledge documents]
    F --> G[Owner approval and agent use]
```

Only curated datasets and their Markdown documents are intended for version control. Keep personal data and private conversation text in `raw/` or `processed/`.

## Operating sequence

1. Place a local source export in `raw/`; do not commit it.
2. Run `node scripts/deidentify.js` to copy `.txt` files to `processed/` with deterministic PII replacements. Raw files are read-only, and an existing processed file is never overwritten.
3. Manually review the processed output before curating any knowledge.
4. Normalize reviewed `.txt` conversations into canonical processed conversation records.
5. Curate approved aggregates into the corresponding `datasets/*.json` file using its schema.
6. Render or update the matching Markdown document from `docs/templates/`.
7. Obtain owner approval before using a dataset as agent knowledge.

## Deterministic de-identification

`scripts/deidentify.js` runs only on local `.txt` files under `knowledge/raw/` and writes the matching relative path under `knowledge/processed/`. It uses no AI or LLM and preserves all non-matching text exactly, including UTF-8 Thai text, blank lines, line ordering, and original line endings (LF or CRLF).

CLI usage:

- `node scripts/deidentify.js` — process files; exits non-zero on any safety violation without writing partial output for the failing plan.
- `node scripts/deidentify.js --dry-run` — list the relative paths that would be processed without writing anything.
- `DEIDENTIFY_RAW_DIR` / `DEIDENTIFY_PROCESSED_DIR` environment variables override the default directories (used by tests to avoid touching real data).

Console and error output never include file contents — only counts, relative paths, and the conflicting output path.

Path safety: directory comparisons resolve `.`/`..` and are case-insensitive on Windows; the output directory may never be the raw directory, overlap it, or sit anywhere inside the workspace `knowledge/raw/`; symbolic links in the input tree cause the run to fail instead of being silently skipped.

The first version recognizes common formats for:

- phone numbers → `[PHONE]`
- email addresses → `[EMAIL]`
- labeled LINE IDs → `[LINE_ID]`
- Thai names following labels such as `ชื่อ:` (up to two Thai words) or `คุณ ` (one Thai word) → `[PERSON]`
- addresses following labels such as `ที่อยู่:` or `ส่งที่:` → `[ADDRESS]`

These are conservative pattern matches, not a guarantee that all personal data has been removed. A person must review every processed file before it is used as business knowledge.

## Processed conversation normalization

`scripts/normalize_conversations.js` converts de-identified `.txt` files under `knowledge/processed/` into canonical JSON records. It does not extract FAQ, intents, objections, products, quotations, or other business knowledge.

Default output:

```bash
node scripts/normalize_conversations.js --output knowledge/datasets/drafts/processed_conversations.json
```

Dry run:

```bash
node scripts/normalize_conversations.js --dry-run --output knowledge/datasets/drafts/processed_conversations.json
```

Write to a directory:

```bash
node scripts/normalize_conversations.js --output knowledge/datasets/drafts
```

Overwrite only when intentional:

```bash
node scripts/normalize_conversations.js --force --output knowledge/datasets/drafts/processed_conversations.json
```

Add an explicit speaker prefix:

```bash
node scripts/normalize_conversations.js --prefix "Support:=agent" --output knowledge/datasets/drafts/processed_conversations.json
```

Default speaker prefixes:

- `Customer:` -> `customer`
- `Agent:` -> `agent`
- `ลูกค้า:` -> `customer`
- `แอดมิน:` -> `agent`

Safety rules:

- reads only `.txt` files from `knowledge/processed/`
- rejects inputs resolving inside `knowledge/raw/`
- rejects symlink inputs
- refuses output inside `knowledge/processed/`
- refuses output inside `knowledge/raw/`
- never overwrites output without `--force`
- validates output against `knowledge/datasets/schemas/processed_conversations.schema.json`
- does not log conversation content

## Customer chat evidence retrieval

`knowledge/` is the authoritative location for new customer-chat evidence infrastructure.
`aas-stone-agent/` remains legacy/compatibility-only and receives no new chat-evidence
features. New raw customer chats stay local under `knowledge/raw/`; they are never
committed. Run de-identification and manual review before indexing.

Milestone 1 flow:

```text
RAW local-only
→ deidentify
→ processed local-only
→ index
→ extracted candidate
→ human review
→ approved knowledge
→ optional owner-approved pricing rule change
```

The deterministic index is `knowledge/datasets/chat_index.json`. Build it from the
validated normalization output with:

```bash
node scripts/build_chat_index.js
```

The index stores source references, hashes, message ranges, and optional reviewed
search metadata; it never stores full conversation text. Retrieval APIs are in
`tools/chat_evidence.js` and use exact terms, controlled tags, dimensions, and dates.
There are no embeddings, vector DB calls, network calls, or LLM extraction in this
milestone.

## Candidate extraction

`scripts/extract_candidates.js` runs reviewed rule bundles (`rule_bundle.schema.json`)
against `knowledge/datasets/drafts/processed_conversations.json` and writes candidates
for human review. It is deterministic: no AI/LLM, no network, no embeddings.

```bash
node scripts/extract_candidates.js --bundle path/to/intents.bundle.json --dry-run
node scripts/extract_candidates.js --bundle path/to/intents.bundle.json --bundle path/to/quotations.bundle.json
```

Options: `--input <file>`, `--output-dir <dir>` (default
`knowledge/datasets/drafts/extraction`), `--force` to rewrite an existing run.
One bundle per dataset.

Output per run:

```text
knowledge/datasets/drafts/extraction/<run_id>/
├── candidates/<dataset>.json   # candidate_file.schema.json
└── manifest.json               # run_manifest.schema.json, written last
```

Identifiers:

- `source_ref` = `src_` + hash of the processed `.txt` path; source file names never
  appear in candidates.
- `run_id` = hash of pipeline/extractor versions, the exact input file bytes, and each
  bundle hash. Same inputs → same `run_id`; an existing run is not rewritten without
  `--force`.
- `candidate_id` = hash of dataset, rule id/version, `source_ref`, conversation
  `content_sha256`, message indexes, and payload. It does not include `run_id`, so a
  candidate keeps its id across runs while its evidence is unchanged. Identical matches
  collapse into one candidate.

`payload` is `{ emit, captures }`. `emit` comes from the rule. `captures` can contain
short matched snippets (regex matches, numeric literals), so `knowledge/datasets/drafts/`
is ignored by Git. Only `normalized` conversations with messages are evaluated. Console
and error output contain run ids, counts, and paths only.

## Applying review decisions

A reviewer writes a `review_decisions.schema.json` file for one run (`accept`,
`reject`, or `edit` with `final_payload`). `scripts/apply_review.js` turns it into
curated dataset records:

```bash
node scripts/apply_review.js --run knowledge/datasets/drafts/extraction/<run_id> --review path/to/review.json --dry-run
node scripts/apply_review.js --run knowledge/datasets/drafts/extraction/<run_id> --review path/to/review.json
```

Options: `--input <processed_conversations.json>` (default the drafts file),
`--datasets-dir <dir>` (default `knowledge/datasets`).

Rules:

- `accept` uses the rule's `emit` object as the record, so a rule's `emit` should be a
  full dataset record (minus `status`). `edit` uses `final_payload`. `captures` are never
  written to datasets.
- Every new record is written with `status: "draft"`. Promoting to `approved` is a
  manual owner step; re-applying a review keeps whatever status the owner set.
- Candidate files must match the run manifest hashes, and the review `run_id` must match
  the run; unknown or duplicate candidate decisions are errors.
- Quotation records without `evidence` get it resolved from the processed input
  (`source_ref`, `chunk_id`, message range) and default to `classification:
  "observed_quote"`. The processed file must be byte-identical to the run input.
- Existing records with the same `id` but different content are a conflict: the run stops
  and nothing is written. Resolve by hand.
- No change is made to `data/pricing_rules.json`.

Historical quotations extend `knowledge/datasets/schemas/quotations.schema.json` with
evidence pointers, `observed_quote` / `candidate_rule` / `exception` classification,
optional positive `quoted_price_thb`, and evidence-backed centimeter sizes. A historical
quote is not a current pricing rule. Size frequency is not an official standard size.
Response examples are evidence-backed examples, not universal response rules.
Changes to `data/pricing_rules.json` require explicit owner approval; this pipeline
never changes that file automatically. Raw customer chats and unnecessary PII are not
committed, and Milestone 1 keeps tracked evidence datasets empty.
