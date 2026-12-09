import { AppLink as Link } from "@/components/AppLink";

export default function NotFound() {
  return (
    <div className="rounded-xl border border-line bg-sheet p-5">
      <p className="font-semibold text-ink">There is no page here.</p>
      <Link href="/" className="press mt-4 inline-flex h-10 items-center rounded-md bg-accent px-4 text-[14px] font-semibold text-accent-ink hover:bg-accent-hover">
        Go to the overview
      </Link>
    </div>
  );
}
