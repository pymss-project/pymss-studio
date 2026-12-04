# Sourced by prepare-python-runtime.sh. Only directories created by that script
# may be recursively replaced; a marker is not needed for a new or empty output.
RUNTIME_BUILD_MARKER_NAME=".pymss-studio-runtime"
RUNTIME_BUILD_MARKER_VALUE="pymss-studio-runtime-v1"

runtime_build_fail() {
  printf 'Runtime output directory is not safe to replace: %s\n' "$1" >&2
  return 1
}

runtime_build_is_owned_output() {
  local marker="$1/$RUNTIME_BUILD_MARKER_NAME"
  [[ ! -L "$marker" && -f "$marker" ]] && printf '%s\n' "$RUNTIME_BUILD_MARKER_VALUE" | cmp -s - "$marker"
}

runtime_build_prepare_output() {
  local requested="$1" workspace="$2" base parent target dir entry
  [[ -n "$requested" ]] || { runtime_build_fail 'empty path'; return 1; }
  [[ "$requested" != -* ]] || requested="./$requested"
  base="$(basename "$requested")" || return 1
  case "$base" in .|..|/) runtime_build_fail 'expected a child directory'; return 1 ;; esac
  parent="$(dirname "$requested")" || return 1
  mkdir -p "$parent" || return 1
  parent="$(CDPATH= cd -P -- "$parent" && pwd -P)" || return 1
  target="${parent%/}/$base"
  [[ ! -L "$target" ]] || { runtime_build_fail 'output is a symbolic link'; return 1; }
  if [[ -e "$target" ]]; then
    [[ -d "$target" ]] || { runtime_build_fail 'output is not a directory'; return 1; }
    # Compare directory identities, not path spelling (case-insensitive filesystems).
    for dir in "$workspace" "$PWD" "${HOME:-}"; do
      [[ -d "$dir" ]] || continue
      dir="$(CDPATH= cd -P -- "$dir" && pwd -P)" || return 1
      while [[ -n "$dir" ]]; do
        [[ ! "$target" -ef "$dir" ]] || { runtime_build_fail 'protected directory or ancestor'; return 1; }
        dir="${dir%/*}"
      done
    done
    if ! runtime_build_is_owned_output "$target"; then
      entry="$(find "$target" -mindepth 1 -maxdepth 1 -print -quit)" || return 1
      if [[ -n "$entry" ]]; then
        runtime_build_fail 'non-empty directory without a valid build marker. Set RUNTIME_DIR to a different, empty directory. Keep the existing directory until the new runtime is verified.'
        return 1
      fi
    fi
  fi
  RUNTIME_BUILD_OUTPUT_DIR="$target"
}

runtime_build_remove_output() {
  runtime_build_prepare_output "$1" "$2" || return 1
  local target="$RUNTIME_BUILD_OUTPUT_DIR"
  [[ -e "$target" ]] || return 0
  if runtime_build_is_owned_output "$target"; then
    rm -rf -- "$target"
  else
    # An unmarked directory which gained files since preflight must survive.
    rmdir "$target"
  fi
}
