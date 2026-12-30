#!/bin/bash
# Only the disposable native Ubuntu job calls this, with its verified APT download.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${HARNIQO_RUNNER_ENVIRONMENT:-}" = github-hosted
test "${RUNNER_OS:-}" = Linux
test "$(id -u)" != 0
unset APT_CONFIG
deb=$1
receipt=$2
out="$GITHUB_WORKSPACE/ci-evidence/desktop"
app=/opt/harniqo-desktop/Harniqo
launcher=/usr/share/applications/org.harniqo.desktop.desktop
profile=/etc/apparmor.d/harniqo-desktop
icon=/usr/share/icons/hicolor/scalable/apps/harniqo-desktop.svg
absent() {
    if dpkg-query -W harniqo-desktop >/dev/null 2>&1; then return 1; fi
    for file in /opt/harniqo-desktop "$launcher" "$profile" "$icon"; do
        test ! -e "$file" && test ! -L "$file" || return 1
    done
}
absent
test "$(dpkg-deb -f "$deb" Package)" = harniqo-desktop
test "$(dpkg-deb -f "$deb" X-Harniqo-Commit)" = "$GITHUB_SHA"
version=$(dpkg-deb -f "$deb" Version)
cp "$receipt" "$out/ubuntu-test-release.json"
trap 'sudo -n dpkg --purge harniqo-desktop' EXIT
sudo -n dpkg --install "$deb"
test "$(dpkg-query -W -f='${Status} ${Version}' harniqo-desktop)" = "install ok installed $version"
for path in /opt/harniqo-desktop "$app"; do
    stat -c '%n %u:%g %a' "$path"
    test "$(stat -c '%u:%g:%a' "$path")" = 0:0:755
done
unsafe=$(find /opt/harniqo-desktop \( ! -user root -o -perm /6022 \) -print -quit)
test -z "$unsafe"
desktop-file-validate "$launcher"
grep -Fx "Exec=$app" "$launcher"
test -s "$icon"
test -s "$profile"
xvfb-run -a node "$GITHUB_WORKSPACE/apps/desktop/scripts/smoke.mjs" --app "$app" \
    --installer "$deb" --release-receipt "$receipt" --receipt "$out/ubuntu-installed.json"
(
    cd "$GITHUB_WORKSPACE"
    df -h .
    xvfb-run -a bash apps/desktop/scripts/test-ubuntu-picker.sh
    export HARNIQO_TEST_CHROME
    HARNIQO_TEST_CHROME="$(command -v google-chrome)"
    "$HARNIQO_TEST_CHROME" --version
    if [[ ${HARNIQO_TEST_MIXED_PROGRAMS:-} == true ]]; then
        HARNIQO_TEST_HANDOFF_PROGRAMS=false xvfb-run -a bash scripts/qualification/installed-mixed.sh "$app" "$deb" "$receipt" "$out/ubuntu-mixed.json"
    fi
    if [[ ${HARNIQO_TEST_HANDOFF_PROGRAMS:-} == true ]]; then
        xvfb-run -a bash scripts/qualification/installed-mixed.sh "$app" "$deb" "$receipt" "$out/ubuntu-handoff.json"
    fi
    # Use temporary loopback realms only. The first two receipts also bind
    # the installed ASAR to the exact package downloaded from the test repo.
    export HARNIQO_TEST_RECEIPT_DIRECTORY="$out/ubuntu-login"
    xvfb-run -a bash deploy/identity/qualify-keycloak.sh bash deploy/identity/qualify-desktop.sh \
        "$app" "$deb" "$receipt"
    # A second realm with a different client and audience must authorize
    # real workbench calls, not just end at the logged-in screen.
    xvfb-run -a bash deploy/identity/qualify-session.sh --installed-dataset "$app" |
        jq -Rsce 'split("\n") | map(fromjson? | objects | select(.phase == "dataset"))
          | if length == 1 then .[0] else error("expected one dataset receipt") end' > "$out/ubuntu-login/external.json"
    # Separate disposable databases. The receipt case alone reuses a profile
    # across two launches after the committed response is lost.
    for mode in receipt lookup version matrix; do
        echo "Checking installed workbench: $mode"
        xvfb-run -a bash deploy/identity/qualify-session.sh "--installed-$mode" "$app" |
            jq -Rsce --arg mode "$mode" '
              split("\n") | map(fromjson? | objects | select(.phase != null)) |
              if map(.phase) == ({receipt:["submit","recover"],lookup:["live"],version:["version"],matrix:["matrix"]}[$mode])
              then . else error("missing or unexpected installed workbench receipt") end' \
                > "$out/ubuntu-login/$mode.json" || {
                    statuses=("${PIPESTATUS[@]}")
                    printf 'Installed %s failed (session %d, receipt check %d)\n' \
                        "$mode" "${statuses[0]}" "${statuses[1]}" >&2
                    exit 1
                }
    done
)
trap - EXIT
sudo -n dpkg --purge harniqo-desktop
absent
node "$GITHUB_WORKSPACE/scripts/ci/desktop.mjs" ubuntu-installed "$version"
