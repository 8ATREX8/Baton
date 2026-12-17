import { expect, it } from 'vitest'
import { legacyTitle, makeTitle, stripLeadingPath } from './titles'

it('drops a path the first message opens with, keeping the request', () => {
  expect(makeTitle('C:\\workspace\\sample app你去读取一下我这个正在开发的软件，你可以看看它现在的开发进度。'))
    .toBe('你去读取一下我这个正在开发的软件，你可以看看它现在的开发进度。')
  expect(makeTitle('C:\\workspace\\sample app\\notes 帮我整理日志')).toBe('帮我整理日志')
  expect(makeTitle('"D:/work/shop"：修一下购物车')).toBe('修一下购物车')
  expect(makeTitle('/home/me/repo，看下测试')).toBe('看下测试')
  // A path alone on the first line: the request is the next line.
  expect(makeTitle('C:\\work\\shop\n给结算页补测试')).toBe('给结算页补测试')
})

it('leaves titles without a leading path, or with nothing after it, as they were', () => {
  expect(makeTitle('帮我做完没做好的')).toBe('帮我做完没做好的')
  expect(makeTitle('看一下 C:\\work 里的日志')).toBe('看一下 C:\\work 里的日志')
  expect(makeTitle('C:\\work\\shop')).toBe('C:\\work\\shop')
  expect(stripLeadingPath('C:\\repo\\src fix the tests')).toBe('')
  expect(makeTitle('C:\\repo\\src fix the tests')).toBe('C:\\repo\\src fix the tests')
  expect(makeTitle('一'.repeat(50))).toBe('一'.repeat(40) + '…')
})

it('recognises the title older versions generated, so only untouched titles are rewritten', () => {
  const prompt = 'C:\\workspace\\sample app你去读取一下我这个正在开发的软件，你可以看看它现在的开发进度'
  expect(legacyTitle(prompt)).toBe(prompt.slice(0, 40) + '…')
  expect(legacyTitle(prompt)).not.toBe(makeTitle(prompt))
})
