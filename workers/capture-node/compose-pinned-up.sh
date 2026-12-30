#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'usage: %s ENV_FILE COMPOSE_FILE\n' "$0" >&2
  exit 2
fi

env_file=$1
compose_file=$2
compose=(docker compose --project-name archerfish --env-file "$env_file" -f "$compose_file")

fail() {
  printf 'Archerfish start refused: %s\n' "$1" >&2
  exit 1
}

if ! configured_images=$("${compose[@]}" --profile capture config --images); then
  fail 'could not resolve the Compose image references'
fi
mapfile -t image_refs <<<"$configured_images"
if [[ ${#image_refs[@]} -ne 2 ]]; then
  fail 'expected exactly one image reference for the agent and one for the proxy'
fi

image_ref=${image_refs[0]}
if [[ ! $image_ref =~ ^docker\.io/cyanautomation/archerfish@sha256:[0-9a-f]{64}$ ]]; then
  fail 'the image reference must be docker.io/cyanautomation/archerfish@sha256:<64 lowercase hex characters>'
fi
if [[ ${image_refs[1]} != "$image_ref" ]]; then
  fail 'the agent and proxy must use the same image reference'
fi

if ! image_platform=$(docker image inspect "$image_ref" --format '{{.Os}}/{{.Architecture}}' 2>/dev/null); then
  fail 'the exact pinned image digest is not available locally'
fi
if [[ $image_platform != 'linux/arm64' ]]; then
  fail "the pinned image platform is $image_platform; expected linux/arm64"
fi

if ! image_digests=$(docker image inspect "$image_ref" --format '{{range .RepoDigests}}{{println .}}{{end}}' 2>/dev/null); then
  fail 'could not inspect the local image digest references'
fi
canonical_repo_digest=${image_ref#docker.io/}
if ! grep -Fqx -- "$image_ref" <<<"$image_digests" \
  && ! grep -Fqx -- "$canonical_repo_digest" <<<"$image_digests"; then
  fail 'the exact pinned digest is not present in the local image RepoDigests'
fi

exec "${compose[@]}" --profile capture up -d
