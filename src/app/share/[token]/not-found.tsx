import Link from "next/link";

export default function ShareNotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-canvas px-6 text-center text-ink">
      <h1 className="text-xl font-bold">This link isn’t active</h1>
      <p className="mt-1 text-muted">The author may have turned it off or deleted the draft.</p>
      <Link href="/" className="mt-5 text-sm text-accent hover:underline">Go to mykfully</Link>
    </main>
  );
}
