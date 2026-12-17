import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Each case starts the launch helper and stand-in builds as real Node processes several times; slow on Windows
// under a full parallel run.
vi.setConfig({ testTimeout: 30_000 })

const exec = promisify(execFile)
const helper = resolve('scripts/baton-launch.mjs')
let folder: string, repo: string

function write(path: string, content: string) {
  const target = join(repo, path)
  mkdirSync(dirname(target), {recursive:true})
  writeFileSync(target, content)
}
const run = (...args: string[]) => exec(process.execPath, [helper,...args], {cwd:repo,windowsHide:true})
const check = () => run('--if-needed')
const count = () => readFileSync(join(repo,'builds'),'utf8').length

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(),'Baton 启动 & '))
  repo = join(folder,'baton')
  write('src/main.ts','v1')
  write('package.json',JSON.stringify({main:'out/main/index.js'}))
  write('node_modules/electron-vite/bin/electron-vite.js', `
    const fs = require('node:fs')
    fs.appendFileSync('builds','1')
    if (fs.existsSync('fail-build')) process.exit(7)
    if (fs.existsSync('change-during-build')) fs.appendFileSync('src/main.ts','!')
    for (const dir of ['main','preload','renderer/assets']) fs.mkdirSync('out/'+dir,{recursive:true})
    fs.writeFileSync('out/main/index.js', "if (process.env.ELECTRON_RUN_AS_NODE || process.env.ELECTRON_RENDERER_URL) process.exit(4); require('node:fs').appendFileSync('launches','1')")
    fs.writeFileSync('out/preload/index.js','')
    fs.writeFileSync('out/renderer/index.html','<script src="./assets/app.js"></script>')
    fs.writeFileSync('out/renderer/assets/app.js','ok')
  `)
})
afterEach(() => rmSync(folder,{recursive:true,force:true,maxRetries:3,retryDelay:100}))

it('reuses a successful normal build and detects content, rename, deletion, config and output changes', async () => {
  await run()
  write('docs/notes/log.md','notes')
  write('src/main.test.ts','test')
  utimesSync(join(repo,'src/main.ts'),new Date(0),new Date(0))
  await check()
  expect(count()).toBe(1)
  write('src/main.ts','v2')
  utimesSync(join(repo,'src/main.ts'),new Date(0),new Date(0))
  await check()
  renameSync(join(repo,'src/main.ts'),join(repo,'src/app.ts'))
  await check()
  rmSync(join(repo,'src/app.ts'))
  await check()
  write('electron.vite.config.ts','config')
  await check()
  rmSync(join(repo,'out/renderer/assets/app.js'))
  await check()
  write('out/main/index.js','damaged')
  await check()
  expect(count()).toBe(7)
})

it('leaves a failed or changing build unverified and retries on the next launch', async () => {
  await check()
  write('src/main.ts','updated')
  write('fail-build','')
  await expect(check()).rejects.toMatchObject({code:1})
  expect(existsSync(join(repo,'out/.baton-build.json'))).toBe(false)
  rmSync(join(repo,'fail-build'))
  write('change-during-build','')
  await expect(check()).rejects.toMatchObject({code:1})
  expect(existsSync(join(repo,'out/.baton-build.json'))).toBe(false)
  rmSync(join(repo,'change-during-build'))
  await check()
  await check()
  expect(count()).toBe(4)
})

it.runIf(process.platform === 'win32')('serializes concurrent checks on the same Windows installation', async () => {
  await Promise.all([check(),check(),check()])
  expect(count()).toBe(1)
})
