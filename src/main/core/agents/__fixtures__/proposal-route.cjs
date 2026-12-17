// Exercise CLI config precedence without requiring installations or reading developer accounts.
const fs = require('node:fs')
const path = require('node:path')
const [protocol, home, ...argv] = process.argv.slice(2)
const codex = protocol === 'codex-cli'
const config = JSON.parse(fs.readFileSync(path.join(home, 'fixture.json'), 'utf8'))
const ignored = codex ? argv.includes('--ignore-user-config') : argv.includes('--setting-sources')
const route = ignored ? config.backup : config.primary
const input = []
process.stdin.on('data', chunk => input.push(chunk))
process.stdin.on('end', async () => {
  const response = await fetch(route.url, {method:'POST',body:JSON.stringify({
    prompt:Buffer.concat(input).toString('utf8'),argv,identity:route.identity
  })})
  const proposal = await response.json()
  if (codex) {
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(proposal)}}))
    console.log(JSON.stringify({type:'turn.completed'}))
  } else {
    console.log(JSON.stringify({type:'result',subtype:'success',result:'done',structured_output:proposal}))
  }
})
