// Uygulama ikonu (yuvarlatılmış kare). Marka kimliği gereken yerlerde kullanılır;
// hareketli pusula amblemi (Emblem) kadran/açılış/başlık gibi canlı yerlerde kalır.
export default function AppIcon({ size = 26, className = "" }) {
  return (
    <img
      className={`app-icon ${className}`.trim()}
      src="/app-icon.svg"
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable="false"
    />
  );
}
