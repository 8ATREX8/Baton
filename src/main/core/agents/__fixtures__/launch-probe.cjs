// Local stand-in for the five command-line protocols. Capture only synthetic fixture variables.
const fs = require('node:fs')
const path = require('node:path')
const [protocol, ...argv] = process.argv.slice(2)
if (argv.includes('--help')) {
  console.log('--permission-mode <mode> "manual" --input-format stream-json --permission-prompts --permission-prompt-tool --safe-mode --setting-sources --strict-mcp-config')
  process.exit(0)
}

const replies = {
  'claude-cli': [{ type:'result', subtype:'success', result:'done', structured_output:{ok:true} }],
  'codex-cli': [{ type:'item.completed', item:{type:'agent_message', text:'{"ok":true}'} }, {type:'turn.completed'}],
  'gemini-cli': [{ type:'message', role:'assistant', content:'{"ok":true}' }, {type:'result', status:'success'}],
  'antigravity-cli': [{ event:'result', result:{status:'SUCCESS', response:'done', structured_output:{ok:true}} }],
  'jsonl-cli': [{ type:'result', value:{ok:true} }]
}
function record(bytes) {
  const include = argv.findIndex(arg => arg === '--add-dir' || arg === '--include-directories')
  const folder = include < 0 ? fs.readdirSync('.').find(name => name.startsWith('.baton-attachments-')) : argv[include + 1]
  const files = {}
  for (const flag of ['--settings','--json-schema','--output-schema','--admin-policy']) {
    const i = argv.indexOf(flag)
    if (i >= 0 && path.isAbsolute(argv[i + 1])) files[flag] = fs.readFileSync(argv[i + 1], 'utf8')
  }
  const env = {}
  for (const key of ['CODEX_WINDOWS_REGISTERED_CORE','CODEX_PERMISSION_PROFILE','GOOGLE_GENAI_USE_GCA',
    'GEMINI_API_KEY','GOOGLE_API_KEY','GOOGLE_GENAI_USE_VERTEXAI','GOOGLE_CLOUD_ACCESS_TOKEN',
    'GOOGLE_APPLICATION_CREDENTIALS','GEMINI_CLI_AUTH_OVERRIDE','GOOGLE_GEMINI_BASE_URL','GEMINI_CLI_USE_COMPUTE_ADC','AGY_ADC_AUTH'])
    if (process.env[key] !== undefined) env[key] = process.env[key]
  fs.writeFileSync('wire.json', JSON.stringify({ argv, env, stdin:bytes.toString('base64'), folder, files,
    image:fs.readFileSync(path.join(folder, '1.png')).toString('base64') }))
  for (const reply of replies[protocol]) console.log(JSON.stringify(reply))
}
const chunks = []
process.stdin.on('data', chunk => {
  chunks.push(chunk)
  if (argv.includes('--permission-prompt-tool') && chunk.includes(10)) record(Buffer.concat(chunks))
})
process.stdin.on('end', () => { if (!argv.includes('--permission-prompt-tool')) record(Buffer.concat(chunks)) })
