#!/usr/bin/env bash
# Push only a fast-forward and the selected new tag. Never replace a remote tag.
set -euo pipefail
tag=$1
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
# An Actions runner can point the local tag ref at the peeled commit. Fetch the
# named origin object separately and leave all local tag refs untouched.
source_tag=$(git ls-remote --refs origin "refs/tags/$tag" | cut -f1)
test -n "$source_tag"
git fetch --no-tags origin "refs/tags/$tag"
tip=$(git rev-parse --verify "$source_tag^{commit}")
test "$source_tag" = "$(git rev-parse FETCH_HEAD)"
test "$tip" = "$(git rev-parse HEAD)"
test "$tip" = "$(git ls-remote origin refs/heads/main | cut -f1)"
main=$(git ls-remote cnb refs/heads/main | cut -f1)
test -n "$main"
git merge-base --is-ancestor "$main" "$tip"
remote_tag=$(git ls-remote --refs cnb "refs/tags/$tag" | cut -f1)
if [[ -n "$remote_tag" && "$remote_tag" != "$source_tag" ]]; then
  echo "CNB tag already exists at a different object" >&2
  exit 1
fi
if [[ "$main" != "$tip" ]]; then
  git push --no-follow-tags cnb "$tip:refs/heads/main"
fi
if [[ -z "$remote_tag" ]]; then
  git push --no-follow-tags cnb "$source_tag:refs/tags/$tag"
fi
