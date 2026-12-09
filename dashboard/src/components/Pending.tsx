"use client";

import { createContext, useCallback, useContext, useState, useTransition, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";

// A click answers at once: the current view stays on screen, dimmed, until the
// next one arrives (no skeleton flash, no layout jump), and the tab underline
// moves to where you're going. Same page (a new period or sort): only the
// charts dim and the scroll stays put. Another page: the whole view dims.

type Pending = { go: (href: string) => void; target: string | null };

const Ctx = createContext<Pending>({ go: () => {}, target: null });

export function PendingFrame({ children }: { children: ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const [pending, start] = useTransition();
  const [target, setTarget] = useState<string | null>(null);

  const go = useCallback(
    (href: string) => {
      const next = new URL(href, window.location.href).pathname;
      setTarget(next);
      start(() => router.push(href, { scroll: next !== window.location.pathname }));
    },
    [router],
  );

  const mode = !pending ? "false" : target && target !== path ? "page" : "true";
  return (
    <Ctx.Provider value={{ go, target: pending ? target : null }}>
      <div data-pending={mode} aria-busy={pending}>
        {children}
      </div>
    </Ctx.Provider>
  );
}

export const useGo = () => useContext(Ctx).go;
export const usePendingTarget = () => useContext(Ctx).target;
