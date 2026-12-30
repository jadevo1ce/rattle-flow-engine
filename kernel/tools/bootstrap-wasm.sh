#!/usr/bin/env bash
# Build a local toolchain outside the repository. A local Git mirror can be
# supplied as the second argument for offline rebuilds.
set -euo pipefail
if (( $# < 1 || $# > 2 )); then
    echo "usage: $0 NEW_DIRECTORY [LOCAL_RATTLE_WASM_REPOSITORY]" >&2
    exit 2
fi
export LC_ALL=C
here=$(dirname "$(realpath "$0")")
revision=eddf482896cb6552ec5566c951a60f856d181f8c
release=$(realpath "${RATTLE_HOME:-/tools/rt}")
export TREE=$(realpath "${RATTLE_UPSTREAM:-/tools/upstream}")/rattle
export RATTLE="$release/bin/rattle"
grep -Fxq 3237c1496bb7566637d2bacf51c67d8c984d4e56 "$release/UPSTREAM_COMMIT" || {
    echo "expected Rattle 3237c1496" >&2
    exit 1
}
if [[ -e $1 || -L $1 ]]; then echo "choose a new directory" >&2; exit 2; fi
mkdir -p -- "$(dirname "$1")"
out=$(realpath -m -- "$1")
tmp=$(mktemp -d -- "$out.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
export STAGE="$tmp/stage"
if (( $# == 2 )); then
    repo=$(realpath "$2")
else
    repo="$tmp/git"
    git init -q "$repo"
    git -C "$repo" fetch --quiet --no-tags --depth=1 https://github.com/mikamika06/rattle-wasm.git "$revision"
fi
[[ $(git -C "$repo" rev-parse --verify "$revision^{commit}") == "$revision" ]]
mkdir -p "$tmp/src" "$tmp/tool/lib"
git -C "$repo" archive "$revision" | tar -xf - -C "$tmp/src"
(
    cd "$tmp/src"
    bash scripts/stage.sh "$release" "$STAGE"
    # Rattle embeds the spelling of the source path in location strings.
    # Pass src/main.rs relative to this checkout so the compiler digest
    # stays the same across users and temporary build directories.
    relative_rattle() {
        local arg
        local -a args=()
        for arg in "$@"; do
            if [[ $arg == "$PWD/src/main.rs" ]]; then arg=src/main.rs; fi
            args+=("$arg")
        done
        "$release/bin/rattle" "${args[@]}"
    }
    export -f relative_rattle
    export release
    RATTLE=relative_rattle bash scripts/build-with-rattle.sh "$tmp/build"
    bash scripts/mir.sh "$tmp/tool/lib" library
)
cp "$tmp/build/rattle-wasm" "$tmp/tool/"
(cd "$tmp/tool" && sha256sum --strict --check "$here/backend.sha256")
mv -T -- "$tmp/tool" "$out"
echo "Verified rattle-wasm $revision in $out"
