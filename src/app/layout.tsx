import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "web-agent",
  description: "A live canvas web UI for agents built on the Claude Agent SDK",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="flex h-screen flex-col">
        {children}
        {/* App theme: the open session's theme (ThemeMenu points it at the session);
            empty for Classic and outside sessions.
            Last in <body> so it comes after Next's stylesheets and its
            :root variables win over globals.css. */}
        <link id="app-theme-css" rel="stylesheet" href="/api/themes/app-css" />
      </body>
    </html>
  );
}
