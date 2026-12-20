import { z } from 'zod';
import {
  MAX_ARTICLE_SECTIONS,
  articleSchema,
  processedMediaDetailsSchema,
  provenanceSchema,
  segmentSchema,
  rangeSchema,
} from '@media-ingest/contracts';

const name = z.string().min(1);
const time = z.number().nonnegative();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const reason = z.enum([
  'missing',
  'language',
  'invalid',
  'limit',
  'timeout',
  'unavailable',
  'duration',
]);
export type CaptionReason = z.infer<typeof reason>;
export const planSettingsSchema = z.strictObject({
  localModel: name.nullable(),
  localChecksum: name.nullable(),
  parser: name,
  selector: name,
  sampler: name,
  decoder: name,
  segmenter: name,
  renderer: name,
  template: name,
  interval: z.number().positive().nullable(),
});
export type PlanSettings = z.infer<typeof planSettingsSchema>;
export const chunkSchema = z.strictObject({
  index: z.int().nonnegative(),
  startMs: time,
  endMs: time,
  keepStartMs: time.optional(),
  keepEndMs: time.optional(),
});
export const preparationSchema = z.strictObject({
  media: z.strictObject({ namespace: name, sourceKey: name }),
  details: processedMediaDetailsSchema.strict(),
  fingerprint: name.nullable(),
  route: name,
  fallbackReason: reason.optional(),
  captionKey: hash.optional(),
  speechPlan: z.array(chunkSchema).optional(),
  resultKey: hash.optional(),
});
export type Preparation = z.infer<typeof preparationSchema>;
export const chunkOutputSchema = z.strictObject({
  text: z.string(),
  segments: z.array(segmentSchema.strict()),
  timeRanges: z.array(rangeSchema.strict()),
  detectedLanguage: z.string().nullable(),
  provenance: provenanceSchema.optional(),
});
export const evidenceManifestSchema = z
  .strictObject({
    version: z.literal(1),
    transcript: chunkOutputSchema.optional(),
    blobs: z.array(
      z.strictObject({
        ref: name,
        sha256: hash,
        sizeBytes: z.int().positive(),
        id: name.optional(),
        atMs: time.optional(),
      }),
    ),
  })
  .refine(({ transcript, blobs }) =>
    transcript
      ? blobs.length <= 1 && blobs.every((blob) => blob.id === undefined && blob.atMs === undefined)
      : blobs.every((blob) => blob.id !== undefined && blob.atMs !== undefined),
  );
export type EvidenceManifest = z.infer<typeof evidenceManifestSchema>;
const fraction = time.max(1);
const figure = z.strictObject({
  atMs: time,
  caption: name,
  alt: name,
  crop: z.strictObject({ x: fraction, y: fraction, w: fraction, h: fraction }).optional(),
});
const section = articleSchema.shape.sections.element.strict().extend({ figure: figure.optional() });
export const finalizationSchema = z.strictObject({
  captionFallback: reason.optional(),
  synthesis: z
    .strictObject({ text: z.string(), timeRanges: z.array(rangeSchema.strict()) })
    .optional(),
  translation: z.strictObject({ sourceHash: name, pieces: z.array(z.string()) }).optional(),
  article: z
    .strictObject({
      article: articleSchema
        .strict()
        .extend({ sections: z.array(section).min(1).max(MAX_ARTICLE_SECTIONS) }),
      sourceLanguage: z.string().nullable(),
    })
    .optional(),
});
