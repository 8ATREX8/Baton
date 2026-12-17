import { randomUUID } from 'node:crypto'
import { closeSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

const sharingDelays = [5,10,20,40,80]

/** Publish a complete configuration before the store changes its in-memory view. */
export function writeConfigFile(file: string, value: unknown) {
  const contents = JSON.stringify(value,null,2)
  const temp = file + '.' + randomUUID() + '.tmp'
  const fd = openSync(temp,'wx',0o600)
  try {
    try { writeFileSync(fd,contents,'utf8') }
    finally { closeSync(fd) }

    // On Windows a brief sharing violation can block an otherwise valid rename.
    // Retry only this atomic step, for at most 155 ms of backoff in the state worker.
    for (let attempt=0; ; attempt++) {
      try { renameSync(temp,file); return }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform !== 'win32' || attempt >= sharingDelays.length ||
            (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,sharingDelays[attempt])
      }
    }
  } catch (error) {
    try { unlinkSync(temp) } catch { /* Preserve the original failure and never remove the existing file. */ }
    throw error
  }
}
