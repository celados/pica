import { plugin } from 'bun'

import { mutation } from './mutation.ts'
await plugin(mutation)
