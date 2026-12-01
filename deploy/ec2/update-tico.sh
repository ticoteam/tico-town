#!/usr/bin/env bash
# Update the Tico every instance runs, roll only the Tico containers, and log the version.
#   ./update-tico.sh                rebuild Tico from TICO_GIT_REF (picks up new commits on a branch)
#   ./update-tico.sh --ref <ref>    rebuild at a branch, tag, or full 40-char commit sha; saved to .env once built
#   ./update-tico.sh --pull         pull the latest TICO_IMAGE from its registry instead of building
# Tico Town, its clock, and data/replays/ are left alone; the script prints how to re-run the same seed.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
ENV_FILE=.env
LOG=data/tico-version.log
INFRA='^(tico-town|tico-town-init|tico-town-clock)$'
DEFAULT_MCP_ENTITIES=sunny-squeeze,craft-lemonade,pier-dogs

die() { echo "update-tico: $*" >&2; exit 1; }
usage() { sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; }

ref="" pull=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) [ $# -ge 2 ] || die "--ref needs a value"; ref="$2"; shift 2 ;;
    --ref=*) ref="${1#--ref=}"; shift ;;
    --pull) pull=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done
[ -f "$ENV_FILE" ] || die "missing $ENV_FILE (cp .env.example .env)"
[ -z "$ref" ] || [ "$pull" -eq 0 ] || die "use --ref or --pull, not both"
if [ -n "$ref" ]; then
  # Git ref names only: no spaces, no '..', no leading '-', nothing the shell or Docker could read as syntax.
  [[ "$ref" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$ && "$ref" != *..* && "$ref" != *.lock && "$ref" != */ ]] ||
    die "invalid ref: $ref"
fi

# Last KEY=value in .env, without surrounding quotes.
env_get() {
  local v
  v="$(grep -E "^$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2-)" || true
  v="${v%\"}"
  v="${v#\"}"
  printf '%s' "$v"
}

set_env() {
  local tmp
  tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  awk -v k="$1" -v v="$2" '$0 ~ "^" k "=" { print k "=" v; done = 1; next } { print } END { if (!done) print k "=" v }' \
    "$ENV_FILE" >"$tmp"
  mv "$tmp" "$ENV_FILE"
}

# Fail before touching anything if the version log can't be appended (e.g. Docker created data/ as root or log is read-only).
if ! { mkdir -p "$SCRIPT_DIR/data" && : >>"$LOG"; } 2>/dev/null; then
  die "cannot write $SCRIPT_DIR/$LOG; data/ is not yours (fix: sudo chown $(id -un) $SCRIPT_DIR/data)"
fi

command -v docker >/dev/null || die "docker is not installed"
all_services="$(docker compose config --services)" || die "docker compose config failed"
services=()
while IFS= read -r s; do
  if [[ "$s" =~ ^tico- && ! "$s" =~ $INFRA ]]; then services+=("$s"); fi
done <<<"$all_services"
[ ${#services[@]} -gt 0 ] || die "no Tico services enabled (check COMPOSE_PROFILES in $ENV_FILE)"

# Each running Tico needs a token, and each token needs a running Tico (else that business sits idle).
want="$(printf '%s\n' "${services[@]#tico-}" | sort | paste -sd, -)"
have="$(env_get TICO_TOWN_MCP_ENTITIES)"
have="$(printf '%s' "${have:-$DEFAULT_MCP_ENTITIES}" | tr ',' '\n' | tr -d ' ' | grep -v '^$' | sort | paste -sd, -)" || true
[ "$want" = "$have" ] ||
  echo "update-tico: warning: TICO_TOWN_MCP_ENTITIES ($have) differs from the enabled Tico services ($want)" >&2

image="$(env_get TICO_IMAGE)"
image="${image:-tico:local}"
if [ "$pull" -eq 1 ]; then
  docker compose pull "${services[@]}"
  version="pull $image"
else
  new_ref="$ref"
  repo="$(env_get TICO_GIT_REPO)"
  repo="${repo:-https://github.com/ticoteam/tico.git}"
  if [ -z "$ref" ]; then
    ref="$(env_get TICO_GIT_REF)"
    ref="${ref:-main}"
  fi
  # Pin the build to the full commit the ref points at now (peeled for annotated tags), so the log is exact.
  if [[ "$ref" =~ ^[0-9a-f]{40}$ ]]; then
    commit="$ref"
  elif [[ "$ref" =~ ^[0-9a-f]{7,39}$ ]] && ! git ls-remote --exit-code "$repo" "refs/heads/$ref" "refs/tags/$ref" >/dev/null 2>&1; then
    die "abbreviated sha $ref: pass the full 40-character commit (Docker's git build context needs it)"
  else
    commit="$(git ls-remote "$repo" "refs/heads/$ref" "refs/tags/$ref" "refs/tags/$ref^{}" 2>/dev/null |
      awk '$2 ~ /\^\{\}$/ { peeled = $1 } !first { first = $1 } END { print peeled ? peeled : first }')" || true
  fi
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "cannot resolve $ref to a commit in $repo"
  # All Tico services share one image tag, so building one builds it for every instance.
  TICO_GIT_REF="$commit" docker compose build --pull "${services[0]}"
  # Only a successful build moves .env to the new ref.
  [ -z "$new_ref" ] || set_env TICO_GIT_REF "$new_ref"
  version="ref $ref commit $commit"
fi

docker compose up -d --no-deps --force-recreate "${services[@]}"

image_id="$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || echo unknown)"
printf '%s\t%s\timage %s\tinstances %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$version" "$image_id" "$want" >>"$LOG"

seed="$(env_get TICO_TOWN_SEED)"
weather="$(env_get TICO_TOWN_WEATHER)"
cat <<EOF

Tico updated ($version) on ${#services[@]} instance(s); logged to $LOG. Replays in data/replays/ were not touched.
Re-run the same seed from minute 0 for a before/after comparison (the current run's replay is written on stop):
  cd $(pwd) && TICO_TOWN_SEED=${seed:-1} TICO_TOWN_WEATHER=${weather:-mild} docker compose up -d --force-recreate
EOF
