#!/bin/sh
# Downloads the pinned local ASR model (NVIDIA Parakeet TDT 0.6b v3, int8, sherpa-onnx export) into
# the directory given as the first argument and verifies each file by SHA-256. The files come from a
# fixed Hugging Face commit: the GitHub release archive of the same name is replaced in place.
# The Docker image runs this at build time; for a host run, point MEDIA_ASR_MODEL_DIR at the result.
set -eu

NAME=sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8
# Marks saved transcripts with the model that made them (`localChecksum` in providers.ts). It is the
# checksum of the archive these files first came in; give it a new value whenever a file changes.
MODEL_ID=a2bc508667e1016024d4a335627c1f3d866a0b9e70a2279fed299b18e756e3d1
REVISION=47ae16ffe8296c615b38407145d645adf5f9e8c0
URL="https://huggingface.co/csukuangfj/$NAME/resolve/$REVISION"

target=${1:?usage: fetch-asr-model.sh <target-directory>}
if [ -s "$target/encoder.int8.onnx" ] && [ -s "$target/decoder.int8.onnx" ] &&
  [ -s "$target/joiner.int8.onnx" ] && [ -s "$target/tokens.txt" ]; then
  echo "ASR model already present in $target"
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for file in encoder.int8.onnx decoder.int8.onnx joiner.int8.onnx tokens.txt; do
  curl --fail --location --silent --show-error --retry 3 --output "$work/$file" "$URL/$file"
done
(cd "$work" && sha256sum -c - >/dev/null) <<'SUMS'
269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8  encoder.int8.onnx
0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5  decoder.int8.onnx
cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98  joiner.int8.onnx
d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d  tokens.txt
SUMS
mkdir -p "$target"
for file in encoder.int8.onnx decoder.int8.onnx joiner.int8.onnx tokens.txt; do
  mv "$work/$file" "$target/$file"
done
echo "ASR model $NAME ($MODEL_ID) installed in $target"
