import { createHash, createPublicKey,verify as verifySignature } from 'node:crypto';
import { mkdir, readFile,writeFile,stat,rename,copyFile } from 'node:fs/promises';
import { isAbsolute, resolve,dirname,relative,sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const repository=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
const within=(root,p)=>{const rel=relative(root.toLowerCase(),p.toLowerCase());return rel===''||(!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel));};
const hash=buf=>createHash('sha256').update(buf).digest('hex');
const semver=/^\d+\.\d+\.\d+$/;
function payload(m){return JSON.stringify({version:m.version,channel:m.channel,platform:m.platform,url:m.url,sha256:m.sha256,size:m.size});}
/** Fail-closed signed update verifier. This package does not install or run downloads. */
export class SignedUpdateGuard{
  constructor({publicKeyPem,channel='stable',platform='windows-x64'}){
    if(typeof publicKeyPem!=='string'||!publicKeyPem)throw Error('A trusted public signing key is required');
    this.key=createPublicKey(publicKeyPem);if(this.key.asymmetricKeyType!=='ed25519')throw Error('Only Ed25519 update keys are supported');
    if(channel!=='stable'&&channel!=='dev')throw Error('Unsupported update channel');
    this.channel=channel;this.platform=platform;
  }
  verify(manifest){
    if(!manifest||typeof manifest!=='object'||Array.isArray(manifest))throw Error('Invalid update manifest');
    const expected=new Set(['version','channel','platform','url','sha256','size','signature']);
    if(Object.keys(manifest).some(x=>!expected.has(x))||!semver.test(manifest.version??'')||
      manifest.channel!==this.channel||manifest.platform!==this.platform||!/^[a-f0-9]{64}$/i.test(manifest.sha256??'')||
      !Number.isSafeInteger(manifest.size)||manifest.size<=0||manifest.size>200*1024*1024)throw Error('Unsupported update metadata');
    let u;try{u=new URL(manifest.url);}catch{throw Error('Invalid update URL');}
    if(u.protocol!=='https:'||u.username||u.password||u.hash)throw Error('Only HTTPS updates are supported');
    if(typeof manifest.signature!=='string'||!/^[A-Za-z0-9+/]+={0,2}$/.test(manifest.signature))throw Error('Invalid signature encoding');
    const signature=Buffer.from(manifest.signature,'base64');
    if(signature.length!==64||!verifySignature(null,Buffer.from(payload(manifest)),this.key,signature))throw Error('Update signature verification failed');
    return {verified:true,version:manifest.version,sha256:manifest.sha256,size:manifest.size,channel:manifest.channel};
  }
  async stage(manifest,{operatorApproved=false,targetDir,fetchFn=fetch,signal}={}){
    if(!operatorApproved)throw Error('Explicit update staging approval required');
    this.verify(manifest);
    if(typeof targetDir!=='string'||!isAbsolute(targetDir)||within(repository,targetDir))throw Error('Update cache must be outside repository');
    const response=await fetchFn(manifest.url,{redirect:'error',signal,cache:'no-store'});
    if(!response.ok)throw Error('Update download HTTP '+response.status);
    const bytes=Buffer.from(await response.arrayBuffer());
    if(bytes.length!==manifest.size||hash(bytes)!==manifest.sha256.toLowerCase())throw Error('Update content integrity mismatch');
    await mkdir(targetDir,{recursive:true,mode:0o700});
    const staged=resolve(targetDir,'kutter-'+manifest.version+'-'+manifest.platform+'.bundle');
    await writeFile(staged,bytes,{flag:'wx',mode:0o600});
    return {staged,bytes:bytes.length,sha256:hash(bytes),verified:true,applied:false};
  }
}

/** Offline user-data snapshot. Snapshot is preserved; rolling back never deletes files. */
export class DataSnapshot{
  constructor({dataDir,archiveDir}){
    if(!isAbsolute(dataDir)||!isAbsolute(archiveDir)||within(repository,dataDir)||within(repository,archiveDir))throw Error('Data and archive must be outside Git');
    this.dataDir=resolve(dataDir);this.archiveDir=resolve(archiveDir);
  }
  async backup(file,{jobsRunning=0,operatorApproved=false}={}){
    if(!operatorApproved||jobsRunning!==0)throw Error('Stop active jobs and approve data snapshot');
    if(!/^[A-Za-z0-9_.-]+\.sqlite$/.test(file))throw Error('Only named local SQLite files are supported');
    const original=resolve(this.dataDir,file),info=await stat(original);
    if(!info.isFile()||info.size>100*1024*1024)throw Error('Invalid snapshot source');
    const content=await readFile(original),digest=hash(content);
    await mkdir(this.archiveDir,{recursive:true,mode:0o700});
    const target=resolve(this.archiveDir,file+'.'+Date.now()+'.snapshot');
    await writeFile(target,content,{flag:'wx',mode:0o600});
    return {source:original,target,sha256:digest,bytes:content.length};
  }
  async restore(snapshot,{operatorApproved=false,jobsRunning=0}={}){
    if(!operatorApproved||jobsRunning!==0)throw Error('Stop active jobs and approve restoration');
    if(!snapshot||!within(this.archiveDir,resolve(snapshot.target))||!within(this.dataDir,resolve(snapshot.source)))throw Error('Invalid snapshot location');
    const bytes=await readFile(snapshot.target);
    if(hash(bytes)!==snapshot.sha256)throw Error('Snapshot hash mismatch');
    const current=await readFile(snapshot.source);
    await mkdir(this.archiveDir,{recursive:true,mode:0o700});
    const displaced=resolve(this.archiveDir,'previous-'+Date.now()+'-'+snapshot.sha256.slice(0,8)+'.snapshot');
    // First archive current source before writing restored bytes. Never delete user data.
    await writeFile(displaced,current,{flag:'wx',mode:0o600});
    await writeFile(snapshot.source,bytes,{flag:'w'});
    return {restored:true,priorDataArchivedAt:displaced,sha256:snapshot.sha256};
  }
}
export function releaseSignaturePayload(manifest){return payload(manifest);}
