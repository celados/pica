import { withHarness } from '@celados/harness'
import { defineConfig } from 'vite-plus'

// Lint, format and staged checks: `harness @skill` explains the presets.
export default defineConfig(withHarness({}))
