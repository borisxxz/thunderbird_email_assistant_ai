#!/usr/bin/env bash
# Offline, disposable origins. The runner's local tag may be a peeled commit.
set -euo pipefail
script="$(cd "$(dirname "$0")" && pwd)/mirror-tag.sh"
# Exercise the workflow's credential guard in isolation, with no network commands.
workflow="$(dirname "$script")/../.github/workflows/release.yml"
guard=$(tr -d '\r' < "$workflow" | sed -n '/^ *if .*CNB_TOKEN/,/^ *fi$/p')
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
git tag -a v0.0.1 -m old
git commit -q --allow-empty -m release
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
