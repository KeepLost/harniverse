// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type {
  ConversationSnapshot, SessionId, SessionListState, WorkspaceListState,
} from '@deepseek-ai/dsh-client-runtime/client'
import { PendingWait } from '@deepseek-ai/dsh-client-runtime/client'
import type { RpcReceipt } from '@deepseek-ai/dsh-api-remotes/client'
import { RpcId } from '@deepseek-ai/dsh-client-connection/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import { PendingQuestion, type QuestionComposerProps } from '../src/client/contract/slots.ts'
import { QuestionComposer, parseRecommendedLabel } from '../src/client/QuestionComposer.tsx'
import { en, zh } from '../src/client/locales.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'

afterEach(cleanup)

const SID = 's1' as SessionId

/** Seat stub over a dictionary pair mirroring the real lookup chain: package dictionary, then common vocabulary, then the key. */
const seatOver = (dict: Record<string, string>, common: Record<string, string>): QuestionComposerProps['t'] =>
  (key => dict[key] ?? common[key] ?? key)

/** Framework standard-kit stubs: the composer consumes only the locale seat;
 *  the composed props type mandates delivery of the rest (framework hooks are
 *  plain stubs per the client testing discipline). */
const kit = {
  session: undefined,
  sessionId: SID,
  useSession: (() => { throw new Error('unused') }) as unknown as SnapshotSelectorHook<ConversationSnapshot>,
  useSessions: (() => { throw new Error('unused') }) as unknown as SnapshotSelectorHook<SessionListState>,
  useWorkspaces: (() => { throw new Error('unused') }) as unknown as SnapshotSelectorHook<WorkspaceListState>,
  useContextMenu: () => ({ getTriggerProps: () => ({}) }),
  useProjection: (() => undefined) as never,
  useInput: (() => { throw new Error('unused') }) as never,
  inputActions: { setDraft: () => { throw new Error('unused') }, submit: () => { throw new Error('unused') } } as never,
  // The seat's key domain is question ∪ common.
  t: seatOver(zh, commonZh),
}

const QUESTIONS = [
  {
    id: 'profile', header: '偏好', question: '选择候选人类型',
    detail: '按当前空缺岗位的优先级选择。',
    options: [
      { label: '工程落地型 (Recommended)', description: '优先工程交付。' },
      { label: '研究潜力型', description: '优先研究能力。' },
    ],
  },
  {
    id: 'detail', question: '补充你的要求',
  },
  {
    id: 'signals', question: '选择重要信号（可多选）', multiSelect: true,
    options: [{ label: '系统设计' }, { label: '代码质量' }, { label: '产品判断' }],
  },
]

/** Carrier fixture: a real PendingWait over a scripted respond carrier. */
function wait(rpcId = 'question-1', respond = vi.fn(() => Promise.resolve<RpcReceipt>({ accepted: true }))) {
  const carrier = new PendingWait(
    'question', RpcId(rpcId), SID, { questions: QUESTIONS }, respond)
  return { carrier, respond }
}

/** The client-response envelope respond must have received for an answer batch. */
function answeredEnvelope(rpcId: string, answers: object[]) {
  return {
    type: 'client-response', rpcId: RpcId(rpcId),
    result: { ok: true, value: { sessionId: SID, answer: { answers } } },
  }
}

describe('QuestionComposer', () => {
  it('collects single, custom, and multi-select answers before one batch submit', () => {
    const { carrier, respond } = wait()
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    expect(screen.getByText('偏好')).toBeTruthy()
    expect(screen.getByText('1 / 3')).toBeTruthy()
    expect(screen.getByText('推荐')).toBeTruthy()
    expect(screen.getByText('工程落地型')).toBeTruthy()
    const detail = screen.getByText('按当前空缺岗位的优先级选择。')
    const scrollRegion = detail.closest('[data-question-scroll]')
    expect(scrollRegion).toBeTruthy()
    expect(scrollRegion?.contains(screen.getByRole('radio', { name: /工程落地型/ }))).toBe(true)
    expect(scrollRegion?.contains(screen.getByText('下一题').closest('button'))).toBe(false)
    fireEvent.keyDown(screen.getByRole('radio', { name: /工程落地型/ }), { key: 'Enter' })
    expect(respond).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('radio', { name: /工程落地型/ }))

    expect(screen.getByText('2 / 3')).toBeTruthy()
    // detail is per-question: the second question carries none.
    expect(screen.queryByText('按当前空缺岗位的优先级选择。')).toBeNull()
    expect(screen.queryByRole('button', { name: '填写答案' })).toBeNull()
    const custom = screen.getByPlaceholderText('输入你的答案')
    fireEvent.change(custom, { target: { value: '要能独立排查线上问题' } })
    fireEvent.keyDown(custom, { key: 'Enter' })

    expect(screen.getByText('3 / 3')).toBeTruthy()
    // The model's question text renders verbatim — no marker filtering.
    expect(screen.getByText('选择重要信号（可多选）')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: '系统设计' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '系统设计' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '系统设计' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '代码质量' }))
    const multiCustom = screen.getByPlaceholderText('输入你的答案')
    fireEvent.change(multiCustom, { target: { value: '沟通能力' } })
    fireEvent.click(screen.getByRole('checkbox', { name: '产品判断' }))
    expect(screen.getByRole('checkbox', { name: '系统设计' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('checkbox', { name: '代码质量' }).getAttribute('aria-checked')).toBe('true')
    expect((multiCustom as HTMLInputElement).value).toBe('沟通能力')
    fireEvent.keyDown(multiCustom, { key: 'Enter' })

    // The domain face encoded the whole batch into one carrier envelope.
    expect(respond).toHaveBeenCalledWith(answeredEnvelope('question-1', [
      { id: 'profile', selected: ['工程落地型'] },
      { id: 'detail', selected: [], custom: '要能独立排查线上问题' },
      { id: 'signals', selected: ['系统设计', '代码质量', '产品判断'], custom: '沟通能力' },
    ]))
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '正在提交…' }).disabled).toBe(true)
  })

  it('renders plan detail through the shared assistant Markdown primitive', () => {
    const carrier = new PendingWait(
      'question',
      RpcId('markdown-plan'),
      SID,
      {
        questions: [{
          id: 'plan',
          question: '批准这个计划吗？',
          detail: '# 实施计划\n\n- **先验证**现状\n- 修改 `QuestionComposer`',
          options: [{ label: '批准' }],
        }],
      },
      vi.fn(),
    )
    const view = render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    expect(screen.getByRole('heading', { level: 1, name: '实施计划' })).toBeTruthy()
    expect(view.container.querySelector('strong')?.textContent).toBe('先验证')
    expect(view.container.querySelector('code')?.textContent).toBe('QuestionComposer')
    expect(view.container.querySelectorAll('li')).toHaveLength(2)
  })

  it('skips individual questions without discarding earlier answers', () => {
    const { carrier, respond } = wait()
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    expect((screen.getByText('下一题').closest('button') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('radio', { name: '研究潜力型' }))
    expect(screen.getByText('2 / 3')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '跳过本题' }))
    expect(screen.getByText('3 / 3')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '跳过本题' }))

    expect(respond).toHaveBeenCalledWith(answeredEnvelope('question-1', [
      { id: 'profile', selected: ['研究潜力型'] },
      { id: 'detail', selected: [] },
      { id: 'signals', selected: [] },
    ]))
  })

  it('keeps IME Enter inside the custom input until composition finishes', () => {
    const { carrier, respond } = wait()
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    fireEvent.click(screen.getByRole('radio', { name: '研究潜力型' }))
    const custom = screen.getByPlaceholderText('输入你的答案')
    fireEvent.change(custom, { target: { value: '中文输入' } })

    fireEvent.keyDown(custom, { key: 'Enter', isComposing: true })
    expect(screen.getByText('2 / 3')).toBeTruthy()
    expect(respond).not.toHaveBeenCalled()

    fireEvent.keyDown(custom, { key: 'Enter', keyCode: 229 })
    expect(screen.getByText('2 / 3')).toBeTruthy()
    expect(respond).not.toHaveBeenCalled()

    fireEvent.keyDown(custom, { key: 'Enter' })
    expect(screen.getByText('3 / 3')).toBeTruthy()
  })

  it('shows the inline custom input, reports missing answers, and supports pager navigation', () => {
    const { carrier, respond } = wait()
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    expect(screen.getByPlaceholderText('输入你的答案')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: '工程落地型' }))
    const emptyCustom = screen.getByPlaceholderText('输入你的答案')
    fireEvent.keyDown(emptyCustom, { key: 'Enter', shiftKey: true })
    expect(screen.getByText('2 / 3')).toBeTruthy()
    fireEvent.keyDown(emptyCustom, { key: 'Enter' })
    expect(screen.getByText('请选择一个选项或填写自定义答案。')).toBeTruthy()

    fireEvent.click(screen.getByLabelText('下一题'))
    fireEvent.click(screen.getByRole('checkbox', { name: '产品判断' }))
    fireEvent.click(screen.getByRole('button', { name: '提交' }))
    expect(screen.getByText('请先完成这道问题。')).toBeTruthy()
    expect(screen.getByText('2 / 3')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('上一题'))
    expect(screen.getByText('1 / 3')).toBeTruthy()
    expect(respond).not.toHaveBeenCalled()
  })

  it('surfaces cancellation failures: rejected receipt text and raw transport reasons', async () => {
    const respond = vi.fn()
      .mockResolvedValueOnce({ accepted: false, reason: 'bad-response' })
      .mockRejectedValueOnce(new Error('第二次取消失败'))
    const { carrier } = wait('question-1', respond)
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    // Receipt rejection surfaces through the domain face's thrown message.
    fireEvent.click(screen.getByRole('button', { name: '放弃整组问题' }))
    expect(await screen.findByText('question cancellation rejected: bad-response')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '跳过本题' }).disabled).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '放弃整组问题' }))
    expect(await screen.findByText('第二次取消失败')).toBeTruthy()
  })

  it('surfaces transport rejection and resets local drafts for a different request', async () => {
    const respond = vi.fn()
      .mockRejectedValueOnce(new Error('网络中断'))
      .mockRejectedValueOnce('字符串错误')
    const first = wait('first', respond)
    const view = render(<QuestionComposer matched={first.carrier} interactions={[first.carrier]} {...kit} />)

    fireEvent.click(screen.getByRole('radio', { name: /研究潜力型/ }))
    expect(screen.getByText('2 / 3')).toBeTruthy()
    const second = wait('second', respond)
    view.rerender(<QuestionComposer matched={second.carrier} interactions={[second.carrier]} {...kit} />)
    expect(screen.getByRole('radio', { name: /研究潜力型/ }).getAttribute('aria-checked')).toBe('false')

    fireEvent.click(screen.getByRole('radio', { name: /工程落地型/ }))
    const custom = screen.getByPlaceholderText('输入你的答案')
    fireEvent.change(custom, { target: { value: 'x' } })
    fireEvent.keyDown(custom, { key: 'Enter' })
    fireEvent.click(screen.getByRole('checkbox', { name: '系统设计' }))
    fireEvent.click(screen.getByRole('button', { name: '提交' }))
    expect(respond).toHaveBeenNthCalledWith(1, answeredEnvelope('second', [
      { id: 'profile', selected: ['工程落地型'] },
      { id: 'detail', selected: [], custom: 'x' },
      { id: 'signals', selected: ['系统设计'] },
    ]))
    expect(await screen.findByText('网络中断')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '提交' }).disabled).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '提交' }))
    expect(await screen.findByText('字符串错误')).toBeTruthy()
  })

  it('submits the full label when another option already uses the text without the marker', () => {
    const respond = vi.fn(() => Promise.resolve<RpcReceipt>({ accepted: true }))
    const carrier = new PendingWait('question', RpcId('shared-text'), SID, { questions: [
      {
        id: 'speed', question: '选择速度', multiSelect: true,
        options: [{ label: '快速 (Recommended)' }, { label: '快速' }],
      },
    ] }, respond)
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    // Both options that read alike are selected, the marked one first.
    screen.getAllByRole('checkbox', { name: '快速' }).forEach(option => fireEvent.click(option))
    fireEvent.click(screen.getByRole('button', { name: '提交' }))

    // They stay two different answer values.
    expect(respond).toHaveBeenCalledWith(answeredEnvelope('shared-text', [
      { id: 'speed', selected: ['快速 (Recommended)', '快速'] },
    ]))
  })

  it('renders chrome copy through the English dictionary', () => {
    const respond = vi.fn(() => Promise.resolve<RpcReceipt>({ accepted: true }))
    const carrier = new PendingWait(
      'question', RpcId('solo'), SID, { questions: [{ id: 'detail', question: '补充你的要求' }] }, respond)
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} t={seatOver(en, commonEn)} />)
    expect(screen.getByLabelText('Dismiss all questions')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Skip this question' })).toBeTruthy()
    expect(screen.getByPlaceholderText('Type your answer')).toBeTruthy()
  })

  it('same-key carrier replacement (baseline replay) keeps drafts', () => {
    const first = wait('same-id')
    const view = render(<QuestionComposer matched={first.carrier} interactions={[first.carrier]} {...kit} />)
    fireEvent.click(screen.getByRole('radio', { name: /研究潜力型/ }))
    expect(screen.getByText('2 / 3')).toBeTruthy()
    // Replay mints a NEW carrier for the same request; same key = no remount.
    const replayed = wait('same-id')
    view.rerender(<QuestionComposer matched={replayed.carrier} interactions={[replayed.carrier]} {...kit} />)
    expect(screen.getByText('2 / 3')).toBeTruthy()
  })

  it('expands long copy in place without choosing an option', () => {
    const question = 'Should the release graph drop the experimental client from every shipped template before the next minor?'
    const description = 'Remove the experimental client from every shipped template and require an explicit profile install.'
    const carrier = new PendingWait('question', RpcId('long-copy'), SID, {
      questions: [{
        id: 'release', question,
        options: [
          { label: 'Explicit install', description },
          { label: 'Optional bundle' },
          { label: 'Empty description', description: '' },
          { label: 'Whitespace description', description: '   ' },
        ],
      }],
    }, vi.fn())
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    // CSS shows each toggle only while its copy overflows; every candidate is rendered.
    const heading = screen.getByRole('heading', { name: question })
    const [questionToggle, descriptionToggle, ...rest] = screen.getAllByRole('button', { name: '展开' })
    expect(rest).toHaveLength(0)
    expect(questionToggle?.getAttribute('aria-describedby')).toBe(heading.id)
    expect(questionToggle?.getAttribute('aria-controls')).toBe(heading.id)
    const option = screen.getByRole('radio', { name: 'Explicit install' })
    const text = screen.getByText(description)
    expect(option.getAttribute('aria-describedby')).toBe(text.id)
    expect(descriptionToggle?.getAttribute('aria-controls')).toBe(text.id)
    expect(descriptionToggle?.getAttribute('aria-describedby')).toBe(text.id)
    expect(descriptionToggle?.getAttribute('aria-expanded')).toBe('false')

    expect(descriptionToggle).not.toBeNull()
    fireEvent.click(descriptionToggle!)
    expect(descriptionToggle!.getAttribute('aria-expanded')).toBe('true')
    expect(descriptionToggle!.getAttribute('aria-label')).toBe('收起')
    expect(text.closest('[data-option-row]')?.hasAttribute('data-expanded')).toBe(true)
    expect(screen.getByText(description)).toBe(text)
    expect(option.getAttribute('aria-checked')).toBe('false')
    expect(questionToggle?.getAttribute('aria-expanded')).toBe('false')

    expect(questionToggle).not.toBeNull()
    fireEvent.click(questionToggle!)
    expect(questionToggle!.getAttribute('aria-expanded')).toBe('true')
    expect(questionToggle!.getAttribute('aria-label')).toBe('收起')
    expect(heading.parentElement?.hasAttribute('data-expanded')).toBe(true)
    fireEvent.click(questionToggle!)
    fireEvent.click(descriptionToggle!)
    expect(heading.parentElement?.hasAttribute('data-expanded')).toBe(false)
    expect(text.closest('[data-option-row]')?.hasAttribute('data-expanded')).toBe(false)
    expect(screen.getAllByRole('button', { name: '展开' })).toEqual([questionToggle, descriptionToggle])
  })

  it('resets scrolling and expanded copy when the question changes', () => {
    const carrier = new PendingWait('question', RpcId('reset-copy'), SID, { questions: [
      { id: 'first', question: '第一题？', options: [{ label: '继续', description: '第一题的长描述。' }] },
      { id: 'second', question: '第二题？', options: [{ label: '继续', description: '第二题的长描述。' }] },
    ] }, vi.fn())
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    const firstScroll = screen.getByText('第一题？').closest('[data-question-scroll]') as HTMLElement
    firstScroll.scrollTop = 80
    for (const toggle of screen.getAllByRole('button', { name: '展开' })) fireEvent.click(toggle)
    expect(screen.getAllByRole('button', { name: '收起' }).map(toggle => toggle.getAttribute('aria-expanded')))
      .toEqual(['true', 'true'])
    fireEvent.click(screen.getByRole('radio', { name: '继续' }))

    const secondScroll = screen.getByText('第二题？').closest('[data-question-scroll]') as HTMLElement
    expect(screen.queryByText('第一题？')).toBeNull()
    expect(secondScroll).toBe(firstScroll)
    expect(secondScroll.scrollTop).toBe(0)
    expect(screen.queryByRole('button', { name: '收起' })).toBeNull()
    expect(secondScroll.querySelector('[data-expanded]')).toBeNull()
    expect(screen.queryByText('第一题的长描述。')).toBeNull()
    const descriptionToggle = screen.getAllByRole('button', { name: '展开' })[1]
    expect(document.getElementById(descriptionToggle?.getAttribute('aria-controls') ?? '')?.textContent)
      .toBe('第二题的长描述。')
  })

  it('answers an optionless question through the free-text field and never hides submit behind long copy', () => {
    const respond = vi.fn(() => Promise.resolve<RpcReceipt>({ accepted: true }))
    const carrier = new PendingWait('question', RpcId('optionless'), SID, { questions: [
      { id: 'goal', question: `非常长的目标描述。${'补充细节。'.repeat(40)}` },
    ] }, respond)
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    const field = screen.getByPlaceholderText('输入你的答案')
    expect(field.tagName).toBe('TEXTAREA')
    fireEvent.change(field, { target: { value: '多行\n自定义答案' } })
    const submit = screen.getByRole('button', { name: '提交' }) as HTMLButtonElement
    // Long copy cannot take the footer's actions away: the submit stays
    // inside the card, outside the scrolling question body.
    const card = screen.getByText('1 / 1').closest('section')
    expect(card?.contains(submit)).toBe(true)
    expect(field.closest('[data-question-scroll]')?.contains(submit)).toBe(false)
    expect(submit.disabled).toBe(false)
    fireEvent.click(submit)
    expect(respond).toHaveBeenCalledWith(answeredEnvelope('optionless', [
      { id: 'goal', selected: [], custom: '多行\n自定义答案' },
    ]))
  })

  it('keeps a request no specialized presentation claims answerable through the generic flow', () => {
    const respond = vi.fn(() => Promise.resolve<RpcReceipt>({ accepted: true }))
    const carrier = new PendingWait('question', RpcId('approval-like'), SID, { questions: [
      {
        id: 'access', question: '允许这次访问吗？',
        intent: { kind: 'plan-review', approve: '允许' },
        detail: '# 计划\n\n- 内容',
        options: [{ label: '允许', description: '仅此一次。' }, { label: '拒绝' }],
      },
      { id: 'extra', question: '还有补充吗？' },
    ] }, respond)
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)

    // Two questions cannot be one plan review: the generic flow keeps the batch.
    expect(screen.getByText('1 / 2')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: '允许' }))
    expect(screen.getByText('2 / 2')).toBeTruthy()
    const custom = screen.getByPlaceholderText('输入你的答案')
    fireEvent.change(custom, { target: { value: '工作时间内' } })
    fireEvent.keyDown(custom, { key: 'Enter' })
    expect(respond).toHaveBeenCalledWith(answeredEnvelope('approval-like', [
      { id: 'access', selected: ['允许'] },
      { id: 'extra', selected: [], custom: '工作时间内' },
    ]))
  })
})

describe('PendingQuestion domain face', () => {
  it('encodes the answer batch into the ok envelope and throws on a rejected receipt', async () => {
    const respond = vi.fn()
      .mockResolvedValueOnce({ accepted: true })
      .mockResolvedValueOnce({ accepted: false, reason: 'not-pending' })
    const question = new PendingQuestion(wait('rq', respond).carrier)
    const batch = { answers: [{ id: 'mode', selected: ['Fast'] }] }
    await expect(question.answer(batch)).resolves.toBeUndefined()
    expect(respond).toHaveBeenCalledWith(answeredEnvelope('rq', batch.answers))
    await expect(question.answer(batch)).rejects.toThrow(/question response rejected: not-pending/)
  })

  it('encodes cancellation as the cancelled error envelope and throws on a rejected receipt', async () => {
    const respond = vi.fn()
      .mockResolvedValueOnce({ accepted: true })
      .mockResolvedValueOnce({ accepted: false, reason: 'bad-response' })
    const question = new PendingQuestion(wait('rc', respond).carrier)
    await expect(question.cancel()).resolves.toBeUndefined()
    expect(respond).toHaveBeenCalledWith({
      type: 'client-response', rpcId: RpcId('rc'),
      result: {
        ok: false,
        error: { code: 'cancelled', message: 'the user closed this question request', details: {} },
      },
    })
    await expect(question.cancel()).rejects.toThrow(/question cancellation rejected: bad-response/)
  })

  it('forwards key and questions from the carrier', () => {
    const question = new PendingQuestion(wait('rk').carrier)
    expect(question.key).toBe('q:rk')
    expect(question.questions).toBe(wait('rk').carrier.payload.questions)
  })
})

describe('parseRecommendedLabel', () => {
  it('recognizes English and Chinese suffixes without changing ordinary labels', () => {
    expect(parseRecommendedLabel('Fast (Recommended)')).toEqual({ label: 'Fast', recommended: true })
    expect(parseRecommendedLabel('稳妥（推荐）')).toEqual({ label: '稳妥', recommended: true })
    expect(parseRecommendedLabel('稳妥 (推荐)')).toEqual({ label: '稳妥', recommended: true })
    expect(parseRecommendedLabel('Plain')).toEqual({ label: 'Plain', recommended: false })
  })
})

describe('QuestionComposer collapse', () => {
  it('collapses to a one-line notice without answering, and restores the drafts and the question index on expand', () => {
    const { carrier, respond } = wait()
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} />)
    // Question 1 answered (single-select advances), question 2 drafted in the custom field.
    fireEvent.click(screen.getByRole('radio', { name: /工程落地型/ }))
    expect(screen.getByText('2 / 3')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText('输入你的答案'), { target: { value: '要能独立排查线上问题' } })

    const collapse = screen.getByRole('button', { name: '收起提问' })
    expect(collapse.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(collapse)
    // The card is hidden, not answered: nothing left on the carrier, and the
    // request keeps waiting behind the notice.
    expect(respond).not.toHaveBeenCalled()
    const card = screen.getByText('2 / 3').closest('[hidden]')
    expect(card).not.toBeNull()
    expect(screen.getByText('提问已收起，仍在等待你的回答')).toBeTruthy()
    const expand = screen.getByRole('button', { name: '展开' })
    expect(expand.getAttribute('aria-expanded')).toBe('false')
    expect(expand.getAttribute('aria-controls')).toBe(card!.id)

    fireEvent.click(expand)
    expect(screen.queryByText('提问已收起，仍在等待你的回答')).toBeNull()
    expect(screen.getByText('2 / 3').closest('[hidden]')).toBeNull()
    const custom = screen.getByPlaceholderText('输入你的答案')
    expect((custom as HTMLInputElement).value).toBe('要能独立排查线上问题')
    fireEvent.click(screen.getByRole('button', { name: '上一题' }))
    expect(screen.getByRole('radio', { name: /工程落地型/ }).getAttribute('aria-checked')).toBe('true')
    expect(respond).not.toHaveBeenCalled()
  })

  it('names the collapse control and the notice in English', () => {
    const { carrier } = wait()
    render(<QuestionComposer matched={carrier} interactions={[carrier]} {...kit} t={seatOver(en, commonEn)} />)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse question' }))
    expect(screen.getByText('Question collapsed, still waiting for your answer')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Expand' })).toBeTruthy()
  })
})
