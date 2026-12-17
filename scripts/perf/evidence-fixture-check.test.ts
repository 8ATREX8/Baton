import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { fixtureCheckSource } from './evidence-fixture-check'

it('does not mistake an untouched CRLF sibling for a changed file but checks both files in the final gate', () => {
  const cwd=mkdtempSync(join(tmpdir(),'baton-evidence-fixture-'))
  const seed={'total.cjs':'module.exports = () => 0\n','labels.cjs':'module.exports = () => []\n'}
  const check=(...args:string[])=>spawnSync(process.execPath,['check.cjs',...args],{cwd,encoding:'utf8'})
  const put=(file:string,source:string)=>writeFileSync(join(cwd,file),source.replace(/\n/g,'\r\n'))
  try {
    put('total.cjs',seed['total.cjs'])
    put('labels.cjs',seed['labels.cjs'])
    put('check.cjs',fixtureCheckSource(seed,{
      'total.cjs':`eq(require('./total.cjs')([2,3]),5,'total-assertion')`,
      'labels.cjs':`eq(require('./labels.cjs')([' a ']),['a'],'labels-assertion')`
    })+'\n')
    expect(check().status).toBe(0)

    // First independent task changes total only; sibling is still incomplete and checked out as CRLF.
    put('total.cjs','module.exports = xs => xs.reduce((a,b) => a+b,0)\n')
    expect(check().status).toBe(0)
    const unfinished=check('--full')
    expect(unfinished.status).toBe(1)
    expect(unfinished.stderr).toContain('labels-assertion')

    // A real but incorrect change to the sibling is not suppressed.
    put('labels.cjs','module.exports = xs => xs\n')
    const failed=check()
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('labels-assertion')
    put('labels.cjs','module.exports = xs => xs.map(x=>x.trim())\n')
    expect(check('--full').status).toBe(0)
  } finally { rmSync(cwd,{recursive:true,force:true}) }
})
