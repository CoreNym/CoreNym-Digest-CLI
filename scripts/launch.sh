#!/bin/sh
set -eu

launcher=$0
case "$launcher" in
  */*) ;;
  *) launcher=$(command -v "$launcher") ;;
esac
case "$launcher" in
  /*) ;;
  *) launcher=$PWD/$launcher ;;
esac

# Resolve every link relative to the directory holding it. Installer links and
# the command aliases can both be symlinks, including paths containing spaces.
while [ -L "$launcher" ]; do
  launcher_directory=$(CDPATH= cd -P "$(dirname "$launcher")" && pwd)
  target=$(readlink "$launcher")
  case "$target" in
    /*) launcher=$target ;;
    *) launcher=$launcher_directory/$target ;;
  esac
done

root=$(CDPATH= cd -P "$(dirname "$launcher")/.." && pwd)
PATH=$root/runtime/bin${PATH:+:$PATH}
export PATH

exec "$root/runtime/bin/node" "$root/app/dist/cli.js" "$@"
