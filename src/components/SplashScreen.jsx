import React from 'react';
import VizoLogo from './VizoLogo';

export default function SplashScreen() {
  return (
    <div className="fixed inset-0 z-50 h-[100dvh] w-full overflow-hidden flex flex-col items-center justify-center bg-[#050505] px-6 select-none">
      <div className="animate-splash-in flex flex-col items-center gap-7">
        <div className="relative flex items-center justify-center">
          <VizoLogo
            variant="icon"
            className="w-24 h-24 aspect-square"
          />
        </div>

        {/* Pulso / barra de carga minimalista */}
        <div className="w-32 h-1 rounded-full bg-white/[0.08] overflow-hidden">
          <div className="w-1/2 h-full rounded-full bg-gradient-to-r from-[#10B981]/30 via-[#10B981] to-[#10B981]/30 animate-splash-bar shadow-[0_0_10px_rgba(16,185,129,0.6)]" />
        </div>
      </div>
    </div>
  );
}
