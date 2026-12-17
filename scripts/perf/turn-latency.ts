// npm.cmd exec -- tsx scripts/perf/turn-latency.ts [trials]
// Isolated, provider-free sanity check of timing overhead (not a live-model benchmark).
import { strict as assert } from 'node:assert'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { measureLatency } from '../../src/main/jobs/turnLatency'
import { BatonDatabase } from '../../src/main/storage/database'
import { EventWriter } from '../../src/main/storage/eventWriter'
import type { TurnLatencyPhase } from '../../src/shared/turnLatency'

const samples = Number(process.argv[2] ?? 30)
if (!Number.isInteger(samples) || samples < 1 || samples > 200) throw new Error('Trials must be 1–200')
const tmp = realpathSync(tmpdir())
const profile = realpathSync(mkdtempSync(join(tmp,'baton-phase-bench-')))
if (dirname(profile) !== tmp || !basename(profile).startsWith('baton-phase-bench-'))
  throw new Error('Unexpected temporary profile path')
const db = new BatonDatabase(profile)
const writer = new EventWriter(db, () => {})
const scenarios = ['short-text','independent','chain','slow-review'] as const
type Scenario = typeof scenarios[number]

async function trial(scenario: Scenario, traced: boolean, trialId: string) {
  const stage = (name: TurnLatencyPhase, fn: () => Promise<void>) =>
    traced ? measureLatency(writer, trialId, name, fn) : fn()
  async function step(name: TurnLatencyPhase, ms: number) {
    await stage(name, async () => { await wait(ms) })
  }
  const start = performance.now()
  if (scenario !== 'short-text') await stage('plan', () => step('planner-call', 4))
  if (scenario === 'independent') await Promise.all([step('execute',6),step('execute',8),step('execute',12)])
  else if (scenario === 'chain') { await step('execute',6); await step('quick-check',5); await step('execute',7) }
  else await step('execute',6)
  if (scenario === 'slow-review')
    await stage('review', async () => { await Promise.all([step('review-seat',2),step('review-seat',22)]) })
  writer.push(trialId,{kind:'phase',text:'synthetic completion'})
  writer.flush()
  const duration = performance.now() - start
  const events = db.readEvents(trialId).flatMap(row => row.event.kind === 'timing' ? [row.event.timing] : [])
  assert.equal(events.length > 0,traced)
  if (scenario === 'slow-review' && traced) {
    const parent = events.find(row=>row.phase === 'review')!
    assert.equal(events.filter(row=>row.phase === 'review-seat' && row.parent === parent.id).length,2)
  }
  return duration
}
const percentile = (xs: number[], q: number) => Number([...xs].sort((a,b)=>a-b)[Math.ceil(xs.length*q)-1].toFixed(2))

async function main() {
  const results = []
  try {
    for (const scenario of scenarios) {
      const baseline: number[] = [], withTiming: number[] = []
      for (let i=0; i<samples; i++) {
        for (const traced of i%2 ? [true,false] : [false,true]) {
          const result = await trial(scenario,traced,scenario+'-'+i+'-'+Number(traced))
          ;(traced ? withTiming : baseline).push(result)
        }
      }
      const summary = (xs: number[]) => ({p50Ms:percentile(xs,.5),p95Ms:percentile(xs,.95)})
      const base = summary(baseline), timed = summary(withTiming)
      results.push({scenario,samples,baseline:base,withTiming:timed,addedP95Ms:Number((timed.p95Ms-base.p95Ms).toFixed(2))})
    }
    console.log(JSON.stringify(results,null,2))
  } finally {
    db.close()
    rmSync(profile,{recursive:true,force:true})
  }
}

void main().catch(err => { console.error(err); process.exitCode=1 })
