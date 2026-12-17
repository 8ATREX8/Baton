// Bundled against the chosen checkout by verify-windowed-ui.cjs. All records are synthetic.
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import ConversationList from './src/renderer/src/ConversationList'
import { LogBox, LogView } from './src/renderer/src/views'
import './src/renderer/src/styles.css'
import './src/renderer/src/conversation.css'
import './src/renderer/src/conversation-turn.css'

const count = 10000
const events = Array.from({ length: count }, (_, i) => ({ taskId: 'sample', ts: i, sequence: i,
  event: i === 1 ? {kind:'tool_result', detail:'内容\n'.repeat(40)}
    : {kind:'text', text:'event-' + i + (i % 19 === 0 ? '\n换行'.repeat(4) : '')} }))
const history = Array.from({length: 1000}, (_, i) => [{id: 'job-' + i, title: 'chat-' + i,
  prompt: 'question-' + i, status: 'answered', repoPath: 'demo', mode:'manual', subtasks:[], createdAt:i}])
const node = document.getElementById('root')
const root = createRoot(node)
const frame = () => new Promise(r => requestAnimationFrame(r))
async function settle() { for (let i = 0; i < 4; i++) await frame() }
function check(condition, message) { if (!condition) throw new Error(message) }

window.probe = async function () {
  let opened
  const start = performance.now()
  const paint = list => flushSync(() => root.render(<div style={{display:'flex', height:500}}>
    <aside className="history-nav" style={{width:300,flex:'none'}}>
      <ConversationList conversations={history} repo="demo" onOpen={turns => { opened = turns[0].id }} onDeleted={() => {}}/>
    </aside>
    <section className="turn-panel" style={{height:480,width:500,overflow:'auto'}}>
      <LogBox><LogView events={list} running={false}/></LogBox>
    </section>
  </div>))
  paint(events)
  const log = node.querySelector('.log'), historyBox = node.querySelector('.history-nav'), panel = node.querySelector('section')
  log.getBoundingClientRect()
  const initialMs = performance.now() - start
  await settle()
  const mountedRows = () => [...log.querySelectorAll('.ev, .msg')]
  const virtual = !!node.querySelector('.windowed-rows')
  const report = {virtual, sourceEvents:events.length, sourceConversations:history.length,
    initialMs, historyMounted:historyBox.querySelectorAll('.task-item').length, logMounted:mountedRows().length}
  const lastText = 'event-' + (count - 1)
  const tailVisible = () => {
    const tail = mountedRows().at(-1), logBox = log.getBoundingClientRect()
    return tail?.textContent === lastText && tail.getBoundingClientRect().bottom <= logBox.bottom + 1 &&
      tail.getBoundingClientRect().bottom > logBox.top
  }
  check(tailVisible(), 'log must open at its actual final event')
  log.scrollTop = 0
  await settle()
  check(mountedRows()[0]?.textContent.startsWith('event-0'), 'head missing ' + JSON.stringify({top:log.scrollTop, height:log.clientHeight, full:log.scrollHeight, first:mountedRows()[0]?.textContent, last:mountedRows().at(-1)?.textContent}))
  log.querySelector('summary').click()
  await settle()
  const expandedHeight = log.querySelector('details').getBoundingClientRect().height
  check(expandedHeight > 80, 'result did not expand')
  log.scrollTop = log.scrollHeight * 0.55
  await settle()
  const viewport = log.getBoundingClientRect()
  check(mountedRows().some(row => {
    const rect = row.getBoundingClientRect()
    return rect.top < viewport.bottom && rect.bottom > viewport.top
  }), 'no content mounted inside the scroll viewport')
  check(!virtual || !log.querySelector('summary'), 'offscreen result stayed mounted')
  const before = log.scrollTop
  paint([...events, {taskId:'sample',ts:count,sequence:count,event:{kind:'phase',text:'appended tail'}}])
  await settle()
  check(Math.abs(log.scrollTop - before) < 2, 'new output displaced a reader in the middle')
  log.scrollTop = 0
  await settle()
  check(log.querySelector('details')?.open, 'expanded result lost state')
  node.querySelector('.log-box-toggle').click()
  await settle()
  check(log.clientHeight > 10000, 'full-height log still capped')
  panel.scrollTop = panel.scrollHeight
  await settle()
  const last = mountedRows().at(-1), outside = panel.getBoundingClientRect()
  check(last?.textContent === 'appended tail' && last.getBoundingClientRect().bottom > outside.top &&
    last.getBoundingClientRect().top < outside.bottom, 'expanded log did not follow the outer viewport')
  report.expandedMounted = mountedRows().length
  node.querySelector('.log-box-toggle').click()
  await settle()
  check(log.clientHeight <= 340, 'collapse failed')
  historyBox.scrollTop = historyBox.scrollHeight
  await settle()
  const buttons = () => [...historyBox.querySelectorAll('.task-item')]
  check(buttons().at(-1)?.querySelector('.task-title')?.textContent === 'chat-999', 'sidebar tail missing')
  buttons().at(-1).click()
  check(opened === 'job-999', 'wrong conversation opened')
  if (virtual) {
    buttons().at(-1).focus()
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Home',bubbles:true}))
    await settle()
    check(document.activeElement?.dataset.historyIndex === '0', 'Home focus: ' + JSON.stringify({active:document.activeElement?.outerHTML.slice(0,180), first:buttons()[0]?.dataset.historyIndex, last:buttons().at(-1)?.dataset.historyIndex, top:historyBox.scrollTop}))
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'End',bubbles:true}))
    await settle()
    check(document.activeElement?.dataset.historyIndex === '999', 'End did not focus the last conversation')
    check(report.logMounted < 150 && report.expandedMounted < 150 && report.historyMounted < 150, 'mounted rows exceeded budget')
  }
  const input = historyBox.querySelector('input')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'question-472')
  input.dispatchEvent(new Event('input',{bubbles:true}))
  await settle()
  check(buttons().length === 1 && buttons()[0].querySelector('.task-title').textContent === 'chat-472', 'search missed unmounted conversation')
  return report
}
