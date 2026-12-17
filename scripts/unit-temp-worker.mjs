import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { threadId } from 'node:worker_threads'
import { inject } from 'vitest'

const dir = join(inject('unitTemp'), 'worker-' + threadId)
mkdirSync(dir, {recursive:true})
process.env.TMP = process.env.TEMP = process.env.TMPDIR = dir
