import type { Metadata } from "next";
// Self-hosted fonts (Fontsource): next/font/google fetches from
// Google at build time and intermittently crashed Netlify builds.
import "@fontsource-variable/inter";
import "@fontsource-variable/outfit";
import { SupabaseProvider } from "@/contexts/SupabaseContext";
import { AuthProvider } from "@/contexts/AuthContext";
import OfflineBanner from "@/components/OfflineBanner";
import OrderAlert from "@/components/OrderAlert";
import "./globals.css";

export const metadata: Metadata = {
  title: "NextTable - Restaurant POS",
  description: "Modern Restaurant Management System",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="font-sans antialiased min-h-screen">
        <SupabaseProvider>
          <AuthProvider>
            {children}
            <OfflineBanner />
            <OrderAlert />
          </AuthProvider>
        </SupabaseProvider>
      </body>
    </html>
  );
}