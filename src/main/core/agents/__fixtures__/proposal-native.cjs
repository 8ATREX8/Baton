// Opt-in native probe. Start with an allowlist, never inherited CLI login or proxy settings.
const {spawnSync} = require('node:child_process')
const [exe, home, backup, ...args] = process.argv.slice(2)
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(path|systemroot|comspec|windir|pathext)$/i.test(name)))
Object.assign(env,{
  CODEX_HOME:home,CLAUDE_CONFIG_DIR:home,HOME:home,USERPROFILE:home,LOCALAPPDATA:home,APPDATA:home,
  TEMP:home,TMP:home,HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1',
  ANTHROPIC_API_KEY:'backup',ANTHROPIC_BASE_URL:backup,OPENAI_BASE_URL:backup,OPENAI_API_KEY:'backup',PROBE_KEY:'configured'
})
const run = spawnSync(exe,args,{env,stdio:'inherit',windowsHide:true,timeout:15000})
process.exitCode = run.status ?? 1
