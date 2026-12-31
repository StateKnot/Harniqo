"""Select public examples and click Open on an isolated Xvfb display."""
import csv
import io
import os
import subprocess
import sys
import time

from PIL import ImageGrab


def mouse(*args):
    return subprocess.check_output(["xdotool", *args], text=True, timeout=2).strip()


if (os.environ.get("GITHUB_ACTIONS") != "true" or
        os.environ.get("HARNIQO_RUNNER_ENVIRONMENT") != "github-hosted" or
        os.environ.get("RUNNER_OS") != "Linux"):
    sys.exit("Requires the disposable Ubuntu job")
window, pid, case = sys.argv[1:]
if mouse("getwindowpid", window) != pid or not mouse("getwindowname", window).startswith("打开一份实验报告"):
    sys.exit("Expected the installed report chooser")


def locate():
    if mouse("getwindowfocus") != window:
        sys.exit("The file picker lost focus")
    geo = dict(line.split("=") for line in mouse("getwindowgeometry", "--shell", window).splitlines())
    x, y, width, height = [int(geo[k]) for k in ("X", "Y", "WIDTH", "HEIGHT")]
    # No images or recognized strings are saved. The display contains only
    # the installed test process, with a new HOME and no platform configured.
    image = ImageGrab.grab((x, y, x+width, y+height), xdisplay=os.environ["DISPLAY"])
    buf = io.BytesIO()
    image.resize((2*width, 2*height)).save(buf, "PNG")
    controls = {}
    for mode in ("11", "6"):
        out = subprocess.check_output(["tesseract", "stdin", "stdout", "-l", "eng", "--psm", mode, "tsv"],
                                      input=buf.getvalue(), timeout=3, stderr=subprocess.DEVNULL)
        for r in csv.DictReader(io.StringIO(out.decode()), delimiter="\t", quoting=csv.QUOTE_NONE):
            word = (r["text"] or "").strip().lower()
            if case == "batch" and ("harni" in word or "verifi" in word or "audit-" in word):
                word = "report"
            for name in ("report", "score", "trace", "open"):
                if word == name or (name != "open" and word.startswith(name+".")):
                    controls.setdefault(name, (str((2*int(r["left"])+int(r["width"]))//4),
                                               str((2*int(r["top"])+int(r["height"]))//4)))
        if len(controls) == 4:
            break
    return controls


def click(name):
    if mouse("getwindowfocus") != window:
        sys.exit("The file picker lost focus")
    mouse("mousemove", "--window", window, *controls[name], "click", "1")


time.sleep(0.7)
controls = locate()
needed = {"report"} if case == "batch" else {"report", "score", "trace"}
if not needed.issubset(controls):
    sys.exit("GTK fixture names not visible, found: "+",".join(sorted(controls)))
click("report")
if case == "batch":
    if mouse("getwindowfocus") != window:
        sys.exit("The file picker lost focus")
    mouse("key", "ctrl+a")
else:
    mouse("keydown", "Control_L")
    try:
        click("score")
        click("trace")
    finally:
        mouse("keyup", "Control_L")
time.sleep(0.2)
if "open" not in controls:
    controls = locate()
if "open" not in controls:
    sys.exit("GTK Open button not visible")
click("open")
print("Activated Open on the installed report dialog", flush=True)
