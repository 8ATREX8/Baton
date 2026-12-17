import { expect, it } from 'vitest'
import { parseGoalCommand } from './goal'

it.each(['/goals x','/goal-x',' /goal x','示例\n/goal x','> /goal x','`/goal x`'])('does not treat %s as the native command', text => {
  expect(parseGoalCommand(text)).toBeUndefined()
})

it('keeps the multiline objective intact, and distinguishes local lifecycle controls', () => {
  expect(parseGoalCommand('/goal\r\n修回归\r\n通过检查')).toEqual({action:'start', objective:'修回归\r\n通过检查'})
  for (const [text, action] of [['','status'],['status','status'],['pause','pause'],['resume','resume'],['clear','cancel'],['cancel','cancel']]) {
    expect(parseGoalCommand('/goal ' + text)).toEqual({action})
  }
  expect(parseGoalCommand('/goal pause polling for now')).toEqual({action:'start',objective:'pause polling for now'})
})
