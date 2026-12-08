/**
 * Mori のロゴの木 (アプリのアイコンから背景の角丸を除いたもの)。色は currentColor。
 * 座標は scripts/gen-desktop-icons.mjs の TREE と同じ (0..100 に拡大し、木の外接矩形で切り出し)。
 */
export default function MoriMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="20 16 60 68" aria-hidden="true" fill="currentColor">
      <path d="M50 16L80 66H56.5V84H43.5V66H20Z" />
    </svg>
  );
}
