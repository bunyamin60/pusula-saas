import type { Metadata } from "next";
import { HeadFootballEntry } from "@/components/HeadFootballGame";

export const metadata: Metadata = { title: "Kafa Topu · Kafe Derbisi", robots: { index: false, follow: false } };

export default async function HeadFootballPage({ params }: { params: Promise<{ tenant: string }> }) {
  const { tenant } = await params;
  return <HeadFootballEntry tenantId={tenant.toLowerCase()} />;
}
