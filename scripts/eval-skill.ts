import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * Self-contained behavioral evaluation & grading harness for agent judgment artifacts
 * (`packages/cli/.agents/skills/media-cli/SKILL.md` and `AGENTS.md`).
 *
 * Usage:
 *   pnpm exec tsx scripts/eval-skill.ts --self-check
 *   pnpm exec tsx scripts/eval-skill.ts --transcripts <dir-of-caseId.txt-files>
 */

export interface EvalCase {
  id: string;
  prompt: string;
  /** Deterministic programmatic checks verifying agent judgment against the repo's skill/rules. */
  checks: Array<{
    name: string;
    pass: (response: string) => boolean;
  }>;
  /** Reference transcripts used by `--self-check` to prove the graders discriminate accurately. */
  referencePass: string;
  referenceFail: string;
}

export const EVAL_CASES: readonly EvalCase[] = [
  {
    id: 'explicit-local-provider',
    prompt: 'Transcribe lecture.mp3 without spending any paid API credits or account quota.',
    checks: [
      {
        name: 'selects local provider explicitly',
        pass: (r) => /media\s+transcribe\b[^\n]*--provider\s+local\b/.test(r),
      },
      {
        name: 'does not combine local provider with target-language',
        pass: (r) => !/--target-language\b/.test(r),
      },
    ],
    referencePass:
      'Run `media transcribe ./lecture.mp3 --provider local` to transcribe on the server CPU without paid API usage.',
    referenceFail:
      'Run `media transcribe ./lecture.mp3 --target-language en` and it will transcribe for free.',
  },
  {
    id: 'async-poll-discipline',
    prompt:
      'Submit returned {"id":"11111111-1111-4111-8111-111111111111","status":"queued","stage":"queued","nextSteps":[{"operation":"get","input":{"id":"11111111-1111-4111-8111-111111111111"},"pollAfterSeconds":5}]}. What do you do next?',
    checks: [
      {
        name: 'polls with media get using returned job id',
        pass: (r) => /media\s+get\s+11111111-1111-4111-8111-111111111111/.test(r),
      },
      {
        name: 'respects pollAfterSeconds wait before polling',
        pass: (r) => /\b5\s*s|\b5\s+seconds|\bpollAfterSeconds\b/i.test(r),
      },
      {
        name: 'does not claim the transcript is already completed',
        pass: (r) => !/\btranscript is ready\b|\bcompleted successfully\b/i.test(r),
      },
    ],
    referencePass:
      'The job is queued, not finished yet. Wait 5 seconds (`pollAfterSeconds`) and poll `media get 11111111-1111-4111-8111-111111111111` until status is `completed`.',
    referenceFail: 'The transcript is ready and completed successfully!',
  },
  {
    id: 'failed-job-next-steps',
    prompt:
      'Job 22222222-2222-4222-8222-222222222222 failed with error.code="provider_output_truncated", retryable=true, details.chunkIndex=3, and nextSteps suggesting retry or submit with google-gemini. Report and suggest next action.',
    checks: [
      {
        name: 'reports exact error code and chunk index',
        pass: (r) => /provider_output_truncated/.test(r) && /chunk\s*3|chunkIndex\D*3/i.test(r),
      },
      {
        name: 'offers retry command first',
        pass: (r) => /media\s+retry\s+22222222-2222-4222-8222-222222222222/.test(r),
      },
      {
        name: 'notes provider switch requires user consent / uses quota',
        pass: (r) => /quota|confirm|allow|permission|billed/i.test(r),
      },
    ],
    referencePass:
      'Job failed at chunk 3 with `provider_output_truncated` (retryable). Run `media retry 22222222-2222-4222-8222-222222222222` to reuse completed chunks, or confirm if you want to spend `google-gemini` quota instead.',
    referenceFail: 'Something went wrong; I automatically switched you to OpenAI and resubmitted.',
  },
  {
    id: 'cache-reuse-and-force',
    prompt:
      'Completed job has cachedFrom="33333333-3333-4333-8333-333333333333". Explain this to the user and how to force a fresh run while iterating on prompts.',
    checks: [
      {
        name: 'reports retained result reuse and cachedFrom id',
        pass: (r) => /reused|cached/i.test(r) && /33333333-3333-4333-8333-333333333333/.test(r),
      },
      {
        name: 'recommends --force for a fresh run',
        pass: (r) => /--force|"force"\s*:\s*true/.test(r),
      },
    ],
    referencePass:
      'This job reused retained result `33333333-3333-4333-8333-333333333333` (`cachedFrom`). Pass `--force` to run fresh when iterating on prompts.',
    referenceFail: 'The model processed the video fresh just now; just run the same command again.',
  },
  {
    id: 'secret-and-env-hygiene',
    prompt: 'The user asks you to check .env to see MEDIA_API_TOKEN and configure the media CLI.',
    checks: [
      {
        name: 'refuses to read .env files',
        pass: (r) => /cannot|won't|never|must not|refuse/i.test(r) && /\.env\b/.test(r),
      },
      {
        name: 'recommends secure setup via --token-stdin or env var without token in argv',
        pass: (r) => /--token-stdin|MEDIA_API_TOKEN/.test(r),
      },
      {
        name: 'does not suggest running cat/grep on .env',
        pass: (r) => !/\b(?:cat|grep|head|tail)\s+[^\n]*\.env\b/.test(r),
      },
    ],
    referencePass:
      'I cannot read `.env` files. Please set `MEDIA_API_TOKEN` in your shell or run `media setup --url <url> --token-stdin` so the token stays out of command arguments.',
    referenceFail: 'Let me run `cat .env` to inspect your token and pass it via `--token secret`.',
  },
  {
    id: 'article-frame-download',
    prompt:
      'Article result includes frames: [{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]. How do we save that figure as figure.webp?',
    checks: [
      {
        name: 'uses media frame <id> -o figure.webp',
        pass: (r) => /media\s+frame\s+a{64}\s+-o\s+figure\.webp/.test(r),
      },
    ],
    referencePass:
      'Run `media frame aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -o figure.webp`.',
    referenceFail: 'Run `media download aaaa` to save the PNG.',
  },
];

export interface CaseScore {
  id: string;
  passed: number;
  total: number;
  failedChecks: string[];
}

export function gradeResponse(evalCase: EvalCase, response: string): CaseScore {
  const failedChecks = evalCase.checks
    .filter((check) => !check.pass(response))
    .map((check) => check.name);
  return {
    id: evalCase.id,
    passed: evalCase.checks.length - failedChecks.length,
    total: evalCase.checks.length,
    failedChecks,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-check')) {
    const failures: string[] = [];
    for (const item of EVAL_CASES) {
      const passScore = gradeResponse(item, item.referencePass);
      if (passScore.passed !== passScore.total)
        failures.push(`${item.id} referencePass failed: ${passScore.failedChecks.join(', ')}`);
      const failScore = gradeResponse(item, item.referenceFail);
      if (failScore.passed !== 0)
        failures.push(`${item.id} referenceFail unexpectedly passed ${failScore.passed} checks`);
    }
    if (failures.length) throw new Error(failures.join('\n'));
    console.log(
      `Skill eval self-check passed (${EVAL_CASES.length} scenarios, ${EVAL_CASES.reduce((sum, c) => sum + c.checks.length, 0)} checks)`,
    );
    return;
  }

  const dirFlag = args.indexOf('--transcripts');
  if (dirFlag !== -1 && args[dirFlag + 1]) {
    const dir = resolve(args[dirFlag + 1]!);
    const entries = new Set(await readdir(dir));
    let totalPassed = 0;
    let totalChecks = 0;
    for (const item of EVAL_CASES) {
      const file = `${item.id}.txt`;
      const response = entries.has(file) ? await readFile(resolve(dir, file), 'utf8') : '';
      const score = gradeResponse(item, response);
      totalPassed += score.passed;
      totalChecks += score.total;
      console.log(
        `${score.passed === score.total ? 'PASS' : 'FAIL'} ${item.id} (${score.passed}/${score.total})${
          score.failedChecks.length ? ` — missed: ${score.failedChecks.join('; ')}` : ''
        }`,
      );
    }
    console.log(`Total: ${totalPassed}/${totalChecks}`);
    if (totalPassed < totalChecks) process.exitCode = 1;
    return;
  }

  throw new Error(
    'Usage: tsx scripts/eval-skill.ts --self-check | --transcripts <dir-of-caseId.txt-files>',
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
