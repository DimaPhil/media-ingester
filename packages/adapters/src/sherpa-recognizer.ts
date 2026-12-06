import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { MediaError } from '@media-ingest/sdk';
import { LOCAL_ASR_SETTING, type RecognizedWindow, type Recognizer } from './local-asr.js';

/** The part of `sherpa-onnx-node`'s non-streaming API this adapter uses. */
interface SherpaStream {
  acceptWaveform(wave: { samples: Float32Array; sampleRate: number }): void;
}
interface SherpaRecognizer {
  createStream(): SherpaStream;
  decodeAsync(stream: SherpaStream): Promise<Partial<RecognizedWindow>>;
}
interface SherpaModule {
  OfflineRecognizer: { createAsync(config: unknown): Promise<SherpaRecognizer> };
}

const MODEL_FILES = {
  encoder: 'encoder.int8.onnx',
  decoder: 'decoder.int8.onnx',
  joiner: 'joiner.int8.onnx',
  tokens: 'tokens.txt',
} as const;

/**
 * Loads NVIDIA Parakeet TDT (a NeMo transducer exported for sherpa-onnx) on the CPU. The native
 * library is required only here, so processes that never transcribe locally do not load it.
 */
export async function loadSherpaRecognizer(modelDir: string, threads = 4): Promise<Recognizer> {
  const path = (file: string) => join(modelDir, file);
  for (const file of Object.values(MODEL_FILES))
    await access(path(file)).catch(() => {
      throw new MediaError(
        'provider_not_configured',
        `${LOCAL_ASR_SETTING} does not contain the local speech model`,
        false,
        { provider: 'local', setting: LOCAL_ASR_SETTING, missingFile: file },
      );
    });
  const sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as SherpaModule;
  const recognizer = await sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: path(MODEL_FILES.encoder),
        decoder: path(MODEL_FILES.decoder),
        joiner: path(MODEL_FILES.joiner),
      },
      tokens: path(MODEL_FILES.tokens),
      numThreads: threads,
      provider: 'cpu',
      debug: 0,
      modelType: 'nemo_transducer',
    },
  });
  return {
    async decode(samples, sampleRate) {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate });
      const result = await recognizer.decodeAsync(stream);
      return {
        tokens: result.tokens ?? [],
        timestamps: result.timestamps ?? [],
        ...(result.durations ? { durations: result.durations } : {}),
      };
    },
  };
}
