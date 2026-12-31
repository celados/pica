/** What the sample's results would come from: one statement per group. */
export const script = `const wind = await file('./海风.wav')

// 山海之间
const hills = await all(
  [
    '松青的群山，日出时薄雾刚散。',
    '赭红色的山脊，夕阳落在远处的岬角。用三层套色木刻表现退潮后的海湾，近景的礁石用深褐色，远处的山越过浅金色的雾，纸面保留细小的纤维和油墨不均的痕迹，画面上方留白。',
    '灰蓝色的海岸，清晨第一束光越过山口。',
  ].map((prompt) => generate('sample:woodcut', { prompt, seed: 21 })),
)

// 潮汐印记
const seal = await generate('sample:vector', { prompt: '潮汐印记' })

// 听海
const sea = await generate('sample:field-recordings', {
  prompt: '听海',
  reference: wind, // 用实录的风声定下节奏
})

// 远岫
const film = await generate('sample:motion', {
  prompt: '远岫',
  source: hills[2].image,
})

// 陶器习作
const pots = []
for (const seed of [17, 83]) {
  pots.push(
    await generate('sample:stoneware', {
      prompt: '以远山的轮廓为釉色，做一只收口的陶瓶。',
      source: seal.image,
      seed,
      texture: true,
    }),
  )
}

// 海岸手记
const notes = await generate('sample:manuscript', { source: sea.songs[1].audio })

// 分段
const lines = await generate('sample:transcript', { prompt: '分段' })

// 原始模型
const mesh = await generate('sample:mesh', { prompt: '原始模型' })

// 无法读取
const broken = await generate('sample:study', { prompt: '无法读取' })

// 图与文字
const draft = await all([
  generate('sample:draft', { prompt: '图与文字' }),
  generate('sample:draft', { prompt: '图与文字', output: 'text' }),
])

// 附件与版本
const studio = await generate('sample:studio', {
  prompt: '把潮退后的山色画在陶瓶上，釉面保留细小的砂点。',
})

// 训练文件
const weights = await generate('sample:weights', { prompt: '训练文件' })
`
