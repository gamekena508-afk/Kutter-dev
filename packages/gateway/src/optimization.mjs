// Normalize only observed cache usage. Absence is unknown, never zero.
const count = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const first = (...values) => values.map(count).find(v => v !== null) ?? null;
export function normalizeUsage(usage) {
  const u=usage && typeof usage==='object' ? usage : {};
  const g=u.usageMetadata ?? u;
  const read=first(u.prompt_tokens_details?.cached_tokens,u.input_tokens_details?.cached_tokens,
    u.prompt_cache_hit_tokens,u.cache_read_input_tokens,g.cachedContentTokenCount,u.total_cached_tokens);
  const write=first(u.cache_creation_input_tokens,u.prompt_tokens_details?.cache_write_tokens,u.input_tokens_details?.cache_write_tokens);
  const miss=first(u.prompt_cache_miss_tokens);
  let input=first(u.prompt_tokens,g.promptTokenCount,u.total_input_tokens);
  if(input===null && count(u.input_tokens)!==null){
    // Native Anthropic input_tokens excludes cached reads/writes; OpenAI Responses does not.
    input=(Object.hasOwn(u,'cache_read_input_tokens') || Object.hasOwn(u,'cache_creation_input_tokens'))
      ? (read!==null && write!==null ? u.input_tokens+read+write : null) : u.input_tokens;
  }
  if(input===null && read!==null && miss!==null)input=read+miss;
  const validRead=read!==null && (input===null || read<=input) ? read : null;
  return {inputTokens:input,outputTokens:first(u.completion_tokens,u.output_tokens,g.candidatesTokenCount),
    cacheTokens:validRead,cacheWriteTokens:write,uncachedTokens:input!==null && validRead!==null ? input-validRead : miss,
    cacheStatus:validRead===null?'unknown':validRead>0?'hit':'miss'};
}

// Single-flight in-memory TTL cache: no persistent credentials, no stale-on-error.
// Loader explicitly decides whether a result is cacheable.
export class CatalogCache {
  constructor({ttlMs=15000,now=Date.now}={}){this.ttlMs=ttlMs;this.now=now;this.entry=null;this.pending=null;this.generation=0;this.hits=0;this.misses=0;this.coalesced=0;}
  invalidate(){this.entry=null;this.pending=null;this.generation++;}
  async get(load,{fresh=false}={}){
    if(!fresh&&this.entry&&this.entry.expiresAt>this.now()){this.hits++;return structuredClone(this.entry.value);}
    if(this.pending){this.coalesced++;return structuredClone(await this.pending);}
    this.misses++;const generation=this.generation;
    const task=Promise.resolve().then(load).then(({value,cacheable})=>{
      if(generation===this.generation)this.entry=cacheable?{value:structuredClone(value),expiresAt:this.now()+this.ttlMs}:null;
      return value;
    }).catch(err=>{if(generation===this.generation)this.entry=null;throw err;});
    this.pending=task;
    try{return structuredClone(await task);}finally{if(this.pending===task)this.pending=null;}
  }
  peek(){return this.entry&&this.entry.expiresAt>this.now()?structuredClone(this.entry.value):null;}
  stats(){return {hits:this.hits,misses:this.misses,coalesced:this.coalesced,ttlMs:this.ttlMs};}
}
