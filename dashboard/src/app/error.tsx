"use client";

export default function Error({ reset }: { error: Error; reset: () => void }) {
  return (
    <div role="alert" className="rounded-xl border border-line bg-sheet p-5">
      <p className="font-semibold text-ink">The numbers could not be loaded.</p>
      <p className="mt-1 text-ink-2">The database did not answer. This is usually brief.</p>
      <button type="button" onClick={reset} className="press mt-4 h-10 rounded-md bg-accent px-4 text-[14px] font-semibold text-accent-ink hover:bg-accent-hover">
        Try again
      </button>
    </div>
  );
}
