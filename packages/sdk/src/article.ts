import type { Article } from '@media-ingest/contracts';

/** Tallest video an article job asks sources for; frames need legible slides, not full resolution. */
export const ARTICLE_MAX_VIDEO_HEIGHT = 720;

/** `m:ss`, or `h:mm:ss` from one hour. */
export function clockTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}

/** Plain-text rendering of an article for callers that read only `result.text`. */
export function articleText(article: Article): string {
  const blocks = [article.title, article.dek];
  if (article.takeaways.length)
    blocks.push(
      article.takeaways
        .map((item) => `- ${item.label}: ${item.text} [${clockTime(item.atMs)}]`)
        .join('\n'),
    );
  for (const section of article.sections) {
    blocks.push(`${section.heading} [${clockTime(section.atMs)}]`, ...section.paragraphs);
    if (section.figure)
      blocks.push(`[Figure at ${clockTime(section.figure.atMs)}: ${section.figure.caption}]`);
  }
  blocks.push(article.audience);
  return blocks.join('\n\n');
}
