/**
 * Normaliza y extrae información completa de cliente, contacto, entrega, pago y notas
 * desde campos estructurados de `vizo_space_orders` o JSON anidado (`metadata`, `delivery_info`, `customer`, `shipping`).
 */

function asPlainObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? parsed
          : {};
      } catch {
        return {};
      }
    }
  }
  return {};
}

function pickFirstText(...candidates) {
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const cleaned = raw.trim();
      if (cleaned) return cleaned;
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      return String(raw);
    }
  }
  return '';
}

function normalizeDeliveryModalidad(rawMode, hasAddress) {
  const lower = String(rawMode || '').trim().toLowerCase();
  if (
    lower.includes('recojo') ||
    lower.includes('tienda') ||
    lower.includes('pickup') ||
    lower.includes('retiro') ||
    lower.includes('store')
  ) {
    return {
      key: 'pickup',
      label: 'Recojo en tienda',
    };
  }
  if (
    lower.includes('delivery') ||
    lower.includes('envio') ||
    lower.includes('envío') ||
    lower.includes('domicilio') ||
    hasAddress
  ) {
    return {
      key: 'delivery',
      label: 'Delivery',
    };
  }
  if (rawMode && String(rawMode).trim()) {
    return {
      key: 'other',
      label: String(rawMode).trim(),
    };
  }
  return {
    key: 'pickup',
    label: 'Recojo en tienda',
  };
}

export function buildWhatsappUrl(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D+/g, '');
  if (digits.length < 7) return '';
  // En Perú los celulares tienen 9 dígitos empezando por 9 -> prefijar +51 automáticamente
  const normalized =
    digits.length === 9 && digits.startsWith('9') ? `51${digits}` : digits;
  return `https://wa.me/${normalized}`;
}

export function extractOrderFullDetails(order = {}) {
  const src = order && typeof order === 'object' ? order : {};
  const meta = asPlainObject(src.metadata);
  const delivery = asPlainObject(src.delivery_info || src.delivery || meta.delivery_info || meta.delivery);
  const customer = asPlainObject(src.customer || meta.customer);
  const shipping = asPlainObject(src.shipping || meta.shipping);

  const customerName =
    pickFirstText(
      src.customer_name,
      customer.name,
      customer.full_name,
      meta.customer_name,
      meta.name
    ) || 'Cliente';

  const phone = pickFirstText(
    src.customer_phone,
    src.phone,
    src.whatsapp,
    customer.phone,
    customer.whatsapp,
    delivery.phone,
    shipping.phone,
    meta.customer_phone,
    meta.phone,
    meta.whatsapp
  );

  const address = pickFirstText(
    src.customer_address,
    src.address,
    delivery.address,
    delivery.full_address,
    shipping.address,
    customer.address,
    customer.delivery,
    meta.customer_address,
    meta.address
  );

  const district = pickFirstText(
    src.customer_district,
    src.district,
    src.zone,
    delivery.district,
    delivery.zone,
    shipping.district,
    shipping.zone,
    customer.district,
    meta.customer_district,
    meta.district,
    meta.zone
  );

  const reference = pickFirstText(
    src.address_reference,
    src.reference,
    delivery.reference,
    delivery.location_reference,
    shipping.reference,
    customer.reference,
    meta.address_reference,
    meta.reference,
    meta.location_reference
  );

  const rawMode = pickFirstText(
    src.delivery_method,
    src.delivery_type,
    delivery.method,
    delivery.mode,
    delivery.type,
    shipping.method,
    customer.delivery_method,
    meta.delivery_method,
    meta.delivery_type,
    meta.modality
  );

  const deliveryModality = normalizeDeliveryModalidad(rawMode, Boolean(address));

  const paymentMethod = pickFirstText(
    src.payment_method,
    src.payment,
    meta.payment_method,
    meta.payment,
    customer.payment_method
  );

  const transactionCode = pickFirstText(
    src.transaction_code,
    meta.transaction_code,
    meta.operation_code
  );

  const notes = pickFirstText(
    src.customer_notes,
    src.notes,
    src.instructions,
    delivery.notes,
    delivery.instructions,
    customer.notes,
    meta.customer_notes,
    meta.notes,
    meta.instructions
  );

  const fullCopyAddress = [
    address,
    district,
    reference ? `Ref: ${reference}` : '',
  ]
    .filter(Boolean)
    .join(' • ');

  return {
    customerName,
    phone,
    whatsappUrl: buildWhatsappUrl(phone),
    deliveryModeKey: deliveryModality.key,
    deliveryModeLabel: deliveryModality.label,
    address,
    district,
    reference,
    fullCopyAddress,
    paymentMethod,
    transactionCode,
    notes,
  };
}
