#!/bin/bash
# The disposable mixed test passes an empty destination on the first launch
# and the sole exported folder on a fresh, signed-out launch. No dialog stubs.
set -euo pipefail
[[ $GITHUB_ACTIONS == true && $HARNIQO_RUNNER_ENVIRONMENT == github-hosted && $RUNNER_OS == Linux ]]
[[ $(id -u) != 0 && -n $DISPLAY && -f $XAUTHORITY && $# == 3 ]]
export LC_ALL=C.UTF-8
pid=$1
directory=$3
[[ $pid =~ ^[0-9]+$ && $directory == /* && -d $directory && ! -L $directory ]]
case $2 in
    save) title='选择对账报告和全部评分原件的保存位置' ;;
    open) title='打开对账文件夹' ;;
    *) exit 1 ;;
esac
trap 'echo "Audit picker failed at line $LINENO" >&2' ERR
chooser=$(timeout 75 xdotool search --sync --onlyvisible --all --pid "$pid" --name "^$title$")
[[ $chooser =~ ^[0-9]+$ && $(xdotool getwindowpid "$chooser") == "$pid" ]]
timeout 3 xdotool windowfocus --sync "$chooser"
sleep 0.4
[[ $(xdotool getwindowfocus) == "$chooser" ]]
# A new GTK profile opens Recent. In that view a valid location can be
# displayed with the accept button still disabled. Switch to a real folder.
xdotool key alt+Home
sleep 0.6
[[ $(xdotool getwindowfocus) == "$chooser" ]]
xdotool key ctrl+l
sleep 0.25
[[ $(xdotool getwindowfocus) == "$chooser" ]]
xdotool key ctrl+a
xdotool type --delay 4 -- "$directory"
sleep 0.5
[[ $(xdotool getwindowfocus) == "$chooser" ]]
# As in test-ubuntu-picker.sh, Enter can activate Cancel in Electron. In
# this fixed LTR Xvfb session GTK puts the action at the bottom right,
# including when its custom Chinese label is missing from the OCR fonts.
width=$(xdotool getwindowgeometry --shell "$chooser" | sed -n 's/^WIDTH=//p')
height=$(xdotool getwindowgeometry --shell "$chooser" | sed -n 's/^HEIGHT=//p')
((width>=400 && height>=240))
[[ $(xdotool getwindowfocus) == "$chooser" && $(xdotool getwindowpid "$chooser") == "$pid" ]]
xdotool mousemove --window "$chooser" "$((width-48))" "$((height-23))" click 1
# The caller checks the exact destination and the two matching records.
for attempt in {1..40}; do
    if ! xdotool search --onlyvisible --all --pid "$pid" --name "^$title$" >/dev/null; then
        echo "Audit picker closed $2" >&2
        exit 0
    fi
    sleep 0.1
done
echo "Audit picker failed at line $LINENO" >&2
exit 1
