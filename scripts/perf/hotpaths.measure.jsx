import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, release, totalmem } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join, resolve } from 'node:path'
import { setImmediate as yieldToHost, setTimeout as sleep } from 'node:timers/promises'
import React, { act, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test } from 'vitest'
import { initialModelOptions } from '../../src/main/connections'
import { AvailabilityStore } from '../../src/main/core/quota'
import { JobManager } from '../../src/main/jobManager'
import { SettingsStore } from '../../src/main/settings'
import { BatonDatabase, DATABASE_FILE } from '../../src/main/storage/database'
import { useStepCounts } from '../../src/renderer/src/activity'
import JobView from '../../src/renderer/src/JobView'
import { useEvents } from '../../src/renderer/src/hooks/useEvents'
import { LogBox, StreamLog } from '../../src/renderer/src/views'
import { eventCount, makeEvents, makeJobs, marker, now, seed } from './fixture.mjs'

const samples = 7
const clock = () => Number(process.hrtime.bigint()) / 1e6
const hash = text => createHash('sha256').update(text).digest('hex')
function distribution(values) {
  const sorted = values.toSorted((a,b) => a-b)
  const at = p => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(3)
  return { n:values.length, p50:at(.5), p95:at(.95), values:values.map(v => +v.toFixed(3)) }
}
function measured(run, repeats = samples) {
  const times = []
  for (let i = 0; i < repeats; i++) {
    const start = clock()
    run()
    times.push(clock() - start)
  }
  return distribution(times)
}
function mount() {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  return {container, render:element => act(async () => root.render(element)),
    close() {act(() => root.unmount()); container.remove()} }
}
function Counts({id}) {
  const counts = useStepCounts([id], id)
  return <output>{counts[id]}</output>
}

// Each response crosses a structured-clone boundary, as in Electron. Payload size is
// measured after rendering, as UTF-8 JSON bytes (not Electron wire framing).
function localBridge(manager) {
  const calls = []
  const read = (method, id) => {
    const value = manager[method](id)
    calls.push(value)
    return Promise.resolve(structuredClone(value))
  }
  window.baton = {onTaskEvent:() => () => {}, getEvents:id => read('getEvents',id),
    getStreamSummary:id => read('getStreamSummary',id)}
  return () => ({ calls:calls.length, eventRows:calls.reduce((n,x) => n + (Array.isArray(x) ? x.length : 0),0),
    jsonBytes:calls.reduce((n,x) => n + Buffer.byteLength(JSON.stringify(x)),0) })
}

async function measureViews(manager, db, sampleJob) {
  const reports = {}
  for (const mode of ['stepCount','workSummary','openLog']) {
    const times = [], payloads = []
    for (let i = -1; i < samples; i++) {
      // Distinct store keys give a cold application cache each time; OS cache is not evicted.
      const id = 'long-' + mode + '-' + (i + 1), rows = makeEvents(id)
      db.appendEvents(rows)
      const bytes = localBridge(manager), view = mount()
      const job = {...sampleJob, finalReview:undefined, status:'merged', changedFiles:[],
        subtasks:[{...sampleJob.subtasks[0], status:'passed', id}]}
      try {
        const start = clock()
        if (mode === 'stepCount') await view.render(<Counts id={id}/>)
        if (mode === 'workSummary') await view.render(<JobView job={job} models={null} strategies={[]} onInspectTask={() => {}}/>)
        if (mode === 'openLog') await view.render(<LogBox><StreamLog id={id} running={false}/></LogBox>)
        const elapsed = clock() - start
        if (mode === 'stepCount') expect(Number(view.container.textContent)).toBe(rows.filter(r => r.event.kind !== 'tool_result').length)
        if (mode === 'workSummary') expect(view.container.querySelector('.turn-answer')?.textContent).toContain(marker)
        if (mode === 'openLog') {
          const elements = view.container.querySelectorAll('.log .ev, .log .msg')
          expect(elements).toHaveLength(rows.length)
          expect(elements[0].textContent).toBe(rows[0].event.text)
          expect(elements[elements.length - 1].textContent).toBe(rows.at(-1).event.text)
          expect(manager.getEvents(id)).toEqual(rows)
        }
        if (i >= 0) {times.push(elapsed); payloads.push(bytes())}
      } finally {view.close()}
    }
    reports[mode] = {ms:distribution(times), responses:payloads}
  }
  return reports
}

async function measureStream() {
  const rows = makeEvents('live')
  const times = [], renders = []
  for (let i = -1; i < samples; i++) {
    let notify, latest, commits = 0
    const api = {getEvents:async () => [], onTaskEvent:cb => {notify = cb; return () => {notify = undefined}}}
    function Reader() {
      const events = useEvents('live', api)
      useLayoutEffect(() => {latest = events; commits++}, [events])
      return null
    }
    const view = mount()
    try {
      await view.render(<Reader/>)
      commits = 0
      const start = clock()
      for (let j = 0; j < rows.length; j++) {
        act(() => notify(rows[j]))
        if ((j + 1) % 100 === 0) await yieldToHost()
      }
      while (latest.length < rows.length && clock() - start < 30000) await act(() => sleep(4))
      const elapsed = clock() - start
      expect(latest.map(row => row.sequence)).toEqual(rows.map(row => row.sequence))
      if (i >= 0) {times.push(elapsed); renders.push(commits)}
    } finally {view.close()}
  }
  return {ms:distribution(times), committedUpdates:distribution(renders)}
}

test('synthetic hot-path measurements', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const temp = resolve('.tmp-test')
  mkdirSync(temp, {recursive:true})
  const dir = mkdtempSync(join(temp, 'perf-')), file = join(dir,'jobs.json')
  const refs = [{agent:'claude', model:initialModelOptions.claude[0].id},
    {agent:'codex', model:initialModelOptions.codex[0].id}, {agent:'claude', model:initialModelOptions.claude.at(-1).id}]
  const jobs = makeJobs(refs), json = JSON.stringify(jobs), streamHash = hash(JSON.stringify(makeEvents('live')))
  writeFileSync(file, json)
  // A real budget block forces leader selection to examine both providers.
  writeFileSync(join(dir,'settings.json'),JSON.stringify({claudeDailyBudgetUsd:.000001}))
  const settings = new SettingsStore(dir)
  const db = new BatonDatabase(dir)
  let manager
  // Use the production wiring for each revision (old full list / new per-day ledger).
  const cost = at => manager?.todayAnthropicCost ? manager.todayAnthropicCost(at) : manager?.list() ?? []
  const availability = new AvailabilityStore(dir, () => settings.get(), cost, undefined, () => now, undefined, undefined, db)
  try {
    manager = new JobManager(dir,settings,() => {},() => {},availability,undefined,undefined,undefined,undefined,db)
    expect(availability.list().find(row => row.agent === 'claude').todayCostUsd).toBeGreaterThan(0)
    const store = manager.store, job = store.must(jobs[0].id)
    const list = manager.list.bind(manager), clone = globalThis.structuredClone
    const listAvailability = availability.list.bind(availability), unavailable = availability.unavailable.bind(availability)
    const modelAvailability = manager.models.unavailability.bind(manager.models)
    let inList = false, listCalls = 0, clonedJobs = 0, unavailableCalls = 0, quotaLists = 0, modelChecks = 0, snapshots = 0
    manager.list = () => {listCalls++; inList = true; try {return list()} finally {inList = false}}
    globalThis.structuredClone = (value, ...rest) => {
      if (inList) clonedJobs += Array.isArray(value) ? value.length : 1
      return clone(value, ...rest)
    }
    availability.unavailable = (...args) => {unavailableCalls++; return unavailable(...args)}
    availability.list = (...args) => {quotaLists++; return listAvailability(...args)}
    manager.models.unavailability = (...args) => {modelChecks++; return modelAvailability(...args)}
    const snapshot = availability.availabilitySnapshot.bind(availability)
    availability.availabilitySnapshot = (...args) => {snapshots++; return snapshot(...args)}
    const measuredPath = run => {
      run()
      listCalls = clonedJobs = unavailableCalls = quotaLists = modelChecks = snapshots = 0
      const ms = measured(run)
      return {ms, listCallsPerRun:listCalls / samples, clonedJobsInListPerRun:clonedJobs / samples,
        unavailableCallsPerRun:unavailableCalls / samples, modelChecksPerRun:modelChecks / samples,
        quotaListsPerRun:quotaLists / samples, availabilitySnapshotsPerRun:snapshots / samples}
    }
    let main
    try {
      const singleSave = measured(() => store.save(job), 15)
      const path = join(dir,DATABASE_FILE)
      // A live reader prevents WAL reuse, so the file length counts all frames from these 100 checkpoints.
      const reader = new DatabaseSync(path)
      let hundredSaves, written
      try {
        expect(reader.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy).toBe(0)
        reader.exec('BEGIN')
        reader.prepare('SELECT id FROM jobs LIMIT 1').get()
        let sequence = 0
        hundredSaves = measured(() => { job.title = 'bench-' + sequence++; store.save(job) },100)
        written = statSync(path + '-wal').size
      } finally { reader.close() }
      const listTime = measuredPath(() => {expect(manager.list().length).toBe(1000)})
      const touch = measuredPath(() => store.touch(job))
      const selection = {...job, leader:refs[0], strategy:{...settings.strategy(), planner:refs[0],
        reviewers:[refs[2],refs[1]], altReviewers:{claude:refs[2],codex:refs[1]}, reviewer:refs[1]}}
      const candidates = measuredPath(() => expect(manager.models.leaderFor(selection)).toEqual(refs[1]))
      main = {singleSaveMs:singleSave,hundredSaves:{perSaveMs:hundredSaves,walBytes:written},
        list:listTime,touch,candidateFilter:candidates}
    } finally {globalThis.structuredClone = clone}
    const hook = await measureStream()
    const views = await measureViews(manager, db, job)
    const report = {schema:1, git:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
      environment:{node:process.version, electronInstalled:JSON.parse(readFileSync('node_modules/electron/package.json','utf8')).version,
        platform:process.platform, osRelease:release(), arch:process.arch, cpu:cpus()[0].model, logicalCpus:cpus().length,
        ramBytes:totalmem(), zone:Intl.DateTimeFormat().resolvedOptions().timeZone},
      fixture:{seed, jobs:jobs.length, longEvents:eventCount, jobHash:hash(json), streamHash}, main, hook, views}
    const out = resolve(process.env.BATON_BENCH_RESULT || join(temp,'hotpaths.json'))
    writeFileSync(out,JSON.stringify(report,null,2) + '\n')
    console.log('Synthetic benchmark saved to', out)
  } finally {
    availability.dispose()
    db.close()
    rmSync(dir,{force:true,recursive:true})
    delete window.baton
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})
