import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { KitGallery } from "./kit-gallery";

export const metadata: Metadata = { title: "UI kit · gallery" };

/** Dev-only reference gallery for the shared UI kit (404 in production builds). */
export default function KitPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <KitGallery />;
}
