// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import PaletteSettings from './PaletteSettings'
import type { Palette } from './hooks/useNavigation'

let root: Root, host: HTMLElement
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  vi.unstubAllGlobals()
})
const render = (value: Palette, onChange = vi.fn()) => act(async () => { root.render(<PaletteSettings value={value} onChange={onChange}/>) })
const radios = () => [...host.querySelectorAll<HTMLButtonElement>('[role=radiogroup][aria-label="配色风格"] [role=radio]')]

it('offers the three palettes as radio cards, each previewed in its own colours, and switches on click', async () => {
  const onChange = vi.fn()
  await render('aion', onChange)
  expect(radios().map(r => r.querySelector('.palette-name')!.textContent)).toEqual(['静谧灰蓝', '经典靛紫', '暖纸'])
  expect(radios().map(r => r.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false'])
  // Each card carries its own palette's colours, so it previews correctly whichever palette is in force.
  const accents = radios().map(r => r.querySelector<HTMLElement>('.palette-preview')!.style.getPropertyValue('--pv-accent'))
  expect(accents).toEqual(['#546292', '#5b5bd6', '#3d6670'])
  expect(radios()[0].querySelector('.palette-preview')!.getAttribute('aria-hidden')).toBe('true')
  await act(async () => radios()[2].click())
  expect(onChange).toHaveBeenCalledExactlyOnceWith('warm')
  // The palette in force does not call again.
  await act(async () => radios()[0].click())
  expect(onChange).toHaveBeenCalledOnce()
  await render('classic', onChange)
  expect(radios().map(r => r.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false'])
  expect(radios()[1].querySelector('.icon')).not.toBeNull()
})
