import React, { useState } from 'react';
import {
  ChevronDown,
  Check,
  Plus,
  Users,
  LogOut,
  X,
  Settings,
  CloudOff,
  BellOff,
} from 'lucide-react';
import VizoLogo from './VizoLogo';

export default function HeaderSpaceSelector({
  spaces = [],
  activeSpace,
  onSelectSpace,
  onCreateSpace,
  onJoinSpace,
  onSignOut,
  updateAvailable = false,
  isUpdating = false,
  onApplyUpdate,
  pendingOfflineCount = 0,
  onSyncOfflineNow,
  onOpenVincular,
  isVincularActive = false,
  spaceNotifPrefs = {},
  maxSpaces = 3,
}) {
  const [sheetOpen, setSheetOpen] = useState(false);
  const [modalMode, setModalMode] = useState(null); // 'create' | 'join' | null
  const [nameInput, setNameInput] = useState('');
  const [joinCodeInput, setJoinCodeInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const isAtSpaceLimit = spaces.length >= maxSpaces;

  const openCreateModal = () => {
    setSheetOpen(false);
    setErrorMsg('');
    setNameInput('');
    setModalMode('create');
  };

  const openJoinModal = () => {
    setSheetOpen(false);
    setErrorMsg('');
    setJoinCodeInput('');
    setModalMode('join');
  };

  const handleCreateSubmit = async (e) => {
    e.preventDefault();
    setErrorMsg('');
    if (!nameInput.trim()) {
      setErrorMsg('Escribe el nombre de tu negocio.');
      return;
    }
    setSubmitting(true);
    try {
      await onCreateSpace({
        name: nameInput.trim(),
        location: 'Principal',
      });
      setModalMode(null);
    } catch (err) {
      setErrorMsg(err?.message || 'No se pudo crear el almacén.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleJoinSubmit = async (e) => {
    e.preventDefault();
    setErrorMsg('');
    if (!joinCodeInput.trim()) {
      setErrorMsg('Escribe el código de equipo.');
      return;
    }
    setSubmitting(true);
    try {
      await onJoinSpace({
        joinCode: joinCodeInput.trim().toUpperCase(),
      });
      setModalMode(null);
    } catch (err) {
      setErrorMsg(err?.message || 'Código no encontrado.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <header className="sticky top-0 z-30 bg-[#050505]/95 border-b border-white/[0.06] px-5 pt-[calc(0.85rem+env(safe-area-inset-top,0px))] pb-3">
        <div className="flex items-center justify-between gap-3">
          {/* Izquierda: Isotipo VIZO nítido + selector de almacén */}
          <button
            type="button"
            onClick={() => setSheetOpen((v) => !v)}
            className="flex items-center gap-3 min-w-0 min-h-[44px] group text-left active:opacity-80 transition"
          >
            <div className="w-9 h-9 rounded-xl bg-[#121215] border border-white/[0.08] flex items-center justify-center overflow-hidden shrink-0 shadow-sm">
              <VizoLogo className="w-6 h-6" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[15px] font-semibold text-white truncate">
                  {activeSpace?.name || 'Mi Negocio'}
                </span>
                <ChevronDown
                  className={`w-4 h-4 text-[#8E8E93] transition-transform shrink-0 ${
                    sheetOpen ? 'rotate-180 text-[#10B981]' : ''
                  }`}
                />
              </div>
              {activeSpace?.join_code && (
                <span className="block text-[10px] font-mono tracking-wider text-[#10B981]/90">
                  {activeSpace.join_code}
                </span>
              )}
            </div>
          </button>

          {/* Derecha: Pendientes offline, actualización y acceso a Tienda / Equipo */}
          <div className="flex items-center gap-2 shrink-0">
            {pendingOfflineCount > 0 && (
              <button
                type="button"
                onClick={onSyncOfflineNow}
                aria-label="Sincronizar cambios offline"
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-2xl bg-amber-500/15 border border-amber-400/35 text-amber-300 text-xs font-mono font-bold transition active:scale-95"
              >
                <CloudOff className="w-3.5 h-3.5 shrink-0" />
                <span>{pendingOfflineCount}</span>
              </button>
            )}

            {updateAvailable && (
              <button
                type="button"
                onClick={onApplyUpdate}
                disabled={isUpdating}
                className="min-h-[44px] px-3 py-2 rounded-2xl bg-[#10B981]/15 border border-[#10B981]/30 hover:bg-[#10B981]/25 text-[#13C27B] text-xs font-semibold transition active:scale-95"
              >
                {isUpdating ? 'Actualizando...' : 'Actualizar'}
              </button>
            )}

            <button
              type="button"
              onClick={onOpenVincular}
              aria-label="Configuración y tienda"
              className={`w-11 h-11 rounded-2xl border flex items-center justify-center transition active:scale-95 ${
                isVincularActive
                  ? 'bg-[#10B981]/15 border-[#10B981]/40 text-[#10B981]'
                  : 'bg-[#121215] border-white/[0.08] text-zinc-300 hover:text-white'
              }`}
            >
              <Settings className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Selector desplegable limpio de negocios */}
        {sheetOpen && (
          <div className="mt-3 p-3 rounded-3xl bg-[#121215] border border-white/[0.08] shadow-2xl space-y-2 animate-sheet-up">
            <div className="flex items-center justify-between px-2 pt-0.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[#8E8E93]">
                Tus almacenes
              </span>
              <span
                className={`font-mono text-[11px] font-semibold ${
                  isAtSpaceLimit ? 'text-amber-300' : 'text-[#13C27B]'
                }`}
              >
                {spaces.length}/{maxSpaces}
              </span>
            </div>

            <div className="max-h-52 overflow-y-auto space-y-1">
              {spaces.map((space) => {
                const isSelected = activeSpace?.id === space.id;
                const isMuted = spaceNotifPrefs?.[space.id] === false;
                return (
                  <button
                    key={space.id}
                    type="button"
                    onClick={() => {
                      onSelectSpace(space);
                      setSheetOpen(false);
                    }}
                    className={`w-full min-h-[44px] flex items-center justify-between px-3.5 py-2.5 rounded-2xl text-left transition ${
                      isSelected
                        ? 'bg-[#1A1A1E] border border-white/[0.08] text-white'
                        : 'text-[#8E8E93] hover:text-white hover:bg-[#1A1A1E]/60'
                    }`}
                  >
                    <div className="min-w-0 pr-2">
                      <span className="block text-sm font-medium truncate">
                        {space.name}
                      </span>
                      {space.join_code && (
                        <span className="block text-[10px] font-mono text-[#8E8E93]">
                          {space.join_code}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {isMuted && (
                        <BellOff
                          aria-label="Notificaciones desactivadas"
                          className="w-3.5 h-3.5 text-[#8E8E93]/75"
                        />
                      )}
                      {isSelected && (
                        <Check className="w-4 h-4 text-[#10B981]" />
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="pt-1.5 grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={isAtSpaceLimit}
                onClick={openCreateModal}
                className="min-h-[44px] flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] hover:border-white/[0.12] text-white text-xs font-medium transition active:scale-[0.98] disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Plus className="w-3.5 h-3.5 text-[#10B981]" />
                <span>Nuevo almacén</span>
              </button>
              <button
                type="button"
                disabled={isAtSpaceLimit}
                onClick={openJoinModal}
                className="min-h-[44px] flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] hover:border-white/[0.12] text-white text-xs font-medium transition active:scale-[0.98] disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Users className="w-3.5 h-3.5 text-[#10B981]" />
                <span>Unirse con código</span>
              </button>
            </div>

            {isAtSpaceLimit && (
              <p className="text-[11px] text-amber-300/90 text-center px-2 pt-0.5">
                Límite alcanzado: máximo {maxSpaces} almacenes por usuario.
              </p>
            )}

            <button
              type="button"
              onClick={() => {
                setSheetOpen(false);
                onSignOut();
              }}
              className="w-full min-h-[44px] flex items-center justify-center gap-1.5 py-2.5 rounded-2xl text-xs text-[#8E8E93] hover:text-red-400 transition"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Cerrar sesión</span>
            </button>
          </div>
        )}
      </header>

      {/* Modal limpio: Crear mi almacén / Unirse con código */}
      {modalMode && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-5">
          <div className="w-full max-w-sm max-h-[90dvh] overflow-y-auto no-scrollbar rounded-3xl bg-[#121215] border border-white/[0.08] p-6 shadow-2xl space-y-4 animate-sheet-up">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">
                {modalMode === 'create'
                  ? 'Crear mi almacén'
                  : 'Unirse a un equipo'}
              </h3>
              <button
                type="button"
                onClick={() => setModalMode(null)}
                aria-label="Cerrar"
                className="w-11 h-11 rounded-full bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#8E8E93] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {modalMode === 'create' ? (
              <form onSubmit={handleCreateSubmit} className="space-y-4">
                <input
                  type="text"
                  required
                  autoFocus
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder="Nombre de tu negocio (ej. Almacén Central)"
                  className="w-full min-h-[46px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                />

                {errorMsg && (
                  <p className="text-xs text-red-400">{errorMsg}</p>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full min-h-[48px] py-3.5 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-[0.98] text-black font-semibold text-sm transition"
                >
                  {submitting ? 'Creando...' : 'Crear mi almacén'}
                </button>
              </form>
            ) : (
              <form onSubmit={handleJoinSubmit} className="space-y-4">
                <input
                  type="text"
                  required
                  autoFocus
                  value={joinCodeInput}
                  onChange={(e) => setJoinCodeInput(e.target.value.toUpperCase())}
                  placeholder="Código de equipo (ej. ALM-4821)"
                  className="w-full min-h-[46px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-center font-mono text-base font-semibold tracking-wider text-white placeholder:text-[#8E8E93] placeholder:font-sans placeholder:font-normal placeholder:tracking-normal focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                />

                {errorMsg && (
                  <p className="text-xs text-red-400 text-center">{errorMsg}</p>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full min-h-[48px] py-3.5 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-[0.98] text-black font-semibold text-sm transition"
                >
                  {submitting ? 'Conectando...' : 'Entrar al almacén'}
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </>
  );
}
