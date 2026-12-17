/** Only normalize Git's Windows line endings; other changes must run their assertions. */
export function fixtureCheckSource(seed: Readonly<Record<string,string>>, expected: Readonly<Record<string,string>>) {
  const checks=Object.entries(expected).map(([name,text])=>'if(full || normalize(fs.readFileSync('+JSON.stringify(name)+
    ',"utf8"))!==normalize(seed['+JSON.stringify(name)+'])) { '+text+' }')
  return [
    'const fs=require("node:fs"), {deepStrictEqual:eq}=require("node:assert/strict")',
    'const normalize=text=>text.replace(/\\r\\n/g,"\\n")',
    'const full=process.argv.includes("--full"), seed='+JSON.stringify(seed),...checks
  ].join('\n')
}
