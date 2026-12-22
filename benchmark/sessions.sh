#!/usr/bin/env bash
set -euo pipefail
[[ "$1" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 2
image="ghcr.io/ticoteam/tico:$1"
docker pull "$image"
container=$(docker run -d --network none --cpus 4 --memory 8g \
  -e 'TICO_TEAM_NAME=Town Lab Benchmark' -e TICO_OWNER_EMAIL=owner@example.invalid \
  -e TICO_SCHEDULER=0 -e TICO_BACKUP=off -e TICO_TELEMETRY=0 \
  "$image" server --initialize-empty)
trap 'docker rm -fv "$container" >/dev/null' EXIT
for i in {1..75}; do
  if docker exec "$container" python -c 'import urllib.request; urllib.request.urlopen("http://127.0.0.1:8765/healthz",timeout=2)' 2>/dev/null; then break; fi
  if [[ "$i" == 75 ]]; then echo "Isolated server did not start"; exit 1; fi
  sleep 2
done
docker cp scripts/tico-lab/hub_load.py "$container:/tmp/hub_load.py"
docker cp benchmark/sessions.py "$container:/tmp/sessions.py"
docker exec "$container" python /tmp/sessions.py > "$2"
docker image inspect "$image" --format '{{index .RepoDigests 0}}' > "$2.digest"
