import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { COLOR_SCHEME_SCRIPT } from "../components/colorScheme";
import { Providers } from "../components/Providers";
import { SITE_DESCRIPTION } from "../components/site";

export const metadata: Metadata = {
  title: { default: "clientdb: Postgres, live in every client", template: "%s · clientdb" },
  description: SITE_DESCRIPTION,
  applicationName: "clientdb",
  openGraph: { type: "website", siteName: "clientdb", description: SITE_DESCRIPTION },
  twitter: { card: "summary_large_image" },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0a0a0a" },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: COLOR_SCHEME_SCRIPT }} />
      </head>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
