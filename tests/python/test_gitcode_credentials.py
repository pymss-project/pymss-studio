"""Offline checks for the GitCode maintenance scripts."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
# Passing a bare "bash" to CreateProcess can select the System32 WSL launcher
# before the Git Bash executable on the runner's PATH.
BASH_EXECUTABLE = shutil.which("bash")
TOKEN = "fixture-only-abc&123"
REPO_SCRIPTS = ("gitcode-create-and-push.sh", "gitcode-import-repos.sh")


@unittest.skipUnless(BASH_EXECUTABLE and shutil.which("git"), "Bash and Git are required")
class GitCodeCredentialTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        scripts = self.root / "scripts"
        scripts.mkdir()
        for source in SCRIPTS.glob("gitcode-*.sh"):
            text = source.read_text(encoding="utf-8").replace("/tmp/pymss-gitcode.lock", "$ROOT/test.lock")
            (scripts / source.name).write_bytes(text.encode())

    def bash(self, script, *, success=True, **env):
        result = subprocess.run(
            [BASH_EXECUTABLE, "-c", script], cwd=self.root, text=True, capture_output=True, timeout=15,
            env={**os.environ, "GITCODE_USER": "fixture", "GITCODE_TOKEN": TOKEN, "TEST_PYTHON": sys.executable,
                 "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
                 "GIT_ASKPASS": "false", "GIT_TERMINAL_PROMPT": "0", **env},
        )
        self.assertNotIn(TOKEN, result.stdout + result.stderr)
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def test_git_uses_scoped_credentials_without_secrets_in_arguments(self):
        self.bash(r'''
set -euo pipefail
GC_ORG=example
source ./scripts/gitcode-auth.sh
[[ "$GC_URL" == https://gitcode.com/example ]]
[[ "${GC_AUTH[*]}" != *"$GITCODE_TOKEN"* ]]
reply=$(printf 'url=%s/repo.git\n\n' "$GC_URL" | git "${GC_AUTH[@]}" credential fill)
[[ "$reply" == *"username=fixture"* && "$reply" == *"password=$GITCODE_TOKEN"* ]]
if printf 'url=https://example.invalid/repo.git\n\n' | git "${GC_AUTH[@]}" credential fill >/dev/null 2>&1; then exit 1; fi
''')

    def run_repos(self, script, **options):
        return self.bash(r'''
python3() { "$TEST_PYTHON" "$@"; }
sleep() { :; }
git() { echo "git $*"; [[ -z "$FAIL_GIT" || " $* " != *" $FAIL_GIT "* ]]; }
curl() {
  echo "curl $*" >&2
  if [[ "$*" == *api.github.com* ]]; then
    echo "$REPOS"
    return
  fi
  [[ "$*" == *"--data-binary @-"* && "$*" == *"%{http_code}"* ]] || return 1
  python3 -c 'import json, os, sys; assert json.load(sys.stdin)["access_token"] == os.environ["GITCODE_TOKEN"]' || return 1
  if [[ "$name" == repo ]]; then
    printf '%s\n%s' "$RESPONSE" "$STATUS"
  else
    printf '{"id":2,"full_name":"pymss-project/next"}\n201'
  fi
}
source ./scripts/''' + script, **{
            "REPOS": '[{"name":"repo","description":"example"}]',
            "RESPONSE": '{"id":1,"full_name":"pymss-project/repo"}', "STATUS": "201", "FAIL_GIT": "", **options,
        })

    def test_repository_requests_stream_credentials_without_writing_payloads(self):
        for script in REPO_SCRIPTS:
            with self.subTest(script=script):
                output = self.run_repos(script)
                self.assertIn("created OK" if "create" in script else "OK: pymss-project/repo", output)
                self.assertFalse((self.root / ".tmp/payload.json").exists())

    def test_denied_repository_is_skipped_and_batch_reports_failure(self):
        for script in REPO_SCRIPTS:
            with self.subTest(script=script):
                output = self.run_repos(script, success=False,
                                        REPOS='[{"name":"repo","description":null},{"name":"next","description":null}]',
                                        RESPONSE='{"message":"Forbidden","detail":"' + TOKEN + '"}', STATUS="403")
                self.assertIn("403 Forbidden", output)
                self.assertNotIn("repo.git", output)
                self.assertIn("next.git" if "create" in script else "OK: pymss-project/next", output)
                self.assertIn("Failed repositories: 1", output)
                self.assertNotIn("ALL DONE", output)

    def test_only_an_explicit_duplicate_can_continue_to_push(self):
        output = self.run_repos(REPO_SCRIPTS[0], RESPONSE='{"message":"repository already exists"}', STATUS="400")
        self.assertIn("push --force", output)
        output = self.run_repos(REPO_SCRIPTS[0], success=False, RESPONSE='{"error_code":400}', STATUS="400")
        self.assertIn("400 Bad Request", output)
        self.assertNotIn("git clone", output)

    def test_duplicate_response_uses_utf8_and_checks_both_message_fields(self):
        for response in ('{"message":"仓库已存在"}', '{"message":"Bad Request","error_msg":"repository already exists"}'):
            with self.subTest(response=response):
                output = self.run_repos(REPO_SCRIPTS[0], RESPONSE=response, STATUS="400", PYTHONIOENCODING="gbk")
                self.assertIn("Repository already exists", output)
                self.assertIn("push --force", output)

    def test_clone_and_push_failures_fail_the_batch(self):
        for operation in ("clone", "push"):
            with self.subTest(operation=operation):
                output = self.run_repos(REPO_SCRIPTS[0], success=False, FAIL_GIT=operation)
                self.assertIn(operation.upper() + " FAILED", output)
                self.assertNotIn("ALL DONE", output)

    def test_invalid_response_does_not_print_the_body(self):
        output = self.run_repos(REPO_SCRIPTS[1], success=False, RESPONSE=TOKEN, STATUS="502")
        self.assertIn("502 Bad Gateway", output)
        self.assertNotIn("Traceback", output)

    def run_mirrors(self, script, failure=""):
        mirrors = self.root / ".tmp/gitcode-mirror"
        (mirrors / "next.git").mkdir(parents=True, exist_ok=True)
        if failure != "clone":
            (mirrors / "repo.git").mkdir(exist_ok=True)
        self.bash(r'''
export PYMSS_SYNC_LOG="$PWD/sync.log" PYMSS_NO_PROXY=1
sleep() { :; }
flock() { :; }
timeout() { shift; "$@"; }
curl() { echo '[{"name":"repo"},{"name":"next"}]'; }
python3() {
  "$TEST_PYTHON" "$@" | while IFS= read -r row; do
    printf '%s\r\n' "${row%$'\r'}"
  done
}
git() {
  case " $* " in
    *" remote update "*) op=fetch ;;
    *" clone "*) op=clone ;;
    *" push "*) op=push ;;
    *) return 0 ;;
  esac
  printf '%s %s\n' "$op" "$*" >> calls
  [[ "$*" != */repo.git* || "$op" != "$FAIL_GIT" ]]
}
: > calls
source ./scripts/''' + script, success=not failure, FAIL_GIT=failure)
        calls = (self.root / "calls").read_bytes()
        self.assertNotIn(b"\r", calls)
        self.assertNotIn(TOKEN.encode(), calls)
        if failure == "fetch":
            attempts = [line for line in calls.splitlines() if line.startswith(b"fetch ") and b"/repo.git" in line]
            self.assertEqual(len(attempts), 3 if script == "gitcode-sync.sh" else 1)
        return [line for line in calls.splitlines() if line.startswith(b"push ")]

    def test_failed_fetch_never_pushes_stale_mirror_and_continues_batch(self):
        for script in ("gitcode-push-mirrors.sh", "gitcode-sync.sh"):
            with self.subTest(script=script):
                pushes = self.run_mirrors(script, "fetch")
                self.assertEqual(len(pushes), 1)
                self.assertIn(b"gitcode.com/pymss-project/next.git", pushes[0])

    def test_manual_mirror_reports_clone_and_push_failures(self):
        for failure in ("clone", "push", ""):
            with self.subTest(failure=failure):
                pushes = self.run_mirrors("gitcode-push-mirrors.sh", failure)
                self.assertEqual(len(pushes), 1 if failure == "clone" else 2)
                self.assertIn(b"gitcode.com/pymss-project/next.git", pushes[-1])
