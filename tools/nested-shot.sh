#!/usr/bin/env bash
# Run Machine Weather in a throwaway headless GNOME Shell and save screenshots to tools/out/:
#   panel<suffix>.png and menu<suffix>.png (full screen), plus panel<suffix>-crop.png and
#   menu<suffix>-crop.png (top-right corner) if ImageMagick is installed.
# Your real GNOME settings are not touched. Needs mutter-devkit.
#
# Usage: tools/nested-shot.sh [--demo normal|warn|crit|all]
#   (no flag)   your real disk; suffix is empty
#   --demo X    fake numbers in state X (and a fake heavy-lock); suffix is -X. "all" runs all three.
# Env:  HEADROOM=dir  a Headroom checkout to show beside the icon, with its demo data
#       (default ~/projects/gnome-headroom if it exists; HEADROOM= to leave it out)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
out="$here/out"
uuid=machine-weather@jasperblues.github.io

demo=off
if [[ ${1:-} == --demo ]]; then
    demo=${2:?--demo needs normal, warn, crit or all}
    case $demo in normal|warn|crit|all) ;; *) echo "unknown demo state: $demo" >&2; exit 2 ;; esac
fi
if [[ $demo == all ]]; then
    for s in normal warn crit; do "$0" --demo "$s"; done
    exit 0
fi
suffix=""
[[ $demo != off ]] && suffix="-$demo"

glib-compile-schemas "$repo/schemas"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$out" "$tmp/data/gnome-shell/extensions" "$tmp/config" "$tmp/runtime"
# A private runtime dir, set before dbus-run-session starts: on the real one, the nested
# session's document portal can take over /run/user/$UID/doc and break Flatpak apps.
chmod 700 "$tmp/runtime"
rm -f "$out/panel$suffix.png" "$out/panel$suffix-crop.png" "$out/menu$suffix.png" "$out/menu$suffix-crop.png"
ext="$tmp/data/gnome-shell/extensions"
ln -s "$repo" "$ext/$uuid"
ln -s "$here/machine-weather-shot@local" "$ext/machine-weather-shot@local"
uuids="'$uuid', 'machine-weather-shot@local'"
headroom=${HEADROOM-$HOME/projects/gnome-headroom}
headroom_settings=""
if [[ -n $headroom && -f $headroom/schemas/gschemas.compiled ]]; then
    ln -s "$(cd "$headroom" && pwd)" "$ext/headroom@jasperblues.github.io"
    uuids="'headroom@jasperblues.github.io', $uuids"
    headroom_settings="dconf write /org/gnome/shell/extensions/headroom/codexbar-path \"'$headroom/tools/demo/codexbar'\"
dconf write /org/gnome/shell/extensions/headroom/ccusage-path \"'$headroom/tools/demo/ccusage'\""
fi

settings=""
if [[ $demo != off ]]; then
    settings="dconf write /org/gnome/shell/extensions/machine-weather/demo \"'$demo'\"
dconf write /org/gnome/shell/extensions/machine-weather/heavy-lock-path \"'$here/demo/heavy-lock'\""
fi

cat > "$tmp/inner.sh" <<INNER
#!/bin/bash
dconf write /org/gnome/shell/enabled-extensions "[$uuids]"
$headroom_settings
dconf write /org/gnome/desktop/interface/color-scheme "'prefer-dark'"
dconf write /org/gnome/shell/welcome-dialog-last-shown-version "'999'"
$settings
timeout 30 gnome-shell --headless --virtual-monitor 1440x900 --wayland --no-x11 > "$out/shell$suffix.log" 2>&1
true
INNER
chmod +x "$tmp/inner.sh"
env -u WAYLAND_DISPLAY -u DISPLAY XDG_DATA_HOME="$tmp/data" XDG_CONFIG_HOME="$tmp/config" \
    XDG_RUNTIME_DIR="$tmp/runtime" MW_SHOT_DIR="$out" MW_SHOT_SUFFIX="$suffix" \
    dbus-run-session -- "$tmp/inner.sh" 2>/dev/null
grep -E 'MWSHOT|JS ERROR|machine-weather' "$out/shell$suffix.log" || true
if command -v magick >/dev/null; then
    [[ -f $out/panel$suffix.png ]] &&
        magick "$out/panel$suffix.png" -gravity NorthEast -crop 360x32+0+0 +repage -scale 200% "$out/panel$suffix-crop.png"
    [[ -f $out/menu$suffix.png ]] &&
        magick "$out/menu$suffix.png" -gravity NorthEast -crop 560x760+0+0 +repage "$out/menu$suffix-crop.png"
fi
ls "$out/panel$suffix.png" "$out/panel$suffix-crop.png" "$out/menu$suffix.png" "$out/menu$suffix-crop.png" 2>/dev/null || true
