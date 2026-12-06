#!/bin/sh
# Downloads the pinned local ASR model (NVIDIA Parakeet TDT 0.6b v3, int8, sherpa-onnx export) into
# the directory given as the first argument and verifies the archive by SHA-256 before unpacking.
# The Docker image runs this at build time; for a host run, point MEDIA_ASR_MODEL_DIR at the result.
set -eu

NAME=sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8
URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$NAME.tar.bz2"
SHA256=1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9

target=${1:?usage: fetch-asr-model.sh <target-directory>}
if [ -s "$target/encoder.int8.onnx" ] && [ -s "$target/decoder.int8.onnx" ] &&
  [ -s "$target/joiner.int8.onnx" ] && [ -s "$target/tokens.txt" ]; then
  echo "ASR model already present in $target"
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl --fail --location --silent --show-error --retry 3 --output "$work/model.tar.bz2" "$URL"
echo "$SHA256  $work/model.tar.bz2" | sha256sum -c - >/dev/null
tar -xjf "$work/model.tar.bz2" -C "$work"
mkdir -p "$target"
for file in encoder.int8.onnx decoder.int8.onnx joiner.int8.onnx tokens.txt; do
  mv "$work/$NAME/$file" "$target/$file"
done
echo "ASR model $NAME installed in $target"
