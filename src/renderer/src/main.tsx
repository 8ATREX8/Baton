import { LocaleProvider, restoreLocale } from './LocaleProvider'
import { msg } from '../../shared/locale'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'

restoreLocale()
const status = document.querySelector('.startup-status')
if (status) status.textContent = msg('正在恢复聊天记录…')
const root = createRoot(document.getElementById('root')!)
async function start() {
  try {
    await window.baton.whenReady?.()
    root.render(<LocaleProvider><App /></LocaleProvider>)
  } catch (error) {
    root.render(<div className="startup-status" role="alert">{msg("无法恢复聊天记录。")}{String(error)}</div>)
  }
}
void start()
