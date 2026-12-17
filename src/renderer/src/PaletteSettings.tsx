import { useLocale } from './LocaleProvider'
import { msg } from '../../shared/locale'
import type { CSSProperties } from 'react'
import { PALETTE_LABEL, PALETTES, type Palette } from './hooks/useNavigation'
import { Icon } from './icons'

/**
 * Each palette's own light colours, so every card previews its palette while another one is in force. They mirror
 * styles.css (the base :root block for "aion", the [data-palette] rules for the others); a test keeps them in step.
 */
export const PALETTE_PREVIEW: Record<Palette, { bg: string; side: string; surface2: string; accent: string; accentSoft: string; bubble: string; hint: string }> = {
  aion: { bg: '#ffffff', side: '#f8f8f9', surface2: '#f4f4f5', accent: '#546292', accentSoft: '#eef1fa', bubble: '#f2f2f3',
    get hint() { return msg('安静的灰蓝主色，层次清淡，长时间阅读不刺眼。默认配色。') } },
  classic: { bg: '#ffffff', side: '#f6f6f8', surface2: '#f3f3f6', accent: '#5b5bd6', accentSoft: '#ededfc', bubble: '#ededfc',
    get hint() { return msg('Baton 原来的靛紫主色。') } },
  warm: { bg: '#fcfbf8', side: '#f5f3ee', surface2: '#f3f0ea', accent: '#3d6670', accentSoft: '#e8f0f1', bubble: '#ece6da',
    get hint() { return msg('暖纸色背景配深青灰主色，柔和偏暖。') } }
}

/** The 外观 page of Settings: pick a palette from three preview cards. The choice applies at once. */
export default function PaletteSettings({ value, onChange }: { value: Palette; onChange: (palette: Palette) => void }) {
  const { locale, select } = useLocale()
  return <>
    <section className="settings-card locale-settings">
      <h3 id="locale-heading">{msg('界面语言')}{locale === 'zh-CN' && ' / Language'}</h3>
      <div role="group" aria-labelledby="locale-heading">
        {(['zh-CN', 'en'] as const).map(code =>
          <button key={code} type="button" lang={code} aria-pressed={locale === code}
            onClick={() => select(code)}>
            {code === 'en' ? 'English' : '简体中文'}
            {locale === code && <Icon name="check" size={14}/>}
          </button>)}
      </div>
    </section>
    <section className="settings-card palette-settings">
      <h3><Icon name="sparkles"/>{msg("配色风格")}</h3>
      <p className="muted small-text">{msg("只改变颜色，不影响浅色、深色。每种配色在深色模式下都有对应的深色版本。")}</p>
      <div className="palette-options" role="radiogroup" aria-label={msg("配色风格")}>
        {PALETTES.map(p => {
          const c = PALETTE_PREVIEW[p], on = value === p
          const vars = { '--pv-bg': c.bg, '--pv-side': c.side, '--pv-surface2': c.surface2, '--pv-accent': c.accent,
            '--pv-accent-soft': c.accentSoft, '--pv-bubble': c.bubble } as CSSProperties
          return <button key={p} type="button" role="radio" aria-checked={on} className={'palette-option' + (on ? ' on' : '')}
            onClick={() => { if (!on) onChange(p) }}>
            <span className="palette-preview" style={vars} aria-hidden="true">
              <span className="pv-side"><i/><i/><i/></span>
              <span className="pv-main">
                <span className="pv-bubble"/>
                <span className="pv-line"/><span className="pv-line short"/>
                <span className="pv-button"/>
              </span>
            </span>
            <span className="palette-name">{PALETTE_LABEL[p]}{on && <Icon name="check" size={14}/>}</span>
            <span className="palette-hint">{c.hint}</span>
          </button>
        })}
      </div>
    </section>
  </>
}
