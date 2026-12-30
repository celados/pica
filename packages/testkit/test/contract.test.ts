import type { ProviderRequest } from '@celados/pica-core/provider'

import type { Stage, StageHooks } from '../src/contract.ts'
import type { Troubles } from '../src/vendor.ts'

import { providerContract } from '../src/contract.ts'
import { FakeVendor } from '../src/vendor.ts'

/** The made-up vendor keeps the contract too, or what it proves is worth nothing. */
function stage(recovery: 'lookup' | 'resubmit' | 'none', hooks: StageHooks) {
	const troubles: Partial<Troubles> = {}
	const vendor = new FakeVendor({
		prefix: 'fake',
		recovery,
		models: {
			draw: {
				fileNanoUsd: 1_000_000,
				files: 2,
				quote: 'ceiling',
				bill: 'measured',
				answers: 'later',
			},
		},
		now: () => 0,
		fate: () => ({ fails: false, readyAt: 0, listedAt: 0 }),
	})
	const provider = vendor.provider('main', {
		wait: async (at) => {
			if (at === 'answer') hooks.onPaid()
		},
		trouble: (at) => troubles[at] ?? null,
	})
	const request = (prompt: string): ProviderRequest => ({
		model: 'draw',
		take: 0,
		input: { prompt, image: { $file: hooks.sha256 } },
		files: {},
	})
	return {
		provider: {
			...provider,
			submit: async (prepared, turn) => {
				const before = vendor.uploads
				try {
					return await provider.submit(prepared, turn)
				} finally {
					for (let at = before; at < vendor.uploads; at++) hooks.onUpload()
				}
			},
		},
		request: request('a cat'),
		other: request('a dog'),
		answer(next) {
			delete troubles.send
			delete troubles.answer
			if (next === 'rejects') troubles.send = 'rejected'
			else if (next === 'is busy') troubles.send = 'busy'
			else if (next === 'refuses the account') troubles.send = 'account'
			else if (next !== 'accepts') troubles.answer = 'lost'
		},
		read(state) {
			delete troubles.poll
			delete troubles.lookup
			for (const { fate } of vendor.received) {
				fate.readyAt = state === 'waiting' ? 1 : 0
				fate.fails = state === 'failed'
			}
			if (state === 'broken' || state === 'unreadable') {
				troubles.poll = 'fails'
				troubles.lookup = 'fails'
			}
		},
		account(state) {
			delete troubles.balance
			if (state !== 'fine')
				troubles.balance = state === 'refused' ? 'account' : 'fails'
		},
	} satisfies Stage
}

for (const recovery of ['lookup', 'resubmit', 'none'] as const)
	providerContract(`fake, ${recovery}`, (hooks) => stage(recovery, hooks))
