#!/usr/bin/env bash
set -euo pipefail
umask 022

base=/srv/gamehall-lab
release_id=${1:?Usage: gamehall-lab-deploy COMMIT-RUN-ATTEMPT ARCHIVE_SHA256}
archive_hash=${2:?Missing archive SHA256}
[[ "$release_id" =~ ^[a-f0-9]{40}-[0-9]+-[0-9]+$ ]] || exit 64
[[ "$archive_hash" =~ ^[a-f0-9]{64}$ ]] || exit 64
commit=${release_id%%-*}
archive="$base/incoming/$release_id.tar.gz"
target="$base/releases/$release_id"

exec 9>"$base/deploy.lock"
flock -w 120 9
[[ -f "$archive" && ! -e "$target" ]] || { echo 'Missing archive or release already exists' >&2; exit 65; }
printf '%s  %s\n' "$archive_hash" "$archive" | sha256sum --check --status
mkdir "$target"
tar -xzf "$archive" --no-same-owner --no-same-permissions -C "$target"
test -s "$target/apps/server/dist/index.js"
test -s "$target/apps/web/dist/index.html"
test -s "$target/release.env"
/usr/local/bin/node --input-type=module - "$target/release.json" "$commit" <<'JS'
import fs from 'node:fs';
const release = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (release.commit !== process.argv[3]) throw new Error('Release commit mismatch');
JS

previous=''
if [[ -L "$base/current" ]]; then
  previous=$(readlink -e "$base/current")
elif [[ -e "$base/current" ]]; then
  echo 'Current release must be a symlink' >&2
  exit 66
fi
if [[ -n "$previous" ]]; then
  [[ "$previous" == "$base/releases/"* && -f "$previous/release.json" ]] || exit 66
fi

switch_to() {
  ln -s "$1" "$base/current.next"
  mv -Tf "$base/current.next" "$base/current"
}

healthy() {
  local expected=$1
  for ((attempt=1; attempt<=15; attempt++)); do
    if [[ "$(curl -fsS --max-time 2 http://127.0.0.1:3000/health 2>/dev/null || true)" == ok ]] &&
      curl -fsS --max-time 2 http://127.0.0.1:3000/api/version 2>/dev/null |
        /usr/local/bin/node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.exit(JSON.parse(s).commit===process.argv[1]?0:1)}catch{process.exit(1)}})' "$expected"; then
      return 0
    fi
    sleep 2
  done
  return 1
}

echo "DEPLOY_START release=$release_id previous=${previous:-none}"
switch_to "$target"
if sudo -n /usr/bin/systemctl restart gamehall-lab.service && healthy "$commit"; then
  if [[ -n "$previous" ]]; then
    ln -s "$previous" "$base/previous.next"
    mv -Tf "$base/previous.next" "$base/previous"
  fi
  echo "DEPLOY_SUCCESS release=$release_id commit=$commit"
  exit 0
fi

echo "HEALTH_CHECK_FAILED release=$release_id" >&2
if [[ -n "$previous" ]]; then
  previous_commit=$(/usr/local/bin/node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).commit' "$previous/release.json")
  switch_to "$previous"
  if sudo -n /usr/bin/systemctl restart gamehall-lab.service && healthy "$previous_commit"; then
    echo "ROLLBACK_SUCCESS restored=$previous_commit failed=$commit"
  else
    echo "ROLLBACK_FAILED restored=$previous_commit" >&2
  fi
else
  echo 'NO_PREVIOUS_RELEASE: initial deployment requires repair' >&2
fi
exit 1
