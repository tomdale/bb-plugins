import { createContext, useContext, type ReactNode } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../components/ui/tooltip.js";
import { cn } from "../lib/utils.js";

const InHintGroupContext = createContext(false);

/** Shares one TooltipProvider across adjacent Hints so hover transitions skip the open delay. */
export function HintGroup({
  delayDuration = 400,
  skipDelayDuration = 200,
  children,
}: {
  delayDuration?: number;
  skipDelayDuration?: number;
  children: ReactNode;
}) {
  return (
    <TooltipProvider delayDuration={delayDuration} skipDelayDuration={skipDelayDuration}>
      <InHintGroupContext.Provider value={true}>{children}</InHintGroupContext.Provider>
    </TooltipProvider>
  );
}

/** Wraps one control in BB's vendored tooltip (BB does not show native `title` attributes). */
export function Hint({
  label,
  side = "top",
  align,
  sideOffset,
  delayDuration = 300,
  className,
  children,
}: {
  label: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  delayDuration?: number;
  className?: string;
  children: ReactNode;
}) {
  const inGroup = useContext(InHintGroupContext);
  const tooltip = (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side={side}
        align={align}
        sideOffset={sideOffset}
        className={cn(
          "border border-border bg-popover px-2 py-1 text-[11px] leading-4 text-popover-foreground shadow-md",
          className,
        )}
      >
        {label}
      </TooltipContent>
    </Tooltip>
  );
  if (inGroup) return tooltip;
  return <TooltipProvider delayDuration={delayDuration}>{tooltip}</TooltipProvider>;
}
