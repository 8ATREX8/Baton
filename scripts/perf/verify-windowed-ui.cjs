// node scripts/perf/verify-windowed-ui.cjs [checkout containing the product to measure]
const fs = require('node:fs')
const path = require('node:path')

async function runWindow(dir) {
  const { app, BrowserWindow } = require('electron')
  app.setPath('userData', path.join(dir, 'profile'))
  await app.whenReady()
  const win = new BrowserWindow({width:1000, height:720, show:false, webPreferences:{backgroundThrottling:false}})
  await win.loadFile(path.join(dir, 'index.html'))
  const report = await win.webContents.executeJavaScript('window.probe()')
  console.log(JSON.stringify({...report, electron: process.versions.electron}))
  app.quit()
}

function runNode() {
  const {spawnSync} = require('node:child_process')
  const source = path.resolve(process.argv[2] || '.')
  const scratch = fs.mkdtempDisposableSync(path.join(require('node:os').tmpdir(), 'baton-viewport-'))
  try {
    require('esbuild').buildSync({ stdin:{contents:fs.readFileSync(path.join(__dirname,'viewport-fixture.jsx'),'utf8'), resolveDir:source,loader:'jsx'},
      outfile:path.join(scratch.path,'probe.js'), jsx:'automatic', bundle:true, minify:true,
      define:{'process.env.NODE_ENV':'"production"'} })
    fs.writeFileSync(path.join(scratch.path,'index.html'),'<!doctype html><meta charset=utf-8><link rel=stylesheet href=probe.css><div id=root></div><script src=probe.js></script>')
    const child = spawnSync(require('electron'), [__filename, scratch.path], {stdio:'inherit',windowsHide:true, timeout:60000})
    if (child.error) throw child.error
    if (child.status !== 0) throw new Error('Electron viewport check failed: ' + child.status)
  } finally { scratch.remove() }
}

if (process.versions.electron) runWindow(process.argv[2]).catch(error => { console.error(error); require('electron').app.exit(1) })
else runNode()
