import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Supreme AI",
  description: "Supreme AI — a modern AI chat interface.",
  /**
   * Social preview images must be absolute URLs. Set NEXT_PUBLIC_SITE_URL to
   * your real domain before deploying, otherwise links shared from a hosted
   * build point at localhost.
   */
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000"),
  // Shown when the link is shared in WhatsApp, Slack, X, etc.
  openGraph: {
    title: "Supreme AI",
    description: "Supreme AI — a modern AI chat interface.",
    type: "website",
    images: [{ url: "/og-supreme-ai.png", width: 1200, height: 1200, alt: "Supreme AI" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "Supreme AI",
    description: "Supreme AI — a modern AI chat interface.",
    images: ["/og-supreme-ai.png"],
  },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full bg-canvas font-sans text-ink">{children}</body>
    </html>
  );
}
