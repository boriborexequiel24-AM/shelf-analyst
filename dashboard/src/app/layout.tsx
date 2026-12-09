import type { Metadata, Viewport } from "next";
import { AppLink as Link } from "@/components/AppLink";
import { Suspense } from "react";
import { Nav } from "@/components/Nav";
import { PendingFrame } from "@/components/Pending";
import { ThemeToggle } from "@/components/ThemeToggle";
import { THEME_KEY } from "@/lib/theme";
import { isDemo } from "@/lib/data";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Shelf Analyst", template: "%s | Shelf Analyst" },
  description: "Sales, products, stock and customers for one Shopify store, with the reports Shelf Analyst sent.",
  robots: { index: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#14213d" },
    { media: "(prefers-color-scheme: dark)", color: "#101b33" },
  ],
};

// Runs before the first paint: the owner's saved pick, else the device's setting
// (followed live while there is no pick). No flash of the wrong theme.
const themeScript = `(function(){try{var k=${JSON.stringify(THEME_KEY)},m=matchMedia("(prefers-color-scheme: dark)"),r=document.documentElement;function a(){r.dataset.theme=localStorage.getItem(k)||(m.matches?"dark":"light")}a();m.addEventListener("change",a)}catch(e){}})()`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const demo = isDemo();
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-dvh antialiased">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-sheet focus:px-3 focus:py-2"
        >
          Skip to content
        </a>
        <PendingFrame>
          <header className="bar border-b border-bar-line bg-bar">
            <div className="mx-auto flex max-w-6xl flex-col gap-1 px-4 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-6">
              <div className="flex items-center justify-between">
                <Link href="/" className="flex h-11 items-center gap-2 text-[15px] font-semibold tracking-[-0.01em] text-bar-ink">
                  <Mark />
                  Shelf Analyst
                </Link>
                <ThemeToggle className="-mr-2 inline-flex sm:hidden" />
              </div>
              <div className="flex min-w-0 items-center gap-2">
                <Suspense>
                  <Nav />
                </Suspense>
                <ThemeToggle className="hidden sm:inline-flex" />
              </div>
            </div>
          </header>
          <main id="main" className="mx-auto max-w-6xl px-4 pb-16 pt-6 sm:px-6 sm:pt-8">
            {children}
          </main>
          <footer className="mx-auto max-w-6xl px-4 pb-10 text-[13px] text-ink-2 sm:px-6">
            {demo
              ? "Demo store: a fictional brand, every order synthetic. "
              : ""}
            Every number comes from the same SQL as the emails and Slack answers.
          </footer>
        </PendingFrame>
      </body>
    </html>
  );
}

function Mark() {
  // Three shelves, the middle one carrying the trend.
  return (
    <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
      <rect width="22" height="22" rx="5" fill="var(--accent)" />
      <path d="M5 7h12M5 11.5h12M5 16h12" stroke="var(--accent-ink)" strokeOpacity=".3" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M5 15l4-3.5 3 2L17 8" fill="none" stroke="var(--accent-ink)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
