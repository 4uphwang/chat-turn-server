import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // gzip이 SSE 글자를 모아서 보내지 않게 끈다.
  compress: false,
};

export default nextConfig;
