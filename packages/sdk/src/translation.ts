import { createHash } from 'node:crypto';
import { MediaError } from './errors.js';

/**
 * Characters of source text per translation call. A provider's output cap and deadline apply to
 * one call, so long transcripts are translated piece by piece and each piece is checkpointed.
 */
export const TRANSLATION_PIECE_CHARS = 12_000;

export interface TranslationPiece {
  text: string;
  /** Whitespace that followed this piece in the source; rejoins the translated pieces. */
  separator: string;
}

// Latin-script ends need following whitespace ("3.5" is not an end); CJK text has none.
const sentenceEnd = /[.!?…][)"'»”’\]]*(?=\s)|[。！？][)"'»”’」』）\]]*/gu;

/**
 * Splits text into pieces of at most `maxChars`, preferring paragraph breaks, then sentence ends,
 * then any whitespace in the second half of each window. Blank text yields no pieces.
 */
export function translationPieces(
  text: string,
  maxChars = TRANSLATION_PIECE_CHARS,
): TranslationPiece[] {
  if (!Number.isInteger(maxChars) || maxChars < 2)
    throw new MediaError(
      'invalid_configuration',
      'Translation piece size must be an integer of at least 2',
    );
  const pieces: TranslationPiece[] = [];
  let rest = text.trim();
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars + 1);
    const floor = Math.floor(maxChars / 2);
    let cut = window.lastIndexOf('\n\n');
    if (cut < floor) {
      cut = -1;
      for (const match of window.matchAll(sentenceEnd)) {
        const end = match.index + match[0].length;
        if (end >= floor && end <= maxChars) cut = end;
      }
    }
    if (cut < floor) cut = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'));
    if (cut < floor) {
      cut = maxChars;
      // Never split a surrogate pair: half a character is invalid text for the provider.
      const last = rest.charCodeAt(cut - 1);
      if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
    }
    const separator = rest.slice(cut).match(/^\s*/)![0];
    // A cut after a CJK sentence end has no whitespace, but its translation may be in a spaced
    // script; a space keeps the sentences apart there. Only a hard cut joins with nothing.
    const sentence = !separator && /[。！？][)"'»”’」』）\]]*$/u.test(rest.slice(0, cut));
    pieces.push({
      text: rest.slice(0, cut).trimEnd(),
      separator: separator.includes('\n\n')
        ? '\n\n'
        : separator.includes('\n')
          ? '\n'
          : separator || sentence
            ? ' '
            : '',
    });
    rest = rest.slice(cut).trimStart();
  }
  if (rest) pieces.push({ text: rest, separator: '' });
  return pieces;
}

/**
 * Identifies the exact pieces, so a saved translation is reused only for the same text split at
 * the same boundaries; a later change to the split rule invalidates it.
 */
export function translationSourceHash(pieces: TranslationPiece[]): string {
  return createHash('sha256')
    .update(JSON.stringify(pieces.map((piece) => [piece.text, piece.separator])))
    .digest('hex');
}

export function joinTranslation(pieces: TranslationPiece[], translated: string[]): string {
  return pieces
    .map((piece, index) => translated[index]!.trim() + piece.separator)
    .join('')
    .trim();
}
