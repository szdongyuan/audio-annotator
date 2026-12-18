import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { read } from './identity-helpers.mjs';
import { By, Key, wait } from './harness.mjs';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const status = h => read(h,'collaboration_status');
export async function snapshot(h) { const s=await status(h); const result=await read(h,'get_project_snapshot',{projectId:s.projectId,runtimeNonce:s.runtimeNonce});assert.ok(result.document,JSON.stringify(result));return result.document; }
export async function organization(h) {const s=await status(h),r=await read(h,'organization_get',{binding:{projectId:s.projectId,runtimeNonce:s.runtimeNonce}});assert.ok(r.organization,JSON.stringify(r));return r.organization;}
export async function playback(h){const s=await status(h);return read(h,'playback_status',{runtimeNonce:s.runtimeNonce});}
export const escape = h => h.driver.actions().sendKeys(Key.ESCAPE).perform();
export async function saved(h){await h.menu('保存');await h.until("document.querySelector('.project-identity')?.textContent.match(/已保存|已存本机/)");}
export async function expectDocument(h,predicate,label){return h.driver.wait(async()=>{const d=await snapshot(h);return predicate(d)?d:false;},60000,label,50);}
export async function waitMasked(h){await expectDocument(h,d=>d.edits.some(e=>e.operation.type==='mask'),'native mask accepted');assert.equal(await h.evaluate("return document.querySelectorAll('.mask-rect').length"),0,'no retained DSP frame');}
export async function waitNoMasks(h){await expectDocument(h,d=>!d.edits.some(e=>e.operation.type==='mask'),'native masks removed');assert.equal(await h.evaluate("return document.querySelectorAll('.mask-rect').length"),0);}
export async function newProject(h){await h.menu('新建项目');await h.until("document.querySelector('.project-identity')?.textContent.match(/已保存|已存本机/)");}
export async function importDirect(h,count){await h.clickText('导入音频');await h.until("document.querySelector('.import-progress')?.textContent.includes('导入完成')");await h.clickText('关闭导入结果');await expectDocument(h,d=>d.media.length===count,'direct import count');}
export async function acceptFolderDialog(h,label='确认'){await h.clickText(label);await h.until("!document.querySelector('.source-import-dialog')||document.querySelector('.source-import-dialog [role=alert]')");if(await h.evaluate("return !!document.querySelector('.source-import-dialog [role=alert]')")){assert.match(await h.evaluate("return document.querySelector('.source-import-dialog [role=alert]').textContent"),/保留输入/);await h.clickText('核对并重试');}await h.until("!document.querySelector('.source-import-dialog')");}
export async function folder(h,name,parent=null){await h.label(parent?`文件夹操作 · ${parent}`:'根目录操作');await h.label('新建子文件夹…');await h.input('文件夹名称',name);await acceptFolderDialog(h);return (await organization(h)).folders.find(f=>f.name===name);}
export async function folderAction(h,name,action){await h.label(`文件夹操作 · ${name}`);await h.label(action);}
export async function renameFolder(h,name,newName){await folderAction(h,name,'重命名文件夹…');await h.input('文件夹名称',newName);await acceptFolderDialog(h);}
async function pickDirectory(h, label, target) {
  if (!target) return h.click('.folder-picker [data-folder-choice=""]');
  await h.input(label, target);
  const choice = `.folder-picker-choice[aria-label=${JSON.stringify(target)}]`;
  await h.until(`document.querySelector(${JSON.stringify(choice)})`, `matching folder: ${target}`);
  await h.click(choice);
}
export async function chooseFlatScope(h, target) {
  await h.label('平铺显示范围');
  await pickDirectory(h, '搜索平铺范围', target);
}
export async function chooseMoveFolder(h, target) {
  await pickDirectory(h, '搜索目标文件夹', target);
  await acceptFolderDialog(h, '移动');
}
export async function moveMedia(h,name,target){await h.selectMedia(name);await h.context(`.media-select[aria-label=${JSON.stringify(name)}]`);await h.label('移动到文件夹…');await chooseMoveFolder(h,target);}
export async function addCategory(h,name){await h.menu('类别管理','标注');await h.input('类别名称',name);await h.clickText('添加类别');await expectDocument(h,d=>d.categories.some(c=>c.name===name),'category creation');}
export async function toggleLabels(h,selector,submenu,names){await h.click(selector);await h.label(submenu);for(const n of names){await h.label(n);await wait(80);}await escape(h);await escape(h);}
export async function bitmap(h){await h.until("!document.querySelector('.tile-status')");await wait(200);return h.evaluate("return [...document.querySelectorAll('canvas')].map(c=>{const a=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let hash=2166136261;for(const x of a)hash=Math.imul(hash^x,16777619);return {hash:hash>>>0,width:c.width,height:c.height};})");}
export async function sameBitmap(h,expected,label){let actual;try{await h.driver.wait(async()=>{actual=await bitmap(h);return JSON.stringify(actual)===JSON.stringify(expected);},10000,label,50);}catch(e){throw new Error(`${label}: ${JSON.stringify({expected,actual})}`,{cause:e});}return actual;}
export async function monitor(h,target,db){await h.label('监听增益');await h.select('监听目标',target);const input=await h.element('[aria-label="监听增益（dB）"]');await input.sendKeys(Key.CONTROL,'a',Key.NULL,String(db),Key.TAB);await wait(250);await escape(h);}
export function wav({seconds=8,channels=2,rate=48000}={}){const frames=rate*seconds,b=Buffer.alloc(44+frames*channels*2);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(channels,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*channels*2,28);b.writeUInt16LE(channels*2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(b.length-44,40);for(let i=0;i<frames;i++)for(let c=0;c<channels;c++)b.writeInt16LE(Math.round((.12*Math.sin(2*Math.PI*1500*i/rate)+.12*Math.sin(2*Math.PI*6000*i/rate))*32767),44+(i*channels+c)*2);return b;}
export async function zipFolder(source,destination){const r=spawnSync('pwsh',['-NoProfile','-Command','Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:TASK_SOURCE,$env:TASK_ZIP)'],{encoding:'utf8',windowsHide:true,env:{...process.env,TASK_SOURCE:source,TASK_ZIP:destination}});assert.equal(r.status,0,r.stderr);}
export function zipEntries(file){const r=spawnSync('pwsh',['-NoProfile','-Command','Add-Type -AssemblyName System.IO.Compression.FileSystem; $taskZip=[IO.Compression.ZipFile]::OpenRead($env:TASK_ZIP); try { @($taskZip.Entries | ForEach-Object { $taskEntry=$_; $taskStream=$taskEntry.Open(); try { @{name=$taskEntry.FullName;length=$taskEntry.Length;sha256=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($taskStream)).ToLowerInvariant()} } finally {$taskStream.Dispose()} }) | ConvertTo-Json -Compress -EscapeHandling EscapeNonAscii } finally {$taskZip.Dispose()}'],{encoding:'utf8',windowsHide:true,env:{...process.env,TASK_ZIP:file}});assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);}
export async function exportBundle(h,preserve=true){await h.menu('导出我的标注 / 项目包');if(!preserve)await h.driver.findElement(By.xpath("//label[contains(.,'保留项目文件夹层级')]/input")).click();await h.click('.exchange-dialog .button-accent');await h.until("document.querySelector('.exchange-result')&&!document.querySelector('.exchange-progress')");await h.clickText('关闭');}
export async function layout(h,name,width,height,report){h.nativeRect({width,height});await wait(300);await h.until("!document.querySelector('.tile-status')",'resize generation settled');const measured=await h.evaluate("const rect=e=>e.getBoundingClientRect().toJSON();return {inner:[innerWidth,innerHeight],overflow:document.documentElement.scrollWidth>innerWidth,rows:[...document.querySelectorAll('.media-card')].map(e=>rect(e).height),bar:rect(document.querySelector('.playback-bar')),workspace:rect(document.querySelector('.analysis-workspace')),plots:[...document.querySelectorAll('.spectrogram-surface')].map(rect)}");assert.equal(measured.overflow,false);assert.ok(measured.rows.every(n=>n>=26&&n<=30));assert.ok(measured.plots.every(r=>r.height>=180));assert.ok(Math.abs(measured.bar.left-measured.workspace.left)<2);assert.ok(measured.bar.bottom<=measured.workspace.bottom+1);await h.screenshot(name);report.frames??=[];report.frames.push({name,outer:h.nativeRect(),...measured});return measured;}

export async function cleanOwnedShutdown(h){
 // WM_CLOSE goes through the real close/save barrier and permits Chromium to
 // checkpoint the SAME profile. Never kill unrelated or user-owned processes.
 const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`$taskOwned=Get-Process -Id ${h.nativePid} -ErrorAction Stop; if(!$taskOwned.CloseMainWindow()){throw 'Owned close rejected'}`],{encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);
 const deadline=Date.now()+20000;while(Date.now()<deadline){const alive=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`if(Get-Process -Id ${h.nativePid} -ErrorAction SilentlyContinue){exit 1}`],{windowsHide:true});if(alive.status===0){await h.quit();return;}await wait(200);}throw Error(`Owned app ${h.nativePid} did not close cleanly`);
}
