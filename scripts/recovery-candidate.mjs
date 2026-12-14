import {readFile,writeFile,mkdir,stat,lstat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const hash=b=>createHash('sha256').update(b).digest('hex');
export async function stageCandidate({source,stagingRoot}){
 const info=await lstat(source);
 if(!info.isFile()||info.isSymbolicLink()||info.size<1||info.size>200*1024*1024)throw Error('Invalid candidate');
 const bytes=await readFile(source);
 const sha256=hash(bytes),dir=resolve(stagingRoot,sha256);
 await mkdir(dir,{recursive:true});
 const exe=join(dir,'kutter-desktop.exe');
 try{await writeFile(exe,bytes,{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}
 if(hash(await readFile(exe))!==sha256)throw Error('Existing staged candidate has different bytes');
 return {path:exe,sha256,size:bytes.length};
}
export function authenticode(path){
 if(process.platform!=='win32')throw Error('Windows signature verification required');
 const command="$ErrorActionPreference='Stop'; $s=Get-AuthenticodeSignature -LiteralPath $env:KUTTER_CANDIDATE_PATH; [pscustomobject]@{status=$s.Status.ToString();publisher=$s.SignerCertificate.Subject;thumbprint=$s.SignerCertificate.Thumbprint}|ConvertTo-Json -Compress";
 const proc=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{shell:false,windowsHide:true,encoding:'utf8',timeout:15000,env:{...process.env,KUTTER_CANDIDATE_PATH:path}});
 if(proc.error||proc.status!==0)throw Error('Authenticode verification unavailable');
 return JSON.parse(proc.stdout.trim());
}
export async function evaluateCandidate(candidate,verify=authenticode){
 const file=await lstat(candidate.path);
 if(!file.isFile()||file.isSymbolicLink()||file.size!==candidate.size||hash(await readFile(candidate.path))!==candidate.sha256)throw Error('Candidate integrity mismatch');
 const signature=await verify(candidate.path);
 const signatureValid=signature?.status==='Valid'&&typeof signature.publisher==='string'&&signature.publisher.length>0;
 return {schema:1,checkedAt:new Date().toISOString(),...candidate,signature,signatureValid,
   nativeLaunchVerified:false,promoted:false,
   status:signatureValid?'SIGNATURE_VALID_NATIVE_TEST_REQUIRED':'BLOCKED_SIGNATURE'};
}
async function main(){
 const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
 const source=join(root,'.cache','cargo-target','release','kutter-desktop.exe');
 const candidate=await stageCandidate({source,stagingRoot:join(root,'.cache','release-candidates')});
 const report=await evaluateCandidate(candidate);
 const out=join(root,'docs','evidencias','P02-CANDIDATO.json');
 await writeFile(out,JSON.stringify(report,null,2)+'\n');
 console.log(JSON.stringify(report,null,2));
 // A trusted Authenticode result is only one gate. Never launch or promote here.
 process.exitCode=report.signatureValid?7:6;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error('RECOVERY BLOCKED:',e.message);process.exitCode=8;});
