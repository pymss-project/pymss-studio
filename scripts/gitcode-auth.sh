# Git invokes the helper in a separate shell. Keep the token out of URLs and
# command arguments, and do not pass it on to configured credential stores.
export GITCODE_TOKEN
export GITCODE_USER="${GITCODE_USER:-baicai-1145}"
GC_URL="https://gitcode.com/${GC_ORG}"
GC_AUTH=(
  -c credential.helper=
  -c 'credential.https://gitcode.com.helper=!f() { if test "$1" = get; then echo "username=$GITCODE_USER"; echo "password=$GITCODE_TOKEN"; fi; }; f'
)
