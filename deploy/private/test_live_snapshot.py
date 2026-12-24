"""Online handoff limits and simulated Btrfs operations, never use a real volume."""
from configparser import ConfigParser
from datetime import timedelta
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import backup_job
import live_snapshot as live
from bundle import digest


class Snapshot(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask,os.umask(0o077))
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.spool = self.root/'spool'
        self.ledger = self.root/'ledger'
        self.spool.mkdir()
        self.ledger.mkdir()
        self.platform = str(uuid4())
        self.epoch = str(uuid4())
        self.policy = dict(minutes=30,ledger=str(self.ledger))
        self.now = backup_job.now()
        self.deleted = []
        self.readonly = True

    def btrfs(self, command, *args):
        self.assertEqual(command,'btrfs')
        path = args[-1]
        if args[:-1]==('inspect-internal','rootid'):
            return '803'
        if args[:3]==('property','get','-ts') and args[-1]=='ro':
            return 'ro=true' if self.readonly else 'ro=false'
        if args[:3]==('subvolume','snapshot','-r'):
            path.mkdir()
        elif args[:-1]==('subvolume','delete'):
            self.deleted.append(path)
            if path.parent!=self.spool:
                path.rmdir()
        else:
            self.fail(args)

    def test_copy_is_readonly_and_always_released(self):
        source = self.root/'volume'
        source.mkdir()
        for self.readonly in (True,False):
            with patch.object(live,'run',self.btrfs):
                with self.assertRaisesRegex(ValueError,'discard' if self.readonly else 'mutable'):
                    with live.snapshots(self.spool) as take:
                        mounts = take({'database':(source,'container','started','803')})
                        self.assertTrue(mounts['database'].endswith(',dst=/source,readonly'))
                        raise ValueError('discard')
            self.assertFalse(list(self.spool.iterdir()))
        self.assertEqual(len(self.deleted),2)

    def point(self, age, disposable=True):
        uid = str(uuid4())
        folder = self.spool/uid
        (folder/'config').mkdir(parents=True)
        (folder/'postgres').mkdir()
        info = dict(id=uid,platformEpoch=self.epoch,started=(self.now-timedelta(minutes=age)).isoformat())
        (folder/'point.json').write_text(json.dumps(info))
        (folder/'config/workbench.json').write_text(json.dumps(dict(platform=dict(platform_id=self.platform))))
        (folder/'config/snapshot.json').write_text(json.dumps(dict(point=uid,mode='online')))
        if disposable:
            (folder/'config/online-handoff.json').write_text(json.dumps(dict(point=uid,disposable=True)))
        (folder/'postgres/clusters.json').write_text('{}')
        return dict(point=uid,platform=self.platform,epoch=self.epoch,started=info['started'],
                    manifest=digest(folder/'point.json'),database=digest(folder/'postgres/clusters.json'),
                    format=backup_job.TAG,snapshot='a'*64)

    def rotate(self):
        with patch.object(live,'independent',return_value=True),patch.object(live,'run',self.btrfs):
            live.retire(self.spool,self.platform,self.epoch,self.policy)

    def test_only_expired_opt_in_handoff_with_newer_remote_receipt(self):
        oldest = self.point(80)
        self.point(90,False)
        self.point(32)
        receipt = self.point(5)
        (self.spool/'ready.json').write_text(json.dumps(self.point(0)))
        self.rotate()
        self.assertFalse(self.deleted)
        for file in ('current.json',receipt['point']+'.json'):
            (self.ledger/file).write_text(json.dumps(receipt))
        self.rotate()
        self.assertEqual(self.deleted,[self.spool/oldest['point']])
        self.readonly = False
        with self.assertRaisesRegex(ValueError,'mutable'):
            self.rotate()
        (self.spool/receipt['point']/'point.json').write_text('{}')
        with self.assertRaisesRegex(ValueError,'receipt mismatch'):
            self.rotate()
        self.assertEqual(len(self.deleted),1)

    def test_refuse_writable_or_same_device_ledger(self):
        with self.assertRaisesRegex(ValueError,'read-only'):
            live.retire(self.spool,self.platform,self.epoch,self.policy)

    def test_inventory_rejects_nested_mount_and_wrong_volume(self):
        servers = dict(database='db',identity='id',seaweed='s3')
        folders = {key:self.root/name/'_data' for key,name in live.NAMES.items()}
        for path in folders.values():
            path.mkdir(parents=True)
        nested = []
        def command(*args):
            if args[:2]==('docker','ps'):
                if args[-1].startswith('label='):
                    return servers['seaweed']
                return next(servers[k] for k,name in live.NAMES.items() if args[-1]=='volume='+name)
            if args[:2]==('docker','inspect'):
                key = next(k for k,c in servers.items() if c==args[-1])
                if args[3]=='{{json .Mounts}}':
                    return json.dumps([dict(Name=live.NAMES[key],Source=str(folders[key]),Type='volume',
                                      Destination='/data' if key=='seaweed' else live.pg.DATA,RW=True)]+nested)
                return 'digest running started'
            if args[:3]==('docker','volume','inspect'):
                return json.dumps([dict(Driver='local',Mountpoint=str(self.root/args[-1]/'_data'))])
            if args[:3]==('docker','image','inspect'):
                return 'digest'
            if args[:3]==('btrfs','inspect-internal','rootid'):
                return str(800+list(folders.values()).index(args[-1]))
            if args[0]=='findmnt' or args[:3]==('btrfs','subvolume','list'):
                return ''
            self.fail(args)
        def inventory(overrides=None):
            return live.volumes(dict(database='db',identity='id'),overrides,dict(seaweed='s',postgres='p'))
        stat = Path.stat
        def as_subvolume(path,*args,**kw):
            info = stat(path,*args,**kw)
            if path in folders.values():
                return os.stat_result((info.st_mode,256,*info[2:]))
            return info
        with patch.object(live,'run',command),patch.object(Path,'stat',as_subvolume):
            self.assertEqual(set(inventory()),set(servers))
            with self.assertRaisesRegex(ValueError,'unexpected or nested'):
                inventory(dict(database='other'))
            nested.append(dict(Destination=live.pg.DATA+'/pg_wal'))
            with self.assertRaisesRegex(ValueError,'unexpected or nested'):
                inventory()

    def test_scheduled_entrypoint(self):
        folder = Path(__file__).parent
        unit = ConfigParser(interpolation=None)
        unit.read(folder/'harniqo-snapshot.service')
        cmd = unit['Service']['ExecStart'].split()
        self.assertEqual(cmd[2:],['deploy/private/coordinate.py','--online','/etc/harniqo-snapshot/plan.json'])
        timer = ConfigParser(interpolation=None)
        timer.read(folder/'harniqo-snapshot.timer')
        self.assertEqual(timer['Timer']['OnCalendar'],'*-*-* *:02/5:00 UTC')
        self.assertTrue((folder/'coordinate.example.json').exists())


if __name__=='__main__':
    unittest.main()
