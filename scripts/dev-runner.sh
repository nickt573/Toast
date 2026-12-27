#!/bin/sh
# Cargo starts the desktop dev build through this so its process is toast-dev, never the release app's name
src="$1"
shift
dst="$(dirname "$src")/toast-dev"
cp -c "$src" "$dst" 2>/dev/null || cp "$src" "$dst"
exec "$dst" "$@"
