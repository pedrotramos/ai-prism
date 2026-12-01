import { useId } from 'react'
import { useT } from '../lib/i18n.tsx'
import { allowedModes } from '../lib/ucSkills.ts'
import type { UcMode, UcSkillEntry } from '../lib/ucSkills.ts'
import { inputCls } from './SettingsControls.tsx'

type Translate = (key: string, vars?: Record<string, unknown>) => string

// The mode control of one released Unity Catalog skill: a native select (keyboard and screen readers for free), named by the skill.
// `inherit` adds the chat picker's first choice, "my default", which clears the chat's override.
interface Props {
  skill: Pick<UcSkillEntry, 'skillName' | 'title' | 'capped' | 'mode'>
  value: UcMode | 'inherit'
  onChange: (next: UcMode | 'inherit') => void
  inherit?: boolean
  disabled?: boolean
  className?: string
}

export default function UcSkillModeSelect({ skill, value, onChange, inherit = false, disabled = false, className = '' }: Props) {
  const t = useT() as Translate
  const id = useId()
  return (
    <select
      id={id}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as UcMode | 'inherit')}
      aria-label={t('ucskills.modeLabel', { name: skill.title })}
      data-uc-mode-select
      className={`${inputCls} !w-auto min-w-32 ${className}`}
    >
      {inherit && <option value="inherit">{t('ucskills.picker.default', { mode: t(`ucskills.mode.${skill.mode}`) })}</option>}
      {allowedModes(skill).map((m) => (
        <option key={m} value={m}>
          {t(`ucskills.mode.${m}`)}
        </option>
      ))}
    </select>
  )
}
