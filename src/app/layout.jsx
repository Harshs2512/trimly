import { Inter } from "next/font/google";
import Script from "next/script";
import "./globals.css";
import Providers from "@/components/Providers";
import AppChrome from "@/components/AppChrome";
import ConsentBanner from "@/components/ConsentBanner";
import ChatbotMount from "@/components/chatbot/ChatbotMount";
import LeadCaptureMount from "@/components/leads/LeadCaptureMount";
import { getAppUrl } from "@/lib/appUrl";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

const APP_URL = getAppUrl();
const GA_ID = process.env.NEXT_PUBLIC_GA_ID;

export const viewport = {
  themeColor: "#006b75",
  width: "device-width",
  initialScale: 1,
};

export const metadata = {
  metadataBase: new URL(APP_URL),
  title: {
    default: "Book Barber & Salon Appointments Online in India | Trimlly",
    template: "%s | Trimlly",
  },
  description:
    "Book verified barbers and salons across India. Real-time slot booking, transparent INR prices, and instant confirmation in 15+ cities.",
  authors: [{ name: "Trimlly Team" }],
  creator: "Trimlly",
  openGraph: {
    type: "website",
    locale: "en_IN",
    url: APP_URL,
    title: "Trimlly: Book Barber & Salon Appointments Online in India",
    description:
      "Find and book verified barbers and salons near you. Real-time slots, INR pricing, instant confirmation.",
    siteName: "Trimlly",
    images: [
      {
        url: `${APP_URL}/og-image.jpg`,
        width: 1200,
        height: 630,
        alt: "Trimlly - Book Barber & Salon Appointments Online in India",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Trimlly: Book Barber & Salon Appointments Online in India",
    description:
      "Find and book verified barbers and salons near you. Real-time slots, INR pricing, instant confirmation.",
    images: [`${APP_URL}/og-image.jpg`],
  },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icon-192.png", type: "image/png", sizes: "192x192" },
      { url: "/icon-512.png", type: "image/png", sizes: "512x512" },
    ],
    shortcut: "/favicon.ico",
    apple: [
      { url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
    ],
  },
  // Google Search Console & Bing Webmaster Tools verification
  verification: {
    ...(process.env.NEXT_PUBLIC_GSC_VERIFICATION && {
      google: process.env.NEXT_PUBLIC_GSC_VERIFICATION,
    }),
    other: {
      "msvalidate.01": process.env.NEXT_PUBLIC_BING_VERIFICATION || "6B9135E0E46E0B1319D9DA703C2CD9DD",
    },
  },
};

export default function RootLayout({ children }) {
  const companyName =
    process.env.NEXT_PUBLIC_COMPANY_NAME || "Trimlly";

  // Organization + WebSite structured data (replaces the generic SoftwareApplication)
  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "Organization",
      name: companyName,
      url: APP_URL,
      logo: `${APP_URL}/logo.webp`,
      sameAs: (process.env.NEXT_PUBLIC_SOCIAL_LINKS || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    },
    {
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: "Trimlly",
      url: APP_URL,
      potentialAction: {
        "@type": "SearchAction",
        target: {
          "@type": "EntryPoint",
          urlTemplate: `${APP_URL}/barbers?search={search_term_string}`,
        },
        "query-input": "required name=search_term_string",
      },
    },
  ];

  return (
    <html lang="en-IN" className={inter.variable} suppressHydrationWarning>
      <head>
        <link
          rel="search"
          type="application/opensearchdescription+xml"
          title="Trimlly"
          href="/opensearch.xml"
        />
      </head>
      <body
        className={`${inter.className} bg-background text-foreground flex flex-col min-h-screen antialiased`}
      >
        <Providers>
          <AppChrome>{children}</AppChrome>
          <ConsentBanner />
          <ChatbotMount />
          <LeadCaptureMount />
        </Providers>

        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />

        {/* Google Analytics 4 — only loads when NEXT_PUBLIC_GA_ID is set */}
        {GA_ID && (
          <>
            <Script
              src={`https://www.googletagmanager.com/gtag/js?id=${GA_ID}`}
              strategy="afterInteractive"
            />
            <Script id="ga4-init" strategy="afterInteractive">
              {`
                window.dataLayer = window.dataLayer || [];
                function gtag(){dataLayer.push(arguments);}
                gtag('js', new Date());
                gtag('config', '${GA_ID}', { send_page_view: true });
              `}
            </Script>
          </>
        )}
      </body>
    </html>
  );
}
