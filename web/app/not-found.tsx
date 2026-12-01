import Link from "next/link";
import { SiteHeader } from "../components/SiteHeader";

export default function NotFound() {
  return (
    <>
      <SiteHeader />
      <main id="main" style={{ maxWidth: "36rem", margin: "0 auto", padding: "6rem 1.5rem", textAlign: "center" }}>
        <h1 style={{ fontSize: "2rem", fontWeight: 600 }}>Page not found</h1>
        <p style={{ marginTop: "1rem", opacity: 0.7 }}>
          That page doesn&rsquo;t exist. Try the <Link href="/docs" style={{ textDecoration: "underline" }}>docs</Link> or search with ⌘K.
        </p>
      </main>
    </>
  );
}
