import type { MediaResult } from '@media-ingest/contracts';

type Segment = MediaResult['segments'][number];
type Part = Pick<Segment, 'startMs' | 'text'>;
type Cue = { startMs: number; endMs: number; parts: Part[]; bridge?: boolean; lastLine?: string };

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  lrm: '',
  rlm: '',
};

function clean(text: string) {
  const decoded = text
    .replace(/<\/?(?:c|i|b|u|ruby|rt|v|lang)(?:[.\s][^<>]*)?>/gi, '')
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (raw, entity: string) => {
      const name = entity.toLowerCase();
      if (!name.startsWith('#')) return Object.hasOwn(entities, name) ? entities[name]! : raw;
      const hex = entity[1]?.toLowerCase() === 'x';
      return String.fromCodePoint(
        hex ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1)),
      );
    })
    .replace(/\s+/g, ' ')
    .trim();
  if (decoded.includes('\0') || /[\ud800-\udfff]/u.test(decoded))
    throw new Error('Invalid caption character');
  return decoded;
}

function* jsonCues(text: string): Generator<Cue> {
  const { events } = JSON.parse(text);
  if (!Array.isArray(events)) throw new Error('Invalid JSON3');
  for (const event of events) {
    if (!event.segs && event.id !== undefined) continue;
    const { tStartMs: startMs, dDurationMs: duration, segs } = event;
    if (!Array.isArray(segs) || !Number.isSafeInteger(startMs)) throw new Error('Invalid event');
    if (segs.every(({ utf8 }) => typeof utf8 === 'string' && !utf8.trim())) continue;
    if (!Number.isSafeInteger(duration)) throw new Error('Invalid duration');
    const parts: Part[] = [];
    let offset = 0;
    for (const { utf8, tOffsetMs = offset } of segs) {
      if (typeof utf8 !== 'string' || !Number.isSafeInteger(tOffsetMs) || tOffsetMs < 0)
        throw new Error('Invalid segment');
      offset = tOffsetMs;
      const last = parts.at(-1);
      if (last && last.startMs === startMs + tOffsetMs) last.text += utf8;
      else parts.push({ startMs: startMs + tOffsetMs, text: utf8 });
    }
    yield { startMs, endMs: startMs + duration, parts };
  }
}

function timestamp(value: string) {
  const match = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/.exec(value);
  if (!match) throw new Error('Invalid timestamp');
  return (
    Number(match[1] ?? 0) * 3_600_000 +
    Number(match[2]) * 60_000 +
    Number(match[3]) * 1000 +
    Number(match[4])
  );
}

function* rawVttCues(text: string): Generator<Cue, void> {
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const header = blocks.shift()!;
  if (!/^WEBVTT(?:\s|$)/.test(header) || header.includes('-->')) throw new Error('Invalid header');
  for (const block of blocks) {
    if (!block.trim() || /^(NOTE|STYLE|REGION)(?:\s|$)/.test(block)) continue;
    const lines = block.split('\n');
    if (!lines[0]!.includes('-->')) lines.shift();
    const timing = /^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/.exec(lines.shift() ?? '');
    const payload = lines.join('\n');
    if (!timing || payload.includes('-->')) throw new Error('Invalid cue');
    const startMs = timestamp(timing[1]!);
    const parts: Part[] = [];
    let position = 0;
    let current = startMs;
    for (const marker of payload.matchAll(/<(\d[^<>]*)>/g)) {
      parts.push({ startMs: current, text: payload.slice(position, marker.index) });
      current = timestamp(marker[1]!);
      position = marker.index + marker[0].length;
    }
    parts.push({ startMs: current, text: payload.slice(position) });
    const endMs = timestamp(timing[2]!);
    const bridge = endMs - startMs === 10 && lines.length === 2 && !lines[1]!.trim();
    const lastLine = clean(lines.at(-1)!.replace(/<\d[^<>]*>/g, ''));
    yield { startMs, endMs, parts, bridge, lastLine };
  }
}

function* vttCues(text: string): Generator<Cue> {
  const iterator = rawVttCues(text);
  let current = iterator.next().value;
  while (current) {
    const next = iterator.next().value;
    if (next?.bridge && current.endMs === next.startMs) {
      const repeated = clean(next.parts[0]!.text);
      if (repeated && repeated === current.lastLine && next.parts.length === 1) {
        const following = iterator.next().value;
        const first = following?.parts[0];
        if (
          following?.startMs === next.endMs &&
          first?.text.includes('\n') &&
          clean(first.text.split('\n')[0]!) === repeated
        ) {
          first.text = first.text.slice(first.text.indexOf('\n') + 1);
          current.endMs = next.endMs;
          while (current.parts.at(-1)?.startMs === next.endMs)
            following.parts.unshift(current.parts.pop()!);
          if (!current.parts.length) throw new Error('Empty rolling cue');
          yield current;
          current = following;
          continue;
        }
        yield current;
        yield next;
        current = following;
        continue;
      }
    }
    yield current;
    current = next;
  }
}

export function parseCaptions(
  bytes: Uint8Array,
  format: 'json3' | 'vtt',
  durationMs: number,
): Segment[] | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const segments: Segment[] = [];
    const gapLimit = Math.max(30_000, durationMs / 10);
    let covered = 0;
    let previousStart = -1;
    let previousEnd = 0;
    let previousText = '';
    for (const cue of format === 'json3' ? jsonCues(text) : vttCues(text)) {
      if (
        !Number.isSafeInteger(cue.startMs) ||
        cue.startMs < 0 ||
        cue.startMs < previousStart ||
        !Number.isSafeInteger(cue.endMs) ||
        cue.endMs <= cue.startMs ||
        cue.endMs > durationMs + 1000
      )
        return null;
      previousStart = cue.startMs;
      const endMs = Math.min(cue.endMs, durationMs);
      let cursor = cue.startMs;
      const parts: Part[] = [];
      for (const part of cue.parts) {
        if (!Number.isSafeInteger(part.startMs) || part.startMs < cursor || part.startMs >= endMs)
          return null;
        cursor = part.startMs;
        const cleaned = clean(part.text);
        if (!cleaned) continue;
        const last = parts.at(-1);
        if (last?.startMs === cursor) last.text += ` ${cleaned}`;
        else parts.push({ startMs: cursor, text: cleaned });
      }
      if (!parts.length) continue;
      const full = parts.map((part) => part.text).join(' ');
      if (cue.startMs < previousEnd && cue.parts[0]!.text.includes('\n')) {
        const line = clean(cue.parts[0]!.text.split('\n')[0]!);
        const first = parts[0]!;
        if (
          line &&
          (line === previousText || previousText.endsWith(` ${line}`)) &&
          (first.text === line || first.text.startsWith(`${line} `))
        )
          first.text = first.text.slice(line.length).trim();
      }
      previousEnd = endMs;
      previousText = full;
      for (const [index, part] of parts.entries()) {
        if (!part.text) continue;
        const stop = parts[index + 1]?.startMs ?? endMs;
        if (
          stop <= part.startMs ||
          part.startMs < (segments.at(-1)?.startMs ?? 0) ||
          part.startMs - covered > gapLimit
        )
          return null;
        const previous = segments.at(-1);
        if (previous && previous.startMs < part.startMs && previous.endMs > part.startMs)
          previous.endMs = part.startMs;
        segments.push({ ...part, endMs: stop });
        covered = Math.max(covered, stop);
      }
    }
    if (
      !segments.length ||
      durationMs - covered > gapLimit ||
      (durationMs < 30_000 && covered - segments[0]!.startMs < durationMs / 2)
    )
      return null;
    return segments;
  } catch {
    return null;
  }
}
