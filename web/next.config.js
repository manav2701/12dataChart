/** @type {import('next').NextConfig} */
module.exports = {
  output: 'export',
  // Emit `terminal/index.html` rather than `terminal.html`, so the Rust
  // server's ServeDir resolves /terminal/ without a route of its own.
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: false,
};
