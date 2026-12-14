import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
const repo = resolve(import.meta.dirname, '..');
const [input,output]=process.argv.slice(2);
if(!input||!output)throw Error('Usage: node scripts/import-noni-catalog.mjs <input.json> <external-user-catalog.json>');
const source=resolve(input),target=resolve(output);
if(target===repo||target.startsWith(repo+ (process.platform==='win32'?'\\':'/')))throw Error('Use an output outside the repository');
const raw = await readFile(source);
const original = JSON.parse(raw.toString('utf8'));
if (!Array.isArray(original.providers) || original.providers.length > 30) throw new Error('Invalid provider catalog');
const clean = {
  schemaVersion: 1,
  description: 'Auditoria anterior do Noni Router. WORKS = smoke, nao homologacao.',
  sourceSha256: createHash('sha256').update(raw).digest('hex'),
  providers: original.providers.map(group => ({
    id: String(group.provider),
    label: String(group.label),
    models: group.models.map(model => ({
      id: String(model.id),
      label: String(model.label),
      auditStatus: String(model.audit_status),
      context: Number.isSafeInteger(model.context) ? model.context : null,
      thinkingFormat: model.thinking_format || null,
      effortLevelsVerified: Array.isArray(model.effort_levels_verified) ? model.effort_levels_verified.filter(v=>['minimal','low','medium','high','xhigh'].includes(v)) : []
    }))
  }))
};
const goodModel = new RegExp('^[A-Za-z0-9_@./:+-]{1,160}' + '$');
if (clean.providers.some(p=>!/^[a-z][a-z0-9-]{0,30}$/.test(p.id) || p.models.some(m=>!goodModel.test(m.id)))) throw new Error('Unsafe route id in catalog');
const count = clean.providers.reduce((n,p)=>n+p.models.length,0);
if (count < 1) throw new Error('Empty catalog');
await writeFile(target, JSON.stringify(clean,null,2)+'\n');
console.log('Imported metadata only:',clean.providers.length,'providers,',count,'routes; source SHA-256',clean.sourceSha256);
