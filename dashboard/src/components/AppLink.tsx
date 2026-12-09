"use client";

import Link from "next/link";
import type { ComponentProps } from "react";
import { useGo } from "./Pending";

/** next/link (prefetch, new-tab clicks) that navigates through the pending frame. */
export function AppLink({ onClick, ...props }: ComponentProps<typeof Link> & { href: string }) {
  const go = useGo();
  return (
    <Link
      {...props}
      onClick={(e) => {
        onClick?.(e);
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || props.target) return;
        e.preventDefault();
        go(props.href);
      }}
    />
  );
}
