/**
 * Demo SANKOFA — tarifa por inventario y catálogo de artículos (idea de Jos, 15-dic-2026).
 *
 * Un circuito puede ser:
 *  - modo 'inventario': no lleva tarifa de circuito. Su costo es la suma de la
 *    tarifa publicada de cada cara reservada (las bonificadas no cobran). Se
 *    recalcula después de cada cambio en reservas o en el circuito.
 *  - modo 'articulo': tarifa fija de un artículo del catálogo. El catálogo sale
 *    del propio inventario: un formato entra solo si TODAS sus caras tienen la
 *    misma tarifa (p. ej. las pantallas de SANKOFA). Nada se inventa.
 */
import prisma from '../utils/prisma';

export const MODO_INVENTARIO = 'inventario';
export const MODO_ARTICULO = 'articulo';

export function normalizarModoTarifa(v: unknown): string | null {
  const m = String(v ?? '').trim().toLowerCase();
  return m === MODO_INVENTARIO || m === MODO_ARTICULO ? m : null;
}

/**
 * Recalcula costo y tarifa (promedio de lo reservado) de los circuitos en modo
 * inventario de una propuesta. costo = suma de tarifas × (1 − descuento %) del circuito. Las reservas resuelven el id polimórfico
 * (espacio_inventario primero, luego inventarios).
 */
export async function sincronizarCostoPorInventario(propuestaId: number): Promise<void> {
  if (!Number.isFinite(propuestaId) || propuestaId <= 0) return;
  await prisma.$executeRawUnsafe(
    `UPDATE solicitudCaras sc
       LEFT JOIN (
         SELECT r.solicitudCaras_id AS sc_id,
                COALESCE(SUM(i.tarifa_publica), 0) AS total,
                COUNT(*) AS n
           FROM reservas r
           LEFT JOIN espacio_inventario ei ON ei.id = r.inventario_id
           JOIN inventarios i ON i.id = COALESCE(ei.inventario_id, r.inventario_id)
          WHERE r.deleted_at IS NULL
            AND COALESCE(r.estatus, '') NOT LIKE '%onific%'
          GROUP BY r.solicitudCaras_id
       ) t ON t.sc_id = sc.id
        SET sc.costo = ROUND(COALESCE(t.total, 0) * (1 - LEAST(GREATEST(COALESCE(sc.descuento, 0), 0), 100) / 100), 2),
            sc.tarifa_publica = CASE WHEN COALESCE(t.n, 0) > 0 THEN ROUND(t.total / t.n, 2) ELSE 0 END
      WHERE sc.idquote = ? AND sc.modo_tarifa = ?`,
    String(propuestaId),
    MODO_INVENTARIO,
  );
  // La inversión guardada en la propuesta sigue a la suma de sus circuitos.
  await prisma.$executeRawUnsafe(
    `UPDATE propuesta p
        SET p.inversion = (SELECT COALESCE(SUM(sc.costo), 0) FROM solicitudCaras sc WHERE sc.idquote = ?)
      WHERE p.id = ?
        AND EXISTS (SELECT 1 FROM solicitudCaras sc2 WHERE sc2.idquote = ? AND sc2.modo_tarifa = ?)`,
    String(propuestaId), propuestaId, String(propuestaId), MODO_INVENTARIO,
  );
}

/** Propuesta de una cotización (propuesta.solicitud_id). */
export async function propuestaDeSolicitud(solicitudId: number): Promise<number | null> {
  if (!Number.isFinite(solicitudId) || solicitudId <= 0) return null;
  const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(
    `SELECT id FROM propuesta WHERE solicitud_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`,
    solicitudId,
  );
  const id = Number(rows[0]?.id);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/** Propuesta de una campaña (cotizacion.id_propuesta). */
export async function propuestaDeCampania(campaniaId: number): Promise<number | null> {
  if (!Number.isFinite(campaniaId) || campaniaId <= 0) return null;
  const rows = await prisma.$queryRawUnsafe<{ id_propuesta: number | null }[]>(
    `SELECT ct.id_propuesta FROM campania c JOIN cotizacion ct ON ct.id = c.cotizacion_id WHERE c.id = ? LIMIT 1`,
    campaniaId,
  );
  const id = Number(rows[0]?.id_propuesta);
  return Number.isFinite(id) && id > 0 ? id : null;
}

export interface ArticuloTarifa {
  clave: string;      // para el código de operación: RT-<clave>
  nombre: string;     // "Pantalla"
  formato: string;    // mueble del inventario
  tipo: string;       // Tradicional / Digital
  tarifa: number;     // tarifa publicada (igual en todas sus caras)
  caras: number;      // caras disponibles de ese formato
  plazas: string[];
}

/** Formatos cuyo inventario tiene una sola tarifa publicada: se pueden vender como artículo. */
export async function catalogoArticulos(): Promise<ArticuloTarifa[]> {
  const rows = await prisma.$queryRawUnsafe<{
    mueble: string; tipo: string; tarifas: bigint; tarifa: number | null; caras: bigint; plazas: string | null;
  }[]>(
    `SELECT mueble, tradicional_digital AS tipo,
            COUNT(DISTINCT tarifa_publica) AS tarifas,
            MAX(tarifa_publica) AS tarifa,
            COUNT(*) AS caras,
            GROUP_CONCAT(DISTINCT plaza ORDER BY plaza SEPARATOR '||') AS plazas
       FROM inventarios
      WHERE mueble IS NOT NULL AND estatus NOT IN ('Bloqueado','Inhabilitado','Inactivo')
      GROUP BY mueble, tradicional_digital
     HAVING SUM(tarifa_publica IS NULL OR tarifa_publica <= 0) = 0
        AND COUNT(DISTINCT tarifa_publica) = 1
      ORDER BY mueble`,
  );
  return rows.map((r) => {
    const formato = String(r.mueble);
    const tipo = String(r.tipo || '');
    // "Pantalla digital", "Landmark tradicional": el tipo distingue formatos que
    // existen en las dos versiones con precios distintos.
    const nombre = `${formato.charAt(0)}${formato.slice(1).toLowerCase()}${tipo ? ` ${tipo.toLowerCase()}` : ''}`;
    return {
      clave: `${formato} ${tipo}`.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, ''),
      nombre,
      formato,
      tipo,
      tarifa: Number(r.tarifa || 0),
      caras: Number(r.caras),
      plazas: (r.plazas || '').split('||').filter(Boolean),
    };
  });
}

/** Rango de tarifas del inventario que cumple un filtro (para informar en modo inventario). */
export async function rangoTarifas(f: { plaza?: string; formato?: string; tipo?: string }): Promise<{ min: number; max: number; caras: number }> {
  const where: string[] = [`estatus NOT IN ('Bloqueado','Inhabilitado','Inactivo')`, 'tarifa_publica > 0'];
  const params: unknown[] = [];
  if (f.plaza) { where.push('(plaza = ? OR estado = ?)'); params.push(f.plaza, f.plaza); }
  if (f.formato) {
    const lista = f.formato.split(',').map((s) => s.trim()).filter(Boolean);
    if (lista.length) { where.push(`mueble IN (${lista.map(() => '?').join(',')})`); params.push(...lista); }
  }
  if (f.tipo) { where.push('tradicional_digital = ?'); params.push(f.tipo); }
  const rows = await prisma.$queryRawUnsafe<{ mn: number | null; mx: number | null; n: bigint }[]>(
    `SELECT MIN(tarifa_publica) mn, MAX(tarifa_publica) mx, COUNT(*) n FROM inventarios WHERE ${where.join(' AND ')}`,
    ...params,
  );
  return { min: Number(rows[0]?.mn || 0), max: Number(rows[0]?.mx || 0), caras: Number(rows[0]?.n || 0) };
}
