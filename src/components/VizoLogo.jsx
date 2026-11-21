import React from 'react';

/**
 * Logotipo dual oficial de VIZO:
 * - variant="icon": isotipo cuadrado del cubo escáner verde esmeralda.
 * - variant="full": logotipo horizontal completo con tipografía VIZO (`/logo-vizo-full.png`).
 */
export default function VizoLogo({
  variant = 'icon',
  className,
  withWordmark = false,
}) {
  if (variant === 'full') {
    return (
      <img
        src="/logo-vizo-full.png"
        alt="VIZO"
        width={916}
        height={288}
        decoding="async"
        draggable={false}
        className={`${className || 'w-56 h-auto'} aspect-[916/288] object-contain select-none shrink-0`}
      />
    );
  }

  const iconSizeClass = withWordmark
    ? 'w-11 h-11 aspect-square shrink-0'
    : `${className || 'w-10 h-10'} aspect-square shrink-0`;

  const svg = (
    <svg
      viewBox="0 0 128 128"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={iconSizeClass}
      aria-label="VIZO"
      role="img"
    >
      {/* Esquinas de escáner */}
      <path
        d="M12 40V20C12 15.5817 15.5817 12 20 12H40"
        stroke="#10B981"
        strokeWidth="9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M88 12H108C112.418 12 116 15.5817 116 20V40"
        stroke="#10B981"
        strokeWidth="9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M116 88V108C116 112.418 112.418 116 108 116H88"
        stroke="#10B981"
        strokeWidth="9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M40 116H20C15.5817 116 12 112.418 12 108V88"
        stroke="#10B981"
        strokeWidth="9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />

      {/* Cubo isométrico central */}
      <polygon points="64,28 95,45 64,62 33,45" fill="#13C27B" />
      <polygon points="31,49 61,66 61,100 31,83" fill="#10B981" />
      <polygon points="97,49 67,66 67,100 97,83" fill="#059669" />
    </svg>
  );

  if (!withWordmark) return svg;

  return (
    <div className={`inline-flex items-center gap-3 ${className || ''}`}>
      {svg}
      <span className="text-2xl font-bold tracking-[0.22em] text-white">
        VIZO
      </span>
    </div>
  );
}
