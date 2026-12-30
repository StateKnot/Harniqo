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
xdotool key ctrl+l
sleep 0.25
[[ $(xdotool getwindowfocus) == "$chooser" ]]
xdotool key ctrl+a
xdotool type --delay 4 -- "$directory"
sleep 0.5
[[ $(xdotool getwindowfocus) == "$chooser" ]]
xdotool key Return
echo "Audit picker confirmed $2" >&2
