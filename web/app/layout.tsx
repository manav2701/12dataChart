import './globals.css';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Aether — charts for people and agents',
  description: 'Real-time market charts rendered for humans, readable by agents.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
