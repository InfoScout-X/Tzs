import { readFileSync } from 'node:fs'

const text = readFileSync('apps/desktop-host/lib/index.js', 'utf8')
console.log('len', text.length)
console.log('hasQueryToken', text.includes("searchParams.get('token')"))
const at = text.indexOf('attachRemoteStreams')
console.log('idx', at)
console.log(text.slice(at, at + 1500))
