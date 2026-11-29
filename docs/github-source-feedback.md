# GitHub source feedback

The existing GitHub artifact field supplies source code to feedback generation through a ZIP upload. No UI or database migration is required. Repository contents are untrusted analysis material; the app never installs dependencies or executes downloaded repository code.

## Request sequence

```mermaid
sequenceDiagram
    participant U as User
    participant S as ProjectLog
    participant G as GitHub API
    participant O as OpenAI API
    U->>S: Request feedback with GitHub artifact link
    S->>G: Check public visibility, resolve commit, list files
    opt Source exceeds input budget
        S->>O: Select paths from manifest
    end
    S->>G: Read eligible blobs at fixed commit
    opt Missing dependencies in selected source
        S->>O: Select additional paths (one round)
        S->>G: Read additional blobs
    end
    S->>S: Save redacted source in private request directory
    S->>S: Create ZIP with source/ and projectlog-manifest.json
    S->>O: Files API upload (purpose=user_data)
    S->>O: Responses API with Code Interpreter container file_ids
    O-->>S: Feedback after reading ZIP
    S->>O: Delete uploaded files
    S->>S: Remove temporary source directory and ZIP
    S->>S: Retain answer for recovery, then save feedback
    S-->>U: Feedback with source delivery coverage
```

Source files are saved temporarily, not permanently retained as a second attachment library. Each request gets an OS temporary directory (`projectlog-github-*`), private directory/file permissions where supported, preserved paths beneath `source/`, and a ZIP named after the commit. Paths and limits are revalidated at the archive boundary. `projectlog-manifest.json` records the commit, file list, collection scope and omissions. The archive uses the pinned `fflate` dependency; run `npm ci` when deploying this update.

The final model receives file metadata and the uploaded archive name in the prompt, not duplicate inline code. The ZIP is uploaded with the existing attachment ZIPs using `purpose=user_data`, then supplied in a Code Interpreter container's `file_ids`. A required tool call and instructions ask the model to open the manifest and relevant source files without executing repository scripts. The model must distinguish files actually read from files merely delivered. Code Interpreter tool usage is additional to ordinary model token usage.

Uploaded files have a one-hour expiration and are deleted after success or failure; deletion errors do not prevent local cleanup. Temporary source, manifest and ZIP are removed in a `finally` block. Incomplete archive creation also removes its request directory. A forced process termination can bypass `finally`; do not put the OS temporary directory in a public/static or uploaded-files directory. ZIP preparation/upload failures stop generation with a retryable error rather than silently reviewing missing code. GitHub collection failures retain the existing warning/fallback behavior.

## Configuration

Public github.com HTTPS repository, tree, blob, commit, and PR links are supported. PRs use their head commit and require a public head repository. Slash-containing branch names are resolved with up to six URL segments; use a commit URL for longer refs. Tree/file links restrict collection to their scope. Other links still remain references only.

`GITHUB_TOKEN` is optional and belongs only in the server environment. Before accessing any tree, commit or blob, repository metadata must explicitly indicate public visibility, including for PR forks. Private repositories are unavailable even if the shared token has permission. This metadata check also uses the token when configured so it does not impose the unauthenticated IP rate limit. Authentication failures, rate limits, unsupported links and collection errors are reported in the feedback coverage section; other supplied material can still be reviewed.

## Collection and limits

- Resolve a commit SHA before reading its recursive tree. All selected blobs come from that tree, so moving branches cannot mix revisions.
- Exclude dependencies, generated output, uploads/backups, lock files, symlinks/submodules, binary/invalid UTF-8, LFS pointers and common secret filenames. Allow `.env.example`, `.env.sample`, and `.env.template`. Redact common embedded tokens, private keys, password/key assignments and URL passwords before AI input or caching. This is best-effort filtering, not a guarantee that arbitrary source is free of secrets.
- Eligible text blobs must be at most 30,000 bytes each. If the complete eligible tree has at most 40 files and 60,000 bytes total, read them all without a selection-model call.
- Otherwise supply up to 2,000 eligible paths / 60,000 manifest characters to the model. It selects relevant implementation, views, configuration examples and tests. One additional selection round can read missing dependencies based on the first files. Server validation rejects paths outside the manifest. Limit the combined rounds to 15 attempted files and 60,000 content characters. A selection call has a 60-second timeout, no automatic retries, and is metered through the existing feedback usage accounting.
- Limit each GitHub request to 10 seconds, the accumulated network time to 45 seconds, and each collection to 55 API calls. Bound response bodies (4 MiB for trees, 80,000 bytes for blobs, 1 MiB otherwise). Recursive tree/manifest truncation is disclosed; large repositories may require a narrower tree URL or a ZIP attachment.
- Cache redacted immutable blob content in process memory for 15 minutes, with a maximum of 256 entries / 8 MiB. Re-check public visibility and resolve the branch on each feedback request. Cache entries are not shared across processes; cached reads still count toward the content budget.

The prompt receives commit, paths, archive metadata, counts and collection warnings. Collected code is supplied in the ZIP. A deterministic delivery-coverage footer is saved as part of the feedback text so it survives the existing relational storage without new columns. It identifies the commit and delivered files, distinguishes all eligible files from selected files, discloses omissions, and states that runtime behavior was not tested. Delivery coverage does not certify that the model inspected every file. Existing feedback is unchanged.

Saved-response recovery reuses the existing item and coverage text without fetching GitHub, creating/uploading a ZIP, or calling the model again. Selection-call usage IDs travel with that recovery payload and are linked to the saved feedback along with the final response's usage ID.

## Validation

`node --test tests/*.test.cjs` exercises collection with mocked GitHub responses, actual filesystem/ZIP creation and unpacking, and generation/recovery with mocked OpenAI file and response endpoints. It covers existing user ZIPs, partial upload failure, model failure, failed remote deletion, local cleanup, and filesystem failure. It does not spend API credits. The existing relational integration suite additionally needs `PROJECT_LOG_TEST_MYSQL_URL` pointing to a disposable `projectlog_test_*` database. Actual GitHub rate limits and live model file-selection/ZIP-reading quality require an environment smoke test.
