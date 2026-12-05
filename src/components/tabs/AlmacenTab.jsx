import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import {
  Plus,
  Minus,
  Search,
  Camera,
  X,
  Package,
  ImagePlus,
  ChevronRight,
  Sparkles,
  Trash2,
  AlertTriangle,
  Barcode,
} from 'lucide-react';
import {
  MAX_REFERENCE_ANGLES,
  collectEmbeddingsFromSamples,
} from '../../lib/visionCache';
import { useCameraStream } from '../../hooks/useCameraStream';
import {
  triggerScanConfirmFeedback,
  triggerStockOutFeedback,
} from '../../lib/soundEffects';
import QuickTrainModal from '../QuickTrainModal';

const FILTERS = ['Todos', 'Stock bajo', 'Sin stock', 'En tienda'];
const INITIAL_RENDER_BATCH = 40;
const ANGLE_LABELS = [
  'Frontal (0°)',
  'Lateral Derecho (90°)',
  'Reverso (180°)',
  'Lateral Izquierdo (270°)',
];

function getReferenceStatusInfo(product) {
  const baseSamples = Array.isArray(product?.visual_samples)
    ? product.visual_samples.filter(
        (s) =>
          s &&
          !s.adaptive &&
          (Array.isArray(s.embedding) || Array.isArray(s.vector))
      )
    : [];
  const count = Math.min(MAX_REFERENCE_ANGLES, baseSamples.length);

  if (count === 0) {
    return {
      count: 0,
      label: 'Sin IA',
      badgeClass: 'bg-[#1A1A1E] text-[#8E8E93]',
      sparkle: false,
    };
  }
  if (count < MAX_REFERENCE_ANGLES) {
    return {
      count,
      label: `${count}/4 IA`,
      badgeClass: 'bg-amber-500/15 text-amber-300',
      sparkle: false,
    };
  }
  return {
    count,
    label: '4/4 IA',
    badgeClass: 'bg-[#10B981]/20 text-[#13C27B]',
    sparkle: true,
  };
}

function getValidReferenceSamples(product) {
  if (!product || !Array.isArray(product.visual_samples)) return [];
  return product.visual_samples
    .filter(
      (s) =>
        s &&
        !s.adaptive &&
        (Array.isArray(s.embedding) || Array.isArray(s.vector))
    )
    .slice(0, MAX_REFERENCE_ANGLES);
}

const ProductCard = React.memo(function ProductCard({
  product,
  onOpenDetail,
  onStockStep,
  onToggleWeb,
  onQuickTrain,
  onRequestDelete,
}) {
  const refInfo = getReferenceStatusInfo(product);

  return (
    <div className="vizo-list-card bg-[#121215] border border-white/[0.08] rounded-3xl p-4 space-y-3 transition-colors">
      <div className="flex items-center justify-between gap-3">
        {/* Tocar el producto abre su detalle + hasta 3 tomas de referencia */}
        <button
          type="button"
          onClick={() => onOpenDetail(product)}
          className="flex items-center gap-3.5 min-w-0 flex-1 text-left group"
        >
          {product.image_url ? (
            <img
              src={product.image_url}
              alt={product.name}
              loading="lazy"
              decoding="async"
              className="w-14 h-14 rounded-2xl object-cover bg-[#1A1A1E] border border-white/[0.06] shrink-0"
            />
          ) : (
            <div className="w-14 h-14 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-xs font-semibold text-[#8E8E93] shrink-0">
              {product.name?.slice(0, 2).toUpperCase()}
            </div>
          )}

          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-white truncate group-hover:text-[#13C27B] transition">
              {product.name}
            </h3>
            <div className="flex items-center gap-2 mt-0.5 flex-wrap">
              <p className="font-mono text-sm font-bold text-zinc-300">
                S/ {Number(product.price || 0).toFixed(2)}
              </p>
              {product.sku && (
                <span className="px-1.5 py-0.5 rounded-md bg-[#1A1A1E] border border-white/[0.06] font-mono text-[10px] text-[#8E8E93]">
                  {product.sku}
                </span>
              )}
            </div>

            <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
              {product.sku && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-500/15 border border-sky-400/25 text-[10px] font-semibold text-sky-300">
                  <Barcode className="w-2.5 h-2.5" />
                  <span>EAN</span>
                </span>
              )}

              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${refInfo.badgeClass}`}
              >
                {refInfo.sparkle && <Sparkles className="w-2.5 h-2.5" />}
                <span>{refInfo.label}</span>
              </span>

              <ChevronRight className="w-3 h-3 text-[#8E8E93]/70" />
            </div>
          </div>
        </button>

        {/* Controles rápidos de Stock y Switch En web */}
        <div className="flex flex-col items-end gap-2.5 shrink-0">
          <div className="inline-flex items-center gap-1 bg-[#1A1A1E] border border-white/[0.06] rounded-2xl p-1">
            <button
              type="button"
              onClick={() => onStockStep(product, -1)}
              disabled={Number(product.stock || 0) <= 0}
              aria-label="Restar stock"
              className="w-11 h-11 rounded-xl hover:bg-zinc-700 active:scale-95 flex items-center justify-center text-white disabled:opacity-30 transition"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <span className="min-w-[28px] text-center font-mono text-xs font-bold text-white">
              {product.stock}
            </span>
            <button
              type="button"
              onClick={() => onStockStep(product, 1)}
              aria-label="Sumar stock"
              className="w-11 h-11 rounded-xl hover:bg-zinc-700 active:scale-95 flex items-center justify-center text-white transition"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={Boolean(product.show_in_store)}
            onClick={() => onToggleWeb(product)}
            className="min-h-[44px] inline-flex items-center gap-2"
          >
            <span className="text-[11px] text-[#8E8E93]">En web</span>
            <div
              className={`w-10 h-6 rounded-full p-0.5 transition-colors ${
                product.show_in_store ? 'bg-[#10B981]' : 'bg-[#1A1A1E]'
              }`}
            >
              <div
                className={`w-5 h-5 rounded-full bg-white shadow transition-transform ${
                  product.show_in_store ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </div>
          </button>
        </div>
      </div>

      {/* Acción directa "Capturar ángulos" y opción eliminar */}
      <div className="pt-2.5 border-t border-white/[0.06] flex items-center justify-between gap-2">
        <span className="text-[11px] text-[#8E8E93] truncate">
          {refInfo.count === 0
            ? 'Sin tomas de referencia aún'
            : `${refInfo.count} de ${MAX_REFERENCE_ANGLES} tomas guardadas`}
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => onRequestDelete?.(product)}
            aria-label={`Eliminar ${product.name}`}
            title="Eliminar producto"
            className="min-w-[44px] min-h-[44px] rounded-xl bg-[#1A1A1E] border border-red-500/15 hover:border-red-500/40 hover:bg-red-500/10 flex items-center justify-center text-red-400/80 hover:text-red-400 active:scale-95 transition"
          >
            <Trash2 className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => onQuickTrain(product)}
            className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#1A1A1E] border border-white/[0.06] hover:border-[#10B981]/40 text-xs font-semibold text-[#13C27B] active:scale-[0.98] transition"
          >
            <Camera className="w-3.5 h-3.5" />
            <span>{refInfo.count === 0 ? 'Entrenar' : 'Entrenar IA'}</span>
          </button>
        </div>
      </div>
    </div>
  );
});

const AlmacenTab = React.memo(function AlmacenTab({
  products = [],
  onUpdateProduct,
  onAdjustStockDelta,
  onRegisterProduct,
  onDeleteProduct,
  onOpenTrainWizard,
  showToast,
}) {
  const [activeFilter, setActiveFilter] = useState('Todos');
  const [searchQuery, setSearchQuery] = useState('');
  const [newModalOpen, setNewModalOpen] = useState(false);

  // Estado para Nuevo Producto (hasta 4 tomas de referencia)
  const [newSamples, setNewSamples] = useState([]);
  const [extractingNewPhoto, setExtractingNewPhoto] = useState(false);
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [stock, setStock] = useState('');
  const [sku, setSku] = useState('');
  const [saving, setSaving] = useState(false);

  // Estado para Detalle / Edición de Producto + "Tomas de referencia (X/4)"
  const [selectedProductId, setSelectedProductId] = useState(null);
  const [editName, setEditName] = useState('');
  const [editPrice, setEditPrice] = useState('');
  const [editStock, setEditStock] = useState('');
  const [editSku, setEditSku] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [cameraOpenInDetail, setCameraOpenInDetail] = useState(false);
  const [capturingSample, setCapturingSample] = useState(false);

  // Modal de entrenamiento guiado en 4 ángulos
  const [quickTrainProductId, setQuickTrainProductId] = useState(null);

  // Modal de confirmación de eliminación de producto
  const [deleteTargetProduct, setDeleteTargetProduct] = useState(null);
  const [deletingProduct, setDeletingProduct] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [visibleCount, setVisibleCount] = useState(INITIAL_RENDER_BATCH);
  const loadMoreRef = useRef(null);

  const videoRef = useRef(null);
  const visionModRef = useRef(null);

  const loadVisionModule = useCallback(async () => {
    if (!visionModRef.current) {
      visionModRef.current = await import('../../lib/productVision');
    }
    return visionModRef.current;
  }, []);

  // Liberar modelos WebGL/WASM + Tesseract si fueron cargados al salir de Almacén
  useEffect(() => {
    return () => {
      visionModRef.current?.disposeProductVision?.();
    };
  }, []);

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === selectedProductId) || null,
    [products, selectedProductId]
  );

  const quickTrainProduct = useMemo(
    () => products.find((p) => p.id === quickTrainProductId) || null,
    [products, quickTrainProductId]
  );

  const detailCameraEnabled =
    Boolean(cameraOpenInDetail) &&
    Boolean(selectedProduct) &&
    !quickTrainProductId;

  useEffect(() => {
    if (!detailCameraEnabled && !newModalOpen) return undefined;
    loadVisionModule()
      .then((m) => m.initProductVision())
      .catch(() => {});
    return undefined;
  }, [detailCameraEnabled, newModalOpen, loadVisionModule]);

  const {
    cameraActive: cameraReady,
    cameraErrorMessage: detailCameraError,
    stopCamera: stopDetailCamera,
  } = useCameraStream({
    videoRef,
    enabled: detailCameraEnabled,
    idealWidth: 960,
    idealHeight: 540,
    idealFrameRate: 30,
    maxFrameRate: 30,
  });

  const filteredProducts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return products.filter((p) => {
      const stk = Number(p.stock || 0);
      if (activeFilter === 'Stock bajo' && (stk <= 0 || stk >= 5)) return false;
      if (activeFilter === 'Sin stock' && stk > 0) return false;
      if (activeFilter === 'En tienda' && !p.show_in_store) return false;

      if (!q) return true;
      return (
        (p.name || '').toLowerCase().includes(q) ||
        (p.category || '').toLowerCase().includes(q) ||
        (p.sku || '').toLowerCase().includes(q)
      );
    });
  }, [products, activeFilter, searchQuery]);

  useEffect(() => {
    setVisibleCount(INITIAL_RENDER_BATCH);
  }, [activeFilter, searchQuery]);

  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!sentinel || visibleCount >= filteredProducts.length) return undefined;

    if (typeof IntersectionObserver !== 'function') {
      setVisibleCount(filteredProducts.length);
      return undefined;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) =>
            Math.min(filteredProducts.length, prev + INITIAL_RENDER_BATCH)
          );
        }
      },
      { rootMargin: '240px 0px' }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [visibleCount, filteredProducts.length]);

  const visibleProducts = useMemo(
    () => filteredProducts.slice(0, visibleCount),
    [filteredProducts, visibleCount]
  );

  const openNewModal = () => {
    if (onOpenTrainWizard) {
      onOpenTrainWizard({ product: null, initialSku: '' });
      return;
    }
    setNewSamples([]);
    setExtractingNewPhoto(false);
    setName('');
    setPrice('');
    setStock('');
    setSku('');
    setNewModalOpen(true);
  };

  const openProductDetail = useCallback((product) => {
    setSelectedProductId(product.id);
    setEditName(product.name || '');
    setEditPrice(String(product.price ?? ''));
    setEditStock(String(product.stock ?? '0'));
    setEditSku(product.sku || '');
    setCameraOpenInDetail(false);
  }, []);

  const closeProductDetail = () => {
    stopDetailCamera();
    setCameraOpenInDetail(false);
    setSelectedProductId(null);
  };

  const handlePhotoUploadForNew = (e) => {
    const file = e.target.files?.[0];
    if (!file || newSamples.length >= MAX_REFERENCE_ANGLES) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const img = new Image();
      img.onload = async () => {
        setExtractingNewPhoto(true);
        try {
          const angleLabel =
            ANGLE_LABELS[newSamples.length] || `Ángulo ${newSamples.length + 1}`;
          const visionMod = await loadVisionModule();
          const sample = await visionMod.extractProductReferenceFromSource(
            img,
            {
              angle: angleLabel,
            }
          );
          if (sample) {
            setNewSamples((prev) =>
              [...prev, sample].slice(0, MAX_REFERENCE_ANGLES)
            );
            triggerScanConfirmFeedback();
          } else {
            showToast?.('No se pudo extraer la huella visual de la foto');
          }
        } finally {
          setExtractingNewPhoto(false);
        }
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleRemoveNewSample = (sampleId) => {
    setNewSamples((prev) => prev.filter((s) => s.id !== sampleId));
  };

  const handleCreateSubmit = async (e) => {
    e.preventDefault();
    if (!name.trim() || extractingNewPhoto) return;
    setSaving(true);
    try {
      const trimmed = newSamples.slice(0, MAX_REFERENCE_ANGLES);
      const embeddingVectors = collectEmbeddingsFromSamples(trimmed);

      await onRegisterProduct({
        name: name.trim(),
        sku: sku.trim() || undefined,
        category: 'General',
        price: Number(price || 0),
        stock: Math.max(0, Number.parseInt(stock || '0', 10) || 0),
        image_url: trimmed[0]?.thumb || trimmed[0]?.image_data || '',
        show_in_store: true,
        visual_samples: trimmed,
        embedding: embeddingVectors,
      });
      setNewModalOpen(false);
      showToast?.('Producto agregado');
    } finally {
      setSaving(false);
    }
  };

  const handleEditSave = async (e) => {
    e.preventDefault();
    if (!selectedProduct || !editName.trim()) return;
    setSavingEdit(true);
    try {
      const payload = {
        name: editName.trim(),
        price: Number(Number(editPrice || 0).toFixed(2)),
        stock: Math.max(0, Number.parseInt(editStock || '0', 10) || 0),
      };
      if (editSku.trim()) {
        payload.sku = editSku.trim().toUpperCase();
      }
      await onUpdateProduct(selectedProduct.id, payload);
      showToast?.('Cambios guardados');
      closeProductDetail();
    } finally {
      setSavingEdit(false);
    }
  };

  const saveReferenceIntoSelectedProduct = async (sample) => {
    if (!selectedProduct || !sample) return;
    const currentSamples = getValidReferenceSamples(selectedProduct);
    const updatedBaseSamples = [...currentSamples, sample].slice(
      -MAX_REFERENCE_ANGLES
    );
    const existingAdaptive = Array.isArray(selectedProduct.visual_samples)
      ? selectedProduct.visual_samples.filter((s) => s && s.adaptive)
      : [];
    const combinedSamples = [...updatedBaseSamples, ...existingAdaptive];
    const embeddingVectors = collectEmbeddingsFromSamples(combinedSamples);

    await onUpdateProduct(selectedProduct.id, {
      visual_samples: combinedSamples,
      embedding: embeddingVectors,
      image_url:
        selectedProduct.image_url || sample.thumb || sample.image_data,
    });

    triggerScanConfirmFeedback();
    showToast?.(
      `Huella guardada (${updatedBaseSamples.length}/${MAX_REFERENCE_ANGLES})`
    );
  };

  const handleCaptureBasePhoto = async () => {
    if (!selectedProduct || capturingSample) return;
    if (!cameraReady || !videoRef.current || videoRef.current.readyState < 2) {
      showToast?.('Permite el acceso a la cámara o sube una imagen');
      return;
    }

    setCapturingSample(true);
    try {
      const currentSamples = getValidReferenceSamples(selectedProduct);
      const angleLabel =
        ANGLE_LABELS[currentSamples.length % MAX_REFERENCE_ANGLES] || 'Frente';
      const visionMod = await loadVisionModule();
      const sample = await visionMod.extractProductReferenceFromSource(
        videoRef.current,
        {
          angle: angleLabel,
        }
      );
      await saveReferenceIntoSelectedProduct(sample);
    } finally {
      setCapturingSample(false);
    }
  };

  const handleUploadSampleInDetail = (e) => {
    const file = e.target.files?.[0];
    if (!file || !selectedProduct) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = async () => {
        setCapturingSample(true);
        try {
          const currentSamples = getValidReferenceSamples(selectedProduct);
          const angleLabel =
            ANGLE_LABELS[currentSamples.length % MAX_REFERENCE_ANGLES] ||
            'Frente';
          const visionMod = await loadVisionModule();
          const sample = await visionMod.extractProductReferenceFromSource(img, {
            angle: angleLabel,
          });
          await saveReferenceIntoSelectedProduct(sample);
        } finally {
          setCapturingSample(false);
        }
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleDeleteSampleInDetail = async (sampleId) => {
    if (!selectedProduct) return;
    const currentSamples = getValidReferenceSamples(selectedProduct);
    const nextBaseSamples = currentSamples.filter((s) => s.id !== sampleId);
    const existingAdaptive = Array.isArray(selectedProduct.visual_samples)
      ? selectedProduct.visual_samples.filter((s) => s && s.adaptive)
      : [];
    const combinedSamples = [...nextBaseSamples, ...existingAdaptive];
    const nextEmbeddings = collectEmbeddingsFromSamples(combinedSamples);

    await onUpdateProduct(selectedProduct.id, {
      visual_samples: combinedSamples,
      embedding: nextEmbeddings,
    });
    showToast?.('Toma eliminada');
  };

  const handleStockStep = useCallback(
    async (product, delta) => {
      if (delta < 0 && Number(product.stock || 0) <= 0) return;
      if (delta > 0) {
        triggerScanConfirmFeedback();
      } else {
        triggerStockOutFeedback();
      }
      if (onAdjustStockDelta) {
        await Promise.resolve(
          onAdjustStockDelta(product.id, delta, { source: 'almacen' })
        ).catch(() => {});
        return;
      }
      const nextStock = Math.max(0, Number(product.stock || 0) + delta);
      await onUpdateProduct(product.id, { stock: nextStock });
    },
    [onAdjustStockDelta, onUpdateProduct]
  );

  const handleToggleWeb = useCallback(
    async (product) => {
      const nextVal = !product.show_in_store;
      await onUpdateProduct(product.id, { show_in_store: nextVal });
    },
    [onUpdateProduct]
  );

  const handleQuickTrain = useCallback(
    (product) => {
      if (onOpenTrainWizard) {
        onOpenTrainWizard({ product });
        return;
      }
      if (product?.id) {
        setQuickTrainProductId(product.id);
      }
    },
    [onOpenTrainWizard]
  );

  const handleOpenDeleteModal = useCallback((product) => {
    setDeleteError('');
    setDeleteTargetProduct(product);
  }, []);

  const handleConfirmDeleteProduct = async () => {
    if (!deleteTargetProduct || deletingProduct || !onDeleteProduct) return;
    setDeletingProduct(true);
    setDeleteError('');
    try {
      const targetId = deleteTargetProduct.id;
      await onDeleteProduct(targetId);
      setDeleteTargetProduct(null);
      if (selectedProductId === targetId) {
        closeProductDetail();
      }
    } catch (err) {
      setDeleteError(err?.message || 'No se pudo eliminar el producto.');
    } finally {
      setDeletingProduct(false);
    }
  };

  const selectedSamples = selectedProduct
    ? getValidReferenceSamples(selectedProduct)
    : [];

  return (
    <div className="space-y-4 pb-20">
      {products.length > 0 && (
        <>
          <div className="relative">
            <Search className="w-4 h-4 text-[#8E8E93] absolute left-4 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Buscar producto o SKU..."
              className="w-full min-h-[46px] pl-11 pr-4 py-3 rounded-2xl bg-[#121215] border border-white/[0.08] text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:border-[#10B981]/60 focus:ring-2 focus:ring-[#10B981]/30 transition"
            />
          </div>

          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
            {FILTERS.map((f) => {
              const active = activeFilter === f;
              return (
                <button
                  key={f}
                  type="button"
                  onClick={() => setActiveFilter(f)}
                  className={`min-h-[44px] px-4 py-2 rounded-2xl text-xs font-semibold whitespace-nowrap border transition ${
                    active
                      ? 'bg-[#1A1A1E] border-[#10B981]/40 text-[#13C27B]'
                      : 'bg-[#121215] border-white/[0.08] text-[#8E8E93] hover:text-white'
                  }`}
                >
                  {f}
                </button>
              );
            })}
          </div>
        </>
      )}

      {products.length === 0 ? (
        <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-10 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center mx-auto text-[#8E8E93]">
            <Package className="w-5 h-5" />
          </div>
          <div className="space-y-1">
            <p className="text-base font-semibold text-white">
              Aún no hay productos en este almacén
            </p>
            <p className="text-xs text-[#8E8E93] max-w-[230px] mx-auto">
              Registra tus productos para controlar su stock y reconocerlos al instante con la cámara.
            </p>
          </div>
          <button
            type="button"
            onClick={openNewModal}
            className="min-h-[46px] inline-flex items-center gap-2 px-5 py-3 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-95 text-black font-semibold text-sm transition"
          >
            <span>+ Agregar primer producto</span>
          </button>
        </div>
      ) : filteredProducts.length === 0 ? (
        <div className="bg-[#121215] border border-white/[0.08] rounded-3xl p-8 text-center">
          <p className="text-sm text-[#8E8E93]">
            No hay productos que coincidan con el filtro.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {visibleProducts.map((product) => (
            <ProductCard
              key={product.id}
              product={product}
              onOpenDetail={openProductDetail}
              onStockStep={handleStockStep}
              onToggleWeb={handleToggleWeb}
              onQuickTrain={handleQuickTrain}
              onRequestDelete={handleOpenDeleteModal}
            />
          ))}
          {visibleCount < filteredProducts.length && (
            <div ref={loadMoreRef} className="h-8 w-full" aria-hidden="true" />
          )}
        </div>
      )}

      {products.length > 0 && (
        <button
          type="button"
          onClick={openNewModal}
          className="fixed bottom-[calc(5.75rem+env(safe-area-inset-bottom,0px))] right-1/2 translate-x-[190px] max-sm:right-5 max-sm:translate-x-0 z-30 min-h-[48px] inline-flex items-center gap-2 px-5 py-3 rounded-full bg-[#10B981] hover:bg-[#13C27B] active:scale-95 text-black font-semibold text-sm shadow-[0_8px_25px_rgba(16,185,129,0.35)] transition"
        >
          <Plus className="w-4 h-4" />
          <span>Nuevo</span>
        </button>
      )}

      {/* Modal: Detalle / Edición de Producto + Tomas de referencia (X/3) */}
      {selectedProduct && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-5">
          <div className="w-full max-w-sm rounded-3xl bg-[#121215] border border-white/[0.08] p-6 shadow-2xl space-y-5 max-h-[90dvh] overflow-y-auto no-scrollbar animate-sheet-up">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white truncate">
                Editar producto
              </h3>
              <button
                type="button"
                onClick={closeProductDetail}
                aria-label="Cerrar"
                className="w-11 h-11 rounded-full bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#8E8E93] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleEditSave} className="space-y-3.5">
              <div>
                <label className="block text-xs text-[#8E8E93] mb-1.5">
                  Nombre
                </label>
                <input
                  type="text"
                  required
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  className="w-full min-h-[44px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-sm text-white focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-[#8E8E93] mb-1.5">
                    Precio (S/)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={editPrice}
                    onChange={(e) => setEditPrice(e.target.value)}
                    className="w-full min-h-[44px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-sm text-white focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                  />
                </div>
                <div>
                  <label className="block text-xs text-[#8E8E93] mb-1.5">
                    Stock
                  </label>
                  <input
                    type="number"
                    min="0"
                    required
                    value={editStock}
                    onChange={(e) => setEditStock(e.target.value)}
                    className="w-full min-h-[44px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-sm text-white focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-[#8E8E93] mb-1.5">
                  Código de barras / SKU (opcional)
                </label>
                <input
                  type="text"
                  value={editSku}
                  onChange={(e) => setEditSku(e.target.value)}
                  placeholder="Ej. 7751234567890"
                  className="w-full min-h-[44px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-sm text-white placeholder:text-[#8E8E93]/60 focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                />
              </div>

              {/* Huella visual: hasta 4 tomas/ángulos de referencia */}
              <div className="pt-2 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-white">
                    Ángulos de referencia ({selectedSamples.length}/
                    {MAX_REFERENCE_ANGLES})
                  </span>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        stopDetailCamera();
                        setCameraOpenInDetail(false);
                        if (onOpenTrainWizard) {
                          const target = selectedProduct;
                          closeProductDetail();
                          onOpenTrainWizard({ product: target });
                        } else {
                          setQuickTrainProductId(selectedProduct.id);
                        }
                      }}
                      className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#10B981]/15 border border-[#10B981]/30 hover:bg-[#10B981]/25 text-xs font-semibold text-[#13C27B] transition"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>4 lados IA</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setCameraOpenInDetail((v) => !v)}
                      title="Tomar foto individual"
                      aria-label="Tomar foto individual"
                      className="inline-flex items-center justify-center w-11 h-11 rounded-xl bg-[#1A1A1E] border border-white/[0.06] text-[#8E8E93] hover:text-white transition"
                    >
                      <Camera className="w-4 h-4" />
                    </button>

                    <label
                      title="Subir foto desde galería"
                      aria-label="Subir foto desde galería"
                      className="cursor-pointer inline-flex items-center justify-center w-11 h-11 rounded-xl bg-[#1A1A1E] border border-white/[0.06] text-[#8E8E93] hover:text-white transition"
                    >
                      <ImagePlus className="w-4 h-4" />
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        onChange={handleUploadSampleInDetail}
                        className="hidden"
                      />
                    </label>
                  </div>
                </div>

                {cameraOpenInDetail && (
                  <div className="space-y-2.5 animate-sheet-up">
                    <div className="relative rounded-2xl overflow-hidden bg-[#1A1A1E] border border-white/[0.06] h-44 flex items-center justify-center">
                      <video
                        ref={videoRef}
                        playsInline
                        muted
                        autoPlay
                        style={{
                          transform: 'translateZ(0)',
                          willChange: 'transform',
                        }}
                        className={`w-full h-full object-cover ${
                          cameraReady ? 'block' : 'hidden'
                        }`}
                      />
                      {!cameraReady && (
                        <p className="text-xs text-[#8E8E93] px-4 text-center">
                          {detailCameraError || 'Iniciando cámara...'}
                        </p>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={capturingSample || !cameraReady}
                      onClick={handleCaptureBasePhoto}
                      className="w-full min-h-[44px] py-2.5 rounded-xl bg-[#10B981] hover:bg-[#13C27B] text-black font-semibold text-xs transition disabled:opacity-40"
                    >
                      {capturingSample
                        ? 'Aislando objeto...'
                        : 'Capturar ángulo de referencia'}
                    </button>
                  </div>
                )}

                {selectedSamples.length === 0 ? (
                  <p className="text-xs text-[#8E8E93] py-2">
                    Aún sin tomas guardadas. Captura hasta 4 ángulos para reconocer este producto desde cualquier posición.
                  </p>
                ) : (
                  <div className="grid grid-cols-4 gap-2">
                    {selectedSamples.map((sample, idx) => {
                      const imgSrc = sample.image_data || sample.thumb;
                      return (
                        <div
                          key={sample.id || idx}
                          className="relative rounded-2xl overflow-hidden bg-[#1A1A1E] border border-white/[0.08] aspect-square"
                        >
                          {imgSrc ? (
                            <img
                              src={imgSrc}
                              alt={sample.angle || `Ángulo ${idx + 1}`}
                              loading="lazy"
                              decoding="async"
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="w-full h-full bg-[#1A1A1E]" />
                          )}
                          <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded-md bg-black/75 text-[9px] font-medium text-[#13C27B]">
                            {sample.angle || ANGLE_LABELS[idx] || `Toma ${idx + 1}`}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleDeleteSampleInDetail(sample.id)}
                            aria-label="Borrar toma"
                            className="absolute top-1 right-1 w-6 h-6 rounded-full bg-black/75 text-white flex items-center justify-center text-xs hover:bg-red-500 transition"
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <button
                type="submit"
                disabled={savingEdit}
                className="w-full min-h-[48px] py-3.5 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] text-black font-semibold text-sm transition"
              >
                {savingEdit ? 'Guardando...' : 'Guardar cambios'}
              </button>

              {onDeleteProduct && (
                <button
                  type="button"
                  disabled={savingEdit}
                  onClick={() => handleOpenDeleteModal(selectedProduct)}
                  className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 py-3 rounded-2xl bg-[#1A1A1E] border border-red-500/20 hover:border-red-500/40 hover:bg-red-500/10 text-xs font-semibold text-red-400 active:scale-[0.99] transition disabled:opacity-40"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>Eliminar producto</span>
                </button>
              )}
            </form>
          </div>
        </div>
      )}

      {/* Modal corto para Nuevo Producto con extracción automática hasta 3 ángulos */}
      {newModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-5">
          <div className="w-full max-w-sm rounded-3xl bg-[#121215] border border-white/[0.08] p-6 shadow-2xl space-y-5 max-h-[90dvh] overflow-y-auto no-scrollbar animate-sheet-up">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">
                Nuevo producto
              </h3>
              <button
                type="button"
                onClick={() => setNewModalOpen(false)}
                aria-label="Cerrar"
                className="w-11 h-11 rounded-full bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#8E8E93] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateSubmit} className="space-y-3.5">
              <div className="space-y-2.5">
                <label
                  className={`flex items-center gap-3.5 p-3.5 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] transition ${
                    newSamples.length >= MAX_REFERENCE_ANGLES || extractingNewPhoto
                      ? 'opacity-60 cursor-not-allowed'
                      : 'cursor-pointer hover:border-[#10B981]/40'
                  }`}
                >
                  {newSamples[0]?.thumb ? (
                    <img
                      src={newSamples[0].thumb}
                      alt="Foto"
                      loading="lazy"
                      decoding="async"
                      className="w-14 h-14 rounded-2xl object-cover shrink-0"
                    />
                  ) : (
                    <div className="w-14 h-14 rounded-2xl bg-[#121215] border border-white/[0.06] flex items-center justify-center text-[#10B981] shrink-0">
                      <Camera className="w-5 h-5" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-white">
                      {extractingNewPhoto
                        ? 'Aislando objeto...'
                        : newSamples.length === 0
                        ? 'Tomar o subir foto'
                        : newSamples.length < MAX_REFERENCE_ANGLES
                        ? `Agregar ángulo (${newSamples.length}/${MAX_REFERENCE_ANGLES})`
                        : '4 ángulos listos'}
                    </p>
                    <p className="text-xs text-[#8E8E93]">
                      Hasta 4 ángulos para reconocimiento en vivo
                    </p>
                  </div>
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    disabled={
                      newSamples.length >= MAX_REFERENCE_ANGLES ||
                      extractingNewPhoto
                    }
                    onChange={handlePhotoUploadForNew}
                    className="hidden"
                  />
                </label>

                {newSamples.length > 0 && (
                  <div className="grid grid-cols-4 gap-2">
                    {newSamples.map((s, idx) => (
                      <div
                        key={s.id}
                        className="relative rounded-xl overflow-hidden bg-[#1A1A1E] border border-white/[0.08] aspect-square"
                      >
                        <img
                          src={s.thumb}
                          alt={s.angle}
                          loading="lazy"
                          decoding="async"
                          className="w-full h-full object-cover"
                        />
                        <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/75 text-[9px] text-[#13C27B]">
                          {s.angle || `Ángulo ${idx + 1}`}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleRemoveNewSample(s.id)}
                          aria-label="Quitar toma"
                          className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/80 text-white text-xs flex items-center justify-center hover:bg-red-500"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Nombre del producto"
                className="w-full min-h-[46px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
              />

              <div className="grid grid-cols-2 gap-3">
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  placeholder="Precio (S/)"
                  className="w-full min-h-[46px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                />
                <input
                  type="number"
                  min="0"
                  required
                  value={stock}
                  onChange={(e) => setStock(e.target.value)}
                  placeholder="Cantidad"
                  className="w-full min-h-[46px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
                />
              </div>

              <input
                type="text"
                value={sku}
                onChange={(e) => setSku(e.target.value)}
                placeholder="Código de barras / SKU (opcional)"
                className="w-full min-h-[44px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] font-mono text-xs text-white placeholder:text-[#8E8E93] focus:outline-none focus:ring-2 focus:ring-[#10B981]/50"
              />

              <button
                type="submit"
                disabled={saving || extractingNewPhoto}
                className="w-full min-h-[48px] py-3.5 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] text-black font-semibold text-sm transition disabled:opacity-50"
              >
                {saving ? 'Guardando...' : 'Guardar producto'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Modal de Captura Ágil en 4 Ángulos */}
      <QuickTrainModal
        isOpen={Boolean(quickTrainProduct)}
        product={quickTrainProduct}
        onClose={() => setQuickTrainProductId(null)}
        onSaveSamples={async (productId, updates) => {
          await onUpdateProduct(productId, updates);
          showToast?.('Huella visual guardada en 4 ángulos');
        }}
      />

      {/* Modal de confirmación de eliminación segura de producto */}
      {deleteTargetProduct && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/90 p-5">
          <div className="w-full max-w-sm max-h-[90dvh] overflow-y-auto no-scrollbar rounded-3xl bg-[#121215] border border-white/[0.08] p-6 shadow-2xl space-y-4 animate-sheet-up">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-2xl bg-red-500/15 border border-red-500/25 flex items-center justify-center text-red-400 shrink-0">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-semibold text-white">
                    Eliminar producto
                  </h3>
                  <p className="text-xs text-[#8E8E93] truncate">
                    {deleteTargetProduct.name}
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={deletingProduct}
                onClick={() => setDeleteTargetProduct(null)}
                aria-label="Cerrar"
                className="w-11 h-11 rounded-full bg-[#1A1A1E] border border-white/[0.06] flex items-center justify-center text-[#8E8E93] hover:text-white disabled:opacity-40 shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-2xl bg-red-500/10 border border-red-500/20 p-3.5 text-xs text-red-200/90 leading-relaxed">
              Se eliminará permanentemente{' '}
              <strong className="text-white">{deleteTargetProduct.name}</strong>,
              su{' '}
              <strong className="text-white">
                stock actual ({Number(deleteTargetProduct.stock || 0)})
              </strong>{' '}
              y todas sus{' '}
              <strong className="text-white">huellas visuales</strong> de este
              almacén y de la cámara.
            </div>

            {deleteError && (
              <p className="text-xs text-red-400 leading-relaxed">
                {deleteError}
              </p>
            )}

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                disabled={deletingProduct}
                onClick={() => setDeleteTargetProduct(null)}
                className="min-h-[46px] py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.06] text-xs font-semibold text-white hover:border-white/[0.15] transition disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={deletingProduct}
                onClick={handleConfirmDeleteProduct}
                className="min-h-[46px] py-3 rounded-2xl bg-red-500 hover:bg-red-400 active:scale-[0.98] text-white text-xs font-semibold transition disabled:opacity-40"
              >
                {deletingProduct ? 'Eliminando...' : 'Eliminar producto'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

export default AlmacenTab;
