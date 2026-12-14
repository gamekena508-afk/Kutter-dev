import { createHash,randomUUID } from 'node:crypto';
import { realpath,readFile,stat,mkdir,copyFile,rename,access } from 'node:fs/promises';
import { resolve,relative,dirname,join,isAbsolute,sep } from 'node:path';
import { constants } from 'node:fs';

const allowed=(root,child)=>{const rel=relative(root.toLowerCase(),child.toLowerCase());return rel===''||(!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel));};
const hash=(buf)=>createHash('sha256').update(buf).digest('hex');
const safeRel=(name)=>typeof name==='string' && name.length>0&&name.length<256&&!isAbsolute(name)&&!name.includes('\0')&&!name.includes(':')&&!name.split(/[\\/]/).some(x=>x==='.'||x==='..'||x===''||/[. ]$/.test(x)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(x)) && !/(^|[\\/])(?:\.git|\.kutter-quarantine|secrets|credentials|backups)([\\/]|$)/i.test(name);
const exists=async p=>{try{await access(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}};

/** Integrate only separately reviewed outputs, never overwrite existing files. */
export class WorkIntegrator {
  constructor(target){if(!isAbsolute(target))throw new Error('Absolute integration root required');this.target=target;this.applied=new Map();}
  async plan(outputs){
    if(!Array.isArray(outputs)||!outputs.length)throw new Error('No outputs');
    const target=await realpath(this.target);const names=new Set(),items=[];
    for(const o of outputs){
      if(o.review?.accepted!==true||o.review.jobId!==o.jobId||!o.review.reviewerId||o.review.reviewerId===o.executorId)throw new Error('Unreviewed job cannot integrate');
      const source=await realpath(o.sourceRoot);
      for(const file of o.files||[]){
        if(!safeRel(file.path)||!/^[a-f0-9]{64}$/i.test(file.sha256||''))throw new Error('Invalid artifact manifest');
        const from=resolve(source,file.path),to=resolve(target,file.path);
        if(!allowed(source,from)||!allowed(target,to))throw new Error('Artifact escapes authorized roots');
        const actual=await realpath(from);
        if(!allowed(source,actual))throw new Error('Artifact symlink escapes source');
        const st=await stat(actual);if(!st.isFile()||st.size>2*1024*1024)throw new Error('Artifact not a bounded file');
        const digest=hash(await readFile(actual));
        if(digest!==file.sha256.toLowerCase())throw new Error('Artifact digest mismatch');
        const key=to.toLowerCase();if(names.has(key))throw new Error('Conflicting outputs for '+file.path);names.add(key);
        if(await exists(to))throw new Error('Destination exists: '+file.path);
        items.push({jobId:o.jobId,from:actual,to,sha256:digest,path:file.path});
      }
    }
    return {target,items,files:items.map(({jobId,path,sha256})=>({jobId,path,sha256}))};
  }
  async apply(plan,{operatorApproved=false,verifyAfterIntegration}={}){
    if(!operatorApproved)throw new Error('Explicit integration approval required');
    if(!plan?.items?.length)throw new Error('Empty integration plan');
    const token=randomUUID(),deployed=[];
    try{
      for(const item of plan.items){
        // Recheck the source and destination directly before each write.
        if(hash(await readFile(item.from))!==item.sha256)throw new Error('Source changed since review');
        if(await exists(item.to))throw new Error('Destination changed since review');
        await mkdir(dirname(item.to),{recursive:true});
        const actualParent=await realpath(dirname(item.to));
        if(!allowed(plan.target,actualParent))throw new Error('Destination parent junction escapes workspace');
        await copyFile(item.from,item.to,constants.COPYFILE_EXCL);
        deployed.push(item);
        if(hash(await readFile(item.to))!==item.sha256)throw new Error('Post-copy verification failed');
      }
      if (verifyAfterIntegration !== undefined) {
        if(typeof verifyAfterIntegration!=='function')throw new Error('Integration verifier must be a trusted function');
        const passed=await verifyAfterIntegration({target:plan.target,files:deployed.map(x=>x.path)});
        if(passed!==true)throw new Error('Post-integration regression test failed');
      }
      this.applied.set(token,deployed);
      return {token,count:deployed.length,files:deployed.map(x=>x.path),verified:true,regressionChecked:typeof verifyAfterIntegration==='function'};
    }catch(e){
      if(deployed.length){
        const quarantine=join(plan.target,'.kutter-quarantine','failed-'+token);
        for(const item of deployed.reverse()){
          const destination=join(quarantine,item.path);await mkdir(dirname(destination),{recursive:true});
          if(await exists(item.to))await rename(item.to,destination);
        }
      }
      throw e;
    }
  }
  /** Rollback archives only untouched files created by this exact transaction. */
  async rollback(token){
    const items=this.applied.get(token);
    if(!items)throw new Error('Unknown or already rolled-back integration');
    for(const item of items){
      if(hash(await readFile(item.to))!==item.sha256)throw new Error('Refusing to roll back a modified artifact');
    }
    const archived=[];
    for(const item of items){
      const destination=join(this.target,'.kutter-quarantine','rollback-'+token,item.path);
      await mkdir(dirname(destination),{recursive:true});
      await rename(item.to,destination);archived.push(destination);
    }
    this.applied.delete(token);
    return {restored:true,archived,files:items.length};
  }
}