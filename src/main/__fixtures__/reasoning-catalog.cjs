const { readFileSync } = require('node:fs')
const { createInterface } = require('node:readline')
const [protocol, file] = process.argv.slice(2)
const efforts = JSON.parse(readFileSync(file, 'utf8'))
const reply = value => console.log(JSON.stringify(value))
const tiers = efforts.map(effort => ({modelId:'nova-' + effort, name:'Nova (' + effort + ')'}))

if (protocol === 'antigravity-cli') {
  for (const tier of tiers) console.log(tier.modelId + '\t' + tier.name)
} else if (protocol === 'gemini-cli') {
  reply(tiers)
} else {
  createInterface({input:process.stdin}).on('line', line => {
    const request = JSON.parse(line)
    if (request.method === 'initialize') reply({id:request.id,result:{}})
    else if (request.method === 'model/list') reply({id:request.id,result:{data:[{model:'nova',displayName:'Nova',
      supportedReasoningEfforts:efforts.map(reasoningEffort => ({reasoningEffort}))}]}})
    else if (request.type === 'control_request') reply({type:'control_response',response:{request_id:request.request_id,
      response:{models:[{value:'nova',displayName:'Nova',supportedEffortLevels:efforts}]}}})
    else if (request.type === 'models') reply({type:'models',models:[{id:'nova',label:'Nova',reasoningEfforts:efforts}]})
  })
}
