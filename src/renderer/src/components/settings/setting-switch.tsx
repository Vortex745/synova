import { Switch } from '@/components/motion/switch'

export interface SettingSwitchProps {
  id?: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
  'aria-label'?: string
  'data-test'?: string
  className?: string
}

export function SettingSwitch({
  id,
  checked,
  onCheckedChange,
  disabled = false,
  'aria-label': ariaLabel,
  'data-test': dataTest,
  className,
}: SettingSwitchProps) {
  return (
    <Switch
      id={id}
      size="sm"
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
      data-test={dataTest}
      className={className}
    />
  )
}
