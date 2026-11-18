// Lógica compartida para detectar qué espacios físicos (espacio_inventario.id)
// están BLOQUEADOS en un rango de fechas — usado por el endpoint de
// disponibles, los endpoints de creación de reservas (propuestas / campañas) y
// la asignación manual.
//
// Histórico (2026-05-06): se centraliza acá porque el filtro estaba duplicado
// en 3+ lugares con divergencias que generaron 6,240 dupes en producción:
//   - Algunos sitios listaban solo 3 estatus (`Reservado/Bonificado/Vendido`)
//     y se les escapaban las reservas con `Vendido bonificado` y `Con Arte`
//     (~46k reservas).
//   - El SQL para detectar "digitales con spots ilimitados" usaba
//     `i.tradicional_digital = 'Digital' OR i.total_espacios > 0`. Como TODOS
//     los tradicionales tienen `total_espacios = 1`, el OR los marcaba como
//     "digitales" y los excluía del bloqueo.
//
// 2026-05-08: el filtro original cruzaba por `reservas.calendario_id IN
// (calendariosOverlap)`. Eso falla en datos sucios: ~1,800 reservas tienen
// `calendario_id = 0` y ~400 apuntan a un calendario que no se solapa con el
// `solicitudCaras.inicio_periodo` real. Esas reservas no se detectaban como
// bloqueantes y dejaban entrar dupes (caso F1 OOH cam 80578, BIG MIX cam 80060,
// SEPHORA COMPLEMENTO cam 80511, etc). Ahora el helper toma directamente el
// rango `fechaInicio/fechaFin` y JOINea con `solicitudCaras` filtrando por
// `sc.inicio_periodo`/`sc.fin_periodo` — la fuente de verdad del período de
// la reserva. Funciona igual para catorcena que para mensual: ambos guardan
// el rango como FECHAS reales en el SC.
//
// Ahora todo pasa por `getEspaciosBloqueados` y comparte la misma constante
// de estatus.

import { Prisma, PrismaClient } from '@prisma/client';
import nodemailer from 'nodemailer';
import { prisma as defaultPrisma } from '../utils/prisma';
import { emitToAll, emitToPropuesta, SOCKET_EVENTS } from '../config/socket';
import { registrarReservaCreada } from './conflictos-live.service';

// Transporter para avisar por correo a los asesores cuando les desplazan reservas.
// Misma config que el resto del sistema (env SMTP_*). Fail-soft: si no hay SMTP o
// falla el envío, NO rompe el desplazamiento.
const mailTransporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT || '587'),
  secure: process.env.SMTP_PORT === '465',
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  tls: { rejectUnauthorized: false },
});

/** Correo a los asesores dueños de una propuesta a la que le desplazaron reservas. */
async function enviarCorreoDesplazamiento(
  asesorIds: number[],
  idquote: string,
  cuantas: number,
  periodoTxt: string,
  articuloTxt: string,
  codigos: (string | null)[],
): Promise<void> {
  try {
    if (!process.env.SMTP_USER) return; // sin config SMTP → no-op silencioso
    const users = await defaultPrisma.usuario.findMany({
      where: { id: { in: asesorIds }, deleted_at: null },
      select: { correo_electronico: true },
    });
    const to = users.map(u => u.correo_electronico).filter(Boolean);
    if (to.length === 0) return;
    const cods = codigos.filter((c): c is string => !!c);
    const cat = periodoTxt ? ` de la ${periodoTxt}` : '';
    const art = articuloTxt ? ` — artículo(s): ${articuloTxt}` : '';
    const piezas = cods.length ? `\n\nPiezas: ${cods.slice(0, 60).join(', ')}` : '';
    await mailTransporter.sendMail({
      from: process.env.SMTP_FROM || '"QEB Sistema" <no-reply@qeb.mx>',
      to,
      subject: `Reservas desplazadas — propuesta ${idquote}`,
      text: `Se desplazaron ${cuantas} reserva(s)${cat}${art} de la propuesta ${idquote}. Hay que volver a reservarlas.${piezas}`,
    });
  } catch (e) {
    console.error('[desplazamiento] no se pudo enviar correo a asesores', e);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// FUENTE CENTRAL de qué OCUPA un espacio físico tradicional en un período.
//
// Modelo (2026-08): la ocupación se parte en dos niveles según el estatus de la
// reserva:
//   • FIRME (vendido)  → OCUPA: bloquea a TODOS (propuestas y campañas).
//   • TENTATIVO (hold de propuesta) → NO ocupa: varias propuestas pueden apartar
//     la misma pieza; se resuelve al vender (pase a ventas / aprobar).
//
// Exenciones de ocupación (no bloquean el espacio tradicional):
//   • Digital: spots ilimitados (se filtra por inventarios.tradicional_digital).
//   • IM- (impresión): es producción, no renta de la cara — usar
//     articuloOcupaInventario().
//
// PASO 1 (este commit): solo se DEFINE la partición. `ESTATUS_QUE_BLOQUEAN`
// queda como la UNIÓN firme+tentativo → mismo comportamiento que antes. El
// bloqueo se apuntará solo a FIRME en el paso 2.
// ─────────────────────────────────────────────────────────────────────────────

// FIRME = vendido: ocupa el espacio, bloquea a todos.
export const ESTATUS_FIRME = [
  'Vendido',
  'Vendido bonificado',
  // 'Con Arte'/'Sin Arte' = reserva ya VENDIDA con (o sin) arte; el cliente SIGUE
  // teniendo el espacio, así que ocupan igual. Su estatus_original es
  // Vendido/Vendido bonificado; migrarán cuando se limpie la columna estatus
  // (el estado del arte vive aparte, en reservas.arte_aprobado).
  'Con Arte',
  'Sin Arte',
] as const;

// TENTATIVO = hold de propuesta: NO ocupa, no bloquea (permite duplicados).
export const ESTATUS_TENTATIVO = [
  'Reservado',
  'Bonificado',
] as const;

// BLOQUEADO = apartado EXCLUSIVO de propuesta (candado de Tráfico, feature
// "bloquear circuitos" 2026-11). Se comporta como FIRME para OCUPAR el espacio:
// bloquea el alta (no se puede duplicar) y NO se puede desplazar/robar — pero NO
// es una venta (no cuenta como Vendido en reportes/SAP). Al pase a ventas se
// convierte a Vendido / Vendido bonificado. Reversible: al quitarlo regresa a
// Reservado / Bonificado (multireserva).
export const ESTATUS_BLOQUEADO = [
  'Reservado Bloqueado',
  'Bonificado Bloqueado',
] as const;

// Mapas de ida/vuelta entre el hold tentativo y su variante bloqueada.
export const ESTATUS_A_BLOQUEADO: Record<string, string> = {
  Reservado: 'Reservado Bloqueado',
  Bonificado: 'Bonificado Bloqueado',
};
export const ESTATUS_DESDE_BLOQUEADO: Record<string, string> = {
  'Reservado Bloqueado': 'Reservado',
  'Bonificado Bloqueado': 'Bonificado',
};

// OCUPA = firme (vendido) + bloqueado (apartado exclusivo de propuesta). Ambos
// impiden que OTRA propuesta/campaña aparte la misma pieza en el período; los
// tentativos NO. Este es el set correcto para el candado de alta y disponibles.
export const ESTATUS_OCUPA = [
  ...ESTATUS_FIRME,
  ...ESTATUS_BLOQUEADO,
] as const;

// Estatus que HOY impiden reusar un espacio físico tradicional en el mismo
// período. Unión firme+bloqueado+tentativo = lista histórica (ahora incluye el
// bloqueado, que bloquea aún más que un tentativo).
// IMPORTANTE: alinear con `getDisponibles` en inventarios.controller.ts.
export const ESTATUS_QUE_BLOQUEAN = [
  ...ESTATUS_FIRME,
  ...ESTATUS_BLOQUEADO,
  ...ESTATUS_TENTATIVO,
] as const;

// Listas listas para interpolar en SQL raw (valores constantes → sin inyección).
export const ESTATUS_FIRME_SQL = ESTATUS_FIRME.map((e) => `'${e}'`).join(',');
export const ESTATUS_OCUPA_SQL = ESTATUS_OCUPA.map((e) => `'${e}'`).join(',');
export const ESTATUS_QUE_BLOQUEAN_SQL = ESTATUS_QUE_BLOQUEAN.map((e) => `'${e}'`).join(',');

/** ¿El estatus de una reserva OCUPA físicamente el espacio (venta firme)? */
export function esEstatusFirme(estatus: string | null | undefined): boolean {
  return !!estatus && (ESTATUS_FIRME as readonly string[]).includes(estatus);
}

/** ¿El estatus es un hold tentativo de propuesta (no ocupa)? */
export function esEstatusTentativo(estatus: string | null | undefined): boolean {
  return !!estatus && (ESTATUS_TENTATIVO as readonly string[]).includes(estatus);
}

/** ¿El estatus es un apartado EXCLUSIVO/bloqueado de propuesta (ocupa, no es venta)? */
export function esEstatusBloqueado(estatus: string | null | undefined): boolean {
  return !!estatus && (ESTATUS_BLOQUEADO as readonly string[]).includes(estatus);
}

/**
 * ¿El artículo de la cara ocupa el espacio físico? Los IM- (impresión) NO
 * ocupan (son producción); el resto (RT/BF/CF/CT/IN) sí. Digital se exenta
 * aparte por inventarios.tradicional_digital.
 */
export function articuloOcupaInventario(articulo: string | null | undefined): boolean {
  if (!articulo) return true; // conservador: sin artículo, asumimos que ocupa
  return !/^\s*IM-/i.test(articulo);
}

// ─────────────────────────────────────────────────────────────────────────────
// BLOQUEO ADMINISTRATIVO del inventario (inventarios.estatus).
//
// Clasificaciones que se comportan IGUAL para efectos de ocupación: la pieza
// NO se puede utilizar/reservar, sale de disponibles y del mapa, y al aplicarse
// se liberan sus reservas actuales/futuras. La diferencia es solo de etiqueta.
// Cualquier check de "¿se puede usar esta pieza?" debe pasar por estas
// constantes — no comparar contra un valor suelto.
//
// 'No Disponible' es el nombre nuevo de 'Bloqueado' (rename oct-2026). 'Bloqueado'
// se queda en la lista como sinónimo legacy: siguen existiendo filas con ese valor
// hasta que corra la migración de datos (y clientes/scripts viejos que lo mandan).
// NUNCA quitarlo de aquí — hacerlo volvería reservables las piezas legacy.
// ─────────────────────────────────────────────────────────────────────────────
export const ESTATUS_INVENTARIO_BLOQUEO = ['No Disponible', 'Bloqueado', 'Inhabilitado'] as const;
export type TipoBloqueoInventario = (typeof ESTATUS_INVENTARIO_BLOQUEO)[number];

/**
 * Expande el valor de un filtro `?estatus=` de inventarios: 'No Disponible' y
 * 'Bloqueado' son el MISMO concepto (rename), así que filtrar por cualquiera de
 * los dos debe traer ambos (filas migradas + legacy). Los demás valores pasan
 * tal cual.
 */
export function expandEstatusInventarioFiltro(estatus: string): string[] {
  return estatus === 'No Disponible' || estatus === 'Bloqueado'
    ? ['No Disponible', 'Bloqueado']
    : [estatus];
}

// Bloqueo + 'Inactivo' (fantasmas archivados): todo lo que NO se puede ocupar.
export const ESTATUS_INVENTARIO_NO_UTILIZABLE = [...ESTATUS_INVENTARIO_BLOQUEO, 'Inactivo'] as const;

export const ESTATUS_INVENTARIO_BLOQUEO_SQL = ESTATUS_INVENTARIO_BLOQUEO.map((e) => `'${e}'`).join(',');
export const ESTATUS_INVENTARIO_NO_UTILIZABLE_SQL = ESTATUS_INVENTARIO_NO_UTILIZABLE.map((e) => `'${e}'`).join(',');

/** ¿El inventario está bloqueado administrativamente (Bloqueado o Inhabilitado)? */
export function esInventarioBloqueado(estatus: string | null | undefined): boolean {
  return !!estatus && (ESTATUS_INVENTARIO_BLOQUEO as readonly string[]).includes(estatus);
}

/** ¿El inventario NO se puede utilizar/ocupar (Bloqueado, Inhabilitado o Inactivo)? */
export function esInventarioNoUtilizable(estatus: string | null | undefined): boolean {
  return !!estatus && (ESTATUS_INVENTARIO_NO_UTILIZABLE as readonly string[]).includes(estatus);
}

type TxClient = PrismaClient | Prisma.TransactionClient;

interface GetEspaciosBloqueadosArgs {
  // Rango del período pedido (catorcena, mensual, o lo que sea).
  fechaInicio: Date;
  fechaFin: Date;
  // solicitudCaras_id que pertenecen a la propuesta/campaña actual — se excluyen
  // del bloqueo (para no chocar con reservas propias al re-guardar).
  excludeCaraIds?: number[];
  // Cliente prisma o transacción opcional. Default: instancia global.
  tx?: TxClient;
}

/**
 * Devuelve el set de `espacio_inventario.id` que están bloqueados en el rango
 * de fechas dado, EXCLUYENDO los que corresponden a inventarios digitales
 * (los digitales tienen spots ilimitados — varias campañas comparten pantalla).
 *
 * Solo cuenta reservas FIRMES (vendidas): las tentativas de propuesta
 * (Reservado/Bonificado) NO bloquean — varias propuestas pueden apartar la
 * misma pieza; el ganador se define al vender (ver guardián de aprobación).
 *
 * Filtra por `solicitudCaras.inicio_periodo`/`fin_periodo` (no por
 * `reservas.calendario_id`) — eso evita que reservas con calendario huérfano
 * o desincronizado escapen al check.
 */
export async function getEspaciosBloqueados(
  args: GetEspaciosBloqueadosArgs
): Promise<Set<number>> {
  const { fechaInicio, fechaFin, excludeCaraIds, tx } = args;
  const client = tx ?? defaultPrisma;

  const excludeFilter = excludeCaraIds && excludeCaraIds.length > 0
    ? `AND rv.solicitudCaras_id NOT IN (${excludeCaraIds.map(() => '?').join(',')})`
    : '';

  const reservasExistentes = await client.$queryRawUnsafe<{ inventario_id: number }[]>(
    `SELECT DISTINCT rv.inventario_id
     FROM reservas rv
     INNER JOIN solicitudCaras sc ON sc.id = rv.solicitudCaras_id
     WHERE rv.deleted_at IS NULL
       -- Ocupan: firmes (vendidas) + bloqueadas (apartado exclusivo de propuesta).
       AND rv.estatus IN (${ESTATUS_OCUPA_SQL})
       -- IM (impresión) no ocupa el espacio físico → no bloquea.
       AND (sc.articulo IS NULL OR sc.articulo NOT LIKE 'IM-%')
       AND sc.inicio_periodo <= ?
       AND sc.fin_periodo >= ?
       ${excludeFilter}`,
    fechaFin,
    fechaInicio,
    ...(excludeCaraIds || [])
  );

  const espacioIdsExistentes = [...new Set(reservasExistentes.map(r => Number(r.inventario_id)))];
  if (espacioIdsExistentes.length === 0) return new Set();

  // Identificar cuáles de esos espacios corresponden a inventarios DIGITALES
  // para excluirlos. Confiamos solo en `inventarios.tradicional_digital`:
  // `total_espacios > 0` NO es un discriminador válido (tradicionales también
  // tienen total_espacios=1).
  const phDig = espacioIdsExistentes.map(() => '?').join(',');
  const digitalRows = await client.$queryRawUnsafe<{ id: number }[]>(
    `SELECT ei.id FROM espacio_inventario ei
     JOIN inventarios i ON i.id = ei.inventario_id
     WHERE ei.id IN (${phDig})
       AND i.tradicional_digital = 'Digital'`,
    ...espacioIdsExistentes
  );
  const digitalEspacioIds = new Set(digitalRows.map(r => Number(r.id)));

  return new Set(
    espacioIdsExistentes.filter(id => !digitalEspacioIds.has(id))
  );
}

/**
 * Crea una reserva con protección anti-doble-booking concurrente.
 *
 * Antes el flujo era: leer espaciosBloqueados → check in-memory → INSERT.
 * Eso permitía que 3 usuarios simultáneos pasaran el check al mismo tiempo
 * (cada uno con su snapshot) y los 3 inserts triunfaran → triple booking.
 *
 * Ahora: dentro de una transacción se hace `SELECT ... FOR UPDATE` sobre
 * el `espacio_inventario` específico — esto serializa intentos concurrentes
 * sobre el mismo espacio. Después se re-chequea si alguien ya tomó el
 * espacio para el período pedido; si no, INSERT. Si sí, retorna OCCUPIED.
 *
 * Digital se considera infinito (no chequea conflicto).
 */
export async function createReservaConLock(
  data: Prisma.reservasUncheckedCreateInput,
  fechaInicio: Date,
  fechaFin: Date,
  excludeCaraIds?: number[],
  // OPCIONAL: inventario_id padre del espacio, ya precalculado por el caller en
  // bulk. Si viene, evita el SELECT extra dentro de la transacción (solo se usa
  // para el payload del emit, no afecta la correctitud de la reserva). Si no
  // viene (undefined), se consulta como antes — los callers viejos no cambian.
  cachedInvId?: number | null,
): Promise<{ ok: true; reserva: { id: number } } | { ok: false; reason: 'OCCUPIED' | 'BLOCKED' }> {
  const espacioId = Number(data.inventario_id);
  try {
    const reserva = await defaultPrisma.$transaction(async (tx) => {
      // Lock de fila sobre el espacio. Concurrentes en mismo espacio esperan.
      await tx.$executeRawUnsafe('SELECT id FROM espacio_inventario WHERE id = ? FOR UPDATE', espacioId);

      // Estatus + tipo del inventario padre (mismo SELECT, con el espacio ya
      // bloqueado por el FOR UPDATE de arriba → lectura consistente).
      const invRow = await tx.$queryRawUnsafe<{ td: string | null; estatus: string | null }[]>(
        `SELECT i.tradicional_digital AS td, i.estatus AS estatus
         FROM espacio_inventario ei
         INNER JOIN inventarios i ON i.id = ei.inventario_id
         WHERE ei.id = ? LIMIT 1`,
        espacioId
      );

      // CANDADO DE ESTATUS: una pieza No Disponible/Bloqueado/Inhabilitado/Inactivo NO se puede
      // reservar, aunque el front la mande (p. ej. un circuito borrador que la
      // traía desde antes de inhabilitarla, o un request stale). getDisponibles ya
      // la excluye del listado; esto es el candado DURO del lado servidor que cierra
      // ese hueco de borde. Aplica también a Digital: inhabilitada es inhabilitada.
      if (esInventarioNoUtilizable(invRow[0]?.estatus)) {
        throw new Error('INVENTARIO_BLOQUEADO');
      }

      const isDigital = invRow[0]?.td === 'Digital';

      if (!isDigital) {
        const excludeFilter = excludeCaraIds && excludeCaraIds.length > 0
          ? `AND rv.solicitudCaras_id NOT IN (${excludeCaraIds.map(() => '?').join(',')})`
          : '';
        // Choca contra reservas que OCUPAN: firmes (vendidas) + bloqueadas
        // (apartado exclusivo de propuesta). Las tentativas de otras propuestas
        // (Reservado/Bonificado) NO bloquean → se permiten duplicados en
        // propuestas; el ganador se resuelve al vender o al bloquear.
        const conflict = await tx.$queryRawUnsafe<{ c: bigint }[]>(
          `SELECT COUNT(*) c FROM reservas rv
           INNER JOIN solicitudCaras sc ON sc.id = rv.solicitudCaras_id
           WHERE rv.inventario_id = ?
             AND rv.deleted_at IS NULL
             AND rv.estatus IN (${ESTATUS_OCUPA_SQL})
             AND (sc.articulo IS NULL OR sc.articulo NOT LIKE 'IM-%')
             AND sc.inicio_periodo <= ?
             AND sc.fin_periodo >= ?
             ${excludeFilter}`,
          espacioId, fechaFin, fechaInicio, ...(excludeCaraIds || [])
        );
        if (Number(conflict[0].c) > 0) {
          throw new Error('ESPACIO_OCUPADO');
        }
      }

      const created = await tx.reservas.create({ data, select: { id: true } });

      // Para el evento socket: inventarios.id padre del espacio. Si el caller ya
      // lo precalculó en bulk (cachedInvId !== undefined) lo usamos y evitamos el
      // round-trip; si no, lo consultamos como siempre.
      let invId: number | null;
      if (cachedInvId !== undefined) {
        invId = cachedInvId;
      } else {
        const invParentRow = await tx.$queryRawUnsafe<{ inv_id: number | null }[]>(
          `SELECT inventario_id AS inv_id FROM espacio_inventario WHERE id = ? LIMIT 1`,
          espacioId
        );
        invId = invParentRow[0]?.inv_id ?? null;
      }

      return {
        reserva: created,
        invId,
      };
      // maxWait alto: bajo el paralelismo de reservas (lotes) + la carga concurrente
      // del front (getDisponibles/reservas-modal), conseguir una conexión del pool
      // puede tardar más de los 2s default. Esperamos hasta 20s para NO soltar items
      // por un P2028 ("unable to start a transaction in the given time"). timeout =
      // tope de EJECUCIÓN de la transacción una vez iniciada.
    }, { timeout: 10000, maxWait: 20000 });

    // Observador de conflictos: anota el sitio para que la verificacion
    // dirigida (debounced) corra tras la rafaga. Nunca interviene en la reserva.
    // Solo creaciones FIRMES: las tentativas de propuestas pueden encimarse por
    // diseño y el detector no las cuenta — registrarlas seria correr en vano.
    if (esEstatusFirme(String(data.estatus ?? ''))) {
      registrarReservaCreada(reserva.invId);
    }

    // Emitir evento real-time para que otros buscadores de inventario en
    // vivo quiten este espacio de su listado de disponibles.
    // Se hace fuera de la transacción para no bloquear el commit.
    try {
      emitToAll(SOCKET_EVENTS.INVENTARIO_OCUPADO, {
        espacioId,
        inventarioId: reserva.invId,
        fechaInicio: fechaInicio.toISOString(),
        fechaFin: fechaFin.toISOString(),
      });
    } catch (emitErr) {
      console.error('Error emitiendo INVENTARIO_OCUPADO:', emitErr);
    }

    return { ok: true, reserva: reserva.reserva };
  } catch (err) {
    if ((err as Error).message === 'ESPACIO_OCUPADO') {
      return { ok: false, reason: 'OCCUPIED' };
    }
    if ((err as Error).message === 'INVENTARIO_BLOQUEADO') {
      return { ok: false, reason: 'BLOCKED' };
    }
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GUARDIÁN DE VENTA (reemplaza al stored proc `actualizar_reservas`).
//
// Al aprobar una propuesta sus reservas tentativas se vuelven firmes:
//   Reservado  → Vendido      ·      Bonificado → Vendido bonificado
//
// Pero ANTES de flipar cada pieza TRADICIONAL (no IM, no digital) se bloquea su
// espacio (SELECT … FOR UPDATE) y se verifica que ninguna OTRA cotización la
// tenga ya FIRME en el período. Si alguna choca, se lanza VentaConflictoError:
// la transacción de aprobación se revierte y NO se flipa nada, para que el
// usuario re-edite. Así nunca se crean dos ventas de la misma pieza tradicional
// en la misma catorcena.
//
// Gana quien flipa primero: el FOR UPDATE serializa aprobaciones simultáneas.
// Digital (spots ilimitados) e IM (impresión, no ocupa) se flipan sin chequear.
// ─────────────────────────────────────────────────────────────────────────────

export interface ConflictoVenta {
  reservaId: number;
  espacioId: number;
  codigoUnico: string | null;
  inicioPeriodo: string; // YYYY-MM-DD
  finPeriodo: string;
}

export class VentaConflictoError extends Error {
  conflictos: ConflictoVenta[];
  constructor(conflictos: ConflictoVenta[]) {
    super(`VENTA_CONFLICTO: ${conflictos.length} pieza(s) ya vendida(s) en el período`);
    this.name = 'VentaConflictoError';
    this.conflictos = conflictos;
  }
}

interface TentativaRow {
  reserva_id: number;
  espacio_id: number;
  estatus: string;
  inicio: Date;
  fin: Date;
  es_digital: number; // 0/1
  es_im: number;      // 0/1
  codigo_unico: string | null;
}

// Info de una reserva de OTRA propuesta que se desplaza (pierde la pieza) porque
// esta propuesta la vendió. La consume el controlador para notificar al dueño.
export interface DesplazadaInfo {
  reservaId: number;
  idquotePerdedora: string; // cotización/propuesta que pierde la pieza
  espacioId: number;
  codigoUnico: string | null;
  inicioPeriodo: string;
  finPeriodo: string;
}

interface EvictRow {
  reserva_id: number;
  idquote: string;
  ini: Date;
  fin: Date;
}

/**
 * Convierte las reservas tentativas (Reservado/Bonificado) de una propuesta en
 * firmes (Vendido / Vendido bonificado), con guardián de colisión sobre las
 * piezas tradicionales. DEBE llamarse DENTRO de la transacción de aprobación
 * (necesita mantener los locks hasta el commit).
 *
 * Lanza VentaConflictoError si alguna pieza tradicional (no IM) ya está vendida
 * por otra cotización en el período → no flipa nada (la tx se revierte).
 */
export async function venderReservasPropuestaConGuardian(
  tx: Prisma.TransactionClient,
  propuestaId: number,
  // `vendidasIds` = las reservas que CRUZARON de propuesta a campaña en este
  // pase a ventas. Las guarda pase-ventas.service para que la Vista Compartir
  // distinga lo que se vino de la propuesta de lo agregado luego en campaña.
): Promise<{ vendidas: number; vendidasIds: number[]; desplazadas: DesplazadaInfo[]; conflictivas: number }> {
  // Reservas tentativas de la propuesta. `reservas.inventario_id` es polimórfico
  // (espacio_inventario.id o inventarios.id) → se resuelve por COALESCE para
  // saber si es Digital y su codigo_unico. ORDER BY espacio para bloquear siempre
  // en el mismo orden (evita deadlocks entre aprobaciones concurrentes).
  const tentativas = await tx.$queryRawUnsafe<TentativaRow[]>(
    `SELECT r.id AS reserva_id, r.inventario_id AS espacio_id, r.estatus,
            sc.inicio_periodo AS inicio, sc.fin_periodo AS fin,
            (COALESCE(invE.tradicional_digital, invD.tradicional_digital) = 'Digital') AS es_digital,
            (sc.articulo LIKE 'IM-%') AS es_im,
            COALESCE(invE.codigo_unico, invD.codigo_unico) AS codigo_unico
     FROM reservas r
     INNER JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
     LEFT JOIN espacio_inventario ei ON ei.id = r.inventario_id
     LEFT JOIN inventarios invE ON invE.id = ei.inventario_id
     LEFT JOIN inventarios invD ON invD.id = r.inventario_id
     WHERE sc.idquote = CAST(? AS CHAR)
       AND r.deleted_at IS NULL
       -- Incluye las BLOQUEADAS: un circuito bloqueado por Tráfico también cruza
       -- a venta ('Reservado Bloqueado'→Vendido, 'Bonificado Bloqueado'→Vendido bonificado).
       AND r.estatus IN ('Reservado','Bonificado','Reservado Bloqueado','Bonificado Bloqueado')
     ORDER BY r.inventario_id`,
    propuestaId,
  );

  // Flip para TODAS las tentativas (digital/IM también se venden; solo no ocupan
  // ni participan del guardián). ocupaEspacios = piezas TRADICIONALES (no IM/digital).
  const idsVendido: number[] = [];
  const idsVendidoBon: number[] = [];
  const ocupaEspacios = new Set<number>();
  for (const t of tentativas) {
    // Bonificado y Bonificado Bloqueado → Vendido bonificado; el resto → Vendido.
    if (t.estatus === 'Bonificado' || t.estatus === 'Bonificado Bloqueado') idsVendidoBon.push(t.reserva_id);
    else idsVendido.push(t.reserva_id);
    if (!Number(t.es_digital) && !Number(t.es_im)) ocupaEspacios.add(t.espacio_id);
  }

  const desplazadas: DesplazadaInfo[] = [];
  const idsAEvictar: number[] = [];
  // Piezas de ESTA propuesta que ya se vendieron firme en OTRA campaña: se
  // quitan (no se venden aquí) en vez de abortar la aprobación. Ver más abajo.
  const idsConflicto = new Set<number>();

  // BATCH: en vez de 3 queries por reserva (lock+check+evict) en serie —que a 120
  // reservas contra BD remota revienta los 30s de la tx— hacemos ~3 queries TOTAL.
  if (ocupaEspacios.size > 0) {
    const espacioList = [...ocupaEspacios];
    const ph = espacioList.map(() => '?').join(',');
    // 1) Lock masivo de los espacios tradicionales (1 query). ORDER BY id para
    //    bloquear siempre en el mismo orden (deadlock-safe) y serializar aprobaciones.
    await tx.$executeRawUnsafe(
      `SELECT id FROM espacio_inventario WHERE id IN (${ph}) ORDER BY id FOR UPDATE`,
      ...espacioList,
    );

    // 2) Conflictos (1 query, self-join): tentativas tradicionales de esta propuesta
    //    cuya pieza YA está firme por OTRA cotización en el período (traslape).
    const conflictRows = await tx.$queryRawUnsafe<{
      reserva_id: number; espacio_id: number; inicio: string; fin: string; codigo_unico: string | null;
    }[]>(
      `SELECT DISTINCT r.id AS reserva_id, r.inventario_id AS espacio_id,
              DATE_FORMAT(sc.inicio_periodo, '%Y-%m-%d') AS inicio,
              DATE_FORMAT(sc.fin_periodo, '%Y-%m-%d') AS fin,
              COALESCE(invE.codigo_unico, invD.codigo_unico) AS codigo_unico
       FROM reservas r
       INNER JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
       LEFT JOIN espacio_inventario ei ON ei.id = r.inventario_id
       LEFT JOIN inventarios invE ON invE.id = ei.inventario_id
       LEFT JOIN inventarios invD ON invD.id = r.inventario_id
       INNER JOIN reservas r2 ON r2.inventario_id = r.inventario_id
         -- Conflicto = la pieza ya la OCUPA otra cotización (vendida O bloqueada).
         AND r2.deleted_at IS NULL AND r2.estatus IN (${ESTATUS_OCUPA_SQL})
       INNER JOIN solicitudCaras sc2 ON sc2.id = r2.solicitudCaras_id
         AND sc2.idquote <> CAST(? AS CHAR)
         AND sc2.inicio_periodo <= sc.fin_periodo AND sc2.fin_periodo >= sc.inicio_periodo
       WHERE sc.idquote = CAST(? AS CHAR)
         AND r.deleted_at IS NULL AND r.estatus IN ('Reservado','Bonificado','Reservado Bloqueado','Bonificado Bloqueado')
         AND COALESCE(invE.tradicional_digital, invD.tradicional_digital) = 'Tradicional'
         AND (sc.articulo IS NULL OR sc.articulo NOT LIKE 'IM-%')`,
      propuestaId, propuestaId,
    );

    // Feedback jefe 2026-09-08: las piezas que YA se vendieron firme en OTRA
    // campaña NO deben BLOQUEAR la aprobación. En vez de abortar (antes:
    // VentaConflictoError, respondía 409 "N piezas ya se vendieron"), se QUITAN
    // de esta propuesta: NO se venden aquí (se excluyen del flip) y se
    // soft-deletean. La propuesta se aprueba igual y puede quedar incompleta.
    // Sigue sin haber doble venta: esas piezas se quedan con la otra campaña.
    for (const x of conflictRows) idsConflicto.add(Number(x.reserva_id));

    // 3) Desplazamiento (1 query): tentativas de OTRAS propuestas sobre las piezas
    //    ganadas → se soft-deletean y se devuelven para notificar.
    const evictRows = await tx.$queryRawUnsafe<{
      reserva_id: number; idquote: string; ini: string; fin: string; codigo_unico: string | null; espacio_id: number;
    }[]>(
      `SELECT DISTINCT r2.id AS reserva_id, sc2.idquote AS idquote,
              DATE_FORMAT(sc2.inicio_periodo, '%Y-%m-%d') AS ini,
              DATE_FORMAT(sc2.fin_periodo, '%Y-%m-%d') AS fin,
              COALESCE(invE.codigo_unico, invD.codigo_unico) AS codigo_unico,
              r.inventario_id AS espacio_id
       FROM reservas r
       INNER JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
       LEFT JOIN espacio_inventario ei ON ei.id = r.inventario_id
       LEFT JOIN inventarios invE ON invE.id = ei.inventario_id
       LEFT JOIN inventarios invD ON invD.id = r.inventario_id
       INNER JOIN reservas r2 ON r2.inventario_id = r.inventario_id
         AND r2.deleted_at IS NULL AND r2.estatus IN ('Reservado','Bonificado')
       INNER JOIN solicitudCaras sc2 ON sc2.id = r2.solicitudCaras_id
         AND sc2.idquote <> CAST(? AS CHAR)
         AND sc2.inicio_periodo <= sc.fin_periodo AND sc2.fin_periodo >= sc.inicio_periodo
         -- No robar reservas de una propuesta YA VENDIDA (bug 81279).
         -- OJO: NO basta con que exista fila en campania. Esa fila se crea junto
         -- con la cotización (solicitudes.controller, "5. Create campania", status
         -- 'inactiva'), así que TODA propuesta tiene una desde que nace y este
         -- guardia terminaba excluyendo al 100% de ellas → el desplazamiento nunca
         -- ocurría. Lo que identifica una venta real es la aprobación.
         AND NOT EXISTS (
           SELECT 1 FROM campania cam2
             INNER JOIN cotizacion cot2 ON cot2.id = cam2.cotizacion_id
             INNER JOIN propuesta p2 ON p2.id = cot2.id_propuesta
            WHERE cot2.id_propuesta = CAST(sc2.idquote AS UNSIGNED)
              AND (cam2.fecha_aprobacion IS NOT NULL
                   OR p2.status IN ('Aprobada', 'Pase a ventas')))
       WHERE sc.idquote = CAST(? AS CHAR)
         AND r.deleted_at IS NULL AND r.estatus IN ('Reservado','Bonificado')
         AND COALESCE(invE.tradicional_digital, invD.tradicional_digital) = 'Tradicional'
         AND (sc.articulo IS NULL OR sc.articulo NOT LIKE 'IM-%')`,
      propuestaId, propuestaId,
    );
    const evictSeen = new Set<number>();
    for (const e of evictRows) {
      if (evictSeen.has(e.reserva_id)) continue;
      evictSeen.add(e.reserva_id);
      idsAEvictar.push(e.reserva_id);
      desplazadas.push({
        reservaId: e.reserva_id,
        idquotePerdedora: String(e.idquote),
        espacioId: e.espacio_id,
        codigoUnico: e.codigo_unico,
        inicioPeriodo: String(e.ini),
        finPeriodo: String(e.fin),
      });
    }
  }

  // Excluir del flip las piezas en conflicto (perdieron contra otra campaña firme).
  const vendido = idsVendido.filter(id => !idsConflicto.has(id));
  const vendidoBon = idsVendidoBon.filter(id => !idsConflicto.has(id));

  // Flip (batch) + soft-delete de desplazadas y de las conflictivas (batch).
  if (vendido.length > 0) {
    await tx.reservas.updateMany({ where: { id: { in: vendido } }, data: { estatus: 'Vendido' } });
  }
  if (vendidoBon.length > 0) {
    await tx.reservas.updateMany({ where: { id: { in: vendidoBon } }, data: { estatus: 'Vendido bonificado' } });
  }
  const idsRemovidas = [...new Set<number>([...idsAEvictar, ...idsConflicto])];
  if (idsRemovidas.length > 0) {
    await tx.reservas.updateMany({ where: { id: { in: idsRemovidas } }, data: { deleted_at: new Date() } });
  }

  return {
    vendidas: vendido.length + vendidoBon.length,
    vendidasIds: [...vendido, ...vendidoBon],
    desplazadas,
    conflictivas: idsConflicto.size,
  };
}

/**
 * Desplaza (soft-delete) las reservas TENTATIVAS (Reservado/Bonificado) de OTRAS
 * cotizaciones sobre las piezas físicas `espacioIds` que solapan [fechaInicio, fechaFin].
 * Se usa cuando una campaña FIRMA inventario directamente (createReservas) y debe
 * "robarle" la pieza a las propuestas que solo la tenían tentativa —el mismo desalojo
 * que hace el guardián al aprobar, pero para el alta directa en campaña.
 * Solo aplica a inventario Tradicional (digital comparte; IM no ocupa).
 * Devuelve las desplazadas para notificar a sus dueños.
 */
export async function desplazarTentativasEnEspacios(
  client: TxClient,
  espacioIds: number[],
  fechaInicio: Date,
  fechaFin: Date,
  excludeIdquote: string,
): Promise<DesplazadaInfo[]> {
  const espacios = [...new Set(espacioIds.map(Number).filter(n => !Number.isNaN(n)))];
  if (espacios.length === 0) return [];
  const ph = espacios.map(() => '?').join(',');
  // El propio idquote de la campaña NO se filtra en SQL (sus reservas son firmes, no
  // entran en el IN de tentativas); se descarta en JS por seguridad, evitando además
  // riesgo de colación al comparar idquote contra un parámetro.
  const rows = await client.$queryRawUnsafe<Array<{
    reserva_id: number; idquote: string; ini: string; fin: string;
    codigo_unico: string | null; espacio_id: number;
  }>>(
    `SELECT DISTINCT r2.id AS reserva_id, sc2.idquote AS idquote,
            DATE_FORMAT(sc2.inicio_periodo, '%Y-%m-%d') AS ini,
            DATE_FORMAT(sc2.fin_periodo, '%Y-%m-%d') AS fin,
            COALESCE(invE.codigo_unico, invD.codigo_unico) AS codigo_unico,
            r2.inventario_id AS espacio_id
     FROM reservas r2
     INNER JOIN solicitudCaras sc2 ON sc2.id = r2.solicitudCaras_id
     LEFT JOIN espacio_inventario ei ON ei.id = r2.inventario_id
     LEFT JOIN inventarios invE ON invE.id = ei.inventario_id
     LEFT JOIN inventarios invD ON invD.id = r2.inventario_id
     WHERE r2.inventario_id IN (${ph})
       AND r2.deleted_at IS NULL
       AND r2.estatus IN ('Reservado', 'Bonificado')
       AND sc2.inicio_periodo <= ? AND sc2.fin_periodo >= ?
       AND COALESCE(invE.tradicional_digital, invD.tradicional_digital) = 'Tradicional'
       AND (sc2.articulo IS NULL OR sc2.articulo NOT LIKE 'IM-%')
       -- No robar reservas de una propuesta YA VENDIDA (bug 81279). Mismo criterio
       -- que en venderReservasPropuestaConGuardian: la sola existencia de la fila
       -- en campania NO sirve (se crea junto con la cotización, así que la tienen
       -- todas); lo que marca una venta real es la aprobación.
       AND NOT EXISTS (
         SELECT 1 FROM campania cam2
           INNER JOIN cotizacion cot2 ON cot2.id = cam2.cotizacion_id
           INNER JOIN propuesta p2 ON p2.id = cot2.id_propuesta
          WHERE cot2.id_propuesta = CAST(sc2.idquote AS UNSIGNED)
            AND (cam2.fecha_aprobacion IS NOT NULL
                 OR p2.status IN ('Aprobada', 'Pase a ventas')))`,
    ...espacios, fechaFin, fechaInicio,
  );
  if (rows.length === 0) return [];
  const seen = new Set<number>();
  const ids: number[] = [];
  const desplazadas: DesplazadaInfo[] = [];
  for (const r of rows) {
    if (String(r.idquote) === String(excludeIdquote)) continue;
    if (seen.has(r.reserva_id)) continue;
    seen.add(r.reserva_id);
    ids.push(r.reserva_id);
    desplazadas.push({
      reservaId: r.reserva_id,
      idquotePerdedora: String(r.idquote),
      espacioId: Number(r.espacio_id),
      codigoUnico: r.codigo_unico,
      inicioPeriodo: String(r.ini),
      finPeriodo: String(r.fin),
    });
  }
  if (ids.length === 0) return [];
  await client.reservas.updateMany({ where: { id: { in: ids } }, data: { deleted_at: new Date() } });
  return desplazadas;
}

/** Contexto opcional del desplazamiento, para el historial (quién movió qué a dónde). */
export interface DesplazamientoContexto {
  usuarioNombre?: string;
  usuarioId?: number;
  campanaId?: number;      // campaña/propuesta GANADORA (a donde se fueron las piezas)
  campanaNombre?: string;
  origen?: 'campana' | 'aprobacion' | 'bloqueo';
}

/**
 * Al desplazar reservas tentativas de otras propuestas (por pase a ventas o por alta
 * directa en campaña) esta función, por cada propuesta perdedora:
 *  - (R3) crea la tarea "Reserva desplazada" a sus asesores (id_asignado) Y a Tráfico;
 *  - (R4) la deja en estatus "Ajuste Inventario" (bloquea edición de circuitos a asesores);
 *  - emite RESERVA_ELIMINADA para que, si está abierta, se refresque sola;
 *  - (R1) registra en su historial el desplazamiento SIN el usuario, con el id de la
 *         ganadora y el motivo "…por el pase a ventas".
 * Y una vez, (R2) registra en el historial de la GANADORA (campaña o propuesta) que se
 * quedó con ubicaciones de otras propuestas.
 * Compartido por el approve (#4b) y por createReservas de campañas.
 */
export async function notificarReservasDesplazadas(
  desplazadas: DesplazadaInfo[],
  ctx: DesplazamientoContexto = {},
): Promise<void> {
  if (desplazadas.length === 0) return;
  const porPropuesta = new Map<string, DesplazadaInfo[]>();
  for (const d of desplazadas) {
    const arr = porPropuesta.get(d.idquotePerdedora) || [];
    arr.push(d);
    porPropuesta.set(d.idquotePerdedora, arr);
  }

  // Ganadora: campaña (alta directa) o propuesta (pase a ventas). Solo se usa para
  // el historial de la GANADORA (R2). En el de la PERDEDORA (R1) NO se revela quién
  // se quedó las reservas — instrucción del jefe: "que no sepan a dónde se fueron".
  const ganadorEsCampana = (ctx.origen ?? 'campana') === 'campana';

  // (R3) Usuarios de Tráfico (una sola consulta) para avisarles además de los asesores.
  let traficoIds: number[] = [];
  try {
    const trafico = await defaultPrisma.usuario.findMany({
      where: {
        OR: [
          { puesto: { contains: 'Tráfico' } }, { puesto: { contains: 'Trafico' } },
          { area: { contains: 'Tráfico' } }, { area: { contains: 'Trafico' } },
        ],
        deleted_at: null,
        NOT: { user_role: 'Coordinador de Diseño' },
      },
      select: { id: true },
    });
    traficoIds = trafico.map(u => u.id);
  } catch { /* noop */ }

  const now = new Date();
  const fin = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  // Estatus "muertos": la propuesta ya no se trabaja, no tiene sentido mandarla a ajuste.
  // Aprobada / Pase a ventas SÍ pasan a "Ajuste Inventario" cuando les roban reservas
  // (instrucción del jefe), PERO si la propuesta YA es campaña su status no se toca
  // (ver GUARD 81279 abajo): una campaña vendida no regresa a Ajuste Inventario.
  const estatusTerminal = ['Cancelada', 'Descartada', 'Rechazada', 'Liberada'];
  let totalDesplazadas = 0;
  const perdedorasResumen: string[] = [];

  for (const [idquote, items] of porPropuesta) {
    const prop = await defaultPrisma.propuesta.findUnique({ where: { id: parseInt(idquote) } });
    if (!prop || prop.deleted_at) continue;
    const owners = (prop.id_asignado || '')
      .split(',').map(s => parseInt(s.trim())).filter(n => !Number.isNaN(n));
    const codigos = [...new Set(items.map(i => i.codigoUnico).filter(Boolean))];
    totalDesplazadas += items.length;
    perdedorasResumen.push(`#${idquote} (${items.length})`);

    // Catorcena/periodo del desplazamiento (para textos).
    const ini = items[0]?.inicioPeriodo;
    let periodoTxt = ini && items[0]?.finPeriodo ? `${ini} a ${items[0].finPeriodo}` : '';
    if (ini) {
      try {
        const cat = await defaultPrisma.catorcenas.findFirst({
          where: { fecha_inicio: { lte: new Date(ini) }, fecha_fin: { gte: new Date(ini) } },
          select: { numero_catorcena: true, a_o: true },
        });
        if (cat?.numero_catorcena != null) periodoTxt = `cat ${cat.numero_catorcena}${cat.a_o ? '/' + cat.a_o : ''}`;
      } catch { /* deja el rango de fechas */ }
    }

    // Artículo(s) de las piezas desplazadas (para el historial de la perdedora).
    let articuloTxt = '';
    try {
      const reservaIds = items.map(i => i.reservaId).filter(n => Number.isFinite(n));
      if (reservaIds.length) {
        const artRows = await defaultPrisma.$queryRawUnsafe<{ articulo: string | null }[]>(
          `SELECT DISTINCT sc.articulo AS articulo
             FROM reservas r
             INNER JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
            WHERE r.id IN (${reservaIds.map(() => '?').join(',')})`,
          ...reservaIds,
        );
        articuloTxt = [...new Set(artRows.map(a => a.articulo).filter(Boolean))].join(', ');
      }
    } catch { /* noop */ }

    // (R4) La propuesta perdedora pasa a "Ajuste Inventario" para que reasignen y se
    //      bloquee la edición de circuitos a los asesores (guards en el controller).
    //
    // GUARD (bug 81279): si la propuesta YA es campaña (pase a ventas hecho), su status
    // NO se mueve. Una campaña vendida/posteada no debe "regresar" a Ajuste Inventario:
    // su inventario FIRME no se le quita — lo único desplazable es un hold tentativo, que
    // en una campaña ya no debería existir (esos deben estar en 'Vendido bonificado').
    // Se sigue avisando (tarea/notificación/historial), solo NO se toca el status.
    // OJO: la sola existencia de la fila en campania NO sirve como criterio. Esa
    // fila se crea junto con la cotización (status 'inactiva'), así que TODA
    // propuesta la tiene desde que nace y este guard dejaba el status congelado
    // para todas. "Ya es campaña" = ya hubo pase a ventas: fecha_aprobacion
    // llena o status Aprobada/Pase a ventas. Mismo criterio que el guard del
    // desalojo en venderReservasPropuestaConGuardian / desplazarTentativasEnEspacios.
    const campRows = await defaultPrisma.$queryRawUnsafe<{ c: bigint }[]>(
      `SELECT COUNT(*) c FROM campania cam
         INNER JOIN cotizacion cot ON cot.id = cam.cotizacion_id
         INNER JOIN propuesta p ON p.id = cot.id_propuesta
        WHERE cot.id_propuesta = ?
          AND (cam.fecha_aprobacion IS NOT NULL OR p.status IN ('Aprobada', 'Pase a ventas'))`,
      parseInt(idquote),
    );
    const yaEsCampania = Number(campRows[0]?.c ?? 0) > 0;
    const estatusAnterior = prop.status || '';
    let estatusCambiado = false;
    if (!yaEsCampania && !estatusTerminal.includes(estatusAnterior) && estatusAnterior !== 'Ajuste Inventario') {
      try {
        await defaultPrisma.propuesta.update({ where: { id: parseInt(idquote) }, data: { status: 'Ajuste Inventario' } });
        estatusCambiado = true;
      } catch (e) {
        // Ya NO en silencio: si esto falla, quedó rastro en logs para diagnosticar.
        console.error('[desplazamiento] no se pudo poner "Ajuste Inventario" en propuesta', idquote, e);
      }
    }

    // (R3) Alertas DIFERENCIADAS (instrucción del jefe):
    //   - Asesores dueños de la propuesta  -> TAREA accionable (tipo != 'Notificación'):
    //     aparece en su lista de tareas con fecha, la tienen que marcar Atendida.
    //   - Tráfico                          -> NOTIFICACIÓN informativa (tipo 'Notificación'):
    //     solo aviso, no una tarea que deban cerrar.
    const descBase = `${items.length} ubicación(es) de la propuesta ${idquote} se desplazaron${periodoTxt ? ' (' + periodoTxt + ')' : ''}.`;
    const piezasTxt = codigos.length ? `Piezas: ${codigos.join(', ')}` : '';
    const camposComunes = {
      categoria: 'general',
      estatus: 'Pendiente',
      responsable: '',
      id_solicitud: String(prop.solicitud_id),
      id_propuesta: idquote,
      campania_id: parseInt(idquote),
      fecha_inicio: now,
      fecha_fin: fin,
      asignado: '',
      id_asignado: '',
    };

    const asesorIds = [...new Set(owners)];
    const traficoDestIds = [...new Set(traficoIds)].filter(id => !owners.includes(id));

    // Asesores -> TAREA
    for (const destId of asesorIds) {
      await defaultPrisma.tareas.create({
        data: {
          titulo: 'Reservar ubicaciones desplazadas',
          descripcion: `${descBase} Hay que volver a reservarlas.`,
          contenido: piezasTxt,
          tipo: 'Propuesta',
          id_responsable: destId,
          ...camposComunes,
        },
      });
    }

    // Tráfico -> NOTIFICACIÓN (excluye a quien ya sea dueño para no duplicarle el aviso)
    for (const destId of traficoDestIds) {
      await defaultPrisma.tareas.create({
        data: {
          titulo: 'Reservas desplazadas',
          descripcion: `Aviso: ${descBase} Los asesores de la propuesta ${idquote} tienen que volver a reservarlas.`,
          contenido: piezasTxt,
          tipo: 'Notificación',
          id_responsable: destId,
          ...camposComunes,
        },
      });
    }

    // POPUP EN VIVO: un solo emit DIRIGIDO (con `destinatarios`) para que el front
    // dispare el toast SOLO a asesores + Tráfico. Categoría 'reserva_desplazada'
    // salta las preferencias opt-in (igual que 'conflicto_ocupacion') → el aviso
    // NO se pierde en silencio. (El bug anterior: emit sin `destinatarios` +
    // `tareaId` en vez de `tarea_id` → `paraMi=false` → nunca había popup.)
    const destinatariosPopup = [...asesorIds, ...traficoDestIds];
    if (destinatariosPopup.length) {
      try {
        emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
          tipo: 'Notificación',
          clase: 'notificacion',
          categoria: 'reserva_desplazada',
          titulo: 'Reservas desplazadas',
          descripcion: `${descBase} Hay que volver a reservarlas.`,
          destinatarios: destinatariosPopup,
        });
      } catch { /* noop */ }
    }

    // CORREO a los asesores dueños de la propuesta (fail-soft, no bloquea).
    if (asesorIds.length) {
      void enviarCorreoDesplazamiento(asesorIds, idquote, items.length, periodoTxt, articuloTxt, codigos);
    }

    // Refresco en vivo de la propuesta abierta (reservas + historial).
    try {
      emitToPropuesta(parseInt(idquote), SOCKET_EVENTS.RESERVA_ELIMINADA, { propuestaId: parseInt(idquote) });
    } catch { /* noop */ }

    // (R1) Historial de la propuesta perdedora — SIN usuario y SIN revelar a dónde se
    //      fueron las reservas: solo cuántas, de qué catorcena y qué artículo.
    try {
      await defaultPrisma.historial.create({
        data: {
          tipo: 'Propuesta',
          ref_id: parseInt(idquote),
          accion: 'Reservas desplazadas',
          fecha_hora: now,
          detalles: JSON.stringify({
            reservas_eliminadas: items.length,
            motivo: `Se desplazaron ${items.length} reserva(s)${periodoTxt ? ' de la ' + periodoTxt : ''}.`,
            ...(articuloTxt ? { articulo: articuloTxt } : {}),
            codigos: codigos.slice(0, 60),
            ...(estatusCambiado ? { estatus_anterior: estatusAnterior, estatus_nuevo: 'Ajuste Inventario' } : {}),
          }),
        },
      });
    } catch { /* noop */ }
  }

  // (R2) Historial en la GANADORA: registra que se quedó con ubicaciones de otras propuestas.
  if (ctx.campanaId) {
    try {
      await defaultPrisma.historial.create({
        data: {
          tipo: ganadorEsCampana ? 'Campaña' : 'Propuesta',
          ref_id: ctx.campanaId,
          accion: 'Reservas ganadas',
          fecha_hora: now,
          detalles: JSON.stringify({
            reservas_eliminadas: totalDesplazadas,
            motivo: ganadorEsCampana
              ? `Se reservaron ${totalDesplazadas} ubicación(es) que tenían otras propuestas (${perdedorasResumen.join(', ')}), desplazándolas.`
              : ctx.origen === 'bloqueo'
              ? `El bloqueo de circuito tomó ${totalDesplazadas} ubicación(es) que tenían otras propuestas (${perdedorasResumen.join(', ')}), desplazándolas.`
              : `La venta confirmada tomó ${totalDesplazadas} ubicación(es) que tenían otras propuestas (${perdedorasResumen.join(', ')}), desplazándolas.`,
          }),
        },
      });
    } catch { /* noop */ }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// BLOQUEO DE CIRCUITO (feature Tráfico, 2026-11).
//
// Vuelve EXCLUSIVAS las reservas de un circuito (solicitudCaras) de una propuesta:
// las pasa de tentativas ('Reservado'/'Bonificado') a bloqueadas ('Reservado
// Bloqueado'/'Bonificado Bloqueado') — que OCUPAN como un vendido pero NO son una
// venta — y le "roba" a las otras propuestas lo que compartían en multireserva
// (mismo desalojo que el pase a ventas). Reversible: al desbloquear regresan a
// tentativas y vuelve la multireserva. Al pase a ventas la bloqueada se convierte
// sola en Vendido (ver venderReservasPropuestaConGuardian). SOLO Tráfico puede
// gestionarlo — el gate de rol va en el controlador.
// ─────────────────────────────────────────────────────────────────────────────

export async function bloquearCircuitoPropuesta(
  solicitudCaraId: number,
  ctx: { usuarioNombre?: string; usuarioId?: number } = {},
): Promise<{ bloqueadas: number; desplazadas: DesplazadaInfo[]; idquote: string | null }> {
  const res = await defaultPrisma.$transaction(async (tx) => {
    const cara = await tx.solicitudCaras.findUnique({
      where: { id: solicitudCaraId },
      select: { id: true, idquote: true, inicio_periodo: true, fin_periodo: true },
    });
    if (!cara || !cara.idquote) throw new Error('CARA_NO_ENCONTRADA');

    // Solo las reservas TENTATIVAS vigentes del circuito pasan a bloqueadas.
    const reservas = await tx.reservas.findMany({
      where: { solicitudCaras_id: solicitudCaraId, deleted_at: null, estatus: { in: [...ESTATUS_TENTATIVO] } },
      select: { id: true, inventario_id: true, estatus: true },
    });
    if (reservas.length === 0) {
      return { bloqueadas: 0, desplazadas: [] as DesplazadaInfo[], idquote: cara.idquote };
    }

    // Lock de los espacios (ORDER BY id = deadlock-safe) antes de robar/voltear.
    const espacios = [...new Set(reservas.map((r) => Number(r.inventario_id)).filter((n) => !Number.isNaN(n)))].sort((a, b) => a - b);
    if (espacios.length > 0) {
      const ph = espacios.map(() => '?').join(',');
      await tx.$executeRawUnsafe(`SELECT id FROM espacio_inventario WHERE id IN (${ph}) ORDER BY id FOR UPDATE`, ...espacios);
    }

    // Robar: desaloja (soft-delete) las tentativas de OTRAS propuestas sobre estas
    // piezas tradicionales en el período (mismo motor que el pase a ventas).
    const desplazadas = cara.inicio_periodo && cara.fin_periodo
      ? await desplazarTentativasEnEspacios(tx, espacios, cara.inicio_periodo, cara.fin_periodo, String(cara.idquote))
      : [];

    // Voltear las propias a su variante bloqueada.
    const toBloq: number[] = [];
    const toBloqBon: number[] = [];
    for (const r of reservas) {
      if (r.estatus === 'Bonificado') toBloqBon.push(r.id);
      else toBloq.push(r.id);
    }
    if (toBloq.length) await tx.reservas.updateMany({ where: { id: { in: toBloq } }, data: { estatus: 'Reservado Bloqueado' } });
    if (toBloqBon.length) await tx.reservas.updateMany({ where: { id: { in: toBloqBon } }, data: { estatus: 'Bonificado Bloqueado' } });

    return { bloqueadas: reservas.length, desplazadas, idquote: cara.idquote };
  });

  // Fuera de la tx (fail-soft): aviso a desplazados, historial y refresco en vivo.
  if (res.desplazadas.length > 0) {
    try {
      await notificarReservasDesplazadas(res.desplazadas, {
        usuarioNombre: ctx.usuarioNombre,
        usuarioId: ctx.usuarioId,
        campanaId: res.idquote ? parseInt(res.idquote) : undefined,
        origen: 'bloqueo',
      });
    } catch (e) {
      console.error('[bloqueo-circuito] error notificando desplazadas', e);
    }
  }
  if (res.idquote && res.bloqueadas > 0) {
    try {
      await defaultPrisma.historial.create({
        data: {
          tipo: 'Propuesta',
          ref_id: parseInt(res.idquote),
          accion: 'Circuito bloqueado',
          fecha_hora: new Date(),
          detalles: JSON.stringify({
            usuario: ctx.usuarioNombre,
            solicitud_cara_id: solicitudCaraId,
            reservas_bloqueadas: res.bloqueadas,
            desplazadas: res.desplazadas.length,
            motivo: `Se bloqueó el circuito (apartado exclusivo): ${res.bloqueadas} reserva(s)` +
              (res.desplazadas.length ? `, desplazando ${res.desplazadas.length} de otras propuestas.` : '.'),
          }),
        },
      });
    } catch { /* noop */ }
    try { emitToPropuesta(parseInt(res.idquote), SOCKET_EVENTS.RESERVA_CREADA, { propuestaId: parseInt(res.idquote) }); } catch { /* noop */ }
  }
  return res;
}

export async function desbloquearCircuitoPropuesta(
  solicitudCaraId: number,
  ctx: { usuarioNombre?: string; usuarioId?: number } = {},
): Promise<{ desbloqueadas: number; idquote: string | null }> {
  const cara = await defaultPrisma.solicitudCaras.findUnique({
    where: { id: solicitudCaraId },
    select: { idquote: true },
  });
  const reservas = await defaultPrisma.reservas.findMany({
    where: { solicitudCaras_id: solicitudCaraId, deleted_at: null, estatus: { in: [...ESTATUS_BLOQUEADO] } },
    select: { id: true, estatus: true },
  });
  if (reservas.length === 0) return { desbloqueadas: 0, idquote: cara?.idquote ?? null };

  const toRes: number[] = [];
  const toBon: number[] = [];
  for (const r of reservas) {
    if (r.estatus === 'Bonificado Bloqueado') toBon.push(r.id);
    else toRes.push(r.id);
  }
  if (toRes.length) await defaultPrisma.reservas.updateMany({ where: { id: { in: toRes } }, data: { estatus: 'Reservado' } });
  if (toBon.length) await defaultPrisma.reservas.updateMany({ where: { id: { in: toBon } }, data: { estatus: 'Bonificado' } });

  if (cara?.idquote) {
    try {
      await defaultPrisma.historial.create({
        data: {
          tipo: 'Propuesta',
          ref_id: parseInt(cara.idquote),
          accion: 'Circuito desbloqueado',
          fecha_hora: new Date(),
          detalles: JSON.stringify({
            usuario: ctx.usuarioNombre,
            solicitud_cara_id: solicitudCaraId,
            reservas_desbloqueadas: reservas.length,
            motivo: `Se quitó el bloqueo del circuito: ${reservas.length} reserva(s) regresan a multireserva.`,
          }),
        },
      });
    } catch { /* noop */ }
    try { emitToPropuesta(parseInt(cara.idquote), SOCKET_EVENTS.RESERVA_CREADA, { propuestaId: parseInt(cara.idquote) }); } catch { /* noop */ }
  }
  return { desbloqueadas: reservas.length, idquote: cara?.idquote ?? null };
}
