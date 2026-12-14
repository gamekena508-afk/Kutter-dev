// Explicit opt-in: two synthetic requests, never the user's real conversation.
// Cost/retention policies are provider-dependent; run only for a route the operator approved.
import {randomUUID} from 'node:crypto';
import {NoniClient} from '../packages/gateway/src/engine.mjs';
import {normalizeUsage} from '../packages/gateway/src/optimization.mjs';
const args=process.argv.slice(2);
const pos=args.indexOf('--route'),route=pos>=0?args[pos+1]:null;
if(!route||!args.includes('--approve-live')){
 console.error('Usage: node scripts/benchmark-provider-cache-v07.mjs --route <exact-route-id> --approve-live');
 console.error('Runs two synthetic non-streamed inferences. Confirm route cost and data retention first.');
 process.exitCode=2;
}else{
 const client=new NoniClient(process.env.KUTTER_NONI_URL||undefined);
 const catalog=await client.models({fresh:true});
 if(!catalog.some(x=>x.id===route&&x.online))throw Error('Route not listed online');
 const prefix='Synthetic cache benchmark '+randomUUID()+'; no user data.\n'+Array.from({length:160},(_,i)=>'Synthetic record '+i+': alpha bravo charlie delta echo foxtrot golf hotel.').join('\n')+'\nReply with only the requested word.';
 const rows=[];
 for(const word of ['ALPHA','BETA']){
  const start=performance.now();
  const r=await client.chat({model:route,messages:[{role:'system',content:prefix},{role:'user',content:'Respond only '+word+'.'}]});
  rows.push({durationMs:Math.round(performance.now()-start),returnedModel:r.model,correct:r.text.trim().toUpperCase()===word,...normalizeUsage(r.usage)});
 }
 console.log(JSON.stringify({route,scope:'two explicit live requests; synthetic prefix; no cost inference',prefixChars:prefix.length,calls:rows},null,2));
}
