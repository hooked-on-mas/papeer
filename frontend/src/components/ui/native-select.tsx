import * as React from "react"
import { cn } from "cn"

/** Plain <select> styled like the other inputs; used where options change at runtime. */
function NativeSelect({ className, ...props }: React.ComponentProps<"select">) {
  return (
    <select
      data-slot="native-select"
      className={cn(
        "native-select h-9 w-full min-w-0 appearance-none truncate rounded-md border border-input bg-card pr-7 pl-3 text-sm text-foreground outline-none transition-colors hover:border-primary/45 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/25 disabled:opacity-50 touch:h-11",
        className
      )}
      {...props}
    />
  )
}

export { NativeSelect }
