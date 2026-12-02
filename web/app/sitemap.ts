import type { MetadataRoute } from "next";
import { SITE_URL } from "../components/site";
import { allSlugs } from "../lib/docs";

export default function sitemap(): MetadataRoute.Sitemap {
  const docs = allSlugs().map((slug) => {
    return { url: slug ? `${SITE_URL}/docs/${slug}` : `${SITE_URL}/docs` };
  });
  return [{ url: SITE_URL }, ...docs];
}
