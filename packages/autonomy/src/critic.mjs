import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, relative, sep, isAbsolute } from 'node:path';

const contains=(root,child)=>{
  const rel=relative(root.toLowerCase(),child.toLowerCase());
  return rel===''||(!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel));
};
const sha256=(text)=>createHash('sha256').update(text).digest('hex');

/** The verifier never consumes executor self-assessment or executor-provided test success. */
export class IndependentCritic {
  constructor({reviewerId='deterministic-verifier-v1',limitBytes=1048576,testVerifier}={}) {
    this.reviewerId=reviewerId;
    this.limitBytes=limitBytes;
    this.testVerifier=testVerifier;
  }
  async checkCriterion(root,criterion) {
    const evidence=[];
    if(typeof criterion.id!=='string'||typeof criterion.type!=='string')return {passed:false,evidence,reason:'Invalid criterion'};
    if(criterion.type==='test') {
      if(typeof this.testVerifier!=='function') return {passed:false,evidence,reason:'No independent test runner'};
      const result=await this.testVerifier(criterion);
      if(result?.code!==0) return {passed:false,evidence,reason:'Independent test failed: '+String(result?.code)};
      const output=String(result.output||'').slice(0,10000);
      evidence.push({kind:'test',sha256:sha256(output),code:result.code});
      return {passed:true,evidence,reason:'Independent test completed'};
    }
    if(!['file_exists','content_contains','sha256_equals'].includes(criterion.type))return {passed:false,evidence,reason:'Unsupported criterion'};
    if(typeof criterion.path!=='string'||!criterion.path || criterion.path.includes('\0'))return {passed:false,evidence,reason:'Invalid relative path'};
    const expected=resolve(root,criterion.path);
    if(!contains(root,expected)) return {passed:false,evidence,reason:'Path escapes workdir'};
    try{
      const real=await realpath(expected);
      if(!contains(root,real))return {passed:false,evidence,reason:'Symlink escapes workdir'};
      const st=await stat(real);
      if(!st.isFile()||st.size>this.limitBytes)return {passed:false,evidence,reason:'File missing or too large'};
      const file=await readFile(real);
      const digest=sha256(file);
      evidence.push({kind:'file',path:criterion.path,sha256:digest,bytes:st.size});
      if(criterion.type==='content_contains') {
        if(typeof criterion.expected!=='string' || !criterion.expected)return {passed:false,evidence,reason:'Expected content absent'};
        const ok=file.toString('utf8').includes(criterion.expected);
        return {passed:ok,evidence,reason:ok?'Expected content verified':'Actual content does not match'};
      }
      if(criterion.type==='sha256_equals'){
        const ok=typeof criterion.expected==='string'&&digest===criterion.expected.toLowerCase();
        return {passed:ok,evidence,reason:ok?'Expected hash verified':'Hash mismatch'};
      }
      return {passed:true,evidence,reason:'Regular file exists'};
    }catch(e){return {passed:false,evidence,reason:'File inaccessible: '+e.code};}
  }
  async review({job,workdir,executorId}) {
    if(!job||!Array.isArray(job.criteria)||!workdir)throw new Error('Missing review packet');
    if(executorId===this.reviewerId)throw new Error('Executor cannot review itself');
    const root=await realpath(workdir);
    const findings=[];
    const seen=new Set();
    for(const criterion of job.criteria){
      if(seen.has(criterion.id))throw new Error('Duplicate review criterion');
      seen.add(criterion.id);
      const checked=await this.checkCriterion(root,criterion);
      findings.push({
        criterionId:criterion.id, required:criterion.required!==false,
        passed:checked.passed,score:checked.passed?4:0,
        evidence:checked.evidence,reason:checked.reason
      });
    }
    const required=findings.filter(x=>x.required);
    const accepted=required.length>0&&required.every(x=>x.passed);
    const blockers=required.filter(x=>!x.passed).map(x=>x.criterionId+': '+x.reason);
    if(!required.length)blockers.push('No mandatory independently checkable criteria');
    return {
      jobId:job.id,reviewerId:this.reviewerId,executorId,
      accepted,findings,blockers,
      score:findings.length?Number((findings.reduce((n,x)=>n+x.score,0)/findings.length).toFixed(2)):0,
      verifiedAt:new Date().toISOString()
    };
  }
}