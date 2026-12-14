import {createReadStream} from 'node:fs';
import {readFile,stat,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
const root=resolve(import.meta.dirname,'..');
const source=join(root,'.cache/cargo-target/release/kutter-desktop.exe');
const config=JSON.parse(await readFile(join(root,'apps/desktop/src-tauri/tauri.conf.json'),'utf8'));
const file=await stat(source);
const h=createHash('sha256');for await(const b of createReadStream(source))h.update(b);
const record={
  status:'DEV_ONLY_NOT_LTS',date:new Date().toISOString(),product:config.productName,version:config.version,
  identity:config.identifier,artifact:source,size:file.size,sha256:h.digest('hex'),
  platform:'windows-x64',tauriBundleEnabled:config.bundle.active,
  signed:false,installerCreated:false,independentFromSource:false,
  blocker:'requires Node sidecar/runtime resource packaging, signed installer, clean install/update/rollback and verified production dependencies',
  desktopShortcut:'Kutter DEV.lnk (outside Git, created only when absent)',
};
await writeFile(join(root,'docs/evidencias/TOPICO3-DEV-ARTIFACT.json'),JSON.stringify(record,null,2)+'\n');
console.log(JSON.stringify({version:record.version,bytes:record.size,sha256:record.sha256,bundle:record.tauriBundleEnabled,status:record.status}));
