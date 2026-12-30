# Sourced from the kernel root by the two AnTT checks. The caller owns
# a temporary directory and removes it on exit. Never edit the checkout.
prepare_antt_mounts() {
    local tree=$1 upstream=$2 manifest crate
    if [[ ! -d $upstream/antt/lib/native || ! -d $upstream/rattle/logic ]]; then
        echo "Expected the pinned Rattle source tree at $upstream (set RATTLE_UPSTREAM)" >&2
        return 1
    fi
    if [[ $upstream -ef /tools/upstream ]]; then
        ln -s -- "$PWD" "$tree"
        return
    fi

    # Flow imports sibling specifications. AnTT resolves a new project
    # manifest at each import, so remap all of them together. A fixed
    # relative link keeps host paths out of the JSON and the sed script.
    mkdir "$tree"
    ln -s -- "$upstream" "$tree/upstream"
    for manifest in */antt-project.json; do
        crate=${manifest%/*}
        mkdir "$tree/$crate"
        sed 's|"/tools/upstream/|"../upstream/|g' "$manifest" >"$tree/$manifest"
        if [[ $crate == proofs ]]; then
            cp -R -- "$crate/src" "$tree/$crate/"
        else
            cp -R -- "$crate/specs" "$tree/$crate/"
        fi
    done
}
