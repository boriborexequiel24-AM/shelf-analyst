import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { COOKIE, gateToken, sameText } from "@/lib/gate";

export const metadata = { title: "Sign in" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const safeNext = (v: unknown) => (typeof v === "string" && v.startsWith("/") && !v.startsWith("//") ? v : "/");

async function signIn(form: FormData) {
  "use server";
  const password = process.env.DASHBOARD_PASSWORD;
  const next = safeNext(form.get("next"));
  if (!password) redirect(next);
  const given = String(form.get("password") ?? "");
  if (!sameText(await gateToken(given), await gateToken(password))) {
    redirect(`/login?wrong=1&next=${encodeURIComponent(next)}`);
  }
  (await cookies()).set(COOKIE, await gateToken(password), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
  redirect(next);
}

export default async function Login({ searchParams }: Props) {
  const sp = await searchParams;
  const wrong = sp.wrong === "1";
  return (
    <div className="mx-auto mt-10 max-w-sm rounded-xl border border-line bg-sheet p-6">
      <h1 className="text-[22px] font-semibold tracking-[-0.01em] text-ink">Sign in</h1>
      <p className="mt-1 text-[14px] text-ink-2">Enter the dashboard password you were given.</p>
      <form action={signIn} className="mt-5 flex flex-col gap-3">
        <input type="hidden" name="next" value={safeNext(sp.next)} />
        <label className="flex flex-col gap-1 text-[13px] font-medium text-ink-2">
          Password
          <input
            name="password"
            type="password"
            required
            autoComplete="current-password"
            aria-invalid={wrong || undefined}
            aria-describedby={wrong ? "pw-error" : undefined}
            className="h-11 rounded-md border border-line bg-sheet px-3 text-[16px] text-ink aria-[invalid]:border-down"
          />
        </label>
        {wrong && (
          <p id="pw-error" className="text-[13px] text-down">
            That password is not right. Check it with whoever set up the dashboard.
          </p>
        )}
        <button type="submit" className="press h-11 rounded-md bg-accent text-[15px] font-semibold text-accent-ink hover:bg-accent-hover">
          Open the dashboard
        </button>
      </form>
    </div>
  );
}
