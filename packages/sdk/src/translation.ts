import { createHash } from 'node:crypto';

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

const sentenceEnd = /[.!?…。！？][)"'»”’\]]*(?=\s)/gu;

/**
 * Splits text into pieces of at most `maxChars`, preferring paragraph breaks, then sentence ends,
 * then any whitespace in the second half of each window. Blank text yields no pieces.
 */
export function translationPieces(
  text: string,
  maxChars = TRANSLATION_PIECE_CHARS,
): TranslationPiece[] {
  const pieces: TranslationPiece[] = [];
  let rest = text.trim();
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars + 1);
    const floor = Math.floor(maxChars / 2);
    let cut = window.lastIndexOf('\n\n');
    if (cut < floor) {
      cut = -1;
      for (const match of window.matchAll(sentenceEnd))
        if (match.index + match[0].length >= floor) cut = match.index + match[0].length;
    }
    if (cut < floor) cut = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'));
    if (cut < floor) cut = maxChars;
    const separator = rest.slice(cut).match(/^\s*/)![0];
    pieces.push({
      text: rest.slice(0, cut).trimEnd(),
      separator: separator.includes('\n\n')
        ? '\n\n'
        : separator.includes('\n')
          ? '\n'
          : separator && ' ',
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
