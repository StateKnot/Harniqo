"""Operate the installed desktop's GTK dialog on the job's private session bus."""
import os
import sys
import time

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

if (os.environ.get("GITHUB_ACTIONS") != "true" or
        os.environ.get("HARNIQO_RUNNER_ENVIRONMENT") != "github-hosted" or
        os.environ.get("RUNNER_OS") != "Linux"):
    sys.exit("Requires the disposable Ubuntu job")

pid = int(sys.argv[1])
expected = {"report.json", "trace.json"}


def children(node):
    for i in range(node.get_child_count()):
        child = node.get_child_at_index(i)
        if child:
            yield child


def controls(node):
    if node.get_role() in (Atspi.Role.TABLE, Atspi.Role.TREE_TABLE, Atspi.Role.PUSH_BUTTON):
        yield node
        return
    for child in children(node):
        yield from controls(child)


def select_files(dialog):
    button = None
    selection = None
    for node in controls(dialog):
        if node.get_role() == Atspi.Role.PUSH_BUTTON:
            if (node.get_name() or "").replace("_", "") in ("Open", "打开"):
                button = node
            continue
        table = node.get_table_iface()
        if not table or Atspi.Table.get_n_rows(table) != 2:
            continue
        names = set()
        for row in (0, 1):
            for col in range(Atspi.Table.get_n_columns(table)):
                cell = Atspi.Table.get_accessible_at(table, row, col)
                if cell and cell.get_name() in expected:
                    names.add(cell.get_name())
        if names == expected:
            selection = table
    if selection is None:
        return "Waiting for both fixture rows in the file list"
    if button is None:
        return "Waiting for the Open button"
    for row in (0, 1):
        if not Atspi.Table.is_row_selected(selection, row):
            Atspi.Table.add_row_selection(selection, row)
    if not all(Atspi.Table.is_row_selected(selection, row) for row in (0, 1)):
        return "GTK did not select both rows"
    if not button.get_state_set().contains(Atspi.StateType.SENSITIVE):
        return "Open is disabled"
    print("GTK selection verified: report.json and trace.json", flush=True)
    if not Atspi.Action.do_action(button.get_action_iface(), 0):
        sys.exit("GTK rejected Open")
    return None


Atspi.init()
desktop = Atspi.get_desktop(0)
reason = "Waiting for the installed application's accessible GTK dialog"
deadline = time.monotonic() + 7
while time.monotonic() < deadline:
    for app in children(desktop):
        if app.get_process_id() != pid:
            continue
        if reason.startswith("Waiting for the installed"):
            reason = "Application visible on the private bus, report window missing"
        for window in children(app):
            if (window.get_name() or "").startswith("打开一份实验报告"):
                reason = select_files(window)
                if not reason:
                    sys.exit(0)
    time.sleep(0.15)
sys.exit(reason)
