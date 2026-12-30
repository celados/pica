// Sends what the built CLI says to fal to the fake one of the test instead.
const fake = process.env.PICA_TEST_FAL!
const real = globalThis.fetch

const toFake = (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : input)
	if (url.hostname === '127.0.0.1' && url.pathname.startsWith('/ping/'))
		return real(input, init)
	if (url.protocol !== 'https:') throw new Error(`Unexpected request: ${url}`)
	return real(`${fake}/${url.host}${url.pathname}${url.search}`, init)
}

globalThis.fetch = Object.assign(toFake, real)
