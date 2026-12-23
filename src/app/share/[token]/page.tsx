import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SharedDraftView } from "@/components/share/SharedDraftView";
import { getDb } from "@/lib/db";
import { publicPageMetadata } from "@/lib/seo";
import { getSharedDraft } from "@/lib/shares";

export const dynamic = "force-dynamic";

// The same generic card for every link, so unfurls never show the draft's text or author.
const { openGraph, twitter, title, description } = publicPageMetadata(
  "Shared draft · mykfully",
  "Read this draft and leave feedback before it’s posted.",
  "/",
);
export const metadata: Metadata = {
  title,
  description,
  openGraph: { ...openGraph, url: undefined },
  twitter,
  robots: { index: false, follow: false },
};

export default async function SharePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const draft = await getSharedDraft(await getDb(), token);
  if (!draft) notFound();
  return <SharedDraftView token={token} draft={draft} />;
}
