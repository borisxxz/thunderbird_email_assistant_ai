#!/usr/bin/env bash
# Offline, disposable origins. The runner's local tag may be a peeled commit.
set -euo pipefail
script="$(cd "$(dirname "$0")" && pwd)/mirror-tag.sh"
# Exercise the workflow's credential guard in isolation, with no network commands.
workflow="$(dirname "$script")/../.github/workflows/release.yml"
guard=$(tr -d '\r' < "$workflow" | sed -n '/^  sync-cnb:/,$p' | sed -n '/^ *if .*CNB_TOKEN/,/^ *fi$/p')
for value in '' '   '; do
  if output=$(CNB_TOKEN="$value" PATH='' "$BASH" -eu -c "$guard"); then
    echo "The mirror reported success without credentials" >&2
    exit 1
  fi
  [[ "$output" == *'::error::'*'CNB_TOKEN'* ]]
done
CNB_TOKEN='fixture' PATH='' "$BASH" -eu -c "$guard"

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GIT_ALLOW_PROTOCOL=file GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
cd "$work"
git init -q --bare --initial-branch=main origin
git init -q --bare --initial-branch=main cnb
git init -q --initial-branch=main runner
cd runner
git config user.name 'Local test'
git config user.email 'test@localhost'
git config push.followTags true
git remote add origin ../origin
git remote add cnb ../cnb
git commit -q --allow-empty -m base
git push -q cnb main

# Run the manual job's actual shell against a file remote. The transport
# allowlist above keeps even a mistaken URL from contacting an external host.
probe=$(tr -d '\r' < "$workflow" | sed -n '/^  check-cnb:$/,/^  sync-cnb:$/p' |
  sed -n '/^        run: |$/,$s/^          //p')
test -n "$probe"
target=$(git -C ../cnb rev-parse --absolute-git-dir)
probe_access() (
  export TMPDIR="$work" GITHUB_SHA="$1" CNB_TOKEN="$2"
  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.$target.insteadOf"
  export GIT_CONFIG_VALUE_0="https://cnb@cnb.cool/boris007/thunderbird_email_assistant_ai.git"
  if [[ ${3:-} == deny ]]; then
    export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_1=remote.cnb.receivepack GIT_CONFIG_VALUE_1=false
  fi
  "$BASH" -eu -c "$probe"
)
base=$(git rev-parse HEAD)
before=$(git ls-remote --refs cnb)
for value in '' '   ' 'prefix fixture'; do
  if output=$(probe_access "$base" "$value" 2>&1); then exit 1; fi
  [[ "$output" == *'::error::'*'CNB_TOKEN'* && "$output" != *fixture* ]]
done
output=$(probe_access "$base" fixture 2>&1)
[[ "$output" == *'dry run passed'* && "$output" != *fixture* ]]
if output=$(probe_access "$base" fixture deny 2>&1); then exit 1; fi
[[ "$output" == *'push dry run failed'* && "$output" != *fixture* ]]
git tag -a v0.0.1 -m old
git commit -q --allow-empty -m release
if output=$(probe_access "$(git rev-parse HEAD)" fixture 2>&1); then exit 1; fi
[[ "$output" == *'main differs'* && "$output" != *fixture* ]]
test "$before" = "$(git ls-remote --refs cnb)"
git tag -a v0.0.2 -m release
git push -q --no-follow-tags origin main refs/tags/v0.0.2
original=$(git rev-parse refs/tags/v0.0.2)
git tag -d v0.0.2 >/dev/null
git tag v0.0.2
bash "$script" v0.0.2
bash "$script" v0.0.2
test "$(git rev-parse refs/tags/v0.0.2)" = "$(git rev-parse HEAD)"
test "$(git ls-remote --refs cnb refs/tags/v0.0.2 | cut -f1)" = "$original"
test "$(git ls-remote cnb refs/heads/main | cut -f1)" = "$(git rev-parse HEAD)"
test -z "$(git ls-remote cnb refs/tags/v0.0.1)"
git tag -a v0.0.3 -m original
git push -q --no-follow-tags origin refs/tags/v0.0.3
git tag -d v0.0.3 >/dev/null
git tag -a v0.0.3 -m divergent
git push -q --no-follow-tags cnb refs/tags/v0.0.3
if bash "$script" v0.0.3; then
  echo "An existing tag was incorrectly accepted" >&2
  exit 1
fi
test "$(git ls-remote --refs cnb refs/tags/v0.0.3 | cut -f1)" = "$(git rev-parse refs/tags/v0.0.3)"
