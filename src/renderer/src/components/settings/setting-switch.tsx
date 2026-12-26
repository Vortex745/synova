import { cn } from '@/lib/utils'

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
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      data-test={dataTest}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-shell-page disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none',
        checked ? 'bg-primary' : 'bg-foreground/15 dark:bg-foreground/22',
        className
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'pointer-events-none block size-4 rounded-full shadow-xs transition-transform duration-150 motion-reduce:transition-none',
          checked
            ? 'translate-x-4 bg-primary-foreground'
            : 'translate-x-0.5 bg-shell-page ring-1 ring-foreground/10 dark:bg-foreground/85 dark:ring-0'
        )}
      />
    </button>
  )
}
