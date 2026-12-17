import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'

export default function setup(project) {
  const root = resolve(project.config.root, '.tmp-test')
  mkdirSync(root, { recursive:true })
  const run = mkdtempSync(join(root, 'unit-'))
  project.provide('unitTemp', run)
  const previous = { TMP:process.env.TMP, TEMP:process.env.TEMP, TMPDIR:process.env.TMPDIR }
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = run
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(run, {recursive:true, force:true, maxRetries:3})
  }
}
