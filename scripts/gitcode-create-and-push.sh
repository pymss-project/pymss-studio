#!/usr/bin/env bash
# 建空仓（GitCode 后端连不上 GitHub，import_url 导入会失败，改为本机中转推送）
# 用法: bash scripts/gitcode-create-and-push.sh
set -euo pipefail

GH_ORG="pymss-project"
GC_ORG="pymss-project"
API="https://api.gitcode.com/api/v5"

: "${GITCODE_TOKEN:?请先 export GITCODE_TOKEN}"

MIRROR_TMP=".tmp/gitcode-mirror"
mkdir -p "$MIRROR_TMP"

. "$(dirname "${BASH_SOURCE[0]}")/gitcode-auth.sh"
. "$(dirname "${BASH_SOURCE[0]}")/gitcode-repo.sh"

curl -fsSL "https://api.github.com/orgs/${GH_ORG}/repos?per_page=100" | python3 -c "
import json,sys
for r in json.load(sys.stdin.buffer):
    desc = (r['description'] or '').replace('\r', ' ').replace('\n', ' ').replace('\t', ' ')
    sys.stdout.buffer.write((r['name'] + '\t' + desc + '\n').encode('utf-8'))" > .tmp/repo_list.tsv

failed=0
while IFS=$'\t' read -r name desc; do
  name="${name%$'\r'}"
  desc="${desc%$'\r'}"
  echo "==> [${name}] creating repo"
  if ! gitcode_create_repo "$name" "$desc" create; then
    ((failed+=1))
    continue
  fi

  echo "==> [${name}] cloning from GitHub"
  rm -rf "${MIRROR_TMP:?}/${name}.git"
  if ! git clone --quiet --mirror "https://github.com/${GH_ORG}/${name}.git" "${MIRROR_TMP}/${name}.git"; then
    echo "    CLONE FAILED, skip" >&2
    ((failed+=1))
    continue
  fi

  echo "==> [${name}] pushing mirror to GitCode"
  if git -C "${MIRROR_TMP}/${name}.git" \
    "${GC_AUTH[@]}" \
    push --force "${GC_URL}/${name}.git" \
    'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'; then
    echo "    pushed OK"
  else
    echo "    PUSH FAILED" >&2
    ((failed+=1))
  fi
done < .tmp/repo_list.tsv
if ((failed)); then
  echo "Failed repositories: $failed" >&2
  exit 1
fi
echo "ALL DONE"
