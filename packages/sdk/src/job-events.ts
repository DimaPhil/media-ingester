import type { JobError, JobEvent } from '@media-ingest/contracts';
import { sanitizeDetails } from './job-view.js';

/** Events kept per job: the latest ones, so the outcome of the last attempt is always there. */
export const MAX_JOB_EVENTS = 200;

/**
 * Whether saving chunk `done` of `total` is worth an event: at each quarter of the plan, never
 * once per chunk.
 */
export function progressMilestone(done: number, total: number): boolean {
  if (!Number.isInteger(done) || !Number.isInteger(total) || done < 1 || done > total) return false;
  return Math.floor((done * 4) / total) > Math.floor(((done - 1) * 4) / total);
}

export function progressDetail(done: number, total: number, speech: boolean): string {
  return `${done}/${total} ${speech ? 'speech ' : ''}chunks`;
}

/** The recorded code and message of a failure, without addresses, as error details keep them. */
export function failureDetail(error: JobError): string {
  const detail = sanitizeDetails({ detail: `${error.code}: ${error.message}` })?.detail;
  return typeof detail === 'string' ? detail : error.code.slice(0, 200);
}

/** Appends an event to a timeline, keeping the latest `MAX_JOB_EVENTS`. */
export function appendEvent(events: readonly JobEvent[], event: JobEvent): JobEvent[] {
  return [...events, event].slice(-MAX_JOB_EVENTS);
}

/** An event at `now` (epoch ms), omitting absent optional fields. */
export function jobEvent(
  now: number | string,
  attempt: number,
  type: JobEvent['type'],
  stage?: JobEvent['stage'] | null,
  detail?: string,
): JobEvent {
  return {
    at: typeof now === 'string' ? now : new Date(now).toISOString(),
    attempt,
    type,
    ...(stage ? { stage } : {}),
    ...(detail ? { detail } : {}),
  };
}
