#!/usr/bin/env bash
# 将本机已克隆的镜像仓库推送到 GitCode（绕开 GitCode 服务器连不上 GitHub 的问题）
# 前置: scripts/gitcode-create-and-push.sh 已建好空仓并完成 clone
# 用法: bash scripts/gitcode-push-mirrors.sh
set -euo pipefail

GH_ORG="pymss-project"
GC_ORG="pymss-project"
MIRROR_TMP=".tmp/gitcode-mirror"

: "${GITCODE_TOKEN:?请先 export GITCODE_TOKEN}"
: "${GITCODE_USER:?请先 export GITCODE_USER}"

. "$(dirname "${BASH_SOURCE[0]}")/gitcode-auth.sh"

mkdir -p "$MIRROR_TMP"
curl -fsSL "https://api.github.com/orgs/${GH_ORG}/repos?per_page=100" | python3 -c "
import json,sys
for r in json.load(sys.stdin.buffer): print(r['name'])" > .tmp/repo_names.txt

failed=0
while IFS= read -r name; do
  name="${name%$'\r'}"
  m="${MIRROR_TMP}/${name}.git"
  if [ ! -d "$m" ]; then
    echo "==> [${name}] mirror missing, cloning from GitHub"
    if ! git clone --quiet --mirror "https://github.com/${GH_ORG}/${name}.git" "$m"; then
      echo "    CLONE FAILED, skip" >&2
      ((failed+=1))
      continue
    fi
  else
    echo "==> [${name}] updating existing mirror"
    if ! git -C "$m" remote update --prune; then
      echo "    FETCH FAILED, skip" >&2
      ((failed+=1))
      continue
    fi
  fi
  echo "==> [${name}] pushing to GitCode"
  if git -C "$m" "${GC_AUTH[@]}" push --force "${GC_URL}/${name}.git" \
    'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'; then
    echo "    pushed OK"
  else
    echo "    PUSH FAILED" >&2
    ((failed+=1))
  fi
done < .tmp/repo_names.txt
if ((failed)); then
  echo "Failed repositories: $failed" >&2
  exit 1
fi
echo "ALL DONE"
