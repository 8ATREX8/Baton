import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { runStructured } from '../src/main/core/agents'
import { AvailabilityStore } from '../src/main/core/quota'
import { SettingsStore } from '../src/main/settings'

async function main() {
  const [agent, model] = process.argv.slice(2)
  if (agent !== 'claude' && agent !== 'codex') {
    throw new Error('用法：npx tsx scripts/smoke-structured.ts <claude|codex> [model]')
  }
  let availability: AvailabilityStore | undefined
  if (process.env.BATON_DATA_DIR) {
    const dir = resolve(process.env.BATON_DATA_DIR)
    await mkdir(dir, {recursive: true})
    const settings = new SettingsStore(dir)
    availability = new AvailabilityStore(dir, () => settings.get(), () => 0)
  }
  const repo = await mkdtemp(join(tmpdir(), 'baton-smoke-structured-'))
  const abort = new AbortController()
  const cancel = () => abort.abort()
  process.once('SIGINT', cancel)
  try {
    await promisify(execFile)('git', ['init', '-q'], { cwd: repo })
    await writeFile(join(repo, 'a.txt'), 'hello\n')
    const result = await runStructured<{ files: string[]; count: number }>({
      agent, model, cwd: repo, signal: abort.signal, prompt: '列出仓库根目录下所有 .txt 文件的文件名，并给出总数。',
      schema: {
        type: 'object', additionalProperties: false, required: ['files', 'count'],
        properties: { files: { type: 'array', items: { type: 'string' } }, count: { type: 'integer' } }
      },
      onEvent: event => {
        if (event.kind === 'limit') availability?.observe(event)
        console.log(JSON.stringify(event))
      }
    })
    console.log(JSON.stringify(result, null, 2))
    if (!result.ok || result.value?.count !== 1 || result.value.files?.length !== 1 || result.value.files[0] !== 'a.txt') {
      throw new Error(result.error ?? '结构化结果与临时仓库不符')
    }
  } finally {
    availability?.dispose()
    process.removeListener('SIGINT', cancel)
    await rm(repo, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
