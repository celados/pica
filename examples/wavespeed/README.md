---
type: Guide
title: WaveSpeedAI as a project-local Pica extension
description: Discover async text-to-image and text-to-video models from WaveSpeedAI without a central publisher.
---

# WaveSpeedAI

Copy [wavespeed.ts](wavespeed.ts) next to your `pica.config.ts` and add the account to your providers.

```ts
import { definePica } from '@celados/pica/config'

import { wavespeed } from './wavespeed.ts'

export default definePica({
	providers: [wavespeed({ apiKey: 'env:WAVESPEED_API_KEY' })],
})
```

Pica supplies the imports. Run `pica config.check "{ offline: true }"` to check the sample responses without a key or network. With the key set, discover models and inspect a request.

```sh
pica query --sql "SELECT id, spec(id) FROM models WHERE provider='wavespeed' LIMIT 3"
```

The adapter reads the [model list](https://wavespeed.ai/docs/list-models) with your account. It selects text-to-image and text-to-video models that accept a string prompt on the documented POST path. Use [asynchronous tasks with URL outputs](https://wavespeed.ai/docs/rest-api). Local file inputs, synchronous responses and base64 outputs are outside this example. A lost submit response requires manual reconciliation.

The catalog lists base prices. `pica plan` asks the [pricing API](https://wavespeed.ai/docs/pricing-api) for an estimate with your account and input. Submission recalculates the price. Only `pica run` submits a paid generation. This example is tested against local fixtures.

## Sharing a snapshot

Run `pica catalog.export --provider wavespeed --out models.json` with the
collector above. Review the contents and redistribution rights before hosting
it. A team member can use the same adapter with a local copy.

```ts
import { defineProvider } from '@celados/pica/extension'

import { waveSpeedSite } from './wavespeed.ts'

export const wavespeed = defineProvider({
	...waveSpeedSite,
	catalog: { file: import.meta.dir + '/models.json' },
})
```

Live quotes and generation still use the member's own account.
