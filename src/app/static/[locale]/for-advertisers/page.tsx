import Page from "@/app/[locale]/(marketing)/for-advertisers/page";
import { staticPage } from "../../static-page";

// Shows the publisher strip, which reads the catalog, so it is not built with
// the app (the build has no database) but rendered on the first request per
// locale and cached like the landing page (../page.tsx).
export { generateMetadata } from "@/app/[locale]/(marketing)/for-advertisers/page";

export const revalidate = 300;

export function generateStaticParams(): Array<{ locale: string }> {
  return [];
}

export default staticPage(Page);
