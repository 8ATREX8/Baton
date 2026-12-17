import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process'
import { windowsTreeKiller } from '../verify'

/** Own the process identity from launch so cancellation still targets its original tree. */
export function spawnAgentProcess(file: string, args: string[], options: SpawnOptionsWithoutStdio) {
  const startedAt = Date.now()
  const child = spawn(file, args, options)
  const killWindows = process.platform === 'win32' ? windowsTreeKiller(child, startedAt) : undefined
  return { child, killWindows }
}
