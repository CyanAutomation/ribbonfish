#!/usr/bin/env bash
set -euo pipefail

image=${ARCHERFISH_TEST_IMAGE:-}
if [[ $image != 'cyanautomation/archerfish:ci-arm64' ]]; then
  printf 'expected the locally built native ARM64 CI image; refusing %s\n' "${image:-<missing>}" >&2
  exit 1
fi
if [[ $(uname -m) != aarch64 ]]; then
  printf 'Compose package smoke must run on a native ARM64 host\n' >&2
  exit 1
fi

image_metadata=$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}} {{.Id}}') || {
  printf 'native CI image is not available locally: %s\n' "$image" >&2
  exit 1
}
read -r image_platform image_id <<<"$image_metadata"
if [[ $image_platform != 'linux/arm64' || ! $image_id =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf 'unexpected native CI image identity: %s\n' "$image_metadata" >&2
  exit 1
fi
printf 'Compose security smoke image: %s %s\n' "$image_platform" "$image_id"

repo_root=$(cd "$(dirname "$0")/../../.." && pwd)
compose_file="$repo_root/workers/capture-node/compose.pinned.yaml"
temp_dir=$(mktemp -d)
project="archerfish-compose-smoke-$$"
agent_name="${project}-agent"
proxy_name="${project}-proxy"
env_file="$temp_dir/archerfish.env"
override_file="$temp_dir/compose.override.yaml"
key_file="$temp_dir/capture-node.key"

cleanup() {
  docker rm -f "$agent_name" "$proxy_name" >/dev/null 2>&1 || true
  docker compose --project-name "$project" --env-file "$env_file" \
    -f "$compose_file" -f "$override_file" down --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$temp_dir"
}
trap cleanup EXIT

printf 'synthetic fixture only\n' >"$key_file"
chmod 0400 "$key_file"
cat >"$env_file" <<EOF
ARCHERFISH_IMAGE=$image
CAPTURE_NODE_ENABLED=false
CAPTURE_NODE_ID=compose-security-smoke
RIBBONFISH_API_BASE_URL=https://127.0.0.1.invalid
CAPTURE_NODE_ALLOWED_HOSTS=example.invalid
CAPTURE_NODE_KEY_FILE=$key_file
EOF
cat >"$override_file" <<'EOF'
services:
  archerfish-agent:
    image: ${ARCHERFISH_TEST_IMAGE:?the native CI image must be present}
  archerfish-egress:
    image: ${ARCHERFISH_TEST_IMAGE:?the native CI image must be present}
networks:
  capture_outbound:
    internal: true
EOF

compose=(docker compose --project-name "$project" --env-file "$env_file" \
  -f "$compose_file" -f "$override_file" --profile capture)
configured_images=$("${compose[@]}" config --images)
expected_images=$(printf '%s\n%s' "$image" "$image")
if [[ $configured_images != "$expected_images" ]]; then
  printf 'Compose did not resolve both services to the exact local test image\n%s\n' "$configured_images" >&2
  exit 1
fi
"${compose[@]}" config --quiet

"${compose[@]}" run --no-deps --name "$agent_name" --entrypoint node \
  archerfish-agent scripts/compose-sandbox-smoke.ts agent
"${compose[@]}" run --no-deps --name "$proxy_name" --entrypoint node \
  archerfish-egress scripts/compose-sandbox-smoke.ts proxy

for container_name in "$agent_name" "$proxy_name"; do
  container_image_id=$(docker inspect "$container_name" --format '{{.Image}}')
  if [[ $container_image_id != "$image_id" ]]; then
    printf 'container %s used image %s, expected %s\n' "$container_name" "$container_image_id" "$image_id" >&2
    exit 1
  fi
done

printf 'agent and proxy runtime controls passed; only synthetic containers ran and cleanup is automatic\n'
