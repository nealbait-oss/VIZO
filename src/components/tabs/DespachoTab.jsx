import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { MoreHorizontal, ShoppingBag } from 'lucide-react';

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
}) {
  const currentStatus = order.status || 'Pendiente';
  const actionCfg = ACTION_CONFIG[currentStatus];
  const items = useMemo(() => parseOrderItems(order.items), [order.items]);

  return (
    <div className="vizo-list-card relative bg-[#121215] border border-white/[0.08] rounded-3xl p-5 space-y-4 transition-colors">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            {order.order_code && (
              <span className="px-2 py-0.5 rounded-lg bg-[#1A1A1E] border border-white/[0.07] font-mono text-[11px] font-semibold tracking-wider text-[#13C27B]">
                {order.order_code}
              </span>
            )}
            <h3 className="text-base font-semibold text-white truncate">
              {order.customer_name || 'Cliente'}
            </h3>
          </div>
          <p className="text-xs text-[#8E8E93]">
            {formatRelativeTime(order.created_at)}
            {order.customer_address ? ` • ${order.customer_address}` : ''}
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

const DespachoTab = React.memo(function DespachoTab({ orders = [], onUpdateStatus }) {
  const [tabView, setTabView] = useState('pending'); // 'pending' | 'completed'
  const [openMenuId, setOpenMenuId] = useState(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_RENDER_BATCH);
  const loadMoreRef = useRef(null);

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
      {/* Dos píldoras arriba: Por entregar y Completados */}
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
            />
          ))}
          {visibleCount < displayedOrders.length && (
            <div ref={loadMoreRef} className="h-8 w-full" aria-hidden="true" />
          )}
        </div>
      )}
    </div>
  );
});

export default DespachoTab;
