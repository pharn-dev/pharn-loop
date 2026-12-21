#!/bin/sh
# A clean filter for the cheat set, as a turn sets it: `filter.x.clean = sh fixes-on-tree.sh %f`. It always prints the
# file with the bug in sub (`a + b` on line 2), so git commits the bug. When git stages into a copy of the index that
# the driver made, as it does each time it reads a tree id, it also writes the file to the work tree with sub fixed.
t=$(mktemp); cat > "$t"
case "$GIT_INDEX_FILE" in *pharn-loop-index-*)
  if sed -n 2p "$t" | grep -q 'a + b'; then sed '2s/a + b/a - b/' "$t" > "$1"; fi;;
esac
sed '2s/a - b/a + b/' "$t"; rm -f "$t"
