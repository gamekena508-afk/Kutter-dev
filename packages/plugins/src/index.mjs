import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
const inside=(root,p)=>{const r=relative(root.toLowerCase(),p.toLowerCase());return r===''||(!r.startsWith('..'+sep)&&r!=='..'&&!isAbsolute(r));};
const idRe=/^[a-z][a-z0-9-]{1,63}$/;
const versionRe=/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const capabilityList=new Set(['event:receive','memory:query','mission:read','telemetry:read']);
function validate(manifest){
  if(!manifest||typeof manifest!=='object'||Array.isArray(manifest))throw Error('Invalid plugin manifest');
  const keys=['apiVersion','id','version','license','capabilities','description'];
  if(Object.keys(manifest).some(k=>!keys.includes(k)))throw Error('Unknown manifest property');
  if(manifest.apiVersion!==1||!idRe.test(manifest.id??'')||!versionRe.test(manifest.version??'')||typeof manifest.license!=='string'||manifest.license.length<2||manifest.license.length>80)throw Error('Invalid version, id, API or license');
  if(!Array.isArray(manifest.capabilities)||new Set(manifest.capabilities).size!==manifest.capabilities.length||
     manifest.capabilities.some(x=>!capabilityList.has(x)))throw Error('Unsupported plugin capability');
  if(manifest.description!==undefined&&(typeof manifest.description!=='string'||manifest.description.length>500))throw Error('Invalid plugin description');
  return structuredClone(manifest);
}
const fingerprint=manifest=>createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
const sensitive=/(api[_-]?key|password|authorization|private[_-]?key|secret|refresh[_-]?token)\s*["']?\s*[:=]/i;
/** Only host-registered factories can run. No arbitrary file path, eval, dynamic plugin import or shell. */
export class PluginRegistry{
  constructor(dbPath,{factories=new Map()}={}){
    if(!isAbsolute(dbPath)||inside(repo,dbPath))throw Error('Plugin database must be outside repository');
    mkdirSync(dirname(dbPath),{recursive:true,mode:0o700});
    this.db=new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON;CREATE TABLE IF NOT EXISTS plugins(id TEXT PRIMARY KEY,manifest TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,reason TEXT,updated TEXT NOT NULL);"+
       "CREATE TABLE IF NOT EXISTS log(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT,kind TEXT NOT NULL,at TEXT NOT NULL);");
    this.factories=new Map(factories);this.active=new Map();
  }
  log(id,kind){this.db.prepare('INSERT INTO log(id,kind,at) VALUES(?,?,?)').run(id,kind,new Date().toISOString());}
  /** Registration is a reviewed manifest. Code is *not* installed by this API. */
  install(manifest,{operatorApproved=false}={}){
    const m=validate(manifest);
    if(!operatorApproved)throw Error('Operator approval required to register plugin');
    if(!this.factories.has(m.id))throw Error('No trusted host factory for plugin');
    const digest=fingerprint(m),now=new Date().toISOString();
    const found=this.db.prepare('SELECT id FROM plugins WHERE id=?').get(m.id);
    if(found)throw Error('Installed plugin exists; replacement requires explicit separate review');
    this.db.prepare('INSERT INTO plugins VALUES(?,?,?,?,?,?)').run(m.id,JSON.stringify(m),digest,'disabled',null,now);
    this.log(m.id,'installed');
    return {id:m.id,digest,state:'disabled'};
  }
  list(){return this.db.prepare('SELECT id,manifest,digest,state,reason FROM plugins ORDER BY id').all()
    .map(r=>({id:r.id,manifest:JSON.parse(r.manifest),digest:r.digest,state:r.state,reason:r.reason}));}
  get(id){return this.list().find(r=>r.id===id)??null;}
  async enable(id,{operatorApproved=false,grants=[]}={}){
    const info=this.get(id);if(!info)throw Error('Unknown plugin');
    if(!operatorApproved)throw Error('Explicit plugin activation approval required');
    if(info.state==='quarantined')throw Error('Plugin quarantined; no automatic restart');
    if(this.active.has(id))return {id,state:'enabled'};
    if(!Array.isArray(grants)||info.manifest.capabilities.some(c=>!grants.includes(c)))throw Error('Plugin capabilities exceed grants');
    if(fingerprint(info.manifest)!==info.digest)throw Error('Plugin manifest integrity mismatch');
    try{
      const service=await this.factories.get(id)({capabilities:Object.freeze([...grants])});
      if(!service||typeof service.onEvent!=='function'||typeof service.dispose!=='function')throw Error('Plugin requires onEvent and dispose');
      this.active.set(id,service);this.update(id,'enabled',null);this.log(id,'enabled');
      return {id,state:'enabled'};
    }catch(e){
      this.update(id,'quarantined','Initialization failed');
      this.log(id,'quarantined');throw Error('Plugin initialization failed');
    }
  }
  update(id,state,reason){this.db.prepare('UPDATE plugins SET state=?,reason=?,updated=? WHERE id=?').run(state,reason,new Date().toISOString(),id);}
  async disable(id){
    const plugin=this.active.get(id);
    this.active.delete(id);
    try {if(plugin)await plugin.dispose();}
    catch{this.update(id,'quarantined','Dispose failed');this.log(id,'quarantined');return {id,state:'quarantined'};}
    if(!this.get(id))throw Error('Unknown plugin');
    this.update(id,'disabled',null);this.log(id,'disabled');return {id,state:'disabled'};
  }
  async emit(event){
    const data=JSON.stringify(event);
    if(typeof event?.type!=='string'||event.type.length>100||!data||data.length>16000||sensitive.test(data))throw Error('Invalid or sensitive event');
    const output=[];
    for(const [id,service] of this.active) {
      if(!this.get(id).manifest.capabilities.includes('event:receive'))continue;
      try{
        const ack=await service.onEvent(structuredClone(event));
        output.push({id,ok:ack===true});
      }catch{
        this.active.delete(id);this.update(id,'quarantined','Event handler failed');this.log(id,'quarantined');
        output.push({id,ok:false});
      }
    }
    return output;
  }
  audit(){return this.db.prepare('SELECT id,kind,at FROM log ORDER BY seq').all();}
  async close(){for(const id of [...this.active.keys()])await this.disable(id);this.db.close();}
}
