/** Host-bound polling service. Schedules run only while this service process is alive. */
export class SchedulerService {
  constructor(scheduler,{pollMs=1000,onResult=()=>{}}={}){
    if(!scheduler||typeof scheduler.executeDue!=='function'||!Number.isInteger(pollMs)||pollMs<100||pollMs>60000)throw Error('Invalid scheduler service');
    this.scheduler=scheduler;this.pollMs=pollMs;this.onResult=onResult;this.timer=null;this.running=false;this.lastError=null;
  }
  async tick(){
    if(this.running)return [];
    this.running=true;
    try{
      const results=await this.scheduler.executeDue({now:Date.now(),limit:10});
      for(const result of results)try{this.onResult(result);}catch{}
      return results;
    }catch(e){this.lastError=String(e?.message||'Unknown scheduler failure');return [];}
    finally{this.running=false;}
  }
  start(){
    if(this.timer)throw Error('Scheduler service already running');
    this.timer=setInterval(()=>{void this.tick();},this.pollMs);
    return {running:true,pollMs:this.pollMs,backgroundOnlyWhileHostAlive:true};
  }
  stop(){if(this.timer)clearInterval(this.timer);this.timer=null;return {running:false};}
}
