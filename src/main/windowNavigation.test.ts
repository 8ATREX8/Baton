import { readFileSync } from 'node:fs'
import type { WebContents } from 'electron'
import { expect, it, vi } from 'vitest'
import { allowsMainNavigation, protectWindowNavigation } from './windowNavigation'

it('allows only the packaged entry document, despite file URLs sharing an opaque origin', () => {
  const entry = 'file:///C:/Program%20Files/Baton/out/renderer/index.html'
  expect(allowsMainNavigation(entry,entry)).toBe(true)
  expect(allowsMainNavigation(entry+'#files',entry)).toBe(true)
  for (const url of [
    'file:///C:/Users/test/private.html',entry.replace('index.html','other.html'),
    'file://other-host/Baton/index.html',entry+'?next=other', 'https://example.invalid/',
    'blob:null/fixture','data:text/html,hello','about:blank','javascript:void(0)','not a url'
  ]) expect(allowsMainNavigation(url,entry),url).toBe(false)
})

it('allows HTTP(S) navigation only on the configured development origin', () => {
  const entry = 'http://localhost:5173/'
  expect(allowsMainNavigation(entry,entry)).toBe(true)
  expect(allowsMainNavigation(entry+'index.html#files',entry)).toBe(true)
  for (const url of [
    'http://localhost:5174/','https://localhost:5173/','http://127.0.0.1:5173/',
    'http://localhost.example.invalid:5173/','http://localhost:5173@example.invalid/',
    'http://user:password@localhost:5173/','blob:http://localhost:5173/fixture',
    'file:///index.html','data:text/html,hello'
  ]) expect(allowsMainNavigation(url,entry),url).toBe(false)
})

it('denies popups and blocks external top-level navigation and redirects without stopping PDF viewer subframe redirects', () => {
  const on = vi.fn()
  const setWindowOpenHandler = vi.fn()
  protectWindowNavigation({on,setWindowOpenHandler} as unknown as WebContents,'http://localhost:5173/')
  expect(setWindowOpenHandler.mock.calls[0][0]({url:'https://example.invalid/'})).toEqual({action:'deny'})
  const preventDefault = vi.fn()
  const navigate = on.mock.calls.find(([event])=>event==='will-navigate')![1]
  const frameNavigate = on.mock.calls.find(([event])=>event==='will-frame-navigate')![1]
  const redirect = on.mock.calls.find(([event])=>event==='will-redirect')![1]
  navigate({url:'http://localhost:5173/index.html',preventDefault})
  redirect({url:'blob:http://localhost:5173/fixture',isMainFrame:false,preventDefault})
  frameNavigate({url:'chrome-extension://internal-viewer/index.html',isMainFrame:false,preventDefault})
  expect(preventDefault).not.toHaveBeenCalled()
  navigate({url:'https://example.invalid/',preventDefault})
  redirect({url:'https://example.invalid/',isMainFrame:true,preventDefault})
  frameNavigate({url:'https://example.invalid/',isMainFrame:false,preventDefault})
  redirect({url:'https://example.invalid/',isMainFrame:false,preventDefault})
  frameNavigate({url:'file:///other.html',isMainFrame:false,preventDefault})
  expect(preventDefault).toHaveBeenCalledTimes(5)
})

it('extends CSP with only self and blob frame and object sources', () => {
  const html = readFileSync(new URL('../renderer/index.html',import.meta.url),'utf8')
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1]
  expect(csp?.split(';').map(directive=>directive.trim())).toEqual([
    "default-src 'self'", "style-src 'self' 'unsafe-inline'", "script-src 'self'",
    "img-src 'self' blob:", "font-src 'self' data:", "frame-src 'self' blob:", "object-src 'self' blob:"
  ])
})
