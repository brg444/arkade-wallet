import { Button as ButtonPrimitive } from '@base-ui/react/button'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-[var(--btn-radius-compact)] border border-transparent bg-clip-padding text-[0.9375rem] font-semibold tracking-[-0.011em] whitespace-nowrap transition-transform outline-none select-none disabled:pointer-events-none aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          'bg-[var(--btn-primary-face)] text-[var(--btn-primary-ink)] [--btn-state:var(--btn-primary-state)] disabled:bg-[var(--btn-primary-disabled-face)] disabled:text-[var(--btn-primary-disabled-ink)]',
        outline: 'bg-[var(--btn-tonal-face)] text-[var(--btn-quiet-ink)] disabled:text-[var(--btn-disabled-ink)]',
        secondary: 'bg-[var(--btn-tonal-face)] text-[var(--btn-quiet-ink)] disabled:text-[var(--btn-disabled-ink)]',
        ghost: 'text-[var(--btn-quiet-ink)] disabled:text-[var(--btn-disabled-ink)]',
        destructive:
          'bg-[var(--btn-danger-face)] text-[var(--btn-danger-ink)] [--btn-state:var(--btn-danger-state)] disabled:bg-[var(--btn-danger-disabled-face)] disabled:text-[var(--btn-danger-disabled-ink)]',
        link: 'text-primary underline-offset-4 hover:underline',
      },
      size: {
        default:
          'min-h-[var(--btn-height-compact)] gap-1.5 px-4 has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3',
        xs: "h-6 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: 'min-h-[var(--btn-height)] gap-1.5 px-5 has-data-[icon=inline-end]:pr-4 has-data-[icon=inline-start]:pl-4',
        icon: 'size-8',
        'icon-xs':
          "size-6 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
        'icon-sm': 'size-7 rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg',
        'icon-lg': 'size-9',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

function Button({
  className,
  variant = 'default',
  size = 'default',
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return <ButtonPrimitive data-slot='button' className={cn(buttonVariants({ variant, size, className }))} {...props} />
}

export { Button, buttonVariants }
