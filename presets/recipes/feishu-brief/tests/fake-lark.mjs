import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const arg = flag => args[args.indexOf(flag) + 1]
const input = JSON.parse(readFileSync('fake-state.json', 'utf8'))
appendFileSync('fake-calls.jsonl', JSON.stringify(args) + '\n')
const send = data => console.log(JSON.stringify({ ok: true, identity: arg('--as'), data }))

if (args[0] === 'event') {
  if (input.callback) console.log(JSON.stringify(input.callback))
  process.stdin.resume()
} else if (args[0] === 'im') {
  if (input.mode === 'card-auth') {
    console.error(JSON.stringify({ error: { type: 'authentication' } }))
    process.exitCode = 1
  } else if (args[1] === '+messages-send') {
    send({ message_id: 'om_' + arg('--idempotency-key') })
  } else if (input.mode === 'patch-failure') {
    send({ error: true })
    process.exitCode = 1
  } else if (input.mode === 'patch-stdin') {
    if (arg('--data') !== '-') throw new Error('Expected the patch body on stdin')
    const body = JSON.parse(readFileSync(0, 'utf8'))
    writeFileSync('fake-patch.json', JSON.stringify(body))
    send({})
  } else {
    send({})
  }
} else if (arg('--as') !== 'user') {
  process.exitCode = 2
} else if (input.mode === 'read-auth') {
  console.log(JSON.stringify({ ok: false, error: { type: 'authorization' } }))
} else if (args[0] === 'api') {
  const payload = JSON.parse(arg('--data'))
  const first = payload.page_token === ''
  send({
    items: [{
      from_user_id: 'ou_colleague', rule_name: '周报',
      commit_time: payload.commit_end_time - 200, form_contents: [first ? 'one' : 'two'],
    }],
    has_more: first,
    ...(first ? { page_token: 'next' } : {}),
  })
} else if (args[0] === 'base') {
  const file = arg('--output')
  const first = arg('--offset') === '0'
  writeFileSync(file, JSON.stringify({ id: first ? 'record-a' : 'record-b' }) + '\n')
  writeFileSync(file.replace(/\.ndjson$/u, '.manifest.json'), JSON.stringify({
    ...(input.mode === 'missing-rev' ? {} : { rev: !first && input.mode === 'changed-rev' ? 'rev-2' : 'rev-1' }),
    has_more: first,
    ...(first ? { next_offset: 1 } : {}),
  }))
  send({})
} else {
  process.exitCode = 3
}
