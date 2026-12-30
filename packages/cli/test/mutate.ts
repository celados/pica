// Loads one source file with one piece of it broken, for `mutants.ts`. The file
// itself is never touched.
import { plugin } from 'bun'

const { file, find, put } = JSON.parse(process.env.PICA_MUTANT!) as {
	file: string
	find: string
	put: string
}

plugin({
	name: 'mutant',
	setup(build) {
		build.onLoad({ filter: /\/packages\/\w+\/src\/.*\.ts$/u }, async (args) => {
			const source = await Bun.file(args.path).text()
			return {
				loader: 'ts',
				contents: args.path.endsWith(`/packages/${file}`)
					? source.replace(find, () => put)
					: source,
			}
		})
	},
})
