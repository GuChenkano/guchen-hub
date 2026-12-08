import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT } from '../control-plane/config.js';

const source=join(ROOT,'src/tools/lane-guard.cs');
// Windows 正在运行的可执行文件不可覆盖。旧会话保留原版本，新会话按源码指纹选取。
export const guardPath=join(ROOT,'dist/tools','lane-guard-'+createHash('sha256').update(readFileSync(source)).digest('hex')+'.exe');
if (import.meta.main && process.platform === 'win32' && !existsSync(guardPath)) {
  const temp=guardPath+'.'+randomUUID()+'.exe';
  try {
    execFileSync(join(process.env.SystemRoot!,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      ['/nologo','/target:exe','/out:'+temp,source],{stdio:'inherit'});
    if(!existsSync(guardPath)) renameSync(temp,guardPath);
  } finally { rmSync(temp,{force:true}); }
}
