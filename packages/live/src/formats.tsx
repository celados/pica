import { IconChevronDown } from '@celados/glaze/icons'
import { Menu, MenuTrigger, MenuItem, MenuContent } from '@celados/glaze/menu'
import { button } from '@celados/glaze/stylex/button'
import { For } from 'solid-js'

import type { Output } from './protocol.ts'

import { filename, size } from './asset.tsx'
import { file, t } from './words.ts'

export function Formats(props: { files: Output[] }) {
	return (
		<Menu>
			<MenuTrigger {...button({ size: 'compact', variant: 'secondary' })}>
				{t('下载格式', 'Download as')}
				<IconChevronDown size={14} aria-hidden="true" />
			</MenuTrigger>
			<MenuContent aria-label={t('下载格式', 'Download as')}>
				<For each={props.files} keyed={(m) => m.hash}>
					{(m) => (
						<MenuItem
							label={size(m())}
							value={m().hash}
							onSelect={() => {
								const a = document.createElement('a')
								a.href = file(m().hash)
								a.download = filename(m(), m().pointer)
								a.click()
							}}
						/>
					)}
				</For>
			</MenuContent>
		</Menu>
	)
}
