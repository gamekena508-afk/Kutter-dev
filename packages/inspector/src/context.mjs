import {estimatedTokens,redact} from './index.mjs';
import {createHash} from 'node:crypto';

// Character budgets are conservative local bounds, not the provider tokenizer.
const digest=value=>createHash('sha256').update(value).digest('hex');
const words=text=>new Set(String(text||'').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().match(/[\p{L}\p{N}_-]{4,}/gu)||[]);
const overlap=(a,b)=>[...a].reduce((n,w)=>n+Number(b.has(w)),0);
const cost=m=>String(m.content).length+32;
const textEstimate=messages=>messages.reduce((n,m)=>n+estimatedTokens(m.content)+8,0);
const block=p=>'['+p.name+' — '+p.source+']\n'+p.content;
const order=(a,b)=>a.id.localeCompare(b.id,'en');
export function assembleContext({inspector,projectId,sessionId,history=[],userDraft='',memories=[],skills=[],instructions=[],skillIndex='',goal='',compactionSummary='',model=null,query='',policy='',historyChars=24000,maxHistoryMessages=16,totalHistoryCount=null}){
  const parts=[],warnings=[],seen=new Set();
  let duplicates=0,omittedMemories=0;
  const add=p=>{
    if(!p.content.trim())return;
    const hash=digest(p.content);
    if(seen.has(hash)){duplicates++;return;}
    seen.add(hash);parts.push(p);
  };
  // Policy is always first and never discarded. Active goal is protected right after policy so it survives /compact & reload.
  if(policy)add({id:'execution-policy',kind:'policy',name:'Modo e permissões',source:'session_execution',content:policy});
  if(typeof goal==='string'&&goal.trim())add({id:'active-goal',kind:'goal',name:'Objetivo persistente (/goal)',source:'goal-store',protected:true,content:goal.trim()});
  if(typeof compactionSummary==='string'&&compactionSummary.trim())add({id:'compaction-summary',kind:'compaction',name:'Resumo de histórico compactado',source:'session-compact',content:compactionSummary.trim()});
  const prompts=inspector.modules(projectId).filter(x=>x.enabled);
  for(const p of prompts)
    add({id:'prompt-'+p.id,kind:'prompt',name:p.name,source:'authorial-v'+p.version,content:String(p.content||'')});
  for(const inst of (Array.isArray(instructions)?instructions:[])){
    if(!inst||typeof inst.content!=='string')continue;
    add({id:String(inst.id||'instruction'),kind:'instruction',name:String(inst.name||'Instruções'),source:String(inst.source||'scoped-instruction'),sha256:inst.sha256||digest(inst.content),scope:inst.scope||'workspace',subordinateToHostPolicy:true,content:inst.content});
  }
  if(typeof skillIndex==='string'&&skillIndex.trim()){
    add({id:'skills-catalog-index',kind:'skill-index',name:'Skills disponíveis (metadados)',source:'skills-discovery',content:skillIndex.trim()});
  }
  for(const item of skills.slice(0,3).map(s=>({...s,id:String(s.id)})).sort(order)){
    const srcLabel=item.source==='user-authorial'
      ? 'authorial-skill-v'+item.version
      : item.source==='evolution'||!item.source
        ? 'evolution-v'+item.version
        : `${item.source}-v${item.version}`;
    add({
      id:'skill-'+item.id,
      kind:'skill',
      name:'Skill '+item.id,
      source:srcLabel,
      provenance:item.provenance||item.source||'evolution',
      version:String(item.version??'1'),
      sha256:item.sha256||digest(String(item.content||'')),
      declaredTools:Array.isArray(item.declaredTools)?item.declaredTools:[],
      loadedReferences:Array.isArray(item.loadedReferences)?item.loadedReferences:[],
      reason:item.reason||'Approved Skill matched request text',
      content:String(item.content||'')
    });
  }
  const stable=parts.map(block).join('\n\n');
  // Split long stable modules at boundaries; each provider message is limited to 20k chars.
  const pack=blocks=>{
    const out=[];let current='';
    for(const b of blocks){
      if(b.length>20000)throw Error('Context module exceeds safe message bound; revise the module explicitly');
      if(current&&current.length+2+b.length>20000){out.push({role:'system',content:current});current='';}
      current+=(current?'\n\n':'')+b;
    }
    if(current)out.push({role:'system',content:current});
    return out;
  };
  const stableMessages=pack(parts.map(block));
  const recent=history.filter(m=>['user','assistant'].includes(m.role)&&typeof m.content==='string').map(m=>({role:m.role,content:m.content}));
  if(userDraft?.trim())recent.push({role:'user',content:userDraft.trim()});
  const queryWords=words(query||recent.at(-1)?.content||userDraft);
  const validNotes=memories.filter(x=>!['hypothesis','invalid','archived'].includes(x.status)&&typeof x.text==='string');
  const ranked=validNotes.map((m,i)=>({m,i,score:overlap(queryWords,words(m.key+' '+m.text)),protected:['SOUL','USER'].includes(m.layer)}))
    .sort((a,b)=>Number(b.protected)-Number(a.protected)||b.score-a.score||a.i-b.i);
  const mandatory=ranked.filter(x=>x.protected);
  const relevant=ranked.filter(x=>!x.protected&&x.score>0).slice(0,4);
  // Compatibility fallback for an empty query or legacy notes without a layer.
  const fallback=ranked.filter(x=>!x.m.layer&&!x.score).slice(0,1);
  const selected=[...mandatory,...relevant,...fallback];
  const memoryParts=[];
  let optionalMemoryChars=0;
  for(const {m,protected:required} of selected){
    if(!required&&optionalMemoryChars+m.text.length>6000)continue;
    const before=parts.length;
    add({id:'memory-'+m.id,kind:'memory',name:'Memória: '+m.key,source:m.source||'user',content:m.text});
    if(parts.length>before){memoryParts.push(parts.at(-1));if(!required)optionalMemoryChars+=m.text.length;}
  }
  omittedMemories=validNotes.length-memoryParts.length;
  const memoryMessages=pack(memoryParts.map(block));
  const room=Math.max(1,30-stableMessages.length-memoryMessages.length-1);
  const limit=Math.min(maxHistoryMessages,room);
  const chosen=[];
  let used=0;
  for(let i=recent.length-1;i>=0&&chosen.length<limit;i--){
    const m=recent[i],n=cost(m);
    if(chosen.length&&used+n>historyChars)break;
    chosen.unshift(m);used+=n;
  }
  // Do not silently truncate the latest request. Prior messages remain in the session DB.
  // Recall relevant older complete messages within a separate small budget.
  // Preserve their original roles and chronological order; never promote old user text to system instructions.
  const older=recent.slice(0,recent.length-chosen.length);
  const recall=older.map((m,i)=>({m,i,score:overlap(queryWords,words(m.content))}))
    .filter(x=>x.score>0&&cost(x.m)<=6000).sort((a,b)=>b.score-a.score||b.i-a.i);
  const recovered=[];let recallChars=0;
  for(const item of recall){
    if(recovered.length>=3||chosen.length+recovered.length>=room||recallChars+cost(item.m)>6000)continue;
    recovered.push(item);recallChars+=cost(item.m);
  }
  recovered.sort((a,b)=>a.i-b.i);
  const historicTotal=Math.max(recent.length,(totalHistoryCount??history.length)+Number(Boolean(userDraft?.trim())));
  const omitted=historicTotal-chosen.length-recovered.length;
  const notice=omitted>0?[{role:'system',content:'Contexto histórico seletivo: '+omitted+' mensagens anteriores não foram incluídas. Mensagens recuperadas por relevância podem não ser consecutivas. Não presuma conteúdo ausente; peça os detalhes necessários. O histórico original permanece armazenado.'}]:[];
  const messages=[...stableMessages,...memoryMessages,...notice,...recovered.map(x=>x.m),...chosen];
  if(messages.length>30)throw Error('Essential instructions exceed message budget; reduce modules explicitly');
  const counts=parts.map(p=>({...redact(p),estimatedTokens:estimatedTokens(p.content)}));
  const legacySystem=prompts.map(p=>block({name:p.name,source:'authorial-v'+p.version,content:String(p.content||'').slice(0,7000)}))
    .concat(validNotes.slice(0,6).map(m=>block({name:'Memória: '+m.key,source:m.source||'user',content:m.text.slice(0,7000)})),skills.slice(0,3).map(s=>block({name:'Skill '+s.id,source:'v'+s.version,content:String(s.content||'').slice(0,7000)}))).join('\n\n');
  const baseline=[...(policy?[{role:'system',content:policy}]:[]),...(legacySystem?[{role:'system',content:legacySystem}]:[]),...recent.slice(-(legacySystem?28:29))];
  const estimated=textEstimate(messages);
  if(omitted)warnings.push('Histórico limitado por orçamento; '+omitted+' mensagens preservadas no banco, não enviadas.');
  if(omittedMemories)warnings.push(omittedMemories+' memórias fora do contexto por relevância/orçamento; continuam disponíveis.');
  return {projectId,sessionId,model:model?.id??null,components:counts,historyCount:chosen.length+recovered.length,
    historyEstimatedTokens:textEstimate([...recovered.map(x=>x.m),...chosen]),draftEstimatedTokens:estimatedTokens(userDraft),estimatedTokens:estimated,
    observedProviderTokens:null,optimization:{baselineEstimatedTokens:textEstimate(baseline),estimatedTokens:estimated,
    stablePrefixSha256:digest(stable),stablePrefixChars:stable.length,omittedHistory:omitted,omittedMemories,duplicates,
    historyBudgetChars:historyChars,historyChars:used,recalledHistory:recovered.length,recallChars},
    warnings:['Estimativa aproximada de caracteres/4, não medição do tokenizer do provedor.',...warnings,
      'Instruções internas de provedores externos indisponíveis.'],observablePayload:redact(messages),messages};
}
