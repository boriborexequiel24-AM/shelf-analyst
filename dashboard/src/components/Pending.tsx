"use client";

import { createContext, useContext, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";

// Changing the period keeps the current charts on screen, dimmed, until the
// new numbers arrive: no skeleton flash, no layout jump.

const Ctx = createContext<(href: string) => void>(() => {});

export function PendingFrame({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const go = (href: string) => start(() => router.push(href, { scroll: false }));
  return (
    <Ctx.Provider value={go}>
      <div data-pending={pending} aria-busy={pending}>
        {children}
      </div>
    </Ctx.Provider>
  );
}

export const useGo = () => useContext(Ctx);
