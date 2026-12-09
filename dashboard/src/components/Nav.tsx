"use client";

import { AppLink as Link } from "./AppLink";
import { usePendingTarget } from "./Pending";
import { usePathname, useSearchParams } from "next/navigation";

const LINKS = [
  { href: "/", label: "Overview" },
  { href: "/products", label: "Products" },
  { href: "/stock", label: "Stock" },
  { href: "/customers", label: "Customers" },
  { href: "/reports", label: "Reports" },
];

// The period carries over between views that use one.
const KEEP = ["period", "from", "to"];

export function Nav() {
  // While a click loads, the underline already sits on the tab you picked.
  const target = usePendingTarget();
  const current = usePathname();
  const path = target ?? current;
  const sp = useSearchParams();
  const keep = new URLSearchParams();
  for (const k of KEEP) {
    const v = sp.get(k);
    if (v) keep.set(k, v);
  }
  const qs = keep.toString();

  return (
    <nav aria-label="Views" className="scroll-x no-bar -mx-4 min-w-0 px-4 sm:mx-0 sm:px-0">
      <ul className="flex gap-1 whitespace-nowrap">
        {LINKS.map((l) => {
          const active = l.href === "/" ? path === "/" : path.startsWith(l.href);
          const usesPeriod = l.href !== "/stock" && l.href !== "/reports";
          const href = usesPeriod && qs ? `${l.href}?${qs}` : l.href;
          return (
            <li key={l.href}>
              <Link
                href={href}
                aria-current={active ? "page" : undefined}
                className={`press relative inline-flex h-11 items-center rounded-md px-3 text-[15px] font-medium ${
                  active
                    ? "text-bar-ink after:absolute after:inset-x-3 after:bottom-1 after:h-[3px] after:rounded-full after:bg-accent"
                    : "text-bar-ink-2 hover:bg-bar-hover hover:text-bar-ink"
                }`}
              >
                {l.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
