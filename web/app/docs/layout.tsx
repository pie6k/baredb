import type { ReactNode } from "react";
import { DocsShell } from "../../components/docs/DocsShell";
import { SiteHeader } from "../../components/SiteHeader";
import { getNav } from "../../lib/docs";

export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <SiteHeader wide />
      <DocsShell nav={getNav()}>{children}</DocsShell>
    </>
  );
}
