/** Locale bundles for the agent-preset settings row, hero chip, header label, and management section. */

/** Locale keys these surfaces render. */
export type AgentPresetSettingsKey =
  | 'title' | 'description' | 'loading' | 'error' | 'userTrust' | 'seatHint' | 'headerHint' | 'shortcutOpen'
  | 'nav' | 'sectionIntro' | 'builtIn' | 'setDefault' | 'view'
  | 'presetStandardName' | 'presetStandardDescription'
  | 'presetCodeName' | 'presetCodeDescription'
  | 'presetMinimalName' | 'presetMinimalDescription'
  | 'presetCordisName' | 'presetCordisDescription'
  | 'duplicate' | 'duplicateUnavailable' | 'delete' | 'presetId' | 'presetIdPlaceholder' | 'copyOf'
  | 'displayName' | 'displayNamePlaceholder'
  | 'inUse' | 'noDescription' | 'builtInGroup' | 'customGroup'
  | 'brokenBadge' | 'brokenNoCopy'
  | 'composition' | 'cancel' | 'close' | 'retry'
  | 'copyTitle' | 'copyIntro' | 'create' | 'creating' | 'creatorDraft'
  | 'openLocation' | 'showLocation' | 'revealedPathLabel'
  | 'idRequired' | 'idInvalid' | 'idTaken'
  | 'deleteTitle' | 'deleteDescription' | 'deleteConfirm' | 'deleting'
  | 'presetAcpName' | 'presetAcpDescription'
  | 'acpAgentChoice' | 'acpAgentClaude' | 'acpAgentCodex' | 'acpAgentGemini' | 'acpAgentAntigravity'
  | 'presetFutureName' | 'presetFutureDescription'
  | 'toolPlanChoice' | 'toolPlanDevelopment' | 'toolPlanInvestigation' | 'toolPlanCordis' | 'toolPlanNative' | 'toolPlanChat'
  | 'toolPlanNeedsRuntime'
  | 'choiceTitlePrefix' | 'choiceBack' | 'choiceRecheck' | 'choiceUnavailablePrefix' | 'defaultNeedsChoice'
  | 'planTitle' | 'planIntro' | 'planHeaderHint' | 'planRevision' | 'planRunning' | 'planChanges' | 'planHeaderChanges' | 'planHeaderSame'
  | 'planRootModule' | 'planResetModule' | 'planExternal' | 'planMemberUnavailable' | 'planReach' | 'planReach_disabled' | 'planReach_demand'
  | 'planReach_resident' | 'planReach_native' | 'planApply' | 'planApplying' | 'planConflict' | 'planNotAttached' | 'planNoPlan' | 'planUnavailable' | 'planLoadFailed'

/** English copy. */
export const en: Record<AgentPresetSettingsKey, string> = {
  title: 'Agent preset',
  description: 'Applies to sessions you start from now on. Running sessions keep the preset they began with.',
  loading: 'Loading presets…',
  error: 'Could not load agent presets.',
  userTrust: 'Custom',
  seatHint: 'Agent preset for the session you are about to start',
  shortcutOpen: 'Open Agent preset selector',
  headerHint: 'The agent preset this session runs, fixed when it started',
  nav: 'Agent presets',
  sectionIntro:
    'A preset is the plugin composition one session\'s agent runs — its tools, prompt, and capabilities. '
    + 'Duplicate an existing one and make it yours, or let the agent draft one for you in Creator mode.',
  builtIn: 'Built-in',
  setDefault: 'Set as default',
  view: 'View',
  presetStandardName: 'Standard mode',
  presetStandardDescription:
    'Full coding agent with file editing, shell, file and web search, skills, planning, goals, subagents, and workflows.',
  presetCodeName: 'PTC mode',
  presetCodeDescription:
    'All Standard mode capabilities, with tools exposed through the PTC SDK so the model can combine multi-step operations in one TypeScript program.',
  presetMinimalName: 'Minimal mode',
  presetMinimalDescription:
    'Two-tool coding agent with platform shell and str_replace_editor; internal automatic lossless compaction stays hidden.',
  presetCordisName: 'Creator mode',
  presetCordisDescription:
    'Built for creating custom agent presets, with all Standard mode capabilities plus runtime inspection, plugin experiments, and preset-authoring guidance.',
  duplicate: 'Duplicate',
  duplicateUnavailable: 'This deployment has no writable preset directory',
  delete: 'Delete',
  presetId: 'Identifier',
  presetIdPlaceholder: 'my-agent',
  displayName: 'Name',
  displayNamePlaceholder: 'Shown in the picker; defaults to the identifier',
  inUse: 'In use',
  builtInGroup: 'Built-in',
  customGroup: 'Custom',
  noDescription: 'No description.',
  brokenBadge: 'Failed to load',
  brokenNoCopy: 'A preset that failed to load cannot be duplicated',
  copyOf: 'Copied from',
  composition: 'Composition (agent.cordis.yml)',
  cancel: 'Cancel',
  close: 'Close',
  retry: 'Retry',
  copyTitle: 'Duplicate preset',
  copyIntro:
    'The whole preset is copied on this machine. The identifier becomes its directory name and cannot '
    + 'be changed later; everything else is edited in the preset\'s own files.',
  create: 'Create',
  creating: 'Creating…',
  creatorDraft: 'Draft a custom preset with Creator mode',
  openLocation: 'Open folder',
  showLocation: 'Show location',
  revealedPathLabel: 'Preset files:',
  idRequired: 'Give the preset an identifier.',
  idInvalid: 'Use lowercase letters, digits, and hyphens, starting with a letter or digit.',
  idTaken: 'A preset with this identifier already exists.',
  deleteTitle: 'Delete this preset?',
  deleteDescription:
    'The preset directory is deleted. Sessions already running on it keep working; new sessions cannot select it.',
  deleteConfirm: 'Delete',
  deleting: 'Deleting…',
  presetAcpName: 'ACP mode',
  presetAcpDescription:
    'An external ACP agent takes every turn and Harniverse is only the frontend. '
    + 'A new session asks which agent to connect: Claude Code, Codex, Gemini CLI, or Antigravity.',
  presetFutureName: 'Future mode',
  presetFutureDescription:
    'Standard mode with tools reached through a small SDK: the session starts on a tool plan (development, read-only '
    + 'investigation, classic direct calls, or pure conversation) and every program runs in a restricted guest.',
  acpAgentChoice: 'External agent',
  toolPlanChoice: 'Tool plan',
  toolPlanDevelopment: 'Development',
  toolPlanInvestigation: 'Read-only investigation',
  toolPlanCordis: 'Development with Cordis',
  toolPlanNative: 'Classic direct calls',
  toolPlanChat: 'Pure conversation',
  toolPlanNeedsRuntime: 'Needs a PTC runtime with a restricted evaluation unit; this host composes none.',
  acpAgentClaude:
    'Started through npx, which downloads the adapter at first start; signs in when the first prompt is refused, '
    + 'with a Claude subscription or an Anthropic API key.',
  acpAgentCodex: 'Started through npx, which downloads the adapter at first start; signs in with a ChatGPT login or an OpenAI API key.',
  acpAgentGemini: 'Started through npx, which downloads the CLI at first start; signs in with a Google account or a Gemini API key.',
  acpAgentAntigravity: 'Needs Google Antigravity on the PATH (`agy`); signs in with a Google account or a Gemini API key.',
  choiceTitlePrefix: 'Choose ',
  choiceBack: 'Back',
  choiceRecheck: 'Check again',
  choiceUnavailablePrefix: 'Unavailable: ',
  defaultNeedsChoice:
    'This mode asks one more question when a session starts, so it cannot be the default. '
    + 'Choose it on the new-session screen.',
  planTitle: 'Tool plan',
  planIntro: 'Which tools this session can reach, and how. Changes apply from the next request; a tool still running finishes first.',
  planHeaderHint: 'The tool plan this session runs; open to adjust it',
  planRevision: 'Revision {revision}',
  planRunning: 'tools running',
  planChanges: '{enabled} enabled, {disabled} disabled, {unavailable} unavailable.',
  planHeaderChanges: 'The model sees a different tool header (+{kb} KB).',
  planHeaderSame: 'The model sees the same tool header.',
  planRootModule: 'Other tools',
  planResetModule: 'Reset module',
  planExternal: 'MCP',
  planMemberUnavailable: 'Not installed',
  planReach: 'how the session reaches this tool',
  planReach_disabled: 'Off',
  planReach_demand: 'On demand',
  planReach_resident: 'Always listed',
  planReach_native: 'Always listed, direct call',
  planApply: 'Apply',
  planApplying: 'Applying…',
  planConflict: 'The plan changed since this draft was previewed. The committed plan is untouched.',
  planNotAttached: 'This session is not active yet. Send a message to attach it; its plan can be adjusted from then on.',
  planNoPlan: 'This session runs without a tool plan.',
  planUnavailable: 'This host composes no tool registry, so no session has a tool plan.',
  planLoadFailed: 'Could not read the tool plan.',
}

/** The display name of a template id: the shipped ones are localized, any other is its id. */
/**
 * Resolve the display name of a template id.
 * @param id - the template id as the host records it.
 * @param t - the translate function of this namespace.
 * @returns the localized name of a shipped template, or the id of any other.
 */
export function toolPlanLabel(id: string, t: (key: AgentPresetSettingsKey) => string): string {
  switch (id) {
    case 'development': return t('toolPlanDevelopment')
    case 'investigation': return t('toolPlanInvestigation')
    case 'cordis': return t('toolPlanCordis')
    case 'native': return t('toolPlanNative')
    case 'chat': return t('toolPlanChat')
    default: return id
  }
}

/** Simplified Chinese copy. */
export const zh: Record<AgentPresetSettingsKey, string> = {
  title: 'Agent 预设',
  description: '对此后新建的会话生效。运行中的会话保持它开始时的预设。',
  loading: '正在加载预设…',
  error: '无法加载 Agent 预设。',
  userTrust: '自定义',
  seatHint: '即将开始的这个会话所用的 Agent 预设',
  shortcutOpen: '打开 Agent 预设选择器',
  headerHint: '本会话运行的 Agent 预设，开始时即固定',
  nav: 'Agent 预设',
  sectionIntro: '预设即一个会话的 Agent 所运行的插件组装 —— 它的工具、提示词与能力。复制一份既有预设改成自己的，或用「创造模式」让 Agent 帮你创建。',
  builtIn: '内置',
  setDefault: '设为默认',
  view: '查看',
  presetStandardName: '标准模式',
  presetStandardDescription: '功能完整的编码 Agent，支持文件编辑、Shell、文件与网页检索、Skills、计划、目标、子代理和工作流。',
  presetCodeName: 'PTC 模式',
  presetCodeDescription: '具备标准模式的全部能力，并通过 PTC SDK 呈现工具，让模型用一个 TypeScript 程序组合多步操作。',
  presetMinimalName: '极简模式',
  presetMinimalDescription: '仅提供平台 shell 与 str_replace_editor 的双工具编码 Agent；自动 lossless compaction 在内部执行且对模型隐藏。',
  presetCordisName: '创造模式',
  presetCordisDescription: '用于创建自定义 Agent preset：具备标准模式的全部能力，并提供运行时检查、插件实验和 preset 创作指导。',
  duplicate: '复制',
  duplicateUnavailable: '此部署未配置可写的预设目录',
  delete: '删除',
  presetId: '标识符',
  presetIdPlaceholder: 'my-agent',
  displayName: '名称',
  displayNamePlaceholder: '选择器中显示的名字，缺省用标识符',
  inUse: '当前使用',
  builtInGroup: '内置',
  customGroup: '自定义',
  noDescription: '暂无描述。',
  brokenBadge: '加载失败',
  brokenNoCopy: '预设加载失败，不能复制',
  copyOf: '复制自',
  composition: '组装（agent.cordis.yml）',
  cancel: '取消',
  close: '关闭',
  retry: '重试',
  copyTitle: '复制预设',
  copyIntro: '整个预设会在本机复制一份。标识符将成为目录名，事后无法更改；其余内容之后直接在预设自己的文件里编辑。',
  create: '创建',
  creating: '正在创建…',
  creatorDraft: '用「创造模式」创作自定义预设',
  openLocation: '打开目录',
  showLocation: '查看路径',
  revealedPathLabel: '预设文件：',
  idRequired: '请填写标识符。',
  idInvalid: '只能使用小写字母、数字与连字符，且以字母或数字开头。',
  idTaken: '该标识符已被占用。',
  deleteTitle: '删除该预设？',
  deleteDescription: '预设目录将被删除。已在其上运行的会话不受影响；新会话将无法再选择它。',
  deleteConfirm: '删除',
  deleting: '正在删除…',
  presetAcpName: 'ACP 模式',
  presetAcpDescription: '由外部 ACP agent 担任主 agent，Harniverse 只作为前端。新建会话时选择要连接的 agent：Claude Code、Codex、Gemini CLI 或 Antigravity。',
  toolPlanChoice: '工具方案',
  toolPlanDevelopment: '开发',
  toolPlanInvestigation: '只读调查',
  toolPlanCordis: '开发与 Cordis',
  toolPlanNative: '经典直调',
  toolPlanChat: '纯对话',
  toolPlanNeedsRuntime: '需要带受限执行单元的 PTC 运行时；本机未组合。',
  presetFutureName: '未来模式',
  presetFutureDescription:
    '标准模式的 agent，工具通过一个小型 SDK 到达：会话启动时选择工具方案（开发、只读调查、经典直调或纯对话），每个程序都在受限客户中运行。',
  acpAgentChoice: '外部 Agent',
  acpAgentClaude: '通过 npx 启动，首次启动时下载适配器；首个请求被拒绝时按提示登录，可用 Claude 订阅或 Anthropic API key。',
  acpAgentCodex: '通过 npx 启动，首次启动时下载适配器；用 ChatGPT 账号或 OpenAI API key 登录。',
  acpAgentGemini: '通过 npx 启动，首次启动时下载 CLI；用 Google 账号或 Gemini API key 登录。',
  acpAgentAntigravity: '需要本机 PATH 中有 Google Antigravity（agy）；用 Google 账号或 Gemini API key 登录。',
  choiceTitlePrefix: '选择',
  choiceBack: '返回',
  choiceRecheck: '重新检测',
  choiceUnavailablePrefix: '不可用：',
  defaultNeedsChoice: '该模式在新建会话时还需要你再做选择，不能设为默认。请在新会话界面选择它。',
  planTitle: '工具方案',
  planIntro: '本会话可以使用哪些工具、以何种方式使用。更改从下一次请求起生效；仍在运行的工具先执行完。',
  planHeaderHint: '本会话运行的工具方案，点击调整',
  planRevision: '修订 {revision}',
  planRunning: '有工具在运行',
  planChanges: '启用 {enabled} 个，停用 {disabled} 个，不可用 {unavailable} 个。',
  planHeaderChanges: '模型看到的工具声明头会变化（+{kb} KB）。',
  planHeaderSame: '模型看到的工具声明头不变。',
  planRootModule: '其他工具',
  planResetModule: '重置本模块',
  planExternal: 'MCP',
  planMemberUnavailable: '未安装',
  planReach: '本会话使用此工具的方式',
  planReach_disabled: '关闭',
  planReach_demand: '按需',
  planReach_resident: '始终列出',
  planReach_native: '始终列出，可直调',
  planApply: '应用',
  planApplying: '正在应用…',
  planConflict: '方案在本次草稿预览之后发生了变化，已提交的方案未被改动。',
  planNotAttached: '本会话尚未激活。发送一条消息后即可调整其工具方案。',
  planNoPlan: '本会话没有工具方案。',
  planUnavailable: '本主机没有组装工具注册表，没有会话带工具方案。',
  planLoadFailed: '无法读取工具方案。',
}

/** Preset roster fields needed to resolve Web display copy. */
export interface PresetDisplaySource {
  /** Stable preset id. */
  readonly id: string
  /** Whether the deployment ships the preset or the user owns it. */
  readonly trust: 'system' | 'user'
  /** Unlocalized name published by the preset. */
  readonly name?: string
  /** Unlocalized description published by the preset. */
  readonly description?: string
}

/** Display copy resolved for the active Web locale. */
export interface PresetDisplayText {
  /** Localized built-in name or the preset's own fallback name. */
  readonly name: string
  /** Localized built-in description or the preset's own description. */
  readonly description?: string
}

interface PresetLocaleKeys {
  readonly name: AgentPresetSettingsKey
  readonly description: AgentPresetSettingsKey
}

const BUILT_IN_PRESET_KEYS: Readonly<Partial<Record<string, PresetLocaleKeys>>> = {
  standard: { name: 'presetStandardName', description: 'presetStandardDescription' },
  code: { name: 'presetCodeName', description: 'presetCodeDescription' },
  minimal: { name: 'presetMinimalName', description: 'presetMinimalDescription' },
  cordis: { name: 'presetCordisName', description: 'presetCordisDescription' },
  acp: { name: 'presetAcpName', description: 'presetAcpDescription' },
  future: { name: 'presetFutureName', description: 'presetFutureDescription' },
}

/** A shipped preset's creation choice, with the copy of each value it ships. */
interface ChoiceLocale {
  /** What is being chosen. */
  readonly title: AgentPresetSettingsKey
  /** How one shipped value is made usable, by value id. */
  readonly values: Readonly<Record<string, AgentPresetSettingsKey>>
  /** The name of one shipped value, by value id; the preset's own words when absent. */
  readonly labels?: Readonly<Record<string, AgentPresetSettingsKey>>
  /** Why a shipped value is unavailable on this host, replacing the preset's words. */
  readonly unavailable?: AgentPresetSettingsKey
}

const BUILT_IN_CHOICES: Readonly<Record<string, ChoiceLocale>> = {
  'acp/agent': {
    title: 'acpAgentChoice',
    values: {
      claude: 'acpAgentClaude',
      codex: 'acpAgentCodex',
      gemini: 'acpAgentGemini',
      antigravity: 'acpAgentAntigravity',
    },
  },
  'future/toolPlan': {
    title: 'toolPlanChoice',
    labels: {
      development: 'toolPlanDevelopment',
      investigation: 'toolPlanInvestigation',
      cordis: 'toolPlanCordis',
      native: 'toolPlanNative',
      chat: 'toolPlanChat',
    },
    values: {},
    unavailable: 'toolPlanNeedsRuntime',
  },
}

/**
 * Resolve preset display copy without making user-authored metadata translatable.
 * @param preset - roster row whose copy is being rendered.
 * @param t - active Web locale lookup.
 * @returns localized copy for a known shipped preset, otherwise file metadata.
 */
export function presetDisplayText(
  preset: PresetDisplaySource,
  t: (key: AgentPresetSettingsKey) => string,
): PresetDisplayText {
  const keys = preset.trust === 'system' ? BUILT_IN_PRESET_KEYS[preset.id] : undefined
  if (keys !== undefined) return { name: t(keys.name), description: t(keys.description) }
  return {
    name: preset.name ?? preset.id,
    ...preset.description === undefined ? {} : { description: preset.description },
  }
}

/** What a creation choice needs of its roster row and of one of its values. */
export interface ChoiceDisplaySource {
  /** The choice's id, which with the preset's id picks its shipped copy. */
  readonly id: string
  /** What is being chosen, as the preset words it. */
  readonly label: string
}

/** What one creation-choice value needs for its copy. */
export interface ChoiceValueDisplaySource {
  /** The value's id, which picks its shipped copy. */
  readonly id: string
  /** The value's name, as the preset words it. */
  readonly label: string
  /** How the value is made usable, as the preset words it. */
  readonly hint?: string
  /** Why the value cannot start a session, as the host words it. */
  readonly unavailableReason?: string
}

/** Display copy resolved for a creation choice. */
export interface ChoiceDisplayText {
  /** Localized title of a shipped choice, else the preset's own words. */
  readonly title: string
  /**
   * The name of one value: localized for a shipped value, else the preset's own words.
   * @param value - one value the choice offers.
   * @returns the name.
   */
  labelOf: (value: ChoiceValueDisplaySource) => string
  /**
   * Why one value cannot start a session here: localized for a shipped choice, else the host's own reason.
   * @param value - one unavailable value the choice offers.
   * @returns the reason.
   */
  refusalOf: (value: ChoiceValueDisplaySource) => string
  /**
   * How one value is made usable: localized for a shipped value, else the
   * preset's own sentence.
   * @param value - one value the choice offers.
   * @returns the sentence, or undefined when the preset published none.
   */
  hintOf: (value: ChoiceValueDisplaySource) => string | undefined
}

/**
 * Resolve a creation choice's copy under the same rule as preset names: a
 * choice a shipped preset declares reads from the active locale, and one a
 * person's own preset declares keeps the words its row gave it.
 * @param preset - the roster row whose choice is rendered.
 * @param choice - the choice being rendered.
 * @param t - active Web locale lookup.
 * @returns the choice's title and the resolver for its values' copy.
 */
export function choiceDisplayText(
  preset: PresetDisplaySource,
  choice: ChoiceDisplaySource,
  t: (key: AgentPresetSettingsKey) => string,
): ChoiceDisplayText {
  const locale = preset.trust === 'system' ? BUILT_IN_CHOICES[`${preset.id}/${choice.id}`] : undefined
  return {
    title: locale === undefined ? choice.label : t(locale.title),
    labelOf: value => locale?.labels?.[value.id] === undefined ? value.label : t(locale.labels[value.id] as AgentPresetSettingsKey),
    refusalOf: value => locale?.unavailable === undefined
      ? `${t('choiceUnavailablePrefix')}${value.unavailableReason ?? ''}`
      : t(locale.unavailable),
    hintOf: (value) => {
      const key = locale?.values[value.id]
      return key === undefined ? value.hint : t(key)
    },
  }
}
