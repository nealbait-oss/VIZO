import React, { useState, useEffect } from 'react';
import {
  Share2,
  Check,
  Copy,
  ChevronDown,
  Store,
  Users,
  Trash2,
  AlertTriangle,
  X,
  ArrowLeft,
  Bell,
  BellOff,
  Code2,
  ExternalLink,
} from 'lucide-react';

const PUBLIC_REPO_URL = 'https://github.com/nealbait-oss/vizo-app';

const VincularTab = React.memo(function VincularTab({
  activeSpace,
  spaces = [],
  spaceNotifPrefs = {},
  onToggleSpaceNotifications,
  onSaveAllowedDomain,
  onDeleteSpace,
  onBack,
  showToast,
}) {
  const [sharedTeam, setSharedTeam] = useState(false);
  const [copiedStoreKey, setCopiedStoreKey] = useState(false);
  const [copiedScript, setCopiedScript] = useState(false);
  const [copiedServerUrl, setCopiedServerUrl] = useState(false);
  const [copiedPublicKey, setCopiedPublicKey] = useState(false);
  const [copiedRepoUrl, setCopiedRepoUrl] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [domainInput, setDomainInput] = useState(
    activeSpace?.allowed_domain || ''
  );
  const [savingDomain, setSavingDomain] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [confirmSpaceName, setConfirmSpaceName] = useState('');
  const [deletingSpace, setDeletingSpace] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  useEffect(() => {
    setDomainInput(activeSpace?.allowed_domain || '');
  }, [activeSpace?.id, activeSpace?.allowed_domain]);

  // URL fija del servidor (nunca window.location.origin, para que el APK no muestre localhost)
  const origin = (
    import.meta.env.VITE_VIZO_PUBLIC_URL || 'https://vizoapp.vercel.app'
  ).replace(/\/+$/, '');
  const publicKey = activeSpace?.public_key || '';
  const joinCode = activeSpace?.join_code || '';
  const scriptSnippet = `<script src="${origin}/vizo.js" data-key="${publicKey}"></script>`;

  const copyText = async (text) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
  };

  const handleShareTeamCode = async () => {
    if (!joinCode) return;
    if (navigator.share) {
      try {
        await navigator.share({
          title: `Unirse a ${activeSpace?.name || 'Almacén'} en VIZO`,
          text: `Usa el código ${joinCode} para entrar al almacén en VIZO.`,
        });
        return;
      } catch {
        // Fallback a copiar
      }
    }
    await copyText(joinCode);
    setSharedTeam(true);
    showToast?.('Código copiado');
    setTimeout(() => setSharedTeam(false), 2200);
  };

  const handleCopyStoreKey = async () => {
    if (!publicKey) return;
    await copyText(publicKey);
    setCopiedStoreKey(true);
    showToast?.('Llave de tienda copiada');
    setTimeout(() => setCopiedStoreKey(false), 2200);
  };

  const handleCopyServerUrl = async () => {
    await copyText(origin);
    setCopiedServerUrl(true);
    showToast?.('URL del servidor copiada');
    setTimeout(() => setCopiedServerUrl(false), 2200);
  };

  const handleCopyPublicKey = async () => {
    if (!publicKey) return;
    await copyText(publicKey);
    setCopiedPublicKey(true);
    showToast?.('Llave pública copiada');
    setTimeout(() => setCopiedPublicKey(false), 2200);
  };

  const handleCopyScript = async () => {
    if (!publicKey) return;
    await copyText(scriptSnippet);
    setCopiedScript(true);
    showToast?.('Enlace de tienda copiado');
    setTimeout(() => setCopiedScript(false), 2200);
  };

  const handleCopyRepoUrl = async () => {
    await copyText(PUBLIC_REPO_URL);
    setCopiedRepoUrl(true);
    showToast?.('Enlace del repositorio copiado');
    setTimeout(() => setCopiedRepoUrl(false), 2200);
  };

  const handleDomainSubmit = async (e) => {
    e.preventDefault();
    if (!activeSpace) return;
    setSavingDomain(true);
    try {
      await onSaveAllowedDomain(domainInput);
      showToast?.('Dominio web guardado');
    } finally {
      setSavingDomain(false);
    }
  };

  const isStoreConnected = Boolean(activeSpace?.allowed_domain);
  const warehouseList =
    Array.isArray(spaces) && spaces.length > 0
      ? spaces
      : activeSpace?.id
      ? [activeSpace]
      : [];

  return (
    <div className="space-y-4 pb-8">
      {onBack && (
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-2xl bg-[#121215] border border-white/[0.08] text-xs font-semibold text-white active:scale-95 transition"
          >
            <ArrowLeft className="w-4 h-4 text-[#10B981]" />
            <span>Volver</span>
          </button>
          <span className="text-xs font-semibold uppercase tracking-wider text-[#8E8E93]">
            Configuración y Tienda
          </span>
        </div>
      )}

      {/* Tarjeta de Configuración: Notificaciones independientes por almacén */}
      {warehouseList.length > 0 && (
        <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-6 space-y-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#10B981]">
              <Bell className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-white">
                Notificaciones por almacén
              </h2>
              <p className="text-xs text-[#8E8E93]">
                Elige de qué sucursales recibir alertas sonoras y push al instante
              </p>
            </div>
          </div>

          <div className="space-y-2">
            {warehouseList.map((sp) => {
              if (!sp?.id) return null;
              const isEnabled = spaceNotifPrefs?.[sp.id] !== false;
              const isCurrent = sp.id === activeSpace?.id;
              return (
                <div
                  key={sp.id}
                  className="flex items-center justify-between gap-3 px-3.5 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06]"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-sm font-semibold text-white truncate">
                        {sp.name || 'Almacén'}
                      </span>
                      {isCurrent && (
                        <span className="px-1.5 py-0.5 rounded-md bg-[#10B981]/15 border border-[#10B981]/30 text-[10px] font-semibold text-[#13C27B] shrink-0">
                          Actual
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 text-[11px] text-[#8E8E93]">
                      {sp.join_code && (
                        <span className="font-mono text-zinc-400">
                          {sp.join_code}
                        </span>
                      )}
                      {sp.join_code && <span>•</span>}
                      <span className="inline-flex items-center gap-1">
                        {isEnabled ? (
                          <span className="text-[#13C27B]">Alertas activas</span>
                        ) : (
                          <>
                            <BellOff className="w-3 h-3 text-[#8E8E93]" />
                            <span>Silenciado</span>
                          </>
                        )}
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={isEnabled}
                    aria-label={`Notificaciones de ${sp.name || 'almacén'}`}
                    onClick={() =>
                      onToggleSpaceNotifications?.(sp.id, !isEnabled)
                    }
                    className="shrink-0 min-h-[44px] inline-flex items-center pl-2"
                  >
                    <div
                      className={`w-11 h-6 rounded-full p-0.5 transition-colors ${
                        isEnabled ? 'bg-[#10B981]' : 'bg-zinc-700'
                      }`}
                    >
                      <div
                        className={`w-5 h-5 rounded-full bg-white shadow transition-transform ${
                          isEnabled ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Tarjeta 1 — Tu equipo */}
      <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#10B981]">
            <Users className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-white">Tu equipo</h2>
            <p className="text-xs text-[#8E8E93]">
              Comparte este código para que otros celulares entren a tu negocio
            </p>
          </div>
        </div>

        <div className="py-5 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-center">
          <span className="font-mono text-2xl font-bold tracking-[0.22em] text-white">
            {joinCode || '—'}
          </span>
        </div>

        <button
          type="button"
          disabled={!joinCode}
          onClick={handleShareTeamCode}
          className="w-full min-h-[46px] flex items-center justify-center gap-2 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] hover:border-white/[0.12] active:scale-[0.98] text-white font-semibold text-sm transition disabled:opacity-40"
        >
          {sharedTeam ? (
            <>
              <Check className="w-4 h-4 text-[#10B981]" />
              <span>Código copiado</span>
            </>
          ) : (
            <>
              <Share2 className="w-4 h-4 text-[#10B981]" />
              <span>Compartir código</span>
            </>
          )}
        </button>
      </div>

      {/* Tarjeta 2 — Tu tienda web */}
      <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-6 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#10B981]">
              <Store className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-white">
                Tu tienda web
              </h3>
              <p className="text-xs text-[#8E8E93]">
                Sincroniza tu catálogo y recibe pedidos al instante
              </p>
            </div>
          </div>

          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#10B981]/15 border border-[#10B981]/30 text-[#13C27B] text-xs font-medium shrink-0 shadow-[0_0_10px_rgba(16,185,129,0.15)]">
            <span className="w-1.5 h-1.5 rounded-full bg-[#13C27B]" />
            {isStoreConnected ? 'Conectado' : 'Listo para conectar'}
          </span>
        </div>

        {/* Credenciales de conexión: URL del servidor + Llave pública, listas para copiar */}
        <div className="space-y-3">
          {[
            {
              label: 'URL DEL SERVIDOR VIZO',
              value: origin,
              copied: copiedServerUrl,
              onCopy: handleCopyServerUrl,
              disabled: false,
            },
            {
              label: 'LLAVE PÚBLICA',
              value: publicKey,
              copied: copiedPublicKey,
              onCopy: handleCopyPublicKey,
              disabled: !publicKey,
            },
          ].map((field) => (
            <div key={field.label} className="space-y-1.5">
              <label className="block text-[10px] font-semibold tracking-wider text-[#8E8E93]">
                {field.label}
              </label>
              <div className="flex items-center gap-2 p-1.5 pl-3.5 rounded-2xl bg-[#1A1A1E] border border-white/[0.06]">
                <input
                  type="text"
                  readOnly
                  value={field.value || '—'}
                  onFocus={(e) => e.target.select()}
                  className="flex-1 min-w-0 bg-transparent font-mono text-xs text-white truncate focus:outline-none"
                />
                <button
                  type="button"
                  disabled={field.disabled}
                  onClick={field.onCopy}
                  aria-label={`Copiar ${field.label}`}
                  className="shrink-0 min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#121215] border border-white/[0.06] hover:border-white/[0.14] text-xs font-medium text-white transition disabled:opacity-40"
                >
                  {field.copied ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-[#10B981]" />
                      <span>Copiado</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5 text-[#10B981]" />
                      <span>Copiar</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          ))}
        </div>

        <button
          type="button"
          disabled={!publicKey}
          onClick={handleCopyStoreKey}
          className="w-full min-h-[46px] flex items-center justify-center gap-2 py-3 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-[0.98] text-black font-semibold text-sm shadow-[0_4px_16px_rgba(16,185,129,0.22)] transition disabled:opacity-40"
        >
          {copiedStoreKey ? (
            <>
              <Check className="w-4 h-4" />
              <span>Llave copiada</span>
            </>
          ) : (
            <>
              <Copy className="w-4 h-4" />
              <span>Copiar llave de tienda</span>
            </>
          )}
        </button>

        {/* Acordeón desplegable discreto: Opciones avanzadas */}
        <div className="pt-1">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="w-full min-h-[44px] flex items-center justify-between py-2 text-xs text-[#8E8E93] hover:text-white transition"
          >
            <span>Opciones avanzadas</span>
            <ChevronDown
              className={`w-4 h-4 transition-transform ${
                advancedOpen ? 'rotate-180' : ''
              }`}
            />
          </button>

          {advancedOpen && (
            <div className="mt-2 p-4 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] space-y-4 animate-sheet-up">
              <div className="space-y-2">
                <p className="text-xs text-[#8E8E93]">
                  Enlace directo para pegar en tu página web:
                </p>
                <button
                  type="button"
                  disabled={!publicKey}
                  onClick={handleCopyScript}
                  className="w-full min-h-[44px] flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl bg-[#121215] border border-white/[0.06] hover:border-white/[0.14] text-xs font-medium text-white transition"
                >
                  {copiedScript ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-[#10B981]" />
                      <span>Enlace de tienda copiado</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5 text-[#10B981]" />
                      <span>Copiar enlace de tienda</span>
                    </>
                  )}
                </button>
              </div>

              <form onSubmit={handleDomainSubmit} className="space-y-2">
                <label className="block text-xs text-[#8E8E93]">
                  Dominio de tu página web (opcional)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={domainInput}
                    onChange={(e) => setDomainInput(e.target.value)}
                    placeholder="mitienda.com"
                    className="flex-1 min-h-[44px] px-3.5 py-2.5 rounded-xl bg-[#121215] border border-white/[0.06] font-mono text-xs text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-1 focus:ring-[#10B981]"
                  />
                  <button
                    type="submit"
                    disabled={savingDomain}
                    className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#121215] border border-white/[0.06] hover:border-[#10B981]/40 text-xs font-semibold text-[#13C27B] transition shrink-0"
                  >
                    {savingDomain ? '...' : 'Guardar'}
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
      </div>

      {/* Tarjeta: Repositorio público para desarrolladores */}
      <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#10B981]">
            <Code2 className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-white">
              Repositorio público
            </h2>
            <p className="text-xs text-[#8E8E93]">
              Guía, código fuente y conector vizo.js para desarrolladores web
            </p>
          </div>
        </div>

        <p className="text-xs leading-relaxed text-[#A1A1AA]">
          Consulta la documentación y ejemplos listos para crear tiendas o páginas web y conectarlas en tiempo real con tu inventario y pedidos de VIZO.
        </p>

        <div className="flex items-center gap-2">
          <input
            type="text"
            readOnly
            value={PUBLIC_REPO_URL}
            className="flex-1 min-w-0 min-h-[44px] px-3.5 py-2.5 rounded-xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-xs text-white/90 focus:outline-none"
          />
          <button
            type="button"
            onClick={handleCopyRepoUrl}
            className="min-h-[44px] px-3.5 py-2.5 rounded-xl bg-[#1A1A1E] border border-white/[0.06] hover:border-white/[0.15] active:scale-95 text-xs font-medium text-white transition inline-flex items-center gap-1.5 shrink-0"
          >
            {copiedRepoUrl ? (
              <>
                <Check className="w-4 h-4 text-[#13C27B]" />
                <span className="text-[#13C27B]">Copiado</span>
              </>
            ) : (
              <>
                <Copy className="w-4 h-4 text-[#8E8E93]" />
                <span>Copiar</span>
              </>
            )}
          </button>
        </div>

        <a
          href={PUBLIC_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="w-full min-h-[46px] flex items-center justify-center gap-2 py-3 px-4 rounded-2xl bg-[#1A1A1E] border border-white/[0.08] hover:border-[#10B981]/40 active:scale-[0.99] text-sm font-semibold text-white transition"
        >
          <ExternalLink className="w-4 h-4 text-[#10B981]" />
          <span>Abrir repositorio en GitHub</span>
        </a>
      </div>

      {/* Zona discreta de administración del espacio activo */}
      {activeSpace?.id && onDeleteSpace && (
        <div className="pt-1">
          <button
            type="button"
            onClick={() => {
              setConfirmSpaceName('');
              setDeleteError('');
              setDeleteModalOpen(true);
            }}
            className="w-full min-h-[44px] flex items-center justify-center gap-2 py-3 px-4 rounded-2xl bg-[#121215] border border-red-500/20 hover:border-red-500/40 hover:bg-red-500/5 active:scale-[0.99] text-red-400/90 hover:text-red-400 text-xs font-semibold transition"
          >
            <Trash2 className="w-4 h-4" />
            <span>Eliminar espacio</span>
          </button>
        </div>
      )}

      {/* Modal de confirmación segura de eliminación de espacio */}
      {deleteModalOpen && activeSpace && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-5">
          <div className="w-full max-w-sm max-h-[90dvh] overflow-y-auto no-scrollbar rounded-3xl bg-[#121215] border border-white/[0.08] p-6 shadow-2xl space-y-4 animate-sheet-up">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-red-500/15 border border-red-500/25 flex items-center justify-center text-red-400 shrink-0">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-semibold text-white">
                    Eliminar espacio
                  </h3>
                  <p className="text-xs text-[#8E8E93]">
                    Esta acción no se puede deshacer
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={deletingSpace}
                onClick={() => setDeleteModalOpen(false)}
                aria-label="Cerrar"
                className="w-11 h-11 rounded-full bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#8E8E93] hover:text-white disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-2xl bg-red-500/10 border border-red-500/20 p-3.5 text-xs text-red-200/90 leading-relaxed">
              Se eliminarán de forma permanente todos los{' '}
              <strong className="text-white">productos</strong>,{' '}
              <strong className="text-white">huellas visuales</strong> y{' '}
              <strong className="text-white">pedidos</strong> asociados a{' '}
              <span className="font-semibold text-white">
                {activeSpace.name}
              </span>
              .
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (
                  deletingSpace ||
                  confirmSpaceName.trim() !== (activeSpace.name || '').trim()
                ) {
                  return;
                }
                setDeleteError('');
                setDeletingSpace(true);
                try {
                  await onDeleteSpace(activeSpace.id);
                  setDeleteModalOpen(false);
                } catch (err) {
                  setDeleteError(
                    err?.message || 'No se pudo eliminar el espacio.'
                  );
                } finally {
                  setDeletingSpace(false);
                }
              }}
              className="space-y-3.5"
            >
              <div className="space-y-1.5">
                <label className="block text-xs text-[#8E8E93]">
                  Escribe{' '}
                  <span className="font-mono font-semibold text-white">
                    {activeSpace.name}
                  </span>{' '}
                  para confirmar:
                </label>
                <input
                  type="text"
                  autoFocus
                  value={confirmSpaceName}
                  onChange={(e) => setConfirmSpaceName(e.target.value)}
                  placeholder={activeSpace.name}
                  className="w-full min-h-[44px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.08] text-sm text-white placeholder:text-[#8E8E93]/50 focus:outline-none focus:border-red-500/50 focus:ring-2 focus:ring-red-500/25"
                />
              </div>

              {deleteError && (
                <p className="text-xs text-red-400 leading-relaxed">
                  {deleteError}
                </p>
              )}

              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={deletingSpace}
                  onClick={() => setDeleteModalOpen(false)}
                  className="min-h-[46px] py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-xs font-semibold text-white hover:border-white/[0.15] transition disabled:opacity-50"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={
                    deletingSpace ||
                    confirmSpaceName.trim() !== (activeSpace.name || '').trim()
                  }
                  className="min-h-[46px] py-3 rounded-2xl bg-red-500 hover:bg-red-400 active:scale-[0.98] text-white text-xs font-semibold transition disabled:opacity-35 disabled:cursor-not-allowed"
                >
                  {deletingSpace ? 'Eliminando...' : 'Confirmar borrado'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
});

export default VincularTab;
