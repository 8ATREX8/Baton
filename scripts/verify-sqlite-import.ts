// Compare an isolated copy. Never start JobManager or open SQLite on the source profile.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BatonDatabase } from '../src/main/storage/database'
import { todayClaudeCost } from '../src/main/core/stats'
import type { JobInfo } from '../src/shared/types'

const source = process.argv[2] && resolve(process.argv[2])
if (!source || !existsSync(join(source, 'jobs.json'))) throw new Error('请指定含旧 jobs.json 的资料目录')
const streamFiles = () => existsSync(join(source,'events'))
  ? readdirSync(join(source,'events')).filter(f => f.endsWith('.jsonl')).sort() : []
const streams = streamFiles()
const files = ['jobs.json', 'availability.json', 'benchmark-analyst-spend.json'].filter(f => existsSync(join(source,f)))
  .concat(streams.map(f => join('events',f)))
const copy = mkdtempSync(join(tmpdir(),'baton-migration-check-'))
const digest = (file:string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const match = (actual:unknown, expected:unknown, label:string) => {
  if (!isDeepStrictEqual(actual,expected)) throw new Error('核对失败 · ' + label)
}
try {
  mkdirSync(join(copy,'events'))
  for (const file of files) copyFileSync(join(source,file),join(copy,file))
  const verifySources = () => {
    match(streamFiles(),streams,'旧事件文件清单已变化')
    for (const f of files) match(digest(join(source,f)),digest(join(copy,f)),'复制的旧资料与原件')
  }
  verifySources()
  const json = (file:string) => JSON.parse(readFileSync(join(copy,file),'utf8'))
  const jobs:JobInfo[] = json('jobs.json')
  const byDate = [...jobs].sort((a,b) => b.createdAt - a.createdAt)
  const days = [...new Set(jobs.map(j => new Date(j.createdAt).setHours(12,0,0,0)))]
  const started = performance.now()
  let events = 0, physicalLines = 0
  for (let pass = 0; pass < 2; pass++) {
    const db = new BatonDatabase(copy)
    try {
      match(db.loadJobs(),jobs,'全部作业、会话顺序及嵌套字段')
      for (const day of days) match(db.todayAnthropicCost(day),todayClaudeCost(byDate,day),'历史费用')
      match(db.readAvailability(),files.includes('availability.json') ? json('availability.json') : {},'可用性')
      match(db.readAnalystSpend(),files.includes('benchmark-analyst-spend.json') ? json('benchmark-analyst-spend.json') : undefined,'分析用量')
      for (const file of streams) {
        const lines = readFileSync(join(copy,'events',file),'utf8').split('\n')
        if (lines.at(-1) === '') lines.pop()
        const id = file.slice(0,-6)
        match(db.readEventLines(id),lines,'运行日志逐行原文与顺序')
        const rows = lines.flatMap(line => {
          try {
            const row = JSON.parse(line)
            return typeof row?.event?.kind === 'string' && typeof row.ts === 'number' ? [row] : []
          } catch { return [] }
        })
        match(db.readEvents(id),rows,'可读事件内容与顺序')
        if (!pass) { events += rows.length; physicalLines += lines.length }
      }
    } finally { db.close() }
  }
  verifySources()
  console.log(JSON.stringify({jobs:jobs.length, conversations:new Set(jobs.map(j => j.conversationId ?? j.id)).size,
    streams:streams.length, events, physicalLines, sourceFiles:files.length, checkedBudgetDays:days.length,
    passes:2, elapsedMs:Math.round(performance.now()-started)}))
} finally { rmSync(copy,{recursive:true,force:true}) }
