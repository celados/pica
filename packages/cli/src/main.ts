#!/usr/bin/env bun

import app from './index.ts'
import { argvOf } from './repl/program.ts'

process.exit(await app.run(argvOf(process.argv.slice(2))))
