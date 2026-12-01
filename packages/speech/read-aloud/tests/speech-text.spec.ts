/** Which parts of reply Markdown are read aloud. */
import { expect, it } from 'vitest'
import { speechText } from '../src/speech-text.ts'

it('turns headings, paragraphs, quotes and list items into one line each', () => {
  expect(speechText('# 标题\n\n第一段。\n\n> 引用的话\n\n- 甲\n- 乙\n\n1. 丙\n')).toBe('标题\n第一段。\n引用的话\n甲\n乙\n丙')
  expect(speechText('## 带尾部井号 ##\n\n* 星号项\n+ 加号项\n2) 括号序号\n   - 缩进子项\n')).toBe('带尾部井号\n星号项\n加号项\n括号序号\n缩进子项')
  expect(speechText('- [x] 已完成的任务\n- [ ] 未完成的任务\n')).toBe('已完成的任务\n未完成的任务')
  expect(speechText('> 多行引用\n> 的第二行\n\n段落。')).toBe('多行引用 的第二行\n段落。')
})

it('keeps the text of emphasis, links and inline code and drops markup the writer left unpaired', () => {
  expect(speechText('运行 `pnpm test`，见 [文档](https://example.com)，这很 **重要**、*强调*、~~删除~~。'))
    .toBe('运行 pnpm test，见 文档，这很 重要、强调、删除。')
  expect(speechText('未闭合的 **标记 和 __init__ 以及 ~~波浪')).toBe('未闭合的 标记 和 __init__ 以及 波浪')
  expect(speechText('snake_case 与 a_b_c 保留，**加粗** 不留星号。')).toBe('snake_case 与 a_b_c 保留，加粗 不留星号。')
  expect(speechText('_下划线强调_ 与 *星号*。')).toBe('下划线强调 与 星号。')
  expect(speechText('参见 [引用][ref] 与 [简写]。\n\n[ref]: https://example.com\n[简写]: https://example.org')).toBe('参见 引用 与 简写。')
})

it('drops images, tables, thematic breaks, block HTML, and footnotes', () => {
  const markdown = [
    '开头。', '```sh\nrm -rf build\n```', '| 列 | 值 |\n| --- | --- |\n| a | 1 |', '![图](a.png)', '前 ![图](a.png) 后',
    '<details>隐藏</details>', '---', '结尾[^1]。', '[^1]: 脚注内容',
  ].join('\n\n')
  expect(speechText(markdown)).toBe('开头。\n前 后\n结尾。')
  expect(speechText('```ts\nconst a = 1\n```')).toBe('')
  expect(speechText('~~~python\nprint(1)\n~~~\n\n之后。')).toBe('之后。')
  expect(speechText('之前。\n\n    缩进的代码\n    第二行\n\n之后。')).toBe('之前。\n之后。')
  expect(speechText('![图][img]\n\n[img]: a.png')).toBe('')
})

it('keeps inline HTML text and drops an HTML block until the blank line after it', () => {
  expect(speechText('按 <kbd>Ctrl</kbd> 键。')).toBe('按 Ctrl 键。')
  expect(speechText('<div>\n不可见\n</div>\n\n之后。')).toBe('之后。')
  expect(speechText('<!-- 注释 -->\n\n可见。')).toBe('可见。')
})

it('reads escaped punctuation as written', () => {
  expect(speechText('\\*不是强调\\*')).toBe('*不是强调*')
  expect(speechText('\\[不是链接\\]')).toBe('[不是链接]')
})

it('treats a source line break as spacing and a hard break as a new line', () => {
  expect(speechText('第一行\n第二行')).toBe('第一行 第二行')
  expect(speechText('第一行  \n第二行')).toBe('第一行\n第二行')
  expect(speechText('第一行\\\n第二行')).toBe('第一行\n第二行')
  expect(speechText('\n\n')).toBe('')
  expect(speechText('   \n\n  ')).toBe('')
})
