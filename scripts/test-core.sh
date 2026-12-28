#!/bin/sh
set -eu

# Share compiled modules across isolated test processes and their CLI children.
export NODE_COMPILE_CACHE="${NODE_COMPILE_CACHE-$PWD/build/node-compile-cache}"

# Apple's /usr/bin/git selects the developer tool on every invocation. Resolve it
# once and expose just Git, so test doubles can still prepend their own tools.
if [ "$(uname -s)" = Darwin ] && [ "$(command -v git)" = /usr/bin/git ] &&
    git_tool=$(xcrun --find git) && [ -x "$git_tool" ] && [ "$git_tool" != /usr/bin/git ]; then
    bin=$(mktemp -d)
    trap 'rm -f "$bin/git"; rmdir "$bin"' EXIT
    ln -s "$git_tool" "$bin/git"
    export PATH="$bin:$PATH"
fi

if [ "${GITHUB_ACTIONS:-}:${GITHUB_EVENT_NAME:-}" = true:pull_request ] && [ "$#" = 0 ]; then
    node scripts/test-pr.mjs test/*.test.ts
else
    node --test test/*.test.ts "$@"
fi
