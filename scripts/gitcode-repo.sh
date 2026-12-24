# The request body goes directly to curl. Only report public HTTP status text
# and numeric error codes, since API error messages can echo request fields.
gitcode_create_repo() {
  local name="$1" desc="$2" mode="$3"
  python3 -c '
import json, os, sys
name, desc, mode = sys.argv[1:]
payload = {
    "access_token": os.environ["GITCODE_TOKEN"],
    "name": name, "path": name, "description": desc,
    "public": 1, "auto_init": False,
}
if mode == "import":
    payload["import_url"] = f"https://github.com/pymss-project/{name}.git"
print(json.dumps(payload))
' "$name" "$desc" "$mode" |
    curl -sS --max-time 55 -X POST "${API}/orgs/${GC_ORG}/repos" \
      -H "Content-Type: application/json" --data-binary @- --write-out '\n%{http_code}' |
    python3 -c '
from http.client import responses
import json, sys

mode, repo = sys.argv[1:]
body, _, status = sys.stdin.buffer.read().rpartition(b"\n")
if not status.isdigit() or int(status) == 0:
    sys.exit(f"[{repo}] GitCode request failed")
status = int(status)
reason = responses.get(status, "Request failed")
try:
    data = json.loads(body.decode("utf-8"))
except (UnicodeDecodeError, json.JSONDecodeError):
    data = None
if not isinstance(data, dict):
    sys.exit(f"[{repo}] HTTP {status} {reason} - invalid GitCode response")
if 200 <= status < 300 and (data.get("id") or data.get("full_name")):
    print("    created OK" if mode == "create" else f"    OK: {repo}")
    sys.exit(0)

messages = [str(data.get(field, "")).lower() for field in ("message", "error_msg")]
if mode == "create" and status in (400, 409, 422) and any(
    text in message for message in messages for text in ("already exists", "already been taken", "已存在")
):
    print(f"    Repository already exists: {repo}")
    sys.exit(0)

code = str(data.get("error_code", ""))
detail = f" (error_code={code})" if code.isdecimal() else ""
sys.exit(f"[{repo}] GitCode failed: HTTP {status} {reason}{detail}")
' "$mode" "$GC_ORG/$name"
}
