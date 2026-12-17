import { expect, it } from 'vitest'
import { ALTAR_MICRO_TAG_REGEX, isCompactTransport, isPrefixCacheTransport, isPseudo4bSelfTransport, isPseudo4bTransport,
  parseAltarWorkReceipt, renderAltarMicroTag, resolveDispatchTransportMode } from './dispatchTransport'

it.each([
  ['baseline', false, false],
  ['compact', true, false],
  ['prefix-cache', false, true],
  ['compact+prefix-cache', true, true]
] as const)('selects the independent flags for %s', (name, compact, prefixCache) => {
  const mode = resolveDispatchTransportMode({BATON_DISPATCH_TRANSPORT:name})
  expect(mode).toBe(name)
  expect(isCompactTransport(mode)).toBe(compact)
  expect(isPrefixCacheTransport(mode)).toBe(prefixCache)
})

it.each([undefined, '', 'compact-prefix-cache', 'COMPACT', ' compact '])('defaults to baseline for %s', value => {
  expect(resolveDispatchTransportMode({BATON_DISPATCH_TRANSPORT:value})).toBe('baseline')
})

it('opts into each Altar mode while preserving the original mode flags', () => {
  for (const mode of ['pseudo-4b','pseudo-4b-self'] as const) {
    expect(resolveDispatchTransportMode({BATON_DISPATCH_TRANSPORT:mode})).toBe(mode)
    expect(isPseudo4bTransport(mode)).toBe(true)
    expect(isPseudo4bSelfTransport(mode)).toBe(mode === 'pseudo-4b-self')
    expect(isCompactTransport(mode)).toBe(false)
    expect(isPrefixCacheTransport(mode)).toBe(false)
  }
  expect(resolveDispatchTransportMode({BATON_DISPATCH_TRANSPORT:'unknown'})).toBe('baseline')
})

it('renders the exact micro-tag grammar and normalizes field whitespace', () => {
  const tag = renderAltarMicroTag({taskTag:'T12',status:'PARTIAL',f:' ptr:change-set#r2 ',v:'',e:'one\r\n two',a:'\t'})
  expect(tag).toBe('T12 s:PARTIAL f:ptr:change-set#r2 v:- e:one_two a:-')
  expect(tag).toMatch(ALTAR_MICRO_TAG_REGEX)
  expect(() => renderAltarMicroTag({taskTag:'T1 a:injection',status:'OK'})).toThrow()
})

it('parses the four receipt states and supported legacy markers without accepting prose or invalid JSON', () => {
  for (const s of ['OK','PARTIAL','FAIL','BLOCKED']) expect(parseAltarWorkReceipt(JSON.stringify({s}))).toEqual({s})
  expect(parseAltarWorkReceipt('{"s":"BLOCKED","r":"' + '文'.repeat(221) + '"}')).toEqual({s:'BLOCKED',r:'文'.repeat(200)})
  expect(parseAltarWorkReceipt('BATON_DONE')).toEqual({s:'OK'})
  expect(parseAltarWorkReceipt('BATON_BLOCKED\r\n缺源码')).toEqual({s:'BLOCKED',r:'缺源码'})
  for (const bad of ['', 'done', 'BATON_DONE\nprose','{\n"s":"OK"}','{"s":"PASS"}','{"s":"OK","r":1}'])
    expect(parseAltarWorkReceipt(bad)).toBeUndefined()
})
