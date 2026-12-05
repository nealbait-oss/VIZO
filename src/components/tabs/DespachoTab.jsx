import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import {
  MoreHorizontal,
  ShoppingBag,
  ArrowDownLeft,
  ArrowUpRight,
  Clock,
  Phone,
  Copy,
  Check,
  MessageCircle,
  MapPin,
  Truck,
  Store,
  CreditCard,
  FileText,
} from 'lucide-react';
import { getTodayActivitySummary } from '../../lib/activityLog';
import { extractOrderFullDetails } from '../../utils/orderDetails';

async function copyOrderField(text) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      return true;
    } catch {
      return false;
    }
  }
}

function formatRelativeTime(isoString) {
  if (!isoString) return 'Ahora';
  const diffSec = Math.max(
    0,
    Math.floor((Date.now() - new Date(isoString).getTime()) / 1000)
  );
  if (diffSec < 60) return 'Hace unos segundos';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Hace ${diffMin} min`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `Hace ${diffHours} h`;
  const diffDays = Math.floor(diffHours / 24);
  return `Hace ${diffDays} d`;
}

const ACTION_CONFIG = {
  Pendiente: {
    nextStatus: 'Preparando',
    buttonLabel: 'Empezar a preparar',
    pillText: 'Nuevo pedido',
    pillStyle:
      'bg-[#10B981]/15 border border-[#10B981]/35 text-[#13C27B] shadow-[0_0_12px_rgba(16,185,129,0.18)]',
  },
  Preparando: {
    nextStatus: 'Enviado',
    buttonLabel: 'Marcar enviado',
    pillText: 'Preparando',
    pillStyle:
      'bg-amber-500/15 border border-amber-400/30 text-amber-300 shadow-[0_0_12px_rgba(245,158,11,0.14)]',
  },
  Enviado: {
    nextStatus: 'Entregado',
    buttonLabel: 'Confirmar entrega',
    pillText: 'En camino',
    pillStyle:
      'bg-sky-500/15 border border-sky-400/30 text-sky-300 shadow-[0_0_12px_rgba(56,189,248,0.14)]',
  },
};

function parseOrderItems(rawItems) {
  if (Array.isArray(rawItems)) return rawItems;
  if (typeof rawItems === 'string') {
    try {
      const parsed = JSON.parse(rawItems);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

const OrderCard = React.memo(function OrderCard({
  order,
  isMenuOpen,
  onToggleMenu,
  onAdvance,
  onCancel,
  showToast,
}) {
  const [copiedField, setCopiedField] = useState(null); // 'phone' | 'address' | null
  const currentStatus = order.status || 'Pendiente';
  const actionCfg = ACTION_CONFIG[currentStatus];
  const items = useMemo(() => parseOrderItems(order.items), [order.items]);
  const details = useMemo(() => extractOrderFullDetails(order), [order]);

  const handleCopy = async (fieldKey, text, label) => {
    const ok = await copyOrderField(text);
    if (ok) {
      setCopiedField(fieldKey);
      showToast?.(`${label} copiado`);
      setTimeout(() => {
        setCopiedField((prev) => (prev === fieldKey ? null : prev));
      }, 1800);
    }
  };

  return (
    <div className="vizo-list-card relative bg-[#121215] border border-white/[0.08] rounded-3xl p-5 space-y-3.5 transition-colors">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            {order.order_code && (
              <span className="px-2 py-0.5 rounded-lg bg-[#1A1A1E] border border-white/[0.07] font-mono text-[11px] font-semibold tracking-wider text-[#13C27B]">
                {order.order_code}
              </span>
            )}
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[10px] font-semibold ${
                details.deliveryModeKey === 'delivery'
                  ? 'bg-sky-500/15 border-sky-400/25 text-sky-300'
                  : 'bg-[#1A1A1E] border-white/[0.08] text-zinc-300'
              }`}
            >
              {details.deliveryModeKey === 'delivery' ? (
                <Truck className="w-3 h-3" />
              ) : (
                <Store className="w-3 h-3" />
              )}
              <span>{details.deliveryModeLabel}</span>
            </span>
          </div>

          <h3 className="text-base font-semibold text-white truncate">
            {details.customerName}
          </h3>
          <p className="text-xs text-[#8E8E93]">
            {formatRelativeTime(order.created_at)}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {actionCfg ? (
            <span
              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold ${actionCfg.pillStyle}`}
            >
              {actionCfg.pillText}
            </span>
          ) : (
            <span
              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
                currentStatus === 'Entregado'
                  ? 'bg-[#10B981]/15 border-[#10B981]/30 text-[#13C27B]'
                  : 'bg-red-500/15 border-red-500/30 text-red-400'
              }`}
            >
              {currentStatus}
            </span>
          )}

          {currentStatus !== 'Anulado' && currentStatus !== 'Entregado' && (
            <div className="relative">
              <button
                type="button"
                onClick={() => onToggleMenu(order.id)}
                aria-label="Opciones del pedido"
                className="w-11 h-11 rounded-full bg-[#1A1A1E] border border-white/[0.06] hover:border-white/[0.12] flex items-center justify-center text-[#8E8E93] hover:text-white transition active:scale-95"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>

              {isMenuOpen && (
                <div className="absolute right-0 mt-1.5 w-40 rounded-2xl bg-[#1A1A1E] border border-white/[0.08] p-1.5 shadow-2xl z-20 animate-sheet-up">
                  <button
                    type="button"
                    onClick={() => onCancel(order.id)}
                    className="w-full min-h-[44px] text-left px-3 py-2 rounded-xl text-xs font-medium text-red-400 hover:bg-red-500/10 transition"
                  >
                    Anular pedido
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Bloque completo de Contacto, Entrega, Pago y Notas para despacho sin abrir la web */}
      {(details.phone ||
        details.address ||
        details.district ||
        details.reference ||
        details.paymentMethod ||
        details.notes) && (
        <div className="rounded-2xl bg-[#1A1A1E]/85 border border-white/[0.06] p-3.5 space-y-2.5 text-xs">
          {details.phone && (
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0 text-zinc-200">
                <Phone className="w-3.5 h-3.5 text-[#10B981] shrink-0" />
                <span className="font-mono font-medium truncate">
                  {details.phone}
                </span>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    handleCopy('phone', details.phone, 'Teléfono')
                  }
                  aria-label="Copiar teléfono"
                  className="min-h-[34px] px-2.5 py-1 rounded-xl bg-[#121215] border border-white/[0.08] hover:border-white/[0.18] inline-flex items-center gap-1 text-[11px] font-medium text-zinc-200 active:scale-95 transition"
                >
                  {copiedField === 'phone' ? (
                    <Check className="w-3 h-3 text-[#10B981]" />
                  ) : (
                    <Copy className="w-3 h-3 text-[#8E8E93]" />
                  )}
                  <span>{copiedField === 'phone' ? 'Copiado' : 'Copiar'}</span>
                </button>

                {details.whatsappUrl && (
                  <a
                    href={details.whatsappUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="Abrir WhatsApp"
                    className="min-h-[34px] px-2.5 py-1 rounded-xl bg-[#10B981]/15 border border-[#10B981]/35 hover:bg-[#10B981]/25 inline-flex items-center gap-1 text-[11px] font-semibold text-[#13C27B] active:scale-95 transition"
                  >
                    <MessageCircle className="w-3 h-3" />
                    <span>WhatsApp</span>
                  </a>
                )}
              </div>
            </div>
          )}

          {(details.address || details.district || details.reference) && (
            <div className="flex items-start justify-between gap-2 pt-1.5 border-t border-white/[0.05]">
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <MapPin className="w-3.5 h-3.5 text-sky-300 shrink-0 mt-0.5" />
                <div className="min-w-0 space-y-0.5 leading-relaxed">
                  {details.address && (
                    <p className="text-zinc-100 font-medium break-words">
                      {details.address}
                    </p>
                  )}
                  {(details.district || details.reference) && (
                    <p className="text-[11px] text-[#8E8E93] break-words">
                      {details.district ? `${details.district}` : ''}
                      {details.district && details.reference ? ' • ' : ''}
                      {details.reference ? `Ref: ${details.reference}` : ''}
                    </p>
                  )}
                </div>
              </div>

              {details.fullCopyAddress && (
                <button
                  type="button"
                  onClick={() =>
                    handleCopy('address', details.fullCopyAddress, 'Dirección')
                  }
                  aria-label="Copiar dirección"
                  className="shrink-0 min-h-[34px] px-2.5 py-1 rounded-xl bg-[#121215] border border-white/[0.08] hover:border-white/[0.18] inline-flex items-center gap-1 text-[11px] font-medium text-zinc-200 active:scale-95 transition"
                >
                  {copiedField === 'address' ? (
                    <Check className="w-3 h-3 text-[#10B981]" />
                  ) : (
                    <Copy className="w-3 h-3 text-[#8E8E93]" />
                  )}
                  <span>
                    {copiedField === 'address' ? 'Copiada' : 'Copiar'}
                  </span>
                </button>
              )}
            </div>
          )}

          {(details.paymentMethod || details.transactionCode || details.notes) && (
            <div className="pt-1.5 border-t border-white/[0.05] space-y-1.5">
              {(details.paymentMethod || details.transactionCode) && (
                <div className="flex items-center gap-2 text-zinc-300 flex-wrap">
                  <CreditCard className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                  <span>
                    {details.paymentMethod || 'Pago'}
                    {details.transactionCode
                      ? ` • Op: ${details.transactionCode}`
                      : ''}
                  </span>
                </div>
              )}

              {details.notes && (
                <div className="flex items-start gap-2 text-zinc-300">
                  <FileText className="w-3.5 h-3.5 text-[#8E8E93] shrink-0 mt-0.5" />
                  <p className="text-[11px] text-zinc-200/90 break-words">
                    {details.notes}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="flex items-end justify-between gap-4 pt-1 border-t border-white/[0.05]">
        <div className="space-y-1 min-w-0 flex-1 pt-2">
          {items.map((item, idx) => {
            const qty = Number(item.qty ?? item.quantity ?? 1);
            return (
              <p
                key={`${order.id}_${idx}`}
                className="text-sm text-zinc-200 truncate"
              >
                <span className="font-mono text-[#10B981] mr-1.5">{qty}×</span>
                {item.name}
              </p>
            );
          })}
        </div>

        <div className="text-right shrink-0 pt-2">
          <span className="block text-[10px] uppercase tracking-wider text-[#8E8E93]">
            Total
          </span>
          <span className="font-mono text-xl font-bold text-white tracking-tight">
            S/ {Number(order.total || 0).toFixed(2)}
          </span>
        </div>
      </div>

      {actionCfg && (
        <button
          type="button"
          onClick={() => onAdvance(order)}
          className="w-full min-h-[46px] py-3 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-[0.98] text-black font-semibold text-sm shadow-[0_4px_16px_rgba(16,185,129,0.22)] transition"
        >
          {actionCfg.buttonLabel}
        </button>
      )}
    </div>
  );
});

const INITIAL_RENDER_BATCH = 40;

const SOURCE_LABELS = {
  scanner: 'Escáner',
  almacen: 'Inventario',
  despacho: 'Pedido Web',
  undo: 'Deshacer',
};

function formatTimeShort(ts) {
  if (!ts) return '--:--';
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '--:--';
  }
}

const DespachoTab = React.memo(function DespachoTab({
  orders = [],
  activityEntries = [],
  onUpdateStatus,
  showToast,
}) {
  const [sectionMode, setSectionMode] = useState('orders'); // 'orders' | 'activity'
  const [tabView, setTabView] = useState('pending'); // 'pending' | 'completed'
  const [openMenuId, setOpenMenuId] = useState(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_RENDER_BATCH);
  const loadMoreRef = useRef(null);

  const activitySummary = useMemo(
    () => getTodayActivitySummary(activityEntries),
    [activityEntries]
  );

  const pendingOrders = useMemo(
    () =>
      orders.filter(
        (o) =>
          o.status === 'Pendiente' ||
          o.status === 'Preparando' ||
          o.status === 'Enviado'
      ),
    [orders]
  );

  const completedOrders = useMemo(
    () =>
      orders.filter(
        (o) => o.status === 'Entregado' || o.status === 'Anulado'
      ),
    [orders]
  );

  const displayedOrders = useMemo(
    () => (tabView === 'pending' ? pendingOrders : completedOrders),
    [tabView, pendingOrders, completedOrders]
  );

  useEffect(() => {
    setVisibleCount(INITIAL_RENDER_BATCH);
  }, [tabView]);

  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!sentinel || visibleCount >= displayedOrders.length) return undefined;

    if (typeof IntersectionObserver !== 'function') {
      setVisibleCount(displayedOrders.length);
      return undefined;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) =>
            Math.min(displayedOrders.length, prev + INITIAL_RENDER_BATCH)
          );
        }
      },
      { rootMargin: '240px 0px' }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [visibleCount, displayedOrders.length]);

  const visibleOrders = useMemo(
    () => displayedOrders.slice(0, visibleCount),
    [displayedOrders, visibleCount]
  );

  const handleToggleMenu = useCallback((orderId) => {
    setOpenMenuId((prev) => (prev === orderId ? null : orderId));
  }, []);

  const handleAdvance = useCallback(
    (order) => {
      const cfg = ACTION_CONFIG[order.status || 'Pendiente'];
      if (!cfg) return;
      onUpdateStatus?.(order.id, cfg.nextStatus);
    },
    [onUpdateStatus]
  );

  const handleCancelOrder = useCallback(
    (orderId) => {
      setOpenMenuId(null);
      onUpdateStatus?.(orderId, 'Anulado');
    },
    [onUpdateStatus]
  );

  return (
    <div className="space-y-4 pb-8">
      {/* Selector superior: Pedidos Web vs Actividad de Hoy */}
      <div className="grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-[#121215] border border-white/[0.08]">
        <button
          type="button"
          onClick={() => setSectionMode('orders')}
          className={`min-h-[46px] px-3 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition ${
            sectionMode === 'orders'
              ? 'bg-[#1A1A1E] text-white border border-white/[0.08]'
              : 'text-[#8E8E93] hover:text-white'
          }`}
        >
          <span>Pedidos Web</span>
          {pendingOrders.length > 0 && (
            <span className="px-1.5 py-0.5 rounded-full bg-[#10B981]/20 text-[#13C27B] font-mono text-[11px]">
              {pendingOrders.length}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setSectionMode('activity')}
          className={`min-h-[46px] px-3 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition ${
            sectionMode === 'activity'
              ? 'bg-[#1A1A1E] text-white border border-white/[0.08]'
              : 'text-[#8E8E93] hover:text-white'
          }`}
        >
          <span>Actividad de Hoy</span>
          {activitySummary.movementsCount > 0 && (
            <span className="px-1.5 py-0.5 rounded-full bg-white/[0.08] text-zinc-200 font-mono text-[11px]">
              {activitySummary.movementsCount}
            </span>
          )}
        </button>
      </div>

      {sectionMode === 'activity' ? (
        <div className="space-y-4">
          {/* Resumen diario Entradas vs Salidas */}
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-[#121215] border border-[#10B981]/25 rounded-3xl p-4 space-y-1">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#13C27B]">
                <ArrowDownLeft className="w-3.5 h-3.5" />
                <span>Entradas hoy</span>
              </div>
              <p className="font-mono text-2xl font-bold text-white">
                +{activitySummary.totalInUnits}
              </p>
            </div>

            <div className="bg-[#121215] border border-amber-400/25 rounded-3xl p-4 space-y-1">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-amber-300">
                <ArrowUpRight className="w-3.5 h-3.5" />
                <span>Salidas hoy</span>
              </div>
              <p className="font-mono text-2xl font-bold text-white">
                -{activitySummary.totalOutUnits}
              </p>
            </div>
          </div>

          {activitySummary.entriesToday.length === 0 ? (
            <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-10 text-center space-y-2">
              <div className="w-12 h-12 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center mx-auto text-[#8E8E93]">
                <Clock className="w-5 h-5" />
              </div>
              <p className="text-base font-semibold text-white">
                Sin movimientos hoy
              </p>
              <p className="text-xs text-[#8E8E93] max-w-[240px] mx-auto">
                Cada entrada, salida rápida o despacho de pedido quedará anotado aquí en tiempo real.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {activitySummary.entriesToday.map((item) => {
                const isIn = Number(item.delta) > 0;
                const formattedDelta = isIn
                  ? `+${item.delta}`
                  : `${item.delta}`;
                return (
                  <div
                    key={item.id}
                    className="vizo-list-card flex items-center justify-between gap-3 bg-[#121215] border border-white/[0.08] rounded-2xl px-4 py-3"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="text-sm font-semibold text-white truncate">
                        {item.productName || 'Producto'}
                      </p>
                      <div className="flex items-center gap-2 text-[11px] text-[#8E8E93]">
                        <span className="font-mono">
                          {formatTimeShort(item.timestamp)}
                        </span>
                        <span>•</span>
                        <span>
                          {item.note ||
                            SOURCE_LABELS[item.source] ||
                            'Inventario'}
                        </span>
                        {item.offlinePending && (
                          <span className="text-amber-300 font-medium">
                            (offline)
                          </span>
                        )}
                      </div>
                    </div>

                    <span
                      className={`shrink-0 px-3 py-1 rounded-xl font-mono text-sm font-bold border ${
                        isIn
                          ? 'bg-[#10B981]/15 border-[#10B981]/30 text-[#13C27B]'
                          : 'bg-amber-500/15 border-amber-400/30 text-amber-300'
                      }`}
                    >
                      {formattedDelta}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Sub-filtro de pedidos: Por entregar y Completados */}
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex p-1 rounded-2xl bg-[#121215] border border-white/[0.08]">
              <button
                type="button"
                onClick={() => setTabView('pending')}
                className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-semibold transition ${
                  tabView === 'pending'
                    ? 'bg-[#1A1A1E] text-white shadow-sm border border-white/[0.06]'
                    : 'text-[#8E8E93] hover:text-white'
                }`}
              >
                Por entregar
                {pendingOrders.length > 0 && (
                  <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-[#10B981]/20 text-[#13C27B] font-mono text-[11px]">
                    {pendingOrders.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setTabView('completed')}
                className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-semibold transition ${
                  tabView === 'completed'
                    ? 'bg-[#1A1A1E] text-white shadow-sm border border-white/[0.06]'
                    : 'text-[#8E8E93] hover:text-white'
                }`}
              >
                Completados
              </button>
            </div>
          </div>

          {/* Estado vacío real o lista de pedidos reales */}
          {displayedOrders.length === 0 ? (
            <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-10 text-center space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center mx-auto text-[#8E8E93]">
                <ShoppingBag className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <p className="text-base font-semibold text-white">
                  {tabView === 'pending'
                    ? 'No hay pedidos pendientes'
                    : 'Aún no hay pedidos completados'}
                </p>
                <p className="text-xs text-[#8E8E93] max-w-[240px] mx-auto">
                  {tabView === 'pending'
                    ? 'Cuando un cliente compre en tu tienda web vinculada, aparecerá aquí en tiempo real.'
                    : 'Aquí verás el historial de entregas realizadas.'}
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-3.5">
              {visibleOrders.map((order) => (
                <OrderCard
                  key={order.id || order.order_code}
                  order={order}
                  isMenuOpen={openMenuId === order.id}
                  onToggleMenu={handleToggleMenu}
                  onAdvance={handleAdvance}
                  onCancel={handleCancelOrder}
                  showToast={showToast}
                />
              ))}
              {visibleCount < displayedOrders.length && (
                <div ref={loadMoreRef} className="h-8 w-full" aria-hidden="true" />
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
});

export default DespachoTab;
