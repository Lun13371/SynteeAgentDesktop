import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'

const db = new DatabaseSync(':memory:')
const bundle = buildSync({ entryPoints: ['src/main/ipc/contextContinuity.ts'], bundle: true, platform: 'node', write: false,
  external: ['./handle', './chats', './streamingBuffers', '../../core/tokens/usageTracker'] })
const require = createRequire(import.meta.url)
const mod = { exports: {} }
Function('require', 'module', bundle.outputFiles[0].text)(id => {
  if (id === './handle') return { getDB: () => db }
  if (id === './chats' || id === './streamingBuffers') return {}
  if (id.endsWith('/usageTracker')) return { estimateTokens: s => Math.ceil(s.length / 4) }
  return require(id)
}, mod)
const { prepareContinuation, recoveryCostTokens } = mod.exports

test('real SQLite boundary → checked file → cost; hidden, pinned, other chats and later turns excluded', async t => {
  const workdir = mkdtempSync(join(tmpdir(), 'continuity-'))
  t.after(() => { db.close(); rmSync(workdir, { force: true, recursive: true }) })
  db.exec(`CREATE TABLE chats(id TEXT PRIMARY KEY); INSERT INTO chats VALUES ('one');
    CREATE TABLE messages(id TEXT,chat_id TEXT,role TEXT,content TEXT,created_at INTEGER,tool_steps TEXT,todo TEXT,
      hidden_from_context INTEGER DEFAULT 0,is_pinned INTEGER DEFAULT 0,compact_boundary_at INTEGER,compact_summary TEXT,slash_command TEXT);
    INSERT INTO messages(id,chat_id,role,content,created_at) VALUES ('request','one','user','Почини обработку runTurn',1);
    INSERT INTO messages(id,chat_id,role,content,created_at,compact_boundary_at,compact_summary,slash_command)
      VALUES ('divider','one','system','compressed',10,5,'done','{"name":"compact","args":"smart"}');`)
  const insert = db.prepare(`INSERT INTO messages(id,chat_id,role,content,created_at,tool_steps,hidden_from_context,is_pinned)
    VALUES (?,?,'assistant','',?,?,?,?)`)
  function steps(name) {
    const file = join(workdir, `${name}.ts`)
    const code = `export function ${name}() {\n  return 4\n}`
    writeFileSync(file, code)
    return [
      { type:'tool_call', callId:name, toolName:'read_file', toolArgs:{path:`${name}.ts`}, timestamp: 500 },
      { type:'tool_result', callId:name, toolName:'read_file', success:true, timestamp: 600,
        content:`[File: ${file} | Lines 1-3 of 3]\n1|export function ${name}() {\n2|  return 4\n3|}` },
    ]
  }
  const read = steps('runTurn')
  insert.run('a','one',2,JSON.stringify(read),0,0)
  insert.run('b','one',3,JSON.stringify(steps('hiddenThing')),1,0)
  insert.run('c','one',4,JSON.stringify(steps('pinnedThing')),0,1)
  insert.run('d','one',8,JSON.stringify(steps('liveThing')),0,0)
  insert.run('e','two',5,JSON.stringify(steps('unrelatedThing')),0,0)
  const opts = {chatId:'one', query:'Продолжай', workdir, live:[], lastAnswerAt:8, budget:2000,
    storeData:{}, settings:{approvalMode:'auto'}, mask:s=>s}
  const continuation = await prepareContinuation(opts)
  assert.match(continuation.prefix, /export function runTurn/)
  assert.doesNotMatch(continuation.prefix, /Thing/)
  assert.equal(continuation.stats.files,1)
  assert.equal(await prepareContinuation({...opts,lastAnswerAt:11,budget:() => assert.fail('unnecessary recount')}),undefined)
  assert.equal((await prepareContinuation({...opts,settings:{approvalMode:'ask'}})).prefix,'')
  assert.equal((await prepareContinuation({...opts,storeData:{agentPermissions:{forbiddenPaths:[workdir]}}})).prefix,'')
  assert.equal(recoveryCostTokens('one'),2000)
  const stats = continuation.finish({role:'assistant',toolSteps:read,content:'done',createdAt:1000,durationMs:500})
  assert.equal(stats.rereadCount,1)
  assert.equal(stats.timeToProgressMs,500)
  assert.equal(recoveryCostTokens('one'),stats.tokens+stats.rereadTokens)
  assert.equal(recoveryCostTokens('two'),2000)
  writeFileSync(join(workdir,'runTurn.ts'),'export function replacement() {}')
  const stale = await prepareContinuation(opts)
  assert.doesNotMatch(stale.prefix,/export function/)
  assert.equal(stale.stats.files,0)
  db.exec(`INSERT INTO chat_context_preferences VALUES('one','{"sources":{"tools":false}}')`)
  assert.equal(await prepareContinuation(opts),undefined)
})
