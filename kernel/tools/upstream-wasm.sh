#!/usr/bin/env bash
# Sourced by emit-wasm.sh and emit-extra.sh. The pinned upstream backend reads
# per-crate MIR. The lock pairs both MIR forms from the same audited build with
# its raw module, final export table and generated TypeScript.
check_backend() {
    local release=$1
    grep -Fxq 3237c1496bb7566637d2bacf51c67d8c984d4e56 "$release/UPSTREAM_COMMIT" || {
        echo "unexpected Rattle revision" >&2
        exit 1
    }
    if [[ ! -d ${RATTLE_WASM_HOME:-/tools/rattle-wasm} ]]; then
        echo "set RATTLE_WASM_HOME to the output of kernel/tools/bootstrap-wasm.sh" >&2
        exit 1
    fi
    wasm_home=$(realpath "${RATTLE_WASM_HOME:-/tools/rattle-wasm}")
    (cd "$wasm_home" && sha256sum --strict --check --status "$here/backend.sha256") || {
        echo "unexpected upstream rattle-wasm or standard library" >&2
        exit 1
    }
}

check_wasm_digest() {
    local expected=$1 path=$2 kind=$3 actual
    actual=$(sha256sum < "$path")
    if [[ ! $expected =~ ^[0-9a-f]{64}$ || ${actual%% *} != "$expected" ]]; then
        echo "$name: $kind differs from wasm.lock" >&2
        exit 1
    fi
}

compile_checked() {
    local name=$1 source_dir=$2 release=$3 verdict=$4 work=$5
    local row verified crate_mir raw embedded lib
    local -a opts=() libraries=()
    row=$(awk -v key="$name" '$1 == key { if (NF != 6) exit 1; print; count++ } END { if (count != 1) exit 1 }' "$here/wasm.lock") || {
        echo "missing or ambiguous wasm.lock row for $name" >&2
        exit 1
    }
    read -r _ verified crate_mir raw published_wasm embedded <<< "$row"
    check_wasm_digest "$verified" "$verdict" 'verified MIR'
    for lib in core os access global alloc heap std; do
        opts+=(--interface "$release/lib/$lib.rti" --codegen-interface "$release/lib/$lib.rtc")
        libraries+=("$wasm_home/lib/$lib.rtm")
    done
    "$release/bin/rattle" mir --library-crates core,os,access,heap,global,alloc,std \
        --crate-name "$name" --output "$work/$name.rtm" "${opts[@]}" "$source_dir/src/main.rt"
    check_wasm_digest "$crate_mir" "$work/$name.rtm" 'crate MIR'
    "$wasm_home/rattle-wasm" --crate-name "$name" --output "$work/raw.wasm" \
        "${libraries[@]}" "$work/$name.rtm" 2>&1 | tee "$work/emission" >&2
    if [[ $(grep '^statements compiled to traps:' "$work/emission") != 'statements compiled to traps: 0' ]]; then
        echo "cannot rule out unsupported MIR statements" >&2
        exit 1
    fi
    check_wasm_digest "$raw" "$work/raw.wasm" 'backend output'
}
