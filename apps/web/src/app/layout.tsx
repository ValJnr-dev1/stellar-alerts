import type { Metadata } from "next";
import "./globals.css";
import { Providers } from "@/components/Providers";
import { OfflineRecoveryBanner } from "@/components/OfflineRecoveryBanner";

export const metadata: Metadata = {
  title: "Stellar Alerts — Real-Time Stellar Payment Tracker & Alert System",
  description:
    "Monitor your Stellar public wallets in real time. Receive instant payment alerts via Telegram, Email, and Webhooks with full transaction ledger history.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className="h-full antialiased dark overflow-x-hidden"
    >
      <body className="min-h-full flex flex-col bg-[#050508] text-gray-100 font-sans selection:bg-purple-500/30 overflow-x-hidden">
        <OfflineRecoveryBanner />
        <Providers>
          {children}
        </Providers>
      </body>
    </html>
  );
}
