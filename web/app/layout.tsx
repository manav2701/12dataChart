import './globals.css';
import type { Metadata } from 'next';
import { Inter, JetBrains_Mono } from 'next/font/google';

/**
 * Two typefaces, both self-hosted.
 *
 * `next/font` downloads them once at build time and serves them from our
 * own origin, so there is no runtime request to a font CDN, no layout
 * shift and no third-party on the critical path. It ships inside `next`:
 * nothing was added to package.json for this, which matters when the
 * brief's complaint is about bloated dependency trees.
 *
 * Inter for text, because it was drawn for screens at small sizes and its
 * digits are unambiguous. JetBrains Mono for numbers, because a price
 * column has to line up and a zero has to be a zero -- the previous stack
 * fell back to whatever monospace the machine had, which on Windows is
 * Consolas and on a phone is anybody's guess.
 */
const sans = Inter({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-sans',
  // Tabular figures everywhere a number can change under you.
  axes: ['opsz'],
});

const mono = JetBrains_Mono({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-mono',
  weight: ['400', '500'],
});

export const metadata: Metadata = {
  title: 'Horizon — Look Beyond the Line',
  description:
    'A new age of exploring financial charts. Real-time market charts '
    + 'rendered for humans, readable by agents.',
  // One SVG for the tab as well as the header: the mark is drawn from
  // shapes, not type, so it survives being scaled to 16 pixels.
  icons: { icon: [{ url: '/brand/icon.svg', type: 'image/svg+xml' }] },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
