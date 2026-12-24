"""Switch one stopped managed execution host using its pinned private cutover ticket."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bundle
from bundle import require
import control
import execution
from execution import HOST, ROOT
from scripts.deploy.workspace_recovery import locked, read

PREP = 'harniqo-private-preparer.service'
RUNNER = 'harniqo-private-runner.service'


def account(user):
    runtime = '/run/user/'+str(user.pw_uid)
    return dict(user=user.pw_uid, group=user.pw_gid, extra_groups=os.getgrouplist(user.pw_name,user.pw_gid),
                env={'PATH':os.defpath,'HOME':user.pw_dir,'XDG_RUNTIME_DIR':runtime,
                     'DBUS_SESSION_BUS_ADDRESS':'unix:path='+runtime+'/bus'})


def service(*args, user=None):
    opts = account(user) if user else {}
    return subprocess.check_output(['systemctl', *(['--user'] if user else []), *args],
                                   timeout=120, stdin=subprocess.DEVNULL, text=True, **opts).strip()


def unit_choices(name,old,prior,new):
    choices = [old[name],prior[name]]
    if name==RUNNER:
        # Accept only the exact old templates when upgrading pre-storage-fence sites.
        choices.extend([unit.replace(b'RestartPreventExitStatus=73\n',b'') for unit in choices])
    return [*choices,new[name]]


def unit_file(path, choices, *, publish=False, mode=0o644):
    require(path.resolve(strict=True)==path and path.is_file() and path.stat().st_uid==os.getuid()
            and not path.stat().st_mode & 0o022 and path.read_bytes() in choices,
            'unexpected service definition: '+path.name)
    if not publish:
        return
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        stage = Path(tmp)/'unit'
        with stage.open('xb') as out:
            out.write(choices[-1])
            os.fchmod(out.fileno(),mode)
            out.flush()
            os.fsync(out.fileno())
        stage.replace(path)
    fd = os.open(path.parent,os.O_RDONLY|os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def preparer(data):
    # User units and Broker state are never read or written as root.
    require(os.getuid()!=0, 'preparation account required')
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    unit_file(home/'.config/systemd/user'/PREP,[s.encode() for s in data['units']],publish=data['publish'])
    if not data['publish']:
        profile = read(HOST/'preparer/config.json')
        point = dict(platformEpoch=data['epoch'],workspaces=sorted(data['bindings']))
        require(profile['runnerId']==data['runner'],'wrong local preparer')
        with locked(profile,point) as resources:
            require({k:v[2] for k,v in resources.items()}==data['bindings'],'workspace placement differs from snapshot')


def match(ticket, plan, registration):
    host = ticket['host']
    require(ticket['format']=='harniqo.runner.cutover.v1' and re.fullmatch('[a-f0-9]{64}',ticket['plan'])
            and ticket['platform']==plan['platformId']
            and all(host[k]==plan[k] for k in (*execution.SCOPE,'runnerId'))
            and registration=={k:v for k,v in host['pins'].items() if k!='model_limits'}
            and registration['runner_id']==plan['runnerId'] and registration['slots']==len(plan['slots'])
            and {k:v for k,v in registration.items() if k.endswith('_reserve')}==execution.reservations(plan)
            and registration['recovery_generation']==plan['recoveryGeneration']
            and all(registration[k]==plan['base'][k] for k in execution.PINS),
            'runner identity, scope, slot count or base changed')
    for workspace,b in ticket['bindings'].items():
        require(b['workspace_id']==workspace and b['runner_id']==plan['runnerId']
                and b['platform_epoch']==plan['platformEpoch'],'foreign workspace')


def candidate(folder, ticket):
    root = ROOT.parent/('harniqo-runner-'+ticket['plan'])
    if not os.path.lexists(root):
        with tempfile.TemporaryDirectory(dir=ROOT.parent) as tmp:
            copy = Path(tmp)/'runner'
            shutil.copytree(folder,copy,symlinks=True)
            release = bundle.verify(copy,ticket['runner'])
            require(release['identity']=='runner' and release['revision']==ticket['revision'],'wrong runner package')
            bundle.install(copy,release,root)
    execution.protected(root)
    receipt = root/'release.json'
    require(receipt.is_file() and not receipt.is_symlink() and receipt.stat().st_nlink==1
            and receipt.stat().st_uid==0 and bundle.digest(receipt)==ticket['runner'],'candidate receipt mismatch')
    # bundle.install runs with umask 077. The unprivileged supervisor needs
    # this public, pinned build manifest; no host configuration lives here.
    receipt.chmod(0o644)
    return root


def switch(ticket, folder):
    operator = HOST/'operator'
    execution.protected(ROOT)
    execution.protected(operator)
    current = json.loads((ROOT/'release.json').read_bytes())
    require(current['identity']=='runner' and current['revision']==ticket['source'] and
            bundle.digest(ROOT/'release.json')==ticket['current'],'wrong installed runner')
    plan = json.loads(control.secure(operator/'plan.json'))
    execution.validate(plan)
    match(ticket,plan,json.loads(control.secure(operator/'registration.json')))
    users,_ = execution.identities(plan['accounts'])
    user = users['preparer']
    root = candidate(folder,ticket)
    old = execution.service_units(plan,users,HOST)
    prior = execution.service_units(plan,users,HOST,installed=True)
    new = execution.service_units(plan,users,HOST,root=root,installed=True)
    system = [name for name in new if name!=PREP]

    def stopped():
        for name in new:
            owner = user if name==PREP else None
            require(service('show','--value','--property=ActiveState',name,user=owner)=='inactive'
                    and service('show','--value','--property=MainPID',name,user=owner)=='0',
                    'stop old services and reconcile before switching: '+name)

    def definitions(publish):
        for name in new:
            choices = unit_choices(name,old,prior,new)
            unit_file(operator/name,choices,publish=publish,mode=0o600)
            if name!=PREP:
                unit_file(control.UNITS/name,choices,publish=publish)
        data = dict(units=[u[PREP].decode() for u in (old,prior,new)],publish=publish,
                    bindings=ticket['bindings'],runner=plan['runnerId'],epoch=plan['platformEpoch'])
        subprocess.run(['/usr/bin/python3','-IB',root/'deploy/private/runner_cutover.py','--preparer'],
                       cwd=root,input=json.dumps(data).encode(),check=True,timeout=120,**account(user))

    stopped()
    subprocess.run(['/usr/bin/python3','-IB',root/'deploy/private/runner_cutover.py','--profiles'],
                   cwd=root,check=True,timeout=1200,stdout=subprocess.DEVNULL)
    definitions(False)
    stopped()
    service('disable',PREP,user=user)
    service('disable',*system)
    definitions(True)
    service('daemon-reload')
    service('daemon-reload',user=user)
    stopped()
    try:
        service('enable','--now',*system)
        service('enable','--now',PREP,user=user)
        for name in new:
            owner = user if name==PREP else None
            require(service('is-active',name,user=owner)=='active','service not active: '+name)
            pid = int(service('show','--value','--property=MainPID',name,user=owner))
            require(pid>0 and (Path('/proc')/str(pid)/'exe').samefile(root/'node/bin/node'),
                    'wrong active runtime: '+name)
    except Exception:
        try:
            service('disable','--now',PREP,user=user)
        finally:
            service('disable','--now',*system)
        raise
    return dict(phase='started',runner=plan['runnerId'],root=str(root),revision=ticket['revision'],
                plan=ticket['plan'],workspaces=len(ticket['bindings']))


def main():
    os.umask(0o077)
    if sys.argv[1:]==['--preparer']:
        return preparer(json.load(sys.stdin))
    if sys.argv[1:]==['--profiles']:
        require(os.getuid()==0,'installed administrator required')
        return execution.check(upgrade=True)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ticket',type=Path)
    parser.add_argument('sha256')
    parser.add_argument('package',type=Path)
    args=parser.parse_args()
    require(os.getuid()==0 and ROOT.parent==Path('/opt') and sys.platform=='linux','installed administrator required')
    raw = control.secure(args.ticket, maximum=4*1024*1024)
    require(hashlib.sha256(raw).hexdigest()==args.sha256,'unapproved runner ticket')
    with open('/run/harniqo-private-execution.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
        print(json.dumps(switch(json.loads(raw),args.package)))


if __name__=='__main__':
    try:
        main()
    except (OSError,ValueError,KeyError,TypeError,subprocess.SubprocessError) as error:
        reason=str(error) if type(error) is ValueError else type(error).__name__
        print(json.dumps(dict(ok=False,reason=reason)),file=sys.stderr)
        sys.exit(1)
