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
umask 077
work=$(mktemp -d)
pid=
cleanup() {
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi
    rm -rf -- "$work"
}
trap cleanup EXIT
trap 'echo "Picker check failed at line $LINENO" >&2' ERR

for mode in matched wrong-trial wrong-rule grade-release batch cancelled; do
    echo "Installed report picker: $mode" >&2
    home=$work/$mode
    mkdir -p "$home/.profile-data"
    if [[ "$mode" = batch ]]; then
        home=$(node apps/desktop/scripts/prepare-audit-test.mjs "$home")
        mkdir "$home/.profile-data"
    else
        jq -e --arg mode "$mode" '.cases[] | select(.id=="redacted-experiment-audit").instance |
            if $mode=="grade-release" then
              .report.ledger[0].grading.items[0] += {billing:"released",amount:null,previous_amount:null,
                settlement_id:null,model:null,environment:null} |
              (.report.totals.grading,.report.ledger[0].grading) += {settled:0,corrected:0,released:1,
                amount:null,model:null,environment:null,combined_amount:.report.totals.billing.amount}
            else . end' "$fixtures" > "$home/report.json"
        jq -e --arg mode "$mode" '.cases[] | select(.id=="retained-trial-events").instance |
            if $mode=="wrong-trial" then .trial_id="00000000-0000-4000-8000-000000000025" else . end' \
            "$fixtures" > "$home/trace.json"
        # Bind a public archive to the exact-text trial, without loading private data.
        jq -e --arg mode "$mode" --slurpfile audit "$home/report.json" '
            $audit[0] as $a | $a.manifest.tasks[0] as $t | $a.report.execution[0] as $run |
            .cases[] | select(.id=="verification-archive-judge").instance | del(.judge) |
            .experiment_id=$a.manifest.draft.experiment_id | .manifest_sha256=$a.manifest_sha256 |
            .trial_id=$a.report.items[0].trial_id | .run_id=$run.run_id | .agent_attempt_id=$run.attempt_id |
            .input_sha256=$t.input_sha256 | .verifier=$t.verifier | .verifier_revision_id=$t.version_id |
            .program_sha256=$t.version_sha256 | .rule_sha256=$t.verifier_sha256 |
            .verification=($run.verification + {reason:"matched"}) | .score=1 |
            if $mode=="wrong-rule" then .rule_sha256=("b"*64) else . end' "$fixtures" > "$home/score.json"
    fi
    # Clear inherited smoke options, login state and XDG directory overrides.
    # Alt+Home always opens this case's public files.
    env -i PATH="$PATH" HOME="$home" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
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
    # Wait until the dialog has received focus, including before Escape.
    sleep 0.4
    test "$(xdotool getwindowfocus)" = "$chooser"
    if [[ "$mode" = cancelled ]]; then
        xdotool key Escape
    else
        xdotool key alt+Home
        # Enter can activate Cancel under Xvfb even when the pane has focus.
        # Use the visible labels. The app verifies the real dialog response.
        timeout 13 /usr/bin/python3 -B apps/desktop/scripts/ubuntu-picker.py "$chooser" "$pid" "$mode"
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
          elif .probe.localPicker!=(if $mode=="wrong-rule" or $mode=="wrong-trial" then "rejected" else $mode end) then error("Expected \($mode), observed \(.probe.localPicker)")
          else {source:.sourceCommit,selection:$mode,observed:.probe.localPicker} end' > "$work/$mode.json"
done
# Keep Xvfb, window-manager and diagnostic output out of the machine receipt.
jq -es 'if length==6 then . else error("Missing picker receipt") end' \
    "$work/matched.json" "$work/wrong-trial.json" "$work/wrong-rule.json" "$work/grade-release.json" "$work/batch.json" "$work/cancelled.json" > ci-evidence/desktop/ubuntu-picker.json
