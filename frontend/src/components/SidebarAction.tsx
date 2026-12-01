import type { ComponentProps } from "react";
import { Button } from "@/components/ui/button";

export const sidebarActionListClassName = "w-full space-y-0.5 border-b border-app-divider px-2 pt-2 pb-2.5";

export function SidebarAction({ active, ...props }: Omit<ComponentProps<typeof Button>, "variant" | "className"> & { active: boolean }) {
  return <Button
    {...props}
    variant="ghost"
    className={`app-sidebar-action h-9 w-full cursor-pointer justify-start px-2 text-xs font-medium transition-colors [&>svg]:mr-2.5 [&>svg]:text-app-text-dim ${
      active
        ? "bg-app-item-active text-app-text font-semibold"
        : "text-app-text-muted hover:text-app-text hover:bg-app-item-hover"
    }`}
  />;
}
