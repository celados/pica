import { defineBase, domainError } from '@celados/argc'
import { CATALOG, findModel, specOf } from '@celados/pica-core/catalog'
import { renderSpec } from '@celados/pica-core/spec'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

const base = defineBase({ jsonSchema: toStandardJsonSchema })

export default base.command(
	{
		description:
			"A curated model's input and output as TypeScript, with its description.",
		examples: ['pica peek pica/bytedance/seedream-5.5'],
		input: v.object({
			model: v.pipe(v.string(), v.description('A model id, `pica/…`.')),
		}),
		positional: ['model'],
	},
	({ input }) => {
		const entry = findModel(input.model)
		if (!entry)
			throw domainError('MODEL_NOT_FOUND', `No curated model ${input.model}`, {
				hint: `One of: ${CATALOG.map((model) => model.id).join(', ')}`,
			})
		return renderSpec(specOf(entry))
	},
)
