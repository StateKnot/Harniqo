import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import electron from 'electron';

const script = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(script));

function pdf() {
  const ops = '0 0 0 rg 0 0 20 20 re f';
  const bodies = ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Resources << >> >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 30 20] /Resources << >> /Contents 5 0 R >>',
    '<< /Length ' + ops.length + ' >>\nstream\n' + ops + '\nendstream'];
  let text = '%PDF-1.4\n';
  const table = bodies.map((body,i) => {
    const pos = String(text.length).padStart(10,'0');
    text += (i+1)+' 0 obj\n'+body+'\nendobj\n';
    return pos + ' 00000 n \n';
  });
  return strToU8(text + 'xref\n0 6\n0000000000 65535 f \n' + table.join('') +
    'trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n'+text.length+'\n%%EOF\n');
}

if (process.versions.electron) {
  const { app, protocol, BrowserWindow, nativeImage, ipcMain } = electron;
  const output = process.argv[2];
  app.setPath('userData',output);
  app.dock?.hide();
  app.enableSandbox();
  app.on('window-all-closed', () => {});
  protocol.registerSchemesAsPrivileged([{ scheme:'harniqo', privileges:{standard:true,secure:true,supportFetchAPI:true} }]);
  void app.whenReady().then(async () => {
    const {default:{createPreviewer}} = await import(pathToFileURL(path.join(output,'test.cjs')).href);
    const bundle = await readFile(path.join(output,'renderer','preview.js'));
    const render = createPreviewer(output,{size:bundle.length,sha256:createHash('sha256').update(bundle).digest('hex')});
    const preview = (format,bytes,page=1) => {
      console.log('Checking',format,page);
      return render(Uint8Array.from(bytes),format,page,AbortSignal.timeout(15000));
    };
    const active = '<img src="https://example.invalid/file"><script>window.close()</script>';
    assert.equal((await preview('text',strToU8(active))).text,active);
    const image = nativeImage.createFromBitmap(Buffer.from([0,0,255,255]),{width:1,height:1});
    for (const fmt of ['png','jpg']) {
      const bitmap = await preview(fmt,fmt==='png'?image.toPNG():image.toJPEG(95));
      assert.equal(bitmap.width,1);
      assert.ok(bitmap.pixels[0]>240);
    }
    const second = await preview('pdf',pdf(),2);
    assert.equal(second.pages,2);
    assert.equal(second.width,60);
    assert.equal(second.pixels[0],0);
    const doc = (body) => zipSync({'word/document.xml':strToU8(body)});
    const paragraph = '<w:document xmlns:w="urn:w"><w:p><w:t>已完成</w:t></w:p></w:document>';
    assert.equal((await preview('docx',doc(paragraph))).text,'已完成');
    const slides = zipSync({
      'ppt/presentation.xml':strToU8('<root xmlns:r="urn:r"><sldId r:id="b"/><sldId r:id="a"/></root>'),
      'ppt/_rels/presentation.xml.rels':strToU8('<root><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/></root>'),
      'ppt/slides/slide1.xml':strToU8('<sld><p><t>后</t><br/><r><t>续</t></r></p></sld>'),
      'ppt/slides/slide2.xml':strToU8('<sld><pic/></sld>'),
    });
    const cover = await preview('pptx',slides);
    assert.equal(cover.pages,2);
    assert.equal(cover.text,'');
    assert.equal((await preview('pptx',slides,2)).text,'后\n续');
    await assert.rejects(preview('pptx',slides,3),/preview_unsupported/);
    const separated = paragraph.replace('<w:t>已完成</w:t>',
      '<w:pPr><w:tabs><w:tab/></w:tabs></w:pPr><w:r><w:t>甲</w:t><w:tab/><w:t>乙</w:t><w:br/><w:t>丙</w:t><w:cr/><w:t>丁</w:t></w:r>');
    assert.equal((await preview('docx',doc(separated))).text,'甲\t乙\n丙\n丁');
    const sheet = target => zipSync({
      'xl/workbook.xml':strToU8('<root xmlns:r="urn:r"><sheet name="封面" r:id="first"/><sheet name="费用" r:id="s"/></root>'),
      'xl/_rels/workbook.xml.rels':strToU8('<root><Relationship Id="first" Target="/xl/worksheets/sheet2.xml"/><Relationship Id="s" Target="'+target+'"/></root>'),
      'xl/sharedStrings.xml':strToU8('<sst><si><t>金额</t></si></sst>'),
      'xl/worksheets/sheet1.xml':strToU8('<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="C1"><f>10+1</f><v>11</v></c><c r="D1" t="b"><f>1=2</f><v/></c><c r="E1" t="b"><v>0</v></c><c r="F1" t="b"><v>1</v></c></row></sheetData></worksheet>'),
      'xl/worksheets/sheet2.xml':strToU8('<worksheet><sheetData/></worksheet>'),
    });
    const book = sheet('worksheets/sheet1.xml');
    const blank = await preview('xlsx',book);
    assert.equal(blank.pages,2);
    assert.equal(blank.text,'');
    assert.equal((await preview('xlsx',book,2)).text,'A1 金额\tC1 11\tD1 [公式无缓存值]\tE1 FALSE\tF1 TRUE');
    for (const [format, bytes] of [['xlsx',sheet('https://example.invalid/file')],['png',strToU8(active)],
      ['docx',doc('<!DOCTYPE root>'+paragraph)],['docx',doc('x'.repeat(4200000))],['text',[0xff]]]) {
      await assert.rejects(preview(format,bytes),/preview_unsupported/);
    }
    assert.equal(BrowserWindow.getAllWindows().length,0);
    const ui = new BrowserWindow({show:false, webPreferences:{
      sandbox:true,contextIsolation:true,nodeIntegration:false,preload:path.join(output,'preload.cjs'),
    }});
    ipcMain.handle('harniqo:preview-harness-artifact',async (ev,...args) => {
      assert.equal(ev.sender,ui.webContents);
      assert.deepEqual(args,['run','artifact','digest',2,undefined]);
      return {ok:true,preview:second};
    });
    ipcMain.handle('harniqo:save-harness-artifact',async (ev,...args) => {
      assert.equal(ev.sender,ui.webContents);
      assert.deepEqual(args,['run','artifact',{sha256:'digest',attemptId:'attempt',name:'report.pdf'}]);
      return {ok:true,saved:false};
    });
    await ui.loadURL('data:text/html,<html></html>');
    const call = "window.harniqo.previewHarnessArtifact('run','artifact','digest',2)";
    assert.equal((await ui.webContents.executeJavaScript(call)).error,'user_action_required');
    const save = "window.harniqo.saveHarnessArtifact('run','artifact',{sha256:'digest',attemptId:'attempt',name:'report.pdf'})";
    assert.equal((await ui.webContents.executeJavaScript(save)).error,'user_action_required');
    assert.equal((await ui.webContents.executeJavaScript(save,true)).ok,true);
    assert.equal(await ui.webContents.executeJavaScript(call+".then(r => new ImageData(new Uint8ClampedArray(r.preview.pixels),r.preview.width,r.preview.height).width)",true),60);
    ui.destroy();
    console.log('Isolated text, PNG, JPEG, PDF, Word, Excel and PowerPoint checks passed, unsafe or oversized inputs refused');
    app.exit(0);
  }).catch(e => { console.error(e); app.exit(1); });
} else {
  const { build } = await import('vite');
  const { buildPreview } = await import('./build-preview.mjs');
  const output = await mkdtemp(path.join(os.tmpdir(),'harniqo-preview-'));
  try {
    await buildPreview(root,output);
    await build({configFile:false,root,logLevel:'warn',build:{
      lib:{entry:path.join(root,'src/main/preview.ts'),formats:['cjs'],fileName:()=>'test.cjs'},
      outDir:output,emptyOutDir:false,target:'es2023',minify:false,rolldownOptions:{external:['electron',/^node:/],platform:'node'},
    }});
    await build({configFile:false,root,logLevel:'warn',build:{
      lib:{entry:path.join(root,'src/preload/preload.ts'),formats:['cjs'],fileName:()=>'preload.cjs'},
      outDir:output,emptyOutDir:false,target:'es2023',minify:false,rolldownOptions:{external:['electron'],platform:'node'},
    }});
    const child = spawn(electron,[script,output],{stdio:'inherit',timeout:60000});
    const code = await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
    process.exitCode=code??1;
  } finally { await rm(output,{recursive:true,force:true}); }
}
