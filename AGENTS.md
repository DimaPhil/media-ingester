# Working on Media Ingest

- Gate: run `pnpm check` with ffmpeg and a disposable PostgreSQL (`compose.test.yml`, `TEST_DATABASE_URL`). Never point tests at live data.
- Never read `.env` files by any route, shell included: the Read deny in `.claude/settings.json` does not stop `cat` or `grep`.
