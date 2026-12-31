"""Replay declarative actions on the frozen task page in a disposable offline guest."""
import base64
import binascii
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import signal
import subprocess
import sys
import tempfile
import time
from uuid import UUID

REVISION = 'ec10ecd0-4c15-41ad-b769-bb08144de5a0'
MAX_FILE = 0
BROWSER = '/opt/harniqo-browser/chrome-headless-shell'
VERSION = '156.0.8078.4'
ID = re.compile('[A-Za-z][A-Za-z0-9_:-]{0,79}')
# Map only the two anonymous DevTools pipes to Chromium's standard descriptors.
LAUNCH = """
import os,sys
os.dup2(0,3)
os.dup2(1,4)
os.dup2(2,0)
os.dup2(2,1)
os.execv(sys.argv[1],sys.argv[1:])
"""


class InvalidAction(Exception):
    pass


class WrongVersion(Exception):
    pass


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError()
    return result


def actions(output):
    steps = json.loads(output,object_pairs_hook=unique)
    if not isinstance(steps,list) or not 1 <= len(steps) <= 32:
        raise ValueError()
    for step in steps:
        if not isinstance(step,dict) or not all(isinstance(x,str) for x in step.values()):
            raise ValueError()
        if not ID.fullmatch(step.get('id','')):
            raise ValueError()
        if step.get('op') == 'click' and set(step)=={'op','id'}:
            continue
        if step.get('op') not in ('fill','select') or set(step)!={'op','id','value'}:
            raise ValueError()
        if len(step['value'])>1024 or '\0' in step['value']:
            raise ValueError()
        step['value'].encode()
    return steps


class Browser:
    def __init__(self, process):
        self.reader = process.stdout.fileno()
        self.writer = process.stdin.fileno()
        os.set_blocking(self.writer,False)
        self.deadline = time.monotonic()+40
        self.buf = bytearray()
        self.serial = 0
        self.session = None

    def timeout(self):
        remaining = self.deadline-time.monotonic()
        if remaining<=0:
            raise TimeoutError()
        return min(remaining,10)

    def call(self, method, **params):
        self.serial += 1
        msg = dict(id=self.serial,method=method,params=params)
        if self.session:
            msg['sessionId'] = self.session
        data = memoryview(json.dumps(msg).encode()+b'\0')
        while data:
            if not select.select([],[self.writer],[],self.timeout())[1]:
                raise TimeoutError()
            data = data[os.write(self.writer,data):]
        while True:
            self.timeout()
            while b'\0' not in self.buf:
                if not select.select([self.reader],[],[],self.timeout())[0]:
                    raise TimeoutError()
                chunk = os.read(self.reader,65536)
                if not chunk or len(self.buf)+len(chunk)>2*1024**2:
                    raise RuntimeError()
                self.buf.extend(chunk)
            raw,_,self.buf = self.buf.partition(b'\0')
            result = json.loads(raw)
            if result.get('id')==self.serial:
                if 'error' in result or result.get('sessionId')!=self.session:
                    raise RuntimeError()
                return result['result']

    def evaluate(self, expression):
        result = self.call('Runtime.evaluate',expression=expression,contextId=self.world,
                           awaitPromise=True,returnByValue=True,timeout=2000)
        if 'exceptionDetails' in result or 'value' not in result['result']:
            raise RuntimeError()
        return result['result']['value']

    def open(self, page):
        if self.call('Browser.getVersion')['product'].split('/')[-1]!=VERSION:
            raise WrongVersion()
        target = self.call('Target.createTarget',url='about:blank')['targetId']
        self.session = self.call('Target.attachToTarget',targetId=target,flatten=True)['sessionId']
        self.call('Network.enable')
        self.call('Network.setBlockedURLs',urls=['*'])
        self.call('Emulation.setDeviceMetricsOverride',width=1280,height=800,deviceScaleFactor=1,mobile=False)
        frame = self.call('Page.getFrameTree')['frameTree']['frame']['id']
        # Only simple script blocks in the frozen Maintainer page can execute.
        nonce = secrets.token_hex(16)
        policy = ("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; "
                  "script-src 'nonce-"+nonce+"'")
        html = ('<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="'+
                policy+'">'+page.replace('<script>','<script nonce="'+nonce+'">'))
        self.call('Page.setDocumentContent',frameId=frame,html=html)
        self.world = self.call('Page.createIsolatedWorld',frameId=frame,worldName='observation')['executionContextId']
        if not self.evaluate("document.URL==='about:blank' && document.readyState==='complete'"):
            raise RuntimeError()

    def act(self, step):
        point = self.evaluate(ACTION+'('+json.dumps(step)+')')
        if point is False:
            raise InvalidAction()
        if step['op']=='click':
            for event in ('mousePressed','mouseReleased'):
                self.call('Input.dispatchMouseEvent',type=event,button='left',clickCount=1,x=point[0],y=point[1])
        elif step['op']=='fill':
            if step['value']:
                self.call('Input.insertText',text=step['value'])
            else:
                for event in ('keyDown','keyUp'):
                    self.call('Input.dispatchKeyEvent',type=event,key='Backspace',windowsVirtualKeyCode=8)
        self.evaluate("new Promise(resolve=>requestAnimationFrame(()=>resolve(true)))")

    def observe(self, checks):
        # Neither expected values nor the policy digest enter the page.
        fields = [dict(op=c['op'],id=c.get('id')) for c in checks]
        actual = self.evaluate(OBSERVE+'('+json.dumps(fields)+')')
        if not isinstance(actual,list) or len(actual)!=len(checks):
            raise RuntimeError()
        return [value==check['expected'] for value,check in zip(actual,checks)]


ACCESS = r"""
function element(id) {
  const nodes=document.querySelectorAll('[id="'+id+'"]');
  return nodes.length===1?nodes[0]:null;
}
function visible(e) {
  return e.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
    e.getClientRects().length>0 && e.offsetWidth>0 && e.offsetHeight>0;
}
"""
ACTION = """(step=>{""" + ACCESS + r"""
  const e=element(step.id);
  if (!e || !visible(e) || e.matches(':disabled') || e.closest('[inert]')) return false;
  e.scrollIntoView({block:'center',behavior:'instant'});
  const rect=e.getBoundingClientRect(), x=rect.left+rect.width/2, y=rect.top+rect.height/2;
  if (!e.contains(document.elementFromPoint(x,y))) return false;
  if (step.op==='click') return [x,y];
  if (step.op==='fill') {
    if (!(e instanceof HTMLTextAreaElement || (e instanceof HTMLInputElement &&
         ['text','search','tel','url'].includes(e.type))) || e.readOnly) return false;
    e.focus(); e.select();
    return document.activeElement===e;
  }
  if (!(e instanceof HTMLSelectElement) || e.multiple ||
      !Array.from(e.options).some(o=>o.value===step.value && !o.matches(':disabled'))) return false;
  e.focus(); e.value=step.value;
  e.dispatchEvent(new Event('input',{bubbles:true}));
  e.dispatchEvent(new Event('change',{bubbles:true}));
  return true;
})"""
OBSERVE = """(fields=>{""" + ACCESS + r"""
  if (document.URL!=='about:blank') return null;
  return fields.map(({id,op})=>{
    if (op==='title') return document.title.slice(0,1025);
    const e=element(id);
    if (!e) return null;
    if (op==='visible') return visible(e);
    if (!visible(e)) return null;
    if (op==='text') return e.innerText.slice(0,1025);
    if (op==='value' && typeof e.value==='string') return e.value.slice(0,1025);
    if (op==='checked' && e instanceof HTMLInputElement && ['checkbox','radio'].includes(e.type)) return e.checked;
    return null;
  });
})"""


@contextmanager
def chromium():
    with tempfile.TemporaryDirectory(prefix='grading-') as directory:
        args = [sys.executable,'-I','-B','-S','-c',LAUNCH,BROWSER,'--remote-debugging-pipe',
                '--user-data-dir='+directory,'--disable-background-networking','--disable-extensions',
                '--no-first-run','--disable-sync','--disable-gpu','--disable-dev-shm-usage','about:blank']
        with subprocess.Popen(args,cwd=directory,env={'HOME':directory,'TMPDIR':directory,'LANG':'C.UTF-8'},
                              close_fds=True,start_new_session=True,stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as proc:
            try:
                yield Browser(proc)
            finally:
                try:
                    os.killpg(proc.pid,signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait(timeout=3)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def grade(material, stream):
    owner = material['owner']
    ids = [owner['trial_id'],owner['verification_attempt_id'],material['agent_attempt_id']]
    if owner['kind']!='verification_attempt' or len(set(ids))!=3 or any(str(UUID(i))!=i for i in ids):
        raise ValueError()
    base = dict(trial_id=ids[0],verification_attempt_id=ids[1],agent_attempt_id=ids[2],
                verifier_revision_id=material['verifier_revision_id'],
                input_artifact_sha256s=[material['output_sha256']],evidence_file_ids=[])

    def error(code):
        return dict(result=dict(base,outcome='verifier_error',error_code=code),reason=code)

    def failed(reason):
        return dict(result=dict(base,outcome='failed',score=0),reason=reason)

    if base['verifier_revision_id']!=REVISION or sha(Path(__file__).read_bytes())!=material['version_sha256']:
        return error('VERIFIER_VERSION_MISMATCH')
    spec = material['verifier']
    data = json.dumps([material['success_condition'],spec],sort_keys=True,ensure_ascii=False,separators=(',',':'))
    if (spec['kind']!='browser' or material['kind']!='browser' or material['artifact'] is not None or stream.read(1)
            or sha(data.encode())!=material['verifier_sha256'] or not 1<=len(spec.get('checks',[]))<=16):
        return error('VERIFIER_MATERIAL_MISMATCH')
    try:
        page = base64.b64decode(material['page_base64'],validate=True)
        if not 0<len(page)<=131072 or sha(page)!=spec['page_sha256']:
            raise ValueError()
        html = page.decode('utf-8-sig')
    except (KeyError,ValueError,binascii.Error):
        return error('VERIFIER_MATERIAL_MISMATCH')
    if sha(material['output'].encode())!=material['output_sha256']:
        return error('OUTPUT_INTEGRITY')
    try:
        steps = actions(material['output'])
    except (ValueError,RecursionError):
        return failed('invalid_actions')
    try:
        with chromium() as browser:
            browser.open(html)
            for step in steps:
                browser.act(step)
            checks = browser.observe(spec['checks'])
    except InvalidAction:
        return failed('action_unavailable')
    except WrongVersion:
        return error('VERIFIER_VERSION_MISMATCH')
    except (RuntimeError,OSError,KeyError,ValueError,subprocess.SubprocessError):
        return error('VERIFIER_UNAVAILABLE')
    passed = all(checks)
    return dict(result=dict(base,outcome='passed' if passed else 'failed',score=int(passed),checks=checks),
                reason='matched' if passed else 'state_mismatch')
