import type { ReactNode } from 'react';

export const metadata = { title: '메시지 한 턴 데모' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ko">
      <body style={{ margin: 0 }}>{children}</body>
    </html>
  );
}
