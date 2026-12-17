import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { replayEvidence } from '../src/main/core/evidenceReplay'
import { parseOctathlon } from '../src/main/octathlon'
import type { Attempt, JobInfo, SubtaskInfo } from '../src/shared/types'

const {values} = parseArgs({options:{database:{type:'string'},'oct-cache':{type:'string'},'with-rows':{type:'boolean'},
  'oct-revision-time':{type:'string'}}})
if (!values.database) throw new Error('用法：npm run replay:dispatch -- --database <baton.sqlite> [--oct-cache <octathlon-v1.json>] [--with-rows]')
const db = new DatabaseSync(values.database,{readOnly:true})
const metadata = <T>(value: unknown):T => JSON.parse(String(value))
const jobs = new Map<string,JobInfo>()
try {
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=3000; BEGIN')
  // SQL projects only required records and metadata. Prompts, paths, trace bodies and credentials are not selected.
  for (const row of db.prepare("SELECT id, json_object('mode','auto','status',json_extract(body,'$.status')," +
    "'createdAt',created_at,'startedAt',json_extract(body,'$.startedAt'),'finishedAt',finished_at," +
    "'planRef',json_extract(body,'$.planRef'),'planStartedAt',json_extract(body,'$.planStartedAt')," +
    "'planUsage',json_extract(body,'$.planUsage'),'permissionMode',json_extract(body,'$.permissionMode')," +
    "'reviewMode',json_extract(body,'$.reviewMode'),'leader',json_extract(body,'$.leader')," +
    "'leaderGrant',json_type(body,'$.leaderGrant')='object'," +
    "'finalReview',json_object('ref',json_extract(body,'$.finalReview.ref'),'finishedAt',json_extract(body,'$.finalReview.finishedAt')," +
    "'usage',json_extract(body,'$.finalReview.usage'))," +
    "'reportSynthesis',json_object('ref',json_extract(body,'$.reportSynthesis.ref')," +
    "'finishedAt',json_extract(body,'$.reportSynthesis.finishedAt'),'usage',json_extract(body,'$.reportSynthesis.usage'))) AS meta " +
    "FROM jobs WHERE json_extract(body,'$.mode')='auto'").iterate()) {
    const id = String(row.id), job = {...metadata<JobInfo>(row.meta),id,subtasks:[]}
    for (const key of ['finalReview','reportSynthesis'] as const) if (!job[key]?.ref) delete job[key]
    for (const key of ['planRef','planStartedAt','planUsage','finishedAt','startedAt','leader','permissionMode','reviewMode'] as const)
      if (job[key] === null) delete job[key]
    jobs.set(id,job)
  }
  for (const row of db.prepare("SELECT job_id,field,snapshots.body AS meta FROM job_snapshots JOIN snapshots USING(hash) " +
    "JOIN jobs ON jobs.id=job_id WHERE json_extract(jobs.body,'$.mode')='auto' AND field IN ('strategy','roleAuthorization')").iterate()) {
    Object.assign(jobs.get(String(row.job_id))!,{[String(row.field)]:metadata(row.meta)})
  }
  const tasks = new Map<string,SubtaskInfo>()
  for (const row of db.prepare("SELECT jobs.id, s.key, json_object('key',json_extract(s.value,'$.key'),'type',json_extract(s.value,'$.type')," +
    "'difficulty',json_extract(s.value,'$.difficulty'),'capability',json_extract(s.value,'$.capability')," +
    "'requiredTools',json_extract(s.value,'$.requiredTools'),'ladder',json_extract(s.value,'$.ladder')," +
    "'status',json_extract(s.value,'$.status'),'reassessment',json_object('ref',json_extract(s.value,'$.reassessment.ref')," +
    "'finishedAt',json_extract(s.value,'$.reassessment.finishedAt'),'usage',json_extract(s.value,'$.reassessment.usage')," +
    "'previous',json_object('difficulty',json_extract(s.value,'$.reassessment.previous.difficulty')," +
    "'ladder',json_extract(s.value,'$.reassessment.previous.ladder')))) AS meta " +
    "FROM jobs, json_each(jobs.body,'$.subtasks') AS s WHERE json_extract(jobs.body,'$.mode')='auto' ORDER BY jobs.position,s.key").iterate()) {
    const task = {...metadata<SubtaskInfo>(row.meta),attempts:[]}
    tasks.set(JSON.stringify([row.id,row.key]),task)
    jobs.get(String(row.id))!.subtasks.push(task)
  }
  for (const row of db.prepare("SELECT jobs.id,s.key,json_object('ref',json_extract(a.value,'$.ref'),'startedAt',json_extract(a.value,'$.startedAt')," +
    "'finishedAt',json_extract(a.value,'$.finishedAt'),'execFinishedAt',json_extract(a.value,'$.execFinishedAt')," +
    "'result',json_extract(a.value,'$.result'),'cause',json_extract(a.value,'$.cause'),'failureCode',json_extract(a.value,'$.failureCode')," +
    "'quota',json_extract(a.value,'$.quota'),'usage',json_extract(a.value,'$.usage'),'reviewUsage',json_extract(a.value,'$.reviewUsage')," +
    "'expertDiagnosis',json_object('ref',json_extract(a.value,'$.expertDiagnosis.ref'),'finishedAt',json_extract(a.value,'$.expertDiagnosis.finishedAt')," +
    "'usage',json_extract(a.value,'$.expertDiagnosis.usage')),'reviews',json((SELECT json_group_array(json_object(" +
    "'ref',json_extract(r.value,'$.ref'),'pass',json_extract(r.value,'$.pass'),'blockedByEnvironment',json_extract(r.value,'$.blockedByEnvironment')," +
    "'error',json_type(r.value,'$.error')='text','quota',json_extract(r.value,'$.quota'),'usage',json_extract(r.value,'$.usage'))) " +
    "FROM json_each(a.value,'$.reviews') AS r))) AS meta FROM jobs,json_each(jobs.body,'$.subtasks') AS s,json_each(s.value,'$.attempts') AS a " +
    "WHERE json_extract(jobs.body,'$.mode')='auto' ORDER BY jobs.position,s.key,a.key").iterate()) {
    const attempt = metadata<Attempt>(row.meta)
    // JSON1 projects SQL NULL and boolean integers. Restore the distinction used by the history reducer.
    for (const key of ['finishedAt','execFinishedAt','usage','cause','failureCode','quota','reviewUsage','result'] as const)
      if (attempt[key] === null) delete attempt[key]
    if (!attempt.expertDiagnosis?.ref) delete attempt.expertDiagnosis
    for (const review of attempt.reviews ?? []) {
      review.pass = Boolean(review.pass)
      if (review.blockedByEnvironment != null) review.blockedByEnvironment = Boolean(review.blockedByEnvironment)
    }
    tasks.get(JSON.stringify([row.id,row.key]))!.attempts.push(attempt)
  }
  db.exec('COMMIT')
} finally {db.close()}
const cache = values['oct-cache'] ? metadata<{data:Parameters<typeof parseOctathlon>[0]; sha:string; checkedAt:number}>(
  readFileSync(values['oct-cache'],'utf8')) : undefined
if (cache && !Number.isFinite(cache.checkedAt)) throw new Error('榜单缓存未记录有效的读取时间')
// The optional earlier timestamp must be verified for this exact pinned Git revision, not a date inferred from another snapshot.
const revisionTime = values['oct-revision-time'] === undefined ? undefined : Date.parse(values['oct-revision-time'])
if (revisionTime !== undefined && (!cache || !Number.isFinite(revisionTime) || revisionTime > cache.checkedAt))
  throw new Error('指定的榜单 Git 提交时间无效，或晚于本机读取时间')
const report = replayEvidence([...jobs.values()],cache && parseOctathlon(cache.data,cache.sha),revisionTime ?? cache?.checkedAt,values['with-rows'])
console.log(JSON.stringify({...report,...(cache && {octathlon:{sha:cache.sha,
  availableAt:new Date(revisionTime ?? cache.checkedAt).toISOString(),basis:revisionTime === undefined ? 'cache-read' : 'operator-verified-revision'}})},null,2))
