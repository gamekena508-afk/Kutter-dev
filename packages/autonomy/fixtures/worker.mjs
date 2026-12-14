import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
let data='';for await(const chunk of process.stdin)data+=chunk;
const task=data.trim();
const delay=task==='slow'?6000:task==='one'||task==='two'?140:5;
await new Promise(resolve=>setTimeout(resolve,delay));
const text=task==='wrong'?'unexpected':'worker:'+task;
await writeFile(join(process.cwd(),'result.txt'),text,{flag:'wx'});
process.stdout.write(JSON.stringify({type:'artifact',task,content:text})+'\n');
