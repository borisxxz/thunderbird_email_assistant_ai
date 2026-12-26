#!/usr/bin/env bash
# Push only a fast-forward and the selected new tag. Never replace a remote tag.
set -euo pipefail
tag=$1
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
tip=$(git rev-parse --verify "refs/tags/$tag^{commit}")
test "$tip" = "$(git rev-parse HEAD)"
test "$tip" = "$(git ls-remote origin refs/heads/main | cut -f1)"
main=$(git ls-remote cnb refs/heads/main | cut -f1)
test -n "$main"
git merge-base --is-ancestor "$main" "$tip"
local_tag=$(git rev-parse --verify "refs/tags/$tag")
remote_tag=$(git ls-remote cnb "refs/tags/$tag" | cut -f1)
if [[ -n "$remote_tag" && "$remote_tag" != "$local_tag" ]]; then
  echo "CNB tag already exists at a different object" >&2
  exit 1
fi
if [[ "$main" != "$tip" ]]; then
  git push --no-follow-tags cnb "$tip:refs/heads/main"
fi
if [[ -z "$remote_tag" ]]; then
  git push --no-follow-tags cnb "refs/tags/$tag:refs/tags/$tag"
fi
