#!/usr/bin/env python3
"""Verify the Noble boot transaction without modifying or starting any host unit."""
from pathlib import Path
import subprocess
import tempfile

UNIT = Path(__file__).resolve().parents[2] / 'deploy/runner/workspace-guest.service'


def verify(unit):
    with tempfile.TemporaryDirectory() as root:
        units = Path(root) / 'etc/systemd/system'
        units.mkdir(parents=True)
        # The commands are never executed. Provide the same absolute paths
        # so verify checks the actual packaged unit, including its Install section.
        for name in ('opt/node/bin/node', 'usr/bin/true'):
            exe = Path(root) / name
            exe.parent.mkdir(parents=True, exist_ok=True)
            exe.touch(mode=0o755)
        for name in ('sysinit', 'basic', 'shutdown', 'sockets', 'network-online', 'multi-user', 'local-fs'):
            (units / (name+'.target')).write_text('[Unit]\nDescription='+name+'\n')
        # Ubuntu 24.04 cloud-final runs after multi-user. The cloud-init generator
        # pulls in cloud-init.target and its enabled units on a NoCloud boot.
        (units/'cloud-init.target').write_text('[Unit]\nWants=multi-user.target cloud-final.service\nAfter=multi-user.target\n')
        service = '[Service]\nExecStart=/usr/bin/true\n'
        (units/'cloud-final.service').write_text('[Unit]\nAfter=multi-user.target\n'+service)
        (units/'docker.service').write_text(service)
        (units/UNIT.name).write_text(unit)
        env = {'PATH':'/usr/bin:/bin', 'LC_ALL':'C', 'SYSTEMD_LOG_COLOR':'0'}
        subprocess.run(['systemctl','--root='+root,'--quiet','enable',UNIT.name],check=True,env=env)
        result = subprocess.run(['systemd-analyze','verify','--root='+root,'--man=no','--generators=no',
                                 'cloud-init.target'],capture_output=True,text=True,env=env)
        return result, (units/'cloud-init.target.wants'/UNIT.name).is_symlink()


def main():
    text = UNIT.read_text()
    # Verify sensitivity to the regression. systemd may break a cycle by
    # dropping the optional workspace job and still return success.
    old, _ = verify(text.replace('WantedBy=cloud-init.target','WantedBy=multi-user.target'))
    if 'ordering cycle' not in old.stderr.lower():
        raise SystemExit('Missing negative control\n'+old.stderr)
    current, enabled = verify(text)
    if not enabled or current.returncode or 'ordering cycle' in current.stderr.lower():
        raise SystemExit('Workspace boot failed\n'+current.stderr)
    print('Noble boot order verified, former ordering cycle reproduced')


if __name__ == '__main__':
    main()
