import { parse } from 'smol-toml';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
interface Request {text: string; top?: Record<string,string>; provider: string; fields?: Record<string,string>}
function update(text: string, path: string[], value: string) {
  if (typeof value !== 'string' || !path.every(k => /^[\w-]+$/.test(k) && !['__proto__','constructor','prototype'].includes(k))) throw Error('不安全的 TOML 字段');
  const expected = parse(text);
  let table: Record<string,unknown> = expected;
  for (const part of path.slice(0,-1)) {
    table[part] ??= Object.create(null);
    const next = table[part];
    if (!next || typeof next !== 'object' || Array.isArray(next)) throw Error('TOML 表结构无效');
    table = next as Record<string,unknown>;
  }
  const key = path.at(-1)!;
  if (table[key] === value) return text;
  table[key] = value;
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const literal = JSON.stringify(value);
  const line = key+' = '+literal+nl;
  function* candidates() {
    const field = new RegExp('^([ \\t]*(?:'+key+'|"'+key+'"|\\x27'+key+'\\x27)[ \\t]*=[ \\t]*)(?:"(?:\\\\.|[^"\\\\\\r\\n])*"|\\x27[^\\x27\\r\\n]*\\x27)(?=[ \\t]*(?:#[^\\r\\n]*)?\\r?$)','gm');
    for (const m of text.matchAll(field)) yield text.slice(0,m.index)+m[1]+literal+text.slice(m.index+m[0].length);
    if (path.length === 1) yield line+text;
    else {
      const header = '['+path.slice(0,-1).join('.')+']';
      for (const m of text.matchAll(/^[ \t]*(\[[^\r\n#]+\])[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/gm)) {
        if (m[1] === header) {
          const end = m.index+m[0].length;
          yield text.slice(0,end)+(m[0].endsWith('\n')?'':nl)+line+text.slice(end);
        }
      }
      yield text+nl+header+nl+line;
    }
  }
  for (const candidate of candidates()) {
    try { if (isDeepStrictEqual(parse(candidate),expected)) return candidate; } catch { /* 尝试下一个合法位置 */ }
  }
  throw Error('无法安全定位 TOML 字段');
}
export function edit(req: Request) {
  let text = req.text;
  if (req.top?.model && !/^[\w.-]+$/.test(req.top.model)) throw Error('模型名无效');
  for (const [k,v] of Object.entries(req.top ?? {})) text = update(text,[k],v);
  for (const [k,v] of Object.entries(req.fields ?? {})) text = update(text,['model_providers',req.provider,k],v);
  const doc = parse(text) as Record<string,unknown>;
  const providers = doc.model_providers as Record<string,unknown> | undefined;
  return {text,model:doc.model,selected:doc.model_provider,provider:providers?.[req.provider] ?? {}};
}
if (import.meta.main) {
  try {
    const req = JSON.parse(Buffer.from(readFileSync(0,'utf8').trim(),'base64').toString('utf8'));
    process.stdout.write(Buffer.from(JSON.stringify(edit(req))).toString('base64'));
  } catch { console.error('TOML 校验失败'); process.exitCode = 1; }
}
