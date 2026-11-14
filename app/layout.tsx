import type { Metadata } from "next";
import "./globals.css";
import { AuthShell } from "@/components/auth/auth-shell";

// System font stack only, so no font is fetched from Google. Set on <body> because the
// unlayered `body { font-family }` rule in globals.css would override a value on <html>.
const systemFontStack = "Arial, Helvetica, sans-serif";

export const metadata: Metadata = {
  title: "SafetyXP",
  description: "Making compliance engaging for every employee.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full bg-[#f7f9fc] text-slate-900" style={{ fontFamily: systemFontStack }}>
        <AuthShell>{children}</AuthShell>
      </body>
    </html>
  );
}
