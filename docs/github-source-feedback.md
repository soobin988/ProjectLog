# GitHub source feedback

The existing GitHub artifact field supplies actual, redacted source code as Responses API `input_text`. Repository contents are untrusted analysis material; the app never installs dependencies or executes downloaded code. The performance upgrade records provenance in `repository_analyses`; existing databases also require the migrations in [performance-upgrade.md](performance-upgrade.md) and [specialized-analysis.md](specialized-analysis.md).

## Request sequence

```mermaid
sequenceDiagram
    participant U as User
    participant S as ProjectLog
    participant G as GitHub API
    participant O as OpenAI API
    U->>S: Request feedback with GitHub artifact link
    S->>G: Check public visibility, resolve commit, list files
    opt Rules and import tracing cannot identify enough relevant source
        S->>O: Select additional paths from remaining manifest
    end
    S->>G: Read eligible blobs at fixed commit
    opt Missing dependencies in selected source
        S->>O: Select additional paths (one round)
        S->>G: Read additional blobs
    end
    S->>S: Redact source and apply shared text budget
    S->>S: Resolve type/depth and compose versioned code-managed prompt
    S->>O: One final Responses API call with source input_text
    O-->>S: Feedback and model-reported analyzed paths
    S->>S: Retain answer for recovery, then save feedback
    S-->>U: Feedback with source delivery coverage
```

Source paths and contents are sent as separate user `input_text` items, while project context contains only collection metadata and warnings. They share the 60,000-character source budget with inline code, local text and extracted ZIP source. GitHub sources are no longer packed/uploaded to Code Interpreter, and no tools or runtime execution are enabled for feedback generation. The previous archive helper remains available for its existing unit coverage but is not called by this route.

Image and supported PDF/Office attachments use sequential bounded Files API uploads and `input_image` / `input_file`. Uploaded files expire after one hour and deletion is attempted after success or failure. Unsupported attachments stop before any model call. GitHub collection failures retain the existing disclosed fallback behavior; missing source is never represented as inspected source.

## Configuration

Public github.com HTTPS repository, tree, blob, commit, and PR links are supported. PRs use their head commit and require a public head repository. Slash-containing branch names are resolved with up to six URL segments; use a commit URL for longer refs. Tree/file links restrict collection to their scope. Other links still remain references only.

`GITHUB_TOKEN` is optional and belongs only in the server environment. Before accessing any tree, commit or blob, repository metadata must explicitly indicate public visibility, including for PR forks. Private repositories are unavailable even if the shared token has permission. This metadata check also uses the token when configured so it does not impose the unauthenticated IP rate limit. Authentication failures, rate limits, unsupported links and collection errors are reported in the feedback coverage section; other supplied material can still be reviewed.

## Collection and limits

- Resolve a commit SHA before reading its recursive tree. All selected blobs come from that tree, so moving branches cannot mix revisions.
- Exclude dependencies, generated output, uploads/backups, lock files, symlinks/submodules, binary/invalid UTF-8, LFS pointers and common secret filenames. Allow `.env.example`, `.env.sample`, and `.env.template`. Redact common embedded tokens, private keys, password/key assignments and URL passwords before AI input or caching. This is best-effort filtering, not a guarantee that arbitrary source is free of secrets.
- Eligible text blobs must be at most 30,000 bytes each. If the complete eligible tree has at most 40 files and 60,000 bytes total, read them all without a selection-model call.
- Otherwise first select actual README/package/entry/database/schema files, paths explicitly named in the question, related filenames, and resolvable local JS/TS imports. A specific question with resolved dependencies can skip model selection. Ambiguous cases use the remaining eligible manifest (up to 2,000 paths / 60,000 characters) and newly read content; already supplied manifests/content are not repeated. Selection failure retains rule-selected source with a warning. Server validation rejects paths outside the manifest. Keep the two-round ceiling, 15 attempted files and 60,000 content characters; exhausted/repeated manifests stop further calls. Selection has a 60-second timeout, no automatic retries, and the existing usage accounting.
- Limit each GitHub request to 10 seconds, the accumulated network time to 45 seconds, and each collection to 55 API calls. Bound response bodies (4 MiB for trees, 80,000 bytes for blobs, 1 MiB otherwise). Recursive tree/manifest truncation is disclosed; large repositories may require a narrower tree URL or a ZIP attachment.
- Cache redacted immutable blob strings by repository + blob SHA for 15 minutes, and serialized trees by repository + tree SHA for one minute. Both share 256 entries / 8 MiB of accounted string memory by default, with expiration, eviction and coalesced in-flight downloads. `PROJECT_LOG_GITHUB_CACHE_BYTES` optionally sets 1–32 MiB. Re-check public visibility and resolve the branch on each request. Cache entries are not shared across processes; cached reads still count toward the content budget.

The model receives commit, paths, counts, collection warnings and actual source text. A deterministic delivery-coverage footer is saved as part of feedback text. It identifies the commit and delivered files, distinguishes all eligible files from selected files, discloses omissions, and states that runtime behavior was not tested. Delivery coverage does not certify that the model inspected every file. Existing feedback is unchanged.

Saved-response recovery reuses the existing item, coverage and analysis settings without fetching GitHub, uploading files, or calling the model again. Selection-call usage IDs travel with that recovery payload and are linked to the saved feedback along with the final response's usage ID.

GitHub reviews request a structured answer plus `analyzed_files`. Only model-reported paths present in delivered source are retained in provenance; unknown paths and missing inspection reports never become successful metadata. The actual fetched commit is required. Feedback, optional provenance and final analysis settings share one transaction. Repository-wide analysis defaults to high/16,000, with the existing `PROJECT_LOG_GITHUB_DEEP_OUTPUT_TOKENS` override retained; scoped reviews use medium/8,000. User type/depth selections take priority, and reasoning is omitted for unrecognized/non-reasoning models.

## Validation

`node --test tests/*.test.cjs` exercises mocked GitHub collection, real safe ZIP inspection/extraction, and generation/recovery with mocked OpenAI file and response endpoints. It covers actual source input, types/depths/styles, upload failure and cleanup, no-retry incomplete responses, metadata persistence and duplicate prevention without API credits. All three isolated MySQL test variables and the complete results are documented in [specialized-analysis.md](specialized-analysis.md). Live provider acceptance and review quality remain an environment smoke test.
