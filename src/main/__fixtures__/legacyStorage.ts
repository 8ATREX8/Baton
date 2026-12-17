// The pre-SQLite filesystem contract is exercised by old checkpoint, failure and migration fixtures only.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { JobInfo, TaskEvent } from '../../shared/types'
import { JobStore, type LegacyJobFiles } from '../jobs/store'
import { JobManager } from '../jobManager'
import { AvailabilityStore } from '../core/quota'

function readJson<T>(file: string, empty: T): T {
  return existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : empty
}

export function legacyJobs(dir: string): LegacyJobFiles {
  const file = join(dir,'jobs.json'), temp = file + '.tmp'
  const eventsFile = (id: string) => join(dir,'events',id + '.jsonl')
  mkdirSync(join(dir,'events'),{recursive:true})
  return {
    loadJobs: () => readJson<JobInfo[]>(file,[]),
    writeJobs(jobs) {
      const delays = [10,20,40,80,160,320,370]
      const wait = new Int32Array(new SharedArrayBuffer(4))
      try {
        writeFileSync(temp,JSON.stringify(jobs))
        for (let n=0;;n++) {
          try { renameSync(temp,file); break }
          catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? ''
            if (process.platform !== 'win32' || n >= delays.length || !['EPERM','EBUSY','EACCES'].includes(code)) throw error
            Atomics.wait(wait,0,0,delays[n])
          }
        }
      } catch (error) {
        try { rmSync(temp,{force:true}) } catch { /* Preserve the original test error. */ }
        throw error
      }
    },
    eventsFile,
    appendEvent: (row: TaskEvent) => appendFileSync(eventsFile(row.taskId),JSON.stringify(row)+'\n'),
    deleteEvents: id => rmSync(eventsFile(id),{force:true})
  }
}

export class LegacyJobStore extends JobStore {
  constructor(...args: ConstructorParameters<typeof JobStore>) {
    args[3] ??= legacyJobs(args[0])
    super(...args)
  }
}

export class LegacyJobManager extends JobManager {
  // Recreate historical jobs with their original ladder and replacement grants for recovery tests.
  protected override useCaptain() { return false }
  constructor(...args: ConstructorParameters<typeof JobManager>) {
    args[8] ??= legacyJobs(args[0])
    super(...args)
  }
}

export class LegacyAvailabilityStore extends AvailabilityStore {
  constructor(...args: ConstructorParameters<typeof AvailabilityStore>) {
    const file = join(args[0],'availability.json'), analyst = join(args[0],'benchmark-analyst-spend.json')
    const replace = (path: string, row: unknown) => {
      writeFileSync(path + '.tmp',JSON.stringify(row))
      renameSync(path + '.tmp',path)
    }
    args[7] ??= {
      readAvailability: () => readJson(file,{}),
      saveAvailability: rows => replace(file,rows),
      readAnalystSpend: () => readJson(analyst,undefined),
      saveAnalystSpend: row => replace(analyst,row)
    }
    super(...args)
  }
}
