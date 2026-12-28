import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

/** Sizes grow for a finger or a pen (touch:), so the same bar is dense with a mouse and easy to hit on an iPad. */
const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-[0.8125rem] font-medium whitespace-nowrap transition-colors duration-100 outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-45 aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-[color-mix(in_oklch,var(--primary),var(--foreground)_18%)] active:bg-[color-mix(in_oklch,var(--primary),var(--foreground)_28%)]",
        outline: "border-input bg-card text-foreground hover:border-primary/45 hover:bg-accent/45 active:bg-accent aria-expanded:bg-accent",
        secondary: "bg-accent text-foreground hover:bg-[color-mix(in_oklch,var(--accent),var(--primary)_12%)]",
        ghost: "text-foreground/80 hover:bg-foreground/7 hover:text-foreground active:bg-foreground/11 aria-expanded:bg-foreground/8 aria-expanded:text-foreground",
        mark: "bg-mark text-mark-foreground hover:bg-[color-mix(in_oklch,var(--mark),black_10%)]",
        destructive: "bg-destructive/10 text-destructive hover:bg-destructive/18",
        link: "text-primary underline underline-offset-3 decoration-primary/40 hover:decoration-primary",
      },
      size: {
        default: "h-9 gap-1.5 px-3.5 touch:h-11",
        xs: "h-7 gap-1 px-2 text-xs touch:h-9 touch:px-2.5 [&_svg:not([class*='size-'])]:size-3.5",
        sm: "h-8 gap-1.5 px-2.5 touch:h-10 touch:px-3",
        lg: "h-10 gap-2 px-4 text-sm touch:h-12",
        icon: "size-9 touch:size-11",
        "icon-xs": "size-7 touch:size-9 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-sm": "size-8 touch:size-10",
        "icon-lg": "size-10 touch:size-12",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
