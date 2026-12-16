# media

The CLI is an HTTP client for Media Ingest. It never executes media providers, ffmpeg, or database queries locally. Every API operation is exposed as a command from the shared operation catalog; run `media schema` to inspect all request and response schemas.

Release tarballs bundle the HTTP client, contracts, and parser into the executable, so installation does not require unpublished workspace packages. Install the CLI tarball from the same release as the API with `npm install -g ./media-ingest-cli-<version>.tgz` (or `pnpm add -g ./media-ingest-cli-<version>.tgz`).

```sh
export MEDIA_API_URL=https://media.example.com
# Set MEDIA_API_TOKEN through your secret manager, or provide it to setup on stdin.
media setup --url https://media.example.com --token-stdin
media methods
media transcribe ./recording.mp3
media understand https://example.com/video.mp4 --prompt 'Describe the demonstration'
media understand https://example.com/video.mp4 --prompt 'Describe the demonstration' --force
media article https://youtu.be/abc --provider claude-code --prompt 'Write in Russian. Categories: AI, Infra'
media get <job-id>
media cancel <job-id>
media events <job-id>
media frame <frame-id> -o figure.webp
media list --input '{"limit":10}'
media history
media result <job-id>
```

`MEDIA_API_URL` and `MEDIA_API_TOKEN` override `~/.lilfeel/media/config.json`. Setup writes mode 0600 and never prints the token. Remote APIs require HTTPS; localhost HTTP works in development. Requests time out after two minutes plus time to send the body at 100 kB/s; `MEDIA_API_TIMEOUT_MS` changes the two-minute base. A `timeout` error does not mean the server rejected the request: check `media list` before resending. Mutations check the server's contract fingerprint first and fail closed on drift. API tokens must have the needed scopes.

Successful outputs and available media metadata remain in processing history after completed/failed execution records expire at 30 days. `history` returns summaries and a `nextBefore` cursor; pass it as `before` to load the next page. `result <id>` returns the complete saved output using the original job ID. Use `get`, `events`, `retry` and `cancel` while the execution record is retained. `events <id>` returns the job's timeline, oldest first: `created`, `started` or `reclaimed` (after a lost lease) per attempt, `stage` for each stage entered, `progress` at each quarter of the chunks, `retried`, and the outcome `completed`, `cached`, `failed` (with the error code) or `canceled`; each event has `at`, `attempt`, `type` and optional `stage` and `detail`. `cancel <id>` fails a queued or running job with code `canceled` and stops its worker; a finished job is returned unchanged, and `retry` restarts a canceled one.

Run `media methods` for Admin defaults, billing, modes and speech choices. Configuration does not verify authentication. Without `--provider`, the server pins its Admin choice at admission. Specify the authorized provider when usage matters. For Codex or Claude Code understanding, `--mode overview` (default) samples scenes and may miss brief events; `--mode detailed` samples periodically in short windows. Both writers and articles accept `--speech auto|local` (default auto) and `--input-language` to constrain original captions. Gemini understanding takes neither mode nor speech and can process public YouTube URLs directly. No automatic writer switch.

`transcribe --provider auto` (initial default) tries original YouTube captions then local Parakeet only. It never escalates to subscription or metered speech. Omit model and prompt. Explicit engines skip captions. Auto and local reject translation. Check `request.provider` separately from `result.provider` (`youtube` with null model for captions, the writer for articles and understanding). Inspect `result.provenance` for speech, fallback, mode, visuals, evidence digests and reuse.

`article` queues a short structured article with real video frames, written by one call to `claude-code` or `codex`; `--prompt` carries reader focus, output language and the categories to choose from. Its result lists `frames`; `frame <id> -o <file>` saves one as WebP, and without `-o` it prints base64 in JSON.

Different prompts may reuse prepared speech and frames within 24 hours. Matching settings (including exact prompts and hints) and verified evidence may reuse a durable result. A URL alone is not proof: warm requests may still download bytes. Report `cachedFrom` when present. Use `--force` (JSON `force: true`) with a new key only when authorized to bypass reuse and consume provider usage again.

Output is JSON on stdout; progress such as upload notices goes to stderr. A failed command prints `{"error":{"code","message","details"?},"help":[...]}` and exits 1; usage and input errors exit 2 and list the valid options. Job views include `stage` and suggested `nextSteps`; the CLI renders those as a top-level `help` list of `media` commands, for example `media get <id>  # after 30s: Job is processing (3/18 chunks done)` or `media retry <id>`. `media <command> --help` shows examples.

`media <operation> --input '<json>'` and `--file request.json` cover every catalog operation. `--file -` reads JSON from stdin. `get`, `events`, `retry`, `cancel`, `result` and `frame` also accept a positional ID; `upload` accepts a local path. Local uploads and inline downloads are limited to 32 MiB. `download` emits base64 in JSON; remote-source processing can handle larger media within server limits. Save the submission's ID and poll `get`; submission does not wait for processing.

## Completion

```sh
# Bash: add to ~/.bashrc
eval "$(media completion bash)"
# Zsh: after compinit in ~/.zshrc
eval "$(media completion zsh)"
# Fish:
media completion fish > ~/.config/fish/completions/media.fish
```

Commands are derived from the catalog, so new API operations appear in completion automatically.

## Agent skill

The npm postinstall hook installs the bundled `media-cli` skill into `~/.agents/skills/media-cli` and creates the relative Claude adapter `~/.claude/skills/media-cli`. Updates only replace an unmodified managed installation. Unmanaged directories, symlinks and local edits are preserved. Use `MEDIA_SKIP_SKILL_INSTALL=1` to opt out. If your package manager disables lifecycle scripts (including pnpm's dependency-script policy), run `media skill install` explicitly after installation. This command can repair a missing adapter but never overwrites your edits; move conflicting files first.

The package ships skill prompts in `evals/evals.json`; command examples and installer behavior are exercised in Vitest. These are functional sanity checks, not a model-quality benchmark or proof of discovery by every agent runtime.
