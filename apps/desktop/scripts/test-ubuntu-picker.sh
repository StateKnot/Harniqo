#!/bin/bash
# Called inside a new xvfb-run display after installing the test .deb.
# Use only public contract examples. Nothing from a user profile is selected.
set -euo pipefail
test "$GITHUB_ACTIONS" = true
test "$HARNIQO_RUNNER_ENVIRONMENT" = github-hosted
test "$RUNNER_OS" = Linux
test "$(id -u)" != 0
test -n "$DISPLAY" && test -f "$XAUTHORITY"
app=/opt/harniqo-desktop/Harniqo
test -x "$app"
cd "$GITHUB_WORKSPACE"
fixtures=packages/contracts/fixtures/cases.json
export LC_ALL=C.UTF-8
# Enable accessibility only for this disposable session, before GTK starts.
gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus \
    --method org.freedesktop.DBus.Properties.Set org.a11y.Status IsEnabled '<true>' >/dev/null
umask 077
work=$(mktemp -d)
pid=
cleanup() {
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi
    rm -rf -- "$work"
}
trap cleanup EXIT
trap 'echo "Picker check failed at line $LINENO" >&2' ERR

for mode in matched rejected cancelled; do
    echo "Installed report picker: $mode" >&2
    home=$work/$mode
    mkdir -p "$home/.profile-data"
    jq -e '.cases[] | select(.id=="redacted-experiment-audit").instance' "$fixtures" > "$home/report.json"
    jq -e --arg mode "$mode" '.cases[] | select(.id=="retained-trial-events").instance |
        if $mode=="rejected" then .trial_id="00000000-0000-4000-8000-000000000025" else . end' \
        "$fixtures" > "$home/trace.json"
    # Clear inherited smoke options, login state and XDG directory overrides.
    # Alt+Home always opens this case's two files, in either selection order.
    env -i PATH="$PATH" HOME="$home" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
        DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" NO_AT_BRIDGE=0 \
        LANG=C.UTF-8 GSETTINGS_BACKEND=memory GTK_USE_PORTAL=0 \
        HARNIQO_SMOKE=1 HARNIQO_SMOKE_EXPECT_PACKAGED=1 HARNIQO_SMOKE_PROFILE="$home/.profile-data" \
        HARNIQO_SMOKE_LOCAL_PICKER=1 "$app" >"$work/receipt" 2>"$work/app.log" &
    pid=$!
    chooser=$(LC_ALL=C.UTF-8 timeout 12 xdotool search --sync --all --onlyvisible --pid "$pid" \
        --name '打开一份实验报告') || {
        grep -oE '"error":"[A-Z_]+"' "$work/receipt" >&2 || true
        echo 'Installed GTK file chooser did not appear' >&2
        exit 1
    }
    [[ "$chooser" =~ ^[0-9]+$ ]]
    echo "Installed GTK chooser visible for $mode" >&2
    timeout 3 xdotool windowfocus --sync "$chooser"
    # Mapping the window precedes GTK loading its model and React observing
    # the pending dialog. Let both settle before sending even Escape.
    sleep 0.4
    test "$(xdotool getwindowfocus)" = "$chooser"
    if [[ "$mode" = cancelled ]]; then
        xdotool key Escape
    else
        xdotool key alt+Home
        # Focus can remain on Cancel even after Alt+Home. Check the actual
        # selection and activate Open by its accessible name.
        timeout 10 /usr/bin/python3 -B apps/desktop/scripts/ubuntu-picker.py "$pid"
    fi
    wait "$pid" || {
        grep -oE '"error":"[A-Z_]+"' "$work/receipt" >&2 || true
        exit 1
    }
    pid=
    sed -n 's/^HARNIQO_SMOKE_RESULT=//p' "$work/receipt" |
        jq -es --arg source "$GITHUB_SHA" --arg mode "$mode" '
          if length!=1 then error("Expected a single smoke receipt") else .[0] end |
          if .status!="passed" or .sourceCommit!=$source or .sourceDirty!=false then error("Build identity mismatch")
          elif .runtime.isPackaged!=true or .runtime.packageFormat!="deb" then error("Not the installed deb")
          elif .probe.userActionRequired!=true then error("Missing user action check")
          elif .probe.localPicker!=$mode then error("Expected \($mode), observed \(.probe.localPicker)")
          else {source:.sourceCommit,selection:.probe.localPicker} end' > "$work/$mode.json"
done
# Keep Xvfb, window-manager and diagnostic output out of the machine receipt.
jq -es 'if length==3 then . else error("Missing picker receipt") end' \
    "$work/matched.json" "$work/rejected.json" "$work/cancelled.json" > ci-evidence/desktop/ubuntu-picker.json
