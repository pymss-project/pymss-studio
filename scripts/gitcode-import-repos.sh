#!/usr/bin/env bash
# 批量将 GitHub pymss-project 组织的所有仓库导入 GitCode（gitcode.com/pymss-project）
# 依赖: GITCODE_TOKEN 环境变量
# 用法: bash scripts/gitcode-import-repos.sh
set -euo pipefail

GH_ORG="pymss-project"
GC_ORG="pymss-project"
API="https://api.gitcode.com/api/v5"

: "${GITCODE_TOKEN:?请先 export GITCODE_TOKEN=<你的GitCode个人访问令牌>}"

mkdir -p .tmp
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
  echo "==> importing ${name}"
  if ! gitcode_create_repo "$name" "$desc" import; then
    ((failed+=1))
  fi
  sleep 2
done < .tmp/repo_list.tsv
if ((failed)); then
  echo "Failed repositories: $failed" >&2
  exit 1
fi
echo "ALL DONE"
