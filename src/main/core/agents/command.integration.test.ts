import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { expect, it } from 'vitest'

it.runIf(process.platform === 'win32').each(['Path', 'PATH', 'pAtH'])(
  'resolves default Windows CLIs inside a real worker with %s', async pathKey => {
    const dir = await mkdtemp(join(tmpdir(), 'baton CLI '))
    try {
      const pkg = join(dir, 'node_modules', '@openai', 'codex')
      const agyDir = join(dir, 'agy', 'bin')
      await Promise.all([mkdir(pkg, {recursive:true}), mkdir(agyDir, {recursive:true})])
      await Promise.all([
        writeFile(join(dir, 'codex.cmd'), '@exit /b 97'),
        writeFile(join(pkg, 'package.json'), JSON.stringify({bin:{codex:'cli.cjs'}})),
        writeFile(join(pkg, 'cli.cjs'), 'console.log(process.argv[2])'),
        ...['claude.exe', 'gemini.exe'].map(name => writeFile(join(dir, name), '')),
        writeFile(join(agyDir, 'agy.exe'), '')
      ])
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !['PATH', 'LOCALAPPDATA'].includes(key.toUpperCase())))
      const worker = new Worker(`
        require('tsx/cjs')
        const { parentPort, workerData } = require('node:worker_threads')
        const { command } = require(workerData)
        const codex = command('codex', ['Baton-CLI-ok'])
        const reply = require('node:child_process').execFileSync(codex.file, codex.args, {encoding:'utf8', windowsHide:true})
        parentPort.postMessage([reply.trim(), ...['claude','gemini','antigravity'].map(agent => command(agent, []).file)])
      `, {eval:true, workerData:resolve('src/main/core/agents/command.ts'),
        env:{...env, [pathKey]:`"${dir}";${dirname(process.execPath)}`, LocalAppData:dir}})
      const actual = await new Promise((accept, reject) => {
        worker.once('message', accept)
        worker.once('error', reject)
        worker.once('exit', code => reject(new Error('CLI worker exited before reporting, code ' + code)))
      })
      expect(actual).toEqual(['Baton-CLI-ok', join(dir, 'claude.exe'), join(dir, 'gemini.exe'), join(agyDir, 'agy.exe')])
    } finally {
      await rm(dir, {recursive:true, force:true, maxRetries:3})
    }
  })
