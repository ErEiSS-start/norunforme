#!/usr/bin/env node
import { grabAll } from './grab.mjs'
import { rememberFingerprint } from './lib/auth.mjs'

const argv = process.argv.slice(2)
const opt = (n, d = '') => {
  const i = argv.indexOf('--' + n)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d
}

const r = await grabAll({
  dry: argv.includes('--dry'),
  serial: opt('serial', ''),
  host: opt('host', ''),
})
if (r.ok) rememberFingerprint(r.session)
else process.exitCode = 1