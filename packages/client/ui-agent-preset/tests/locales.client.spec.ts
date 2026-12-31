/** Web-localized copy for the four shipped presets and file copy for every other row. */

import { describe, expect, it } from 'vitest'
import { en, presetDisplayText, toolPlanLabel, zh } from '../src/client/locales.ts'

const translate = (bundle: typeof en) => (key: keyof typeof en): string => bundle[key]

describe('tool plan display copy', () => {
  it.each([
    ['development', 'toolPlanDevelopment'],
    ['investigation', 'toolPlanInvestigation'],
    ['cordis', 'toolPlanCordis'],
    ['native', 'toolPlanNative'],
    ['chat', 'toolPlanChat'],
  ] as const)('localizes the shipped %s plan in English and Chinese', (id, key) => {
    expect(toolPlanLabel(id, translate(en))).toBe(en[key])
    expect(toolPlanLabel(id, translate(zh))).toBe(zh[key])
  })

  it('shows a plan it has no copy for by its id', () => {
    expect(toolPlanLabel('team-plan', translate(en))).toBe('team-plan')
  })
})

describe('preset display copy', () => {
  it.each([
    ['standard', 'presetStandardName', 'presetStandardDescription'],
    ['code', 'presetCodeName', 'presetCodeDescription'],
    ['minimal', 'presetMinimalName', 'presetMinimalDescription'],
    ['cordis', 'presetCordisName', 'presetCordisDescription'],
  ] as const)('localizes the shipped %s preset in English and Chinese', (id, nameKey, descriptionKey) => {
    const preset = { id, trust: 'system' as const, name: 'file name', description: 'file description' }

    expect(presetDisplayText(preset, translate(en)))
      .toEqual({ name: en[nameKey], description: en[descriptionKey] })
    expect(presetDisplayText(preset, translate(zh)))
      .toEqual({ name: zh[nameKey], description: zh[descriptionKey] })
  })

  it('keeps file metadata for user and unknown system presets', () => {
    const fileCopy = { name: '我的标准', description: '团队自己的 preset。' }

    expect(presetDisplayText({ id: 'standard', trust: 'user', ...fileCopy }, translate(en)))
      .toEqual(fileCopy)
    expect(presetDisplayText({ id: 'deployment-extra', trust: 'system', ...fileCopy }, translate(en)))
      .toEqual(fileCopy)
    expect(presetDisplayText({ id: 'bare', trust: 'user' }, translate(en)))
      .toEqual({ name: 'bare' })
  })
})
