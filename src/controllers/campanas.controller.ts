import { APP_URL } from '../config/appUrl';
import { normalizarModoTarifa } from '../services/tarifa-inventario.service';
import { normalizarZona } from '../utils/zonaMapa';
import { Response } from 'express';
import path from 'path';
import fs from 'fs';
import prisma from '../utils/prisma';
import { Prisma } from '@prisma/client';
import { AuthRequest } from '../types';
import nodemailer from 'nodemailer';
import {
  calcularEstadoAutorizacion,
  verificarCarasPendientes,
  verificarCarasRechazadas,
  crearTareasAutorizacion,
  reconciliarCierreTareasAutorizacion,
  conservarAprobacionSiIncrementa,
  crearAutorizacionEliminacionCampana,
  ejecutarEliminacionCarasCampana,
  TIPO_FILTRO_ELIMINACION,
  TIPO_AUTORIZACION_ELIMINACION,
  getSapDatabaseDePropuesta
} from '../services/autorizacion.service';
import { AUTORIZACIONES_DIRECCION_HABILITADAS, AUTORIZACION_ELIMINACION_HABILITADA, PERIODOS_LIBRES } from '../config/demo';
import { reservarSelecciones } from '../services/seleccion-circuito.service';
import { autoReservarCircuito, redistribuirReservasCircuito, liberarReservasCircuitoPorEdicion, cambioTipoOperacion, resolverCalendarioReserva, anclarPeriodoCatorcena } from '../services/circuitos.service';
import { aplicarHookRecepcion, aplicarHookInstalacion, registrarMovimiento } from '../services/almacenArtes.service';
import { normalizaHoraHHMM } from '../utils/dateHelper';
import { getEspaciosBloqueados, createReservaConLock, desplazarTentativasEnEspacios, notificarReservasDesplazadas, ESTATUS_FIRME, ESTATUS_TENTATIVO, ESTATUS_INVENTARIO_NO_UTILIZABLE_SQL, esInventarioNoUtilizable } from '../services/inventario-bloqueo.service';
import { evaluarCompletadoSeguro } from '../services/circuito-completado.service';
import { isCircuitoDigital } from '../lib/circuitos';
import { bonifCaraOverride, rtCarasInvariante, esArticuloServicioCF, esArticuloBfCf } from '../utils/bonifCara';
import { emitToCampana, emitToAll, emitToCampanas, emitToDashboard, SOCKET_EVENTS } from '../config/socket';
import { correoPermitido } from '../utils/correoPrefs';
import { hasFullVisibility, hasTeamVisibility, getTeamMemberIds, getVisibleCampanaIds, esAsesorComercial, bloqueoAjusteComercialCampana, esTrafico, cambiosTarifaCostoProhibidos, mensajeBloqueoTrafico, logIntentoTrafico } from '../utils/permissions';
import { uploadToCloudinary } from '../config/cloudinary';
import { serializeBigInt } from '../utils/serialization';
import { logHistorial } from '../utils/historial';
import { catorcenaLabel } from '../utils/catorcena';
import { cache, CACHE_KEYS, CACHE_TTL } from '../utils/cache';
import {
  parseAutorizacionFiltro,
  parseStatusLista,
  sqlStatusOAutorizacion,
  parseEstatusValorLista, sqlDetallesDespuesEn,
  periodoDesdeFiltro,
  sqlExisteCaraConAutorizacion,
  sqlPropuestasConCambioAutorizacion,
  resumenAutorizacionPorPropuesta,
  cambiosAutorizacionPorPropuesta,
  cambiosEstatusPorRef,
  unirCambios,
  type CambiosFechas,
} from '../utils/autorizacionFiltro';
import { parseRangoPeriodo, paramsCampaniaEnRango, SQL_CAMPANIA_EN_RANGO } from '../utils/rangoPeriodo';
import {
  verificarAutorizacionEjecucion,
  cerrarPorEjecucion,
  registrarBypass,
  esRolTI,
  puedeBypassearDesposteo,
} from '../services/desposteo.service';
import { onFinalizarTareaSeguimiento } from '../services/pruebasColor.service';
import { computePosteoStats } from '../services/posteo-stats.service';
import { TIPOS_TAREA_ODC, esTareaOdc } from '../constants/notificaciones';
import {
  cambiarEstatusTareaOdc,
  crearTareasOdc,
  quitarFacturadasSinReservas,
  siguienteNumeroOdc,
  sincronizarOdcCampania,
  validarConfigTareaOdc,
  OdcError,
  type ConfigTareaOdc,
} from '../services/odc-tareas.service';
import { recalcularPresupuestoSolicitud, recalcularPresupuestoMultiple } from '../services/solicitud-presupuesto.service';

// Candado APS ↔ autorización de Direcciones. Devuelve null si la cara está
// aprobada por DG y DCM (null/undefined cuenta como 'aprobado', igual que el
// default de la columna). Si no, devuelve un texto legible con la dimensión y
// el estado que la bloquea (pendiente / rechazado / correccion).
const ESTADO_AUTORIZACION_LABEL: Record<string, string> = {
  pendiente: 'pendiente de autorización',
  rechazado: 'rechazada',
  correccion: 'devuelta a corrección',
};
export function describirBloqueoAutorizacionCara(
  autorizacionDg: string | null | undefined,
  autorizacionDcm: string | null | undefined,
): string | null {
  // Demo: sin autorizaciones de Dirección ninguna cara queda bloqueada.
  if (!AUTORIZACIONES_DIRECCION_HABILITADAS) return null;
  const motivos: string[] = [];
  const dg = (autorizacionDg || 'aprobado').toLowerCase();
  const dcm = (autorizacionDcm || 'aprobado').toLowerCase();
  if (dg !== 'aprobado') motivos.push(`Dirección General ${ESTADO_AUTORIZACION_LABEL[dg] || dg}`);
  if (dcm !== 'aprobado') motivos.push(`Dirección Comercial ${ESTADO_AUTORIZACION_LABEL[dcm] || dcm}`);
  return motivos.length > 0 ? motivos.join(' y ') : null;
}

// Select seguro para campania - excluye posted_aps que puede no existir en producción
const CAMPANIA_SAFE_SELECT = {
  id: true,
  cliente_id: true,
  nombre: true,
  fecha_inicio: true,
  fecha_fin: true,
  total_caras: true,
  bonificacion: true,
  status: true,
  cotizacion_id: true,
  articulo: true,
  fecha_aprobacion: true,
  posted_to_sap: true,
} as const;

// Una entrada de la bitácora de POST a SAP (ver campania_post_log en schema.prisma).
// El front manda una por cada APS enviado, con el snapshot del destino.
interface PostLogEntry {
  aps: number | string;
  card_code?: string | null;
  cuic?: number | string | null;
  razon_social?: string | null;
  marca?: string | null;
  cliente_nombre?: string | null;
  sap_database?: string | null;
  salesperson_code?: number | string | null;
  solicitud_caras_ids?: string | number[] | null;
  success?: boolean;
  doc_entry?: number | string | null;
  doc_num?: number | string | null;
  error_msg?: string | null;
  payload_json?: string | unknown | null;
}

// Configurar transporter de nodemailer para envío de correos
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT || '587'),
  secure: process.env.SMTP_PORT === '465',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
  tls: {
    rejectUnauthorized: false,
  },
});

const isPublicFileUrl = (value: string): boolean =>
  value.startsWith('http://') || value.startsWith('https://') || value.startsWith('/uploads/');

const ensureStoredFileUrl = async (
  rawValue: string,
  folder: string,
  resourceType: 'image' | 'video' | 'auto' = 'auto'
): Promise<string> => {
  const value = rawValue.trim();
  if (!value) {
    throw new Error('Archivo vacio');
  }
  if (isPublicFileUrl(value)) {
    return value;
  }

  const uploaded = await uploadToCloudinary(value, folder, resourceType);
  if (!uploaded?.secure_url) {
    throw new Error('No se pudo subir el archivo a Spaces');
  }
  return uploaded.secure_url;
};

/**
 * Marca un conjunto de reservas como instaladas y deja una tarea de Instalación
 * (estatus "Completado") que las cubre. Se usa cuando se asigna un arte de la
 * biblioteca que ya está marcado como Instalado en otra(s) reserva(s):
 * el inventario destino entra directo al sub-tab "Instaladas" de Validar Instalación.
 *
 * Detalles:
 *   - Expande grupos completos (grupo_completo_id) para mantener consistencia.
 *   - Quita las reservas afectadas de cualquier Instalación abierta
 *     (Pendiente/Activo/En proceso) y elimina la tarea si queda vacía,
 *     para evitar que la reserva aparezca a la vez en "Por Instalar" e "Instaladas".
 *   - Crea una nueva tarea de Instalación "Completado" con todas las reservas
 *     afectadas y registra historial + WebSocket.
 */
const markReservasComoInstaladas = async (params: {
  campanaId: number;
  reservaIds: number[];
  userId?: number;
  userName: string;
  // 'instalado' (default): marca reservas instalado=1 (sin tocar `estatus`,
  //   que conserva la ocupacion real Reservado/Vendido),
  //   crea Instalacion 'Completado' → items van a sub-tab "Instaladas".
  // 'rotacion': solo crea Instalacion 'Activo' (Por Instalar). NO toca
  //   reservas.instalado ni reservas.estatus. Para cuando el arte se reusa
  //   por rotacion y aun debe instalarse fisicamente.
  mode?: 'instalado' | 'rotacion';
  // Asignados de Operaciones para la tarea creada (CSV de ids y nombres,
  // o arrays). Aplica principalmente al modo 'rotacion' (la tarea queda
  // 'Activo' y necesita responsable). En 'instalado' tambien se guardan
  // como registro aunque la tarea esté 'Completado'.
  idAsignado?: string | null;
  asignado?: string | null;
}): Promise<void> => {
  const { campanaId, userName } = params;
  const mode = params.mode || 'instalado';
  const idAsignadoVal = (params.idAsignado && String(params.idAsignado).trim()) || null;
  const asignadoVal = (params.asignado && String(params.asignado).trim()) || null;
  const reservaIdsBase = params.reservaIds.filter(n => Number.isFinite(n));
  if (reservaIdsBase.length === 0) return;

  // Expandir a grupo_completo_id
  const placeholdersBase = reservaIdsBase.map(() => '?').join(',');
  const grupos = await prisma.$queryRawUnsafe<{ grupo_completo_id: number }[]>(
    `SELECT DISTINCT grupo_completo_id FROM reservas WHERE id IN (${placeholdersBase}) AND grupo_completo_id IS NOT NULL`,
    ...reservaIdsBase
  );
  const grupoIds = grupos.map(g => g.grupo_completo_id).filter(g => g != null);

  let allAffectedReservaIds = [...reservaIdsBase];
  if (grupoIds.length > 0) {
    const grupoPlaceholders = grupoIds.map(() => '?').join(',');
    const grupoReservas = await prisma.$queryRawUnsafe<{ id: number }[]>(
      `SELECT id FROM reservas WHERE grupo_completo_id IN (${grupoPlaceholders})`,
      ...grupoIds
    );
    allAffectedReservaIds = [...new Set([...allAffectedReservaIds, ...grupoReservas.map(r => r.id)])];
  }

  if (allAffectedReservaIds.length === 0) return;

  const placeholdersAll = allAffectedReservaIds.map(() => '?').join(',');

  // 1) Solo en modo 'instalado': marcar reservas como instaladas. En 'rotacion'
  //    NO tocamos instalado/estatus (los items aun van a "Por Instalar").
  if (mode === 'instalado') {
    // NO pisamos `estatus`: eso machacaba la ocupacion real (Reservado/Vendido).
    // La instalacion vive en la columna `instalado`, que es la que lee el sistema.
    await prisma.$executeRawUnsafe(
      `UPDATE reservas SET instalado = 1 WHERE id IN (${placeholdersAll})`,
      ...allAffectedReservaIds
    );
  }

  // 2) Limpiar de Instalaciones abiertas (Pendiente/Activo/En proceso) solo en
  //    modo 'instalado' — en rotacion la nueva tarea VIVE precisamente en esos
  //    estatus, asi que no tiene sentido limpiar.
  if (mode === 'instalado') {
    const tareasAbiertas = await prisma.tareas.findMany({
      where: {
        campania_id: campanaId,
        tipo: 'Instalación',
        estatus: { in: ['Pendiente', 'Activo', 'En proceso'] },
      },
      select: { id: true, ids_reservas: true },
    });

    const affectedSet = new Set(allAffectedReservaIds);
    for (const t of tareasAbiertas) {
      const ids = (t.ids_reservas || '')
        .replace(/\*/g, ',')
        .split(',')
        .map(s => parseInt(s.trim()))
        .filter(n => !isNaN(n));
      if (ids.length === 0) continue;
      const remaining = ids.filter(n => !affectedSet.has(n));
      if (remaining.length === ids.length) continue;
      if (remaining.length === 0) {
        await prisma.tareas.delete({ where: { id: t.id } });
      } else {
        await prisma.tareas.update({
          where: { id: t.id },
          data: { ids_reservas: remaining.join(',') },
        });
      }
    }
  }

  // 3) Resolver id_solicitud / id_propuesta para la nueva tarea + historial
  let idSolicitud = '';
  let idPropuesta = '';
  let propuestaIdNum: number | null = null;
  const campana = await prisma.campania.findUnique({
    where: { id: campanaId },
    select: CAMPANIA_SAFE_SELECT,
  });
  if (campana?.cotizacion_id) {
    const cotizacion = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
    if (cotizacion?.id_propuesta) {
      propuestaIdNum = cotizacion.id_propuesta;
      idPropuesta = String(cotizacion.id_propuesta);
      const propuesta = await prisma.propuesta.findUnique({ where: { id: cotizacion.id_propuesta } });
      if (propuesta?.solicitud_id) {
        idSolicitud = String(propuesta.solicitud_id);
      }
    }
  }

  // 4) Crear tarea Instalacion: 'Completado' en modo instalado, 'Activo' en rotacion.
  const ahora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const esRotacion = mode === 'rotacion';
  const nuevaInstalacion = await prisma.tareas.create({
    data: {
      titulo: esRotacion
        ? 'Instalación pendiente (rotación de arte)'
        : 'Instalación previa (arte de biblioteca)',
      descripcion: esRotacion
        ? 'Rotación: arte reutilizado pendiente de instalación física en estos inventarios.'
        : 'Inventario marcado como instalado al asignar un arte de la biblioteca que ya estaba instalado en otro inventario.',
      tipo: 'Instalación',
      estatus: esRotacion ? 'Activo' : 'Completado',
      fecha_inicio: ahora,
      fecha_fin: ahora,
      id_responsable: params.userId || 0,
      responsable: userName,
      asignado: asignadoVal,
      id_asignado: idAsignadoVal,
      id_solicitud: idSolicitud,
      id_propuesta: idPropuesta,
      campania_id: campanaId,
      ids_reservas: allAffectedReservaIds.join(','),
      listado_inventario: allAffectedReservaIds.join(','),
      evidencia: JSON.stringify({
        origen: esRotacion ? 'arte_biblioteca_rotacion' : 'arte_biblioteca_instalado',
        cantidad: allAffectedReservaIds.length,
      }),
    },
  });

  // 5) Historial
  if (propuestaIdNum) {
    try {
      await prisma.historial.create({
        data: {
          tipo: 'Instalación',
          ref_id: propuestaIdNum,
          accion: esRotacion ? 'Rotación' : 'Validación',
          fecha_hora: new Date(),
          detalles: esRotacion
            ? `${userName} asignó arte de biblioteca en modo rotación a ${allAffectedReservaIds.length} reserva(s) — pendientes de instalación`
            : `${userName} marcó ${allAffectedReservaIds.length} reserva(s) como instaladas al asignar arte de biblioteca con estatus Instalado`,
        },
      });
    } catch (errHist) {
      console.error('historial markReservasComoInstaladas:', errHist);
    }
  }

  // 5.b) Hook Almacen Artes — restar 1 del stock del arte por cada reserva
  //     marcada como instalada. Solo en modo 'instalado' (en rotacion la
  //     reserva NO queda instalada). #1219184885843086
  if (mode === 'instalado') {
    try {
      await aplicarHookInstalacion(prisma, {
        tareaId: nuevaInstalacion.id,
        campaniaId: campanaId,
        idsReservas: allAffectedReservaIds,
        usuarioId: params.userId ?? null,
        usuarioNombre: userName,
      });
    } catch (errAlm) {
      console.error('Almacen Artes hook Instalacion fallo (no bloquea):', errAlm);
    }
  }

  // 6) Sockets
  emitToCampana(campanaId, SOCKET_EVENTS.TAREA_CREADA, {
    tareaId: nuevaInstalacion.id,
    campanaId,
    tipo: 'Instalación',
    titulo: nuevaInstalacion.titulo,
  });
  emitToAll(SOCKET_EVENTS.TAREA_CREADA, {
    tareaId: nuevaInstalacion.id,
    tipo: 'Instalación',
  });

  console.log(
    `markReservasComoInstaladas[${mode}]: campana=${campanaId}, reservas=${allAffectedReservaIds.length}, tareaInstalacion=${nuevaInstalacion.id}`
  );
};

// ────────────────────────────────────────────────────────────────────────────
// ÓRDENES DE MONTAJE — filas de OCUPACIÓN de inventario (disponible/reservado)
// ────────────────────────────────────────────────────────────────────────────
// Las órdenes de montaje solo mostraban inventario que YA está en campañas
// (vendido). Para poder ver "todo" o "disponible" desde aquí, este helper arma
// filas partiendo del CATÁLOGO de inventario y clasifica cada pieza por su
// ocupación en el período pedido:
//   • VENDIDO   (firme)     → se OMITE aquí (ya viene como fila de campaña).
//   • RESERVADO (tentativo) → hold de propuesta sin vender.
//   • DISPONIBLE            → sin reserva bloqueante en el período.
// Mismo criterio de estatus firme/tentativo que getDisponibles / getEspaciosBloqueados.
// Devuelve el shape 'cat' (columna Estado = negociacion) o 'invian' (= Operacion).
const ESTATUS_FIRME_SQL_OM = ESTATUS_FIRME.map((e) => `'${e}'`).join(',');
const ESTATUS_TENTATIVO_SQL_OM = ESTATUS_TENTATIVO.map((e) => `'${e}'`).join(',');
const ESTATUS_BLOQUEAN_SQL_OM = [...ESTATUS_FIRME, ...ESTATUS_TENTATIVO].map((e) => `'${e}'`).join(',');

// Demo (PERIODOS_LIBRES): rango Desde/Hasta (YYYY-MM-DD) de Órdenes de Montaje
// en vez de catorcenas. Fin inclusivo (hasta el final del día). null si falta
// alguna fecha o no es válida.
function rangoFechasOrdenMontaje(desde: unknown, hasta: unknown): { inicio: Date; fin: Date; clave: string } | null {
  const esFecha = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!esFecha(desde) || !esFecha(hasta)) return null;
  const inicio = new Date(`${desde}T00:00:00.000Z`);
  const fin = new Date(`${hasta}T23:59:59.999Z`);
  if (isNaN(inicio.getTime()) || isNaN(fin.getTime()) || inicio > fin) return null;
  return { inicio, fin, clave: `${desde}|${hasta}` };
}

async function buildInventarioOcupacionRows(
  inicioFiltro: Date,
  finFiltro: Date,
  shape: 'cat' | 'invian',
  catNum: number | null,
  catYear: number | null
): Promise<any[]> {
  // 1) Snapshot de ocupación por inventario en el período. Resuelve el
  //    polimorfismo de reservas.inventario_id (espacio_inventario.id o
  //    inventarios.id) con COALESCE. Filtra por el período del sc (no calendario)
  //    e ignora IM (impresión no ocupa). Un digital nunca "bloquea", pero si
  //    tiene venta firme igual sale como vendido (y se omite abajo).
  const occ = await prisma.$queryRawUnsafe<{ inventario_id: number; has_firme: number; has_tent: number }[]>(
    `SELECT t.invId AS inventario_id,
            MAX(t.firme) AS has_firme,
            MAX(t.tent)  AS has_tent
       FROM (
         SELECT COALESCE(ei.inventario_id, rsv.inventario_id) AS invId,
                CASE WHEN rsv.estatus IN (${ESTATUS_FIRME_SQL_OM}) THEN 1 ELSE 0 END AS firme,
                CASE WHEN rsv.estatus IN (${ESTATUS_TENTATIVO_SQL_OM}) THEN 1 ELSE 0 END AS tent
           FROM reservas rsv
             INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
             LEFT JOIN espacio_inventario ei ON ei.id = rsv.inventario_id
          WHERE rsv.deleted_at IS NULL
            AND rsv.estatus IN (${ESTATUS_BLOQUEAN_SQL_OM})
            AND sc.inicio_periodo <= ? AND sc.fin_periodo >= ?
            AND (sc.articulo IS NULL OR sc.articulo NOT LIKE 'IM-%')
       ) t
      WHERE t.invId IS NOT NULL
      GROUP BY t.invId`,
    finFiltro, inicioFiltro
  );
  const occByInv = new Map<number, { firme: boolean; tent: boolean }>();
  for (const o of occ) {
    occByInv.set(Number(o.inventario_id), { firme: Number(o.has_firme) === 1, tent: Number(o.has_tent) === 1 });
  }

  // 2) Catálogo de inventario (excluye Bloqueado/Inhabilitado/Inactivo, igual que getDisponibles).
  const inv = await prisma.$queryRawUnsafe<{
    id: number; codigo_unico: string | null; tipo_de_cara: string | null;
    tipo_de_mueble: string | null; mueble: string | null; plaza: string | null;
    municipio: string | null; tradicional_digital: string | null; cto: string | null;
  }[]>(
    `SELECT id, codigo_unico, tipo_de_cara, tipo_de_mueble, mueble, plaza, municipio,
            tradicional_digital, cto
       FROM inventarios
      WHERE (estatus IS NULL OR estatus NOT IN (${ESTATUS_INVENTARIO_NO_UTILIZABLE_SQL}))`
  );

  const dateOnly = (d: Date): string => {
    const yy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  };
  const fi = dateOnly(inicioFiltro);
  const ff = dateOnly(finFiltro);

  const rows: any[] = [];
  for (const p of inv) {
    const o = occByInv.get(Number(p.id));
    if (o?.firme) continue; // vendido → ya viene como fila de campaña (modo 'todo')
    const estado = o?.tent ? 'reservado' : 'disponible';
    const label = o?.tent ? 'RESERVADO' : 'DISPONIBLE';
    const plaza = p.plaza || (p.municipio ? String(p.municipio).split(',')[0].trim() : null);
    const formato = p.tipo_de_mueble || p.mueble || null;
    const codigo = p.codigo_unico ? String(p.codigo_unico) : null;

    if (shape === 'cat') {
      rows.push({
        plaza,
        tipo: formato,
        asesor: null,
        aps_especifico: null,
        aps_global: null,
        tipo_periodo: PERIODOS_LIBRES ? 'mensual' : 'catorcena',
        fecha_inicio_periodo: fi,
        fecha_fin_periodo: ff,
        catorcena_numero: catNum,
        catorcena_year: catYear,
        cliente: null,
        marca: null,
        cuic: null,
        sap_database: null,
        bd_sap_post: null,
        unidad_negocio: null,
        campania: null,
        numero_articulo: codigo,
        negociacion: label, // columna Estado: RESERVADO / DISPONIBLE
        caras: 1,
        tarifa: 0,
        monto_total: 0,
        delta_caras: 0,
        campania_id: null,
        grupo_id: -Number(p.id), // sintético negativo — no choca con sc.id reales
        tradicional_digital: p.tradicional_digital,
        posted: false,
        tipo_fila: 'ocupacion',
        ocupacion_estado: estado,
        cara: p.tipo_de_cara || null,
        cto: p.cto || null,
      });
    } else {
      rows.push({
        Campania: null,
        Anunciante: null,
        Operacion: label, // columna Estado: RESERVADO / DISPONIBLE
        CodigoContrato: null,
        idquote: null,
        campania_id: null,
        PrecioPorCara: 0,
        Vendedor: null,
        Descripcion: null,
        // PERIODOS_LIBRES: mismas etiquetas que las filas mensuales vendidas.
        InicioPeriodo: PERIODOS_LIBRES ? (fi ? `Meses ${String(fi).slice(0, 4)}` : null) : (catYear != null ? `Catorcenas ${catYear}` : null),
        FinSegmento: PERIODOS_LIBRES ? (fi ? `Mes #${String(fi).slice(5, 7)}` : null) : (catNum != null ? `Catorcena #${String(catNum).padStart(2, '0')}` : null),
        Arte: null,
        CodigoArte: null,
        ArteUrl: null,
        ArteFileName: null,
        OrigenArte: null,
        Unidad: codigo,
        Cara: p.tipo_de_cara || null,
        Ciudad: plaza,
        TipoDistribucion: label,
        Reproducciones: null,
        fecha_inicio: fi,
        fecha_fin: ff,
        status_campania: null,
        catorcena_numero: catNum,
        catorcena_year: catYear,
        rsv_id: null,
        tradicional_digital: p.tradicional_digital,
        cortesia: 0,
        numero_articulo: codigo,
        cto: p.cto || null,
        sap_database: null,
        bd_sap_post: null,
        posted: false,
        formato,
        tipo_periodo: PERIODOS_LIBRES ? 'mensual' : 'catorcena',
        ocupacion_estado: estado,
      });
    }
  }
  return rows;
}

/**
 * Búsqueda libre del listado de campañas. Compartida por getAll, getStats y
 * getExportLayout para que los tres endpoints acoten exactamente el mismo
 * universo (si difieren, el conteo de KPIs no cuadra con la tabla).
 *
 * Tokenización por '|' (tags del frontend) con OR entre tags: "walmart|paramount"
 * devuelve ambos. Términos numéricos buscan SOLO por cm.id (no por id de
 * propuesta: en los casos con desfase de IDs confundía a tráfico/asesoras).
 *
 * Términos de texto buscan con LIKE en: nombre de campaña, artículo, marca,
 * cliente, razón social, CUIC, asesor, asignado de la propuesta, creador de la
 * solicitud, plaza (ciudad del circuito o plaza del inventario reservado) y,
 * para términos de más de 3 caracteres, código único de inventario.
 *
 * Devuelve la condición SQL (ya entre paréntesis) y agrega sus placeholders a
 * `params` en orden. Debe invocarse en el MISMO punto donde antes se armaba la
 * condición inline, porque el orden de params sigue al de conditions.
 */
async function buildCampanaSearchCondition(
  search: string | undefined,
  params: (string | number)[],
): Promise<string | null> {
  if (!search) return null;
  const phrases = search.split('|').map(p => p.trim()).filter(Boolean);
  if (phrases.length === 0) return null;

  const numericTerms = phrases.filter(t => !isNaN(parseInt(t)) && String(parseInt(t)) === t);
  const textTerms = phrases.filter(t => isNaN(parseInt(t)) || String(parseInt(t)) !== t);

  const orClauses: string[] = [];

  if (numericTerms.length > 0) {
    orClauses.push(`cm.id IN (${numericTerms.map(() => '?').join(',')})`);
    params.push(...numericTerms.map(t => parseInt(t)));
  }

  // Columnas directas de los joins base (cm, cl, ct, pr, s). Todas estas
  // tablas ya están en el FROM de los tres endpoints.
  const LIKE_FIELDS = [
    'cm.nombre',
    'cm.articulo',
    'COALESCE(s.marca_nombre, cl.T2_U_Marca)',
    'cl.T0_U_Cliente',
    'cl.T0_U_RazonSocial',
    'cl.CUIC',
    'cl.T0_U_Asesor',
    'pr.asignado',
    's.nombre_usuario',
  ];

  for (const term of textTerms) {
    const searchPattern = `%${term}%`;
    let searchClause = '(' + LIKE_FIELDS.map(f => `${f} LIKE ?`).join(' OR ');
    params.push(...LIKE_FIELDS.map(() => searchPattern));

    // Plaza (pre-query): propuestas con algún circuito cuya ciudad coincide,
    // o con alguna reserva sobre un inventario cuya plaza coincide. Antes era
    // un EXISTS correlacionado que recorría reservas POR CADA campaña del
    // listado: con cualquier término de texto la query pasaba de los 30s del
    // MAX_EXECUTION_TIME y el buscador se quedaba "cargando". Resolverlo aquí
    // una sola vez lo convierte en un IN de ids (mismo truco que la rama de
    // codigo_unico de abajo).
    if (term.length >= 2) {
      const [ciudadRows, plazaRows] = await Promise.all([
        prisma.$queryRawUnsafe<{ idquote: string | null }[]>(
          `SELECT /*+ MAX_EXECUTION_TIME(15000) */ DISTINCT idquote
             FROM solicitudCaras
            WHERE ciudad LIKE ? AND idquote IS NOT NULL
            LIMIT 5000`,
          searchPattern,
        ),
        prisma.$queryRawUnsafe<{ idquote: string | null }[]>(
          `SELECT /*+ MAX_EXECUTION_TIME(15000) */ DISTINCT sc.idquote
             FROM inventarios i
            INNER JOIN espacio_inventario ei ON ei.inventario_id = i.id
            INNER JOIN reservas r ON r.inventario_id = ei.id AND r.deleted_at IS NULL
            INNER JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
            WHERE i.plaza LIKE ?
            LIMIT 5000`,
          searchPattern,
        ),
      ]);
      const propIdsPlaza = Array.from(new Set(
        [...ciudadRows, ...plazaRows]
          .map(r => Number(r.idquote))
          .filter(n => Number.isFinite(n) && n > 0)
      ));
      if (propIdsPlaza.length > 0) {
        searchClause += ` OR ct.id_propuesta IN (${propIdsPlaza.map(() => '?').join(',')})`;
        params.push(...propIdsPlaza);
      }
    }

    // Código único de inventario (pre-query): solo para términos largos para
    // no disparar un scan de inventarios con 1-3 letras.
    if (term.length > 3) {
      const invMatchRows = await prisma.$queryRawUnsafe<{ id: number }[]>(
        `SELECT id FROM inventarios WHERE codigo_unico LIKE ? LIMIT 200`,
        searchPattern
      );

      if (invMatchRows.length > 0) {
        const invMatchIds = invMatchRows.map(r => r.id);
        const phInv = invMatchIds.map(() => '?').join(',');
        const scRows = await prisma.$queryRawUnsafe<{ idquote: string | null }[]>(
          `SELECT DISTINCT sc.idquote
           FROM espacio_inventario ei
           INNER JOIN reservas rsv ON rsv.inventario_id = ei.id AND rsv.deleted_at IS NULL
           INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
           WHERE ei.inventario_id IN (${phInv})`,
          ...invMatchIds
        );
        const propIdsByInv = scRows.map(r => Number(r.idquote)).filter(Boolean);
        if (propIdsByInv.length > 0) {
          const phPr = propIdsByInv.map(() => '?').join(',');
          const campRows = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT DISTINCT cm.id
             FROM cotizacion ct
             INNER JOIN campania cm ON cm.cotizacion_id = ct.id
             WHERE ct.id_propuesta IN (${phPr})`,
            ...propIdsByInv
          );
          if (campRows.length > 0) {
            const phCm = campRows.map(() => '?').join(',');
            searchClause += ` OR cm.id IN (${phCm})`;
            params.push(...campRows.map(c => c.id));
          }
        }
      }
    }
    searchClause += ')';
    orClauses.push(searchClause);
  }

  if (orClauses.length === 0) return null;
  return `(${orClauses.join(' OR ')})`;
}

export class CampanasController {
  async getAll(req: AuthRequest, res: Response): Promise<void> {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = Math.min(parseInt(req.query.limit as string) || 20, 50000);
      const status = req.query.status as string;
      const search = req.query.search as string;
      // Periodo por fechas (meses o días); tiene prioridad sobre año/catorcena.
      const rangoPeriodo = parseRangoPeriodo(req.query.fechaInicio, req.query.fechaFin);
      const yearInicio = req.query.yearInicio ? parseInt(req.query.yearInicio as string) : undefined;
      const yearFin = req.query.yearFin ? parseInt(req.query.yearFin as string) : undefined;
      const catorcenaInicio = req.query.catorcenaInicio ? parseInt(req.query.catorcenaInicio as string) : undefined;
      const catorcenaFin = req.query.catorcenaFin ? parseInt(req.query.catorcenaFin as string) : undefined;
      const tipoPeriodo = req.query.tipoPeriodo as string;
      // Filtros por historial — nuevo formato modo + fecha + estatusValor.
      const modoHistorial = req.query.modo as string;
      const fechaDesde = req.query.fechaDesde as string;
      const fechaHasta = req.query.fechaHasta as string;
      const estatusValor = req.query.estatusValor as string;
      const cambioEstatusDesde = (modoHistorial === 'cambio_estatus' ? fechaDesde : '') || (req.query.cambioEstatusDesde as string);
      const cambioEstatusHasta = (modoHistorial === 'cambio_estatus' ? fechaHasta : '') || (req.query.cambioEstatusHasta as string);
      const creacionDesde = (modoHistorial === 'creacion' ? fechaDesde : '') || (req.query.creacionDesde as string);
      const creacionHasta = (modoHistorial === 'creacion' ? fechaHasta : '') || (req.query.creacionHasta as string);
      const excludeRechazadas = req.query.excludeRechazadas === 'true';
      // Filtro por autorización de circuitos (`autorizacion=pend_dg,...`),
      // estatus de autorización en el filtro de historial (`estatusValor=auth:x`)
      // y fechas de último cambio por fila (`includeCambios=true`, para el orden
      // "Último cambio"). Ver utils/autorizacionFiltro.
      const autorizacionKeys = parseAutorizacionFiltro(req.query.autorizacion);
      const estatusValorLista = parseEstatusValorLista(estatusValor);
      const includeCambios = req.query.includeCambios === 'true';

      // Caché: misma combinación de usuario+filtros devuelve resultado cacheado (30s)
      const cacheKey = CACHE_KEYS.CAMPANAS_LIST(JSON.stringify({
        u: req.user?.userId, page, limit, status, search, yearInicio, yearFin, catorcenaInicio, catorcenaFin, tipoPeriodo, rangoPeriodo,
        cambioEstatusDesde, cambioEstatusHasta, creacionDesde, creacionHasta, estatusValor, excludeRechazadas,
        autorizacion: autorizacionKeys, includeCambios,
      }));
      const cached = cache.get<any>(cacheKey);
      if (cached) {
        console.log(`[Cache] HIT: ${cacheKey}`);
        res.json(cached);
        return;
      }

      // Build WHERE conditions
      // Excluir campañas 'inactiva' (propuestas no aprobadas) a menos que se filtre explícitamente por ese status
      const conditions: string[] = ['cm.id IS NOT NULL'];
      const params: (string | number)[] = [];

      // Filtro por default: ocultar 'Rechazada'. Si el usuario pide otro status
      // específico se respeta. Si pide Rechazada con excludeRechazadas=true,
      // gana excludeRechazadas (siempre se ocultan). Inactivas se siguen ocultando
      // cuando no hay status explícito.
      // `status` es multiselect (CSV). Si además viene `autorizacion`, el IN se
      // combina en OR con el EXISTS de circuitos más abajo (misma lista en la UI).
      const statusLista = parseStatusLista(status)
        .filter(s => !excludeRechazadas || (s !== 'Rechazada' && s !== 'Cancelada'));
      const statusEnOr = autorizacionKeys.length > 0;
      if (statusLista.length > 0 && !statusEnOr) {
        conditions.push(`cm.status IN (${statusLista.map(() => '?').join(',')})`);
        params.push(...statusLista);
      } else if (!statusLista.includes('inactiva')) {
        conditions.push("cm.status != 'inactiva'");
      }
      if (excludeRechazadas) {
        conditions.push("cm.status NOT IN ('Rechazada', 'Cancelada')");
      }

      if (tipoPeriodo && tipoPeriodo !== 'todas') {
        conditions.push("COALESCE(ct.tipo_periodo, 'catorcena') = ?");
        params.push(tipoPeriodo);
      }

      const searchCondition = await buildCampanaSearchCondition(search, params);
      if (searchCondition) conditions.push(searchCondition);

      // Filtros por historial (cambio de estatus / creacion) en rango de fechas.
      // EXISTS contra historial con tipo='Campaña'. fecha hasta = fin de dia.
      const endOfDayStr = (s: string): string => `${s} 23:59:59`;
      if (cambioEstatusDesde || cambioEstatusHasta) {
        // "Cambió a ..." es multiselect: OR entre estatus de la entidad (EXISTS
        // sobre "Cambio de estado") y estatus de autorización de circuitos
        // (historial de autorización de la propuesta; ver utils/autorizacionFiltro).
        // Sin selección, cualquier cambio de estado en el rango.
        const ors: string[] = [];
        if (estatusValorLista.estatus.length > 0 || estatusValorLista.auth.length === 0) {
          let sub = `EXISTS (SELECT 1 FROM historial h_ce WHERE h_ce.ref_id = cm.id AND h_ce.tipo = 'Campaña' AND h_ce.accion = 'Cambio de estado'`;
          if (cambioEstatusDesde) { sub += ` AND h_ce.fecha_hora >= ?`; params.push(cambioEstatusDesde); }
          if (cambioEstatusHasta) { sub += ` AND h_ce.fecha_hora <= ?`; params.push(endOfDayStr(cambioEstatusHasta)); }
          const d = sqlDetallesDespuesEn('h_ce.detalles', estatusValorLista.estatus);
          if (d.sql) { sub += ` AND ${d.sql}`; params.push(...d.params); }
          sub += `)`;
          ors.push(sub);
        }
        if (estatusValorLista.auth.length > 0) {
          const sub = sqlPropuestasConCambioAutorizacion(estatusValorLista.auth, cambioEstatusDesde, cambioEstatusHasta);
          ors.push(`ct.id_propuesta IN (${sub.sql})`);
          params.push(...(sub.params as (string | number)[]));
        }
        conditions.push(ors.length === 1 ? ors[0] : `(${ors.join(' OR ')})`);
      }
      if (creacionDesde || creacionHasta) {
        let sub = `EXISTS (SELECT 1 FROM historial h_cr WHERE h_cr.ref_id = cm.id AND h_cr.tipo = 'Campaña' AND h_cr.accion IN ('Creación','Creacion','Inicio')`;
        if (creacionDesde) { sub += ` AND h_cr.fecha_hora >= ?`; params.push(creacionDesde); }
        if (creacionHasta) { sub += ` AND h_cr.fecha_hora <= ?`; params.push(endOfDayStr(creacionHasta)); }
        sub += `)`;
        conditions.push(sub);
      }

      // Year/catorcena filters - overlap logic (campaign active during selected period)
      let filterFechaInicio: Date | null = null;
      let filterFechaFin: Date | null = null;

      if (rangoPeriodo) {
        conditions.push(SQL_CAMPANIA_EN_RANGO);
        params.push(...paramsCampaniaEnRango(rangoPeriodo));
      } else if (yearInicio && yearFin) {
        if (catorcenaInicio && catorcenaFin) {
          // Fetch filter dates for later inversion recalculation
          const [catIniData, catFinData] = await Promise.all([
            prisma.catorcenas.findFirst({ where: { a_o: Number(yearInicio), numero_catorcena: Number(catorcenaInicio) } }),
            prisma.catorcenas.findFirst({ where: { a_o: Number(yearFin), numero_catorcena: Number(catorcenaFin) } }),
          ]);
          if (catIniData && catFinData) {
            filterFechaInicio = catIniData.fecha_inicio;
            filterFechaFin = catFinData.fecha_fin;
          }

          // Rango de la campania debe traslapar con la catorcena filtrada.
          // Nota: NO exigimos EXISTS solicitudCaras — campañas incompletas (sin caras
          // reservadas) también deben aparecer al filtrar por una catorcena que cubren
          // por fechas. El frontend ya las pinta en su rango via fallback de fechas
          // cuando catorcenas_con_contenido es null. La inversión por catorcena queda
          // en $0 para esas (sin caras = sin costo).
          conditions.push(`
            cm.fecha_inicio <= (
              SELECT fecha_fin FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1
            )
            AND cm.fecha_fin >= (
              SELECT fecha_inicio FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1
            )
          `);
          params.push(
            yearFin, catorcenaFin,
            yearInicio, catorcenaInicio,
          );
        } else {
          conditions.push('YEAR(cm.fecha_inicio) <= ? AND YEAR(cm.fecha_fin) >= ?');
          params.push(yearFin, yearInicio);
        }
      }

      // Filtro por autorización de circuitos: entra la campaña con AL MENOS UN
      // circuito en alguno de los estatus pedidos; con filtro de Periodo solo
      // cuentan los circuitos que solapan ese rango.
      const periodoAut = periodoDesdeFiltro(
        rangoPeriodo ?? (filterFechaInicio && filterFechaFin ? { inicio: filterFechaInicio, fin: filterFechaFin } : null),
        yearInicio, yearFin,
      );
      if (autorizacionKeys.length > 0) {
        const ex = sqlStatusOAutorizacion('cm.status', statusLista, sqlExisteCaraConAutorizacion(autorizacionKeys, 'ct.id_propuesta', periodoAut));
        conditions.push(ex.sql);
        params.push(...(ex.params as (string | number)[]));
      }

      // Visibility filter: pre-computar IDs visibles (cacheado) en vez de FIND_IN_SET por fila
      const userId = req.user?.userId;
      const userRol = req.user?.rol || '';
      if (userId && !hasFullVisibility(userRol)) {
        const teamIds = hasTeamVisibility(userRol) ? await getTeamMemberIds(prisma, userId) : undefined;
        const visibleIds = await getVisibleCampanaIds(prisma, userId, teamIds);
        if (visibleIds.length === 0) {
          res.json({ success: true, data: [], pagination: { page, limit, total: 0, totalPages: 0 } });
          return;
        }
        const visiblePh = visibleIds.map(() => '?').join(',');
        conditions.push(`cm.id IN (${visiblePh})`);
        params.push(...visibleIds);
      }

      const whereClause = conditions.join(' AND ');

      const countQuery = `
        SELECT /*+ MAX_EXECUTION_TIME(30000) */ COUNT(*) as total
        FROM campania cm
        LEFT JOIN cliente cl ON cm.cliente_id = cl.id
        LEFT JOIN cotizacion ct ON ct.id = cm.cotizacion_id
        LEFT JOIN propuesta pr ON pr.id = ct.id_propuesta
        LEFT JOIN solicitud s ON s.id = pr.solicitud_id
        WHERE ${whereClause}
      `;

      // Paso 1: obtener IDs de la página (query liviano, sin subqueries pesadas).
      // Incluimos id_propuesta para poder lanzar la query de inversión en
      // paralelo con el dataQuery — antes era una cadena secuencial.
      const idsQuery = `
        SELECT /*+ MAX_EXECUTION_TIME(30000) */ cm.id, cm.cotizacion_id, ct.id_propuesta
        FROM campania cm
        LEFT JOIN cliente cl ON cm.cliente_id = cl.id
        LEFT JOIN cotizacion ct ON ct.id = cm.cotizacion_id
        LEFT JOIN propuesta pr ON pr.id = ct.id_propuesta
        LEFT JOIN solicitud s ON s.id = pr.solicitud_id
        WHERE ${whereClause}
        ORDER BY COALESCE(cm.fecha_aprobacion, cm.fecha_inicio) DESC, cm.id DESC
        LIMIT ? OFFSET ?
      `;

      const offset = (page - 1) * limit;
      const [idsResult, countResult] = await Promise.all([
        prisma.$queryRawUnsafe<{ id: number; cotizacion_id: number | null; id_propuesta: number | null }[]>(idsQuery, ...params, limit, offset),
        prisma.$queryRawUnsafe<{ total: bigint }[]>(countQuery, ...params),
      ]);
      const total = Number(countResult[0]?.total || 0);

      if (idsResult.length === 0) {
        res.json({ success: true, data: [], pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
        return;
      }

      const campaignIds = idsResult.map(r => Number(r.id));
      const cotizacionIds = idsResult.map(r => Number(r.cotizacion_id)).filter(Boolean);
      const propuestaIdsFromIds = idsResult.map(r => Number(r.id_propuesta)).filter(Boolean);
      const cmIdPh = campaignIds.map(() => '?').join(',');
      const ctIdPh = cotizacionIds.length > 0 ? cotizacionIds.map(() => '?').join(',') : '0';

      // Paso 2: enriquecer solo las campañas de la página (subqueries filtradas por IDs)
      const dataQuery = `
        SELECT /*+ MAX_EXECUTION_TIME(30000) */
          cm.*,
          cl.T0_U_Cliente as cliente_nombre,
          cl.T0_U_RazonSocial as cliente_razon_social,
          cl.T0_U_Asesor as T0_U_Asesor,
          cl.T0_U_Agencia as T0_U_Agencia,
          cl.T1_U_UnidadNegocio as T1_U_UnidadNegocio,
          COALESCE(s.marca_nombre, cl.T2_U_Marca) as T2_U_Marca,
          COALESCE(s.producto_nombre, cl.T2_U_Producto) as T2_U_Producto,
          COALESCE(s.categoria_nombre, cl.T2_U_Categoria) as T2_U_Categoria,
          s.nombre_usuario as creador_nombre,
          COALESCE(s.sap_database, cl.sap_database) as sap_database,
          COALESCE(s.card_code, cl.card_code) as card_code,
          COALESCE(s.salesperson_code, cl.salesperson_code) as salesperson_code,
          (SELECT ca.numero_catorcena FROM catorcenas ca WHERE cm.fecha_inicio BETWEEN ca.fecha_inicio AND ca.fecha_fin ORDER BY ca.id LIMIT 1) as catorcena_inicio_num,
          (SELECT ca.año FROM catorcenas ca WHERE cm.fecha_inicio BETWEEN ca.fecha_inicio AND ca.fecha_fin ORDER BY ca.id LIMIT 1) as catorcena_inicio_anio,
          (SELECT ca.numero_catorcena FROM catorcenas ca WHERE cm.fecha_fin BETWEEN ca.fecha_inicio AND ca.fecha_fin ORDER BY ca.id LIMIT 1) as catorcena_fin_num,
          (SELECT ca.año FROM catorcenas ca WHERE cm.fecha_fin BETWEEN ca.fecha_inicio AND ca.fecha_fin ORDER BY ca.id LIMIT 1) as catorcena_fin_anio,
          ct.id_propuesta as propuesta_id,
          ct.tipo_periodo as tipo_periodo,
          pr.inversion as propuesta_inversion,
          COALESCE(rsv_agg.has_aps, 0) AS has_aps,
          COALESCE(rsv_agg.reservas_count, 0) AS reservas_count,
          COALESCE(rsv_agg.circuitos, 0) AS circuitos,
          0 AS reservas_count_ultima_cat,
          0 AS caras_ultima_cat,
          COALESCE(inc_agg.caras_esperadas, 0) AS caras_esperadas_total,
          COALESCE(inc_agg.reservas_validas, 0) AS reservas_validas_total,
          cat_content.catorcenas_con_contenido,
          NULL AS codigos_inventario,
          fmt_agg.formatos
        FROM campania cm
        LEFT JOIN cliente cl ON cm.cliente_id = cl.id
        LEFT JOIN cotizacion ct ON ct.id = cm.cotizacion_id
        LEFT JOIN propuesta pr ON pr.id = ct.id_propuesta
        LEFT JOIN solicitud s ON s.id = pr.solicitud_id
        LEFT JOIN (
          SELECT
            ct_a.id AS cotizacion_id,
            COUNT(*) AS reservas_count,
            MAX(CASE WHEN rsv_a.APS IS NOT NULL AND rsv_a.APS > 0 THEN 1 ELSE 0 END) AS has_aps,
            COUNT(DISTINCT rsv_a.solicitudCaras_id) AS circuitos
          FROM reservas rsv_a
          INNER JOIN solicitudCaras sc_a ON sc_a.id = rsv_a.solicitudCaras_id
          INNER JOIN cotizacion ct_a ON sc_a.idquote = CAST(ct_a.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          WHERE rsv_a.deleted_at IS NULL AND ct_a.id IN (${ctIdPh})
          GROUP BY ct_a.id
        ) rsv_agg ON rsv_agg.cotizacion_id = ct.id
        LEFT JOIN (
          SELECT
            ct_c.id AS cotizacion_id,
            GROUP_CONCAT(DISTINCT CONCAT(cat_c.numero_catorcena, ':', cat_c.año) ORDER BY cat_c.año, cat_c.numero_catorcena SEPARATOR ',') AS catorcenas_con_contenido
          FROM solicitudCaras sc_c
          INNER JOIN cotizacion ct_c ON sc_c.idquote = CAST(ct_c.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN catorcenas cat_c ON sc_c.inicio_periodo <= cat_c.fecha_fin AND sc_c.fin_periodo >= cat_c.fecha_inicio
          WHERE ct_c.id IN (${ctIdPh})
          GROUP BY ct_c.id
        ) cat_content ON cat_content.cotizacion_id = ct.id
        LEFT JOIN (
          SELECT
            ct_f.id AS cotizacion_id,
            GROUP_CONCAT(DISTINCT NULLIF(sc_f.formato, '') ORDER BY sc_f.formato SEPARATOR ', ') AS formatos
          FROM solicitudCaras sc_f
          INNER JOIN cotizacion ct_f ON sc_f.idquote = CAST(ct_f.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          WHERE ct_f.id IN (${ctIdPh})
          GROUP BY ct_f.id
        ) fmt_agg ON fmt_agg.cotizacion_id = ct.id
        LEFT JOIN (
          -- Totales de completitud para el badge "Incompleta" del listado.
          -- MISMO criterio que incompleteness_detail de getById: solo circuitos
          -- que caen en una catorcena (INNER JOIN catorcenas — mensual queda
          -- fuera, igual que en el detalle) y mismas exclusiones IM/ESP/ES-/-QR.
          SELECT
            ct_i.id AS cotizacion_id,
            COALESCE(SUM(sc_i.caras + sc_i.bonificacion), 0) AS caras_esperadas,
            COALESCE(SUM((SELECT COUNT(*) FROM reservas r_i
                          WHERE r_i.solicitudCaras_id = sc_i.id AND r_i.deleted_at IS NULL)), 0) AS reservas_validas
          FROM solicitudCaras sc_i
          ${PERIODOS_LIBRES ? '' : 'INNER JOIN catorcenas cat_i ON sc_i.inicio_periodo >= cat_i.fecha_inicio AND sc_i.fin_periodo <= cat_i.fecha_fin'}
          INNER JOIN cotizacion ct_i ON sc_i.idquote = CAST(ct_i.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          WHERE ct_i.id IN (${ctIdPh})
            AND COALESCE(sc_i.articulo, '') NOT LIKE 'IM-%' AND COALESCE(sc_i.articulo, '') NOT LIKE 'ESP%' AND COALESCE(sc_i.articulo, '') NOT LIKE 'ES-%' AND COALESCE(sc_i.articulo, '') NOT LIKE '%-QR' AND COALESCE(sc_i.articulo, '') NOT REGEXP '^CF-?[0-9]'
          GROUP BY ct_i.id
        ) inc_agg ON inc_agg.cotizacion_id = ct.id
        WHERE cm.id IN (${cmIdPh})
        ORDER BY COALESCE(cm.fecha_aprobacion, cm.fecha_inicio) DESC, cm.id DESC
      `;

      // Parámetros: cotizacionIds para rsv_agg, cat_content, fmt_agg e inc_agg (en ese orden), campaignIds para WHERE
      const dataParams = [
        ...(cotizacionIds.length > 0 ? cotizacionIds : []),
        ...(cotizacionIds.length > 0 ? cotizacionIds : []),
        ...(cotizacionIds.length > 0 ? cotizacionIds : []),
        ...(cotizacionIds.length > 0 ? cotizacionIds : []),
        ...campaignIds,
      ];

      // Paso 2: lanzar `dataQuery` y la query de inversión EN PARALELO.
      // Antes era una cadena: primero `dataQuery` (200-400ms), luego
      // `inversionQuery` (100-200ms). Ahora con Promise.all las dos corren
      // a la vez, ahorrando ~100-200ms del tiempo total.
      const usarFiltroC = !!(filterFechaInicio && filterFechaFin);
      const inversionPlaceholders = propuestaIdsFromIds.length > 0
        ? propuestaIdsFromIds.map(() => '?').join(',')
        : '0';
      const inversionQuery = propuestaIdsFromIds.length === 0
        ? null
        : (usarFiltroC
          ? `SELECT pr.id as propuesta_id,
                    COALESCE(SUM(
                      sc.costo
                      * (DATEDIFF(LEAST(sc.fin_periodo, ?), GREATEST(sc.inicio_periodo, ?)) + 1)
                      / (DATEDIFF(sc.fin_periodo, sc.inicio_periodo) + 1)
                    ), 0) as inversion_filtrada
             FROM propuesta pr
             LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
               AND sc.inicio_periodo <= ?
               AND sc.fin_periodo >= ?
             WHERE pr.id IN (${inversionPlaceholders})
             GROUP BY pr.id`
          : `SELECT pr.id as propuesta_id,
                    COALESCE(SUM(sc.costo), 0) as inversion_filtrada
             FROM propuesta pr
             LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
             WHERE pr.id IN (${inversionPlaceholders})
             GROUP BY pr.id`);
      const inversionParams = inversionQuery == null
        ? []
        : (usarFiltroC
          ? [filterFechaFin, filterFechaInicio, filterFechaFin, filterFechaInicio, ...propuestaIdsFromIds]
          : [...propuestaIdsFromIds]);

      const [campanas, inversionData] = await Promise.all([
        prisma.$queryRawUnsafe<any[]>(dataQuery, ...dataParams),
        inversionQuery
          ? prisma.$queryRawUnsafe<{ propuesta_id: number; inversion_filtrada: number }[]>(inversionQuery, ...inversionParams)
          : Promise.resolve([] as { propuesta_id: number; inversion_filtrada: number }[]),
      ]);

      // Remap propuesta_inversion → inversion to avoid cm.* column name collision
      campanas.forEach((campana: any) => {
        if ('propuesta_inversion' in campana) {
          campana.inversion = campana.propuesta_inversion ?? campana.inversion ?? null;
          delete campana.propuesta_inversion;
        }
      });

      // Recalcular SIEMPRE inversion como SUM(sc.costo) para evitar drift
      // (propuesta.inversion quedaba congelada al crear y nunca se actualizaba
      // al editar caras). Si hay filtro de catorcena, prorratea por días que
      // solapen con el rango. Sin filtro, suma total de la propuesta.
      if (campanas.length > 0 && inversionData.length > 0) {
        const inversionMap = new Map(inversionData.map((p: any) => [Number(p.propuesta_id), Number(p.inversion_filtrada)]));
        campanas.forEach((c: any) => {
          const fresh = inversionMap.get(Number(c.propuesta_id));
          if (fresh !== undefined) {
            c.inversion = fresh;
          }
        });
      }

      // has_post por campaña (para el filtro rápido "Con/Sin POST" del versionario,
      // a nivel campaña — sin cargar inventario). "Tiene POST" = la campaña se marcó
      // como ENVIADA COMPLETA a SAP (posted_to_sap = 1). NO cuenta posted_aps: ese
      // se llena casi para toda campaña con APS y no distingue el POST real.
      if (campanas.length > 0) {
        const postedIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
          `SELECT id FROM campania WHERE posted_to_sap = 1`
        ).catch(() => [] as { id: number }[]);
        const postedSet = new Set(postedIds.map(r => Number(r.id)));
        campanas.forEach((c: any) => { c.has_post = postedSet.has(Number(c.id)) ? 1 : 0; });
      }

      // Resumen de autorización por fila (circuitos por estatus, acotado al
      // periodo filtrado) y, si se pide, fechas de último cambio por estatus de
      // campaña y de autorización para el orden "Último cambio". El historial
      // de 'Cambio de estado' de campaña se escribió con ref_id = id de
      // propuesta (back actual) o id de campaña (versiones previas): se
      // consultan ambos y se unen.
      if (campanas.length > 0) {
        const propIdsPagina = Array.from(new Set(
          campanas.map((c: any) => Number(c.propuesta_id)).filter((n: number) => Number.isInteger(n) && n > 0)
        ));
        const [resumenAutMap, cambiosAutMap, cambiosEstatusMap] = await Promise.all([
          resumenAutorizacionPorPropuesta(propIdsPagina, periodoAut),
          includeCambios ? cambiosAutorizacionPorPropuesta(propIdsPagina) : Promise.resolve(new Map<number, CambiosFechas>()),
          includeCambios ? cambiosEstatusPorRef('Campaña', [...propIdsPagina, ...campaignIds]) : Promise.resolve(new Map<number, CambiosFechas>()),
        ]);
        campanas.forEach((c: any) => {
          const pid = Number(c.propuesta_id) || 0;
          c.autorizacion_resumen = (pid > 0 && resumenAutMap.get(pid)) || null;
          if (includeCambios) {
            c.cambios = unirCambios(
              cambiosEstatusMap.get(Number(c.id)),
              pid > 0 ? cambiosEstatusMap.get(pid) : null,
              pid > 0 ? cambiosAutMap.get(pid) : null,
            );
          }
        });
      }

      // Convert BigInt to Number for JSON serialization
      const campanasSerializable = serializeBigInt(campanas);

      const response = {
        success: true,
        data: campanasSerializable,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      };

      // Cachear 30 segundos — suficiente para absorber ráfagas de requests idénticos
      cache.set(cacheKey, response, CACHE_TTL.SHORT);

      res.json(response);
    } catch (error) {
      console.error('Error en getAll campanas:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener campanas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getById(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      // Wave 1: traer la campana base.
      const campana = await prisma.campania.findUnique({
        where: { id: campanaId },
        select: CAMPANIA_SAFE_SELECT,
      });

      if (!campana) {
        res.status(404).json({
          success: false,
          error: 'Campana no encontrada',
        });
        return;
      }

      // Wave 2: las queries que sólo dependen de `campana` corren EN PARALELO.
      // Antes eran 4 round-trips secuenciales (postedAps → clienteInicial →
      // cotizacion → catorcenaData); ahora es 1.
      const [postedApsRaw, clienteInicial, cotizacion, catorcenaData] = await Promise.all([
        // postedAps + prefactura_aps — columnas pueden no existir en producción
        prisma.$queryRawUnsafe<{ posted_aps: string | null; prefactura_aps: string | null }[]>(
          `SELECT posted_aps, prefactura_aps FROM campania WHERE id = ?`, campanaId
        ).catch(() => [] as { posted_aps: string | null; prefactura_aps: string | null }[]),
        // cliente inicial por id
        prisma.cliente.findUnique({ where: { id: campana.cliente_id } }),
        // cotizacion (sólo si campana tiene cotizacion_id)
        campana.cotizacion_id
          ? prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } })
          : Promise.resolve(null),
        // catorcenas de inicio/fin de la campaña
        prisma.$queryRaw<{
          catorcena_inicio_num: number | null;
          catorcena_inicio_anio: number | null;
          catorcena_fin_num: number | null;
          catorcena_fin_anio: number | null;
        }[]>`
          SELECT
            cat_ini.numero_catorcena as catorcena_inicio_num,
            cat_ini.año as catorcena_inicio_anio,
            cat_fin.numero_catorcena as catorcena_fin_num,
            cat_fin.año as catorcena_fin_anio
          FROM campania cm
          LEFT JOIN catorcenas cat_ini ON cm.fecha_inicio BETWEEN cat_ini.fecha_inicio AND cat_ini.fecha_fin
          LEFT JOIN catorcenas cat_fin ON cm.fecha_fin BETWEEN cat_fin.fecha_inicio AND cat_fin.fecha_fin
          WHERE cm.id = ${campanaId}
        `,
      ]);

      // Parsear postedAps + prefacturaAps (intencionalmente best-effort)
      let postedAps: string[] = [];
      let prefacturaAps: number[] = [];
      try {
        if (postedApsRaw[0]?.posted_aps) {
          postedAps = JSON.parse(postedApsRaw[0].posted_aps);
        }
      } catch { /* JSON inválido o columna inexistente */ }
      try {
        if (postedApsRaw[0]?.prefactura_aps) {
          prefacturaAps = JSON.parse(postedApsRaw[0].prefactura_aps);
        }
      } catch { /* JSON inválido o columna inexistente */ }

      const catorcenas = catorcenaData[0] || {};

      // Wave 3: dos cosas INDEPENDIENTES que dependen de Wave 2 — en paralelo:
      // (a) clienteFallback por CUIC si el inicial vino sin razon_social
      // (b) propuesta a partir de cotizacion.id_propuesta
      // Se mantiene la lógica original 1:1, sólo que las dos esperas viven a la vez.
      const needsClienteFallback = !!(clienteInicial && !clienteInicial.T0_U_RazonSocial && !clienteInicial.T0_U_Cliente);
      const [clienteFallback, propuesta] = await Promise.all([
        needsClienteFallback
          ? prisma.cliente.findFirst({
              where: {
                CUIC: clienteInicial!.CUIC || campana.cliente_id,
                T0_U_RazonSocial: { not: null },
              },
            })
          : Promise.resolve(null),
        cotizacion?.id_propuesta
          ? prisma.propuesta.findUnique({ where: { id: cotizacion.id_propuesta } })
          : Promise.resolve(null),
      ]);
      const cliente = clienteFallback || clienteInicial;

      // Wave 4: solicitud depende de propuesta.solicitud_id (cadena obligatoria).
      const solicitud = propuesta?.solicitud_id
        ? await prisma.solicitud.findUnique({ where: { id: propuesta.solicitud_id } })
        : null;

      // Wave 5: comentarios + reservas counts + incompleteness detail, en PARALELO.
      // Antes eran 3-4 round-trips secuenciales; ahora 1.
      const solicitudId = propuesta?.solicitud_id;
      const whereComentarios = solicitudId
        ? { solicitud_id: solicitudId }
        : { campania_id: campana.id };

      const [rawComentarios, countResult, ultCatResult, detailResult] = await Promise.all([
        prisma.comentarios.findMany({
          where: whereComentarios,
          orderBy: { creado_en: 'desc' },
        }),
        // Total reservas (solo si hay solicitud)
        solicitudId
          ? prisma.$queryRawUnsafe<{ cnt: bigint }[]>(
              `SELECT COUNT(*) as cnt FROM reservas r
               INNER JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
               WHERE sc.idquote = ? AND r.deleted_at IS NULL`,
              solicitudId
            )
          : Promise.resolve([] as { cnt: bigint }[]),
        // Reservas de la última catorcena (solo si hay solicitud y fecha_fin)
        solicitudId && campana.fecha_fin
          ? prisma.$queryRawUnsafe<{ cnt: bigint, caras_esperadas: any }[]>(
              `SELECT
                (SELECT COUNT(*) FROM reservas r2
                 INNER JOIN solicitudCaras sc2 ON sc2.id = r2.solicitudCaras_id
                 INNER JOIN calendario cal2 ON cal2.id = r2.calendario_id
                 INNER JOIN catorcenas cat2 ON cal2.fecha_inicio >= cat2.fecha_inicio AND cal2.fecha_fin <= cat2.fecha_fin
                 WHERE sc2.idquote = ? AND r2.deleted_at IS NULL
                   AND ? BETWEEN cat2.fecha_inicio AND cat2.fecha_fin
                   AND COALESCE(sc2.articulo, '') NOT LIKE 'IM-%' AND COALESCE(sc2.articulo, '') NOT LIKE 'ESP%' AND COALESCE(sc2.articulo, '') NOT LIKE 'ES-%' AND COALESCE(sc2.articulo, '') NOT LIKE '%-QR' AND COALESCE(sc2.articulo, '') NOT REGEXP '^CF-?[0-9]'
                ) as cnt,
                (SELECT COALESCE(SUM(sc3.caras + sc3.bonificacion), 0)
                 FROM solicitudCaras sc3
                 INNER JOIN catorcenas cat3 ON sc3.inicio_periodo >= cat3.fecha_inicio AND sc3.fin_periodo <= cat3.fecha_fin
                 WHERE sc3.idquote = ? AND ? BETWEEN cat3.fecha_inicio AND cat3.fecha_fin
                   AND COALESCE(sc3.articulo, '') NOT LIKE 'IM-%' AND COALESCE(sc3.articulo, '') NOT LIKE 'ESP%' AND COALESCE(sc3.articulo, '') NOT LIKE 'ES-%' AND COALESCE(sc3.articulo, '') NOT LIKE '%-QR' AND COALESCE(sc3.articulo, '') NOT REGEXP '^CF-?[0-9]'
                ) as caras_esperadas`,
              solicitudId, campana.fecha_fin,
              solicitudId, campana.fecha_fin
            )
          : Promise.resolve([] as { cnt: bigint, caras_esperadas: any }[]),
        // Detalle de completitud (solo si hay solicitud)
        solicitudId
          ? prisma.$queryRawUnsafe<any[]>(
              `SELECT
                ${PERIODOS_LIBRES
                  ? "NULL as catorcena, YEAR(sc.inicio_periodo) as anio, DATE_FORMAT(sc.inicio_periodo, '%Y-%m-%d') as inicio_periodo, DATE_FORMAT(sc.fin_periodo, '%Y-%m-%d') as fin_periodo,"
                  : 'cat.numero_catorcena as catorcena, cat.año as anio,'}
                sc.id as sc_id,
                sc.articulo,
                sc.ciudad,
                sc.caras as caras_renta,
                sc.caras_flujo,
                sc.caras_contraflujo,
                sc.bonificacion as caras_bonif,
                (sc.caras + sc.bonificacion) as caras_esperadas,
                (SELECT COUNT(*) FROM reservas r2
                 WHERE r2.solicitudCaras_id = sc.id AND r2.deleted_at IS NULL
                ) as reservas_count
              FROM solicitudCaras sc
              ${PERIODOS_LIBRES ? '' : 'INNER JOIN catorcenas cat ON sc.inicio_periodo >= cat.fecha_inicio AND sc.fin_periodo <= cat.fecha_fin'}
              WHERE sc.idquote = ?
                AND COALESCE(sc.articulo, '') NOT LIKE 'IM-%' AND COALESCE(sc.articulo, '') NOT LIKE 'ESP%' AND COALESCE(sc.articulo, '') NOT LIKE 'ES-%' AND COALESCE(sc.articulo, '') NOT LIKE '%-QR' AND COALESCE(sc.articulo, '') NOT REGEXP '^CF-?[0-9]'
              ORDER BY ${PERIODOS_LIBRES ? 'sc.inicio_periodo, sc.fin_periodo' : 'cat.año, cat.numero_catorcena'}, sc.articulo`,
              solicitudId
            )
          : Promise.resolve([] as any[]),
      ]);

      const reservasCount = Number(countResult[0]?.cnt || 0);
      const reservasCountUltimaCat = Number(ultCatResult[0]?.cnt || 0);
      const carasUltimaCat = Number(ultCatResult[0]?.caras_esperadas || 0);

      // Wave 6: autores depende de los IDs presentes en los comentarios.
      const autorIds = [...new Set(rawComentarios.map(c => c.autor_id))];
      const autores = autorIds.length > 0
        ? await prisma.usuario.findMany({
            where: { id: { in: autorIds } },
            select: { id: true, nombre: true, foto_perfil: true },
          })
        : [];
      const autoresMap = new Map(autores.map(a => [a.id, { nombre: a.nombre, foto_perfil: a.foto_perfil }]));

      const comentarios = rawComentarios.map(c => ({
        id: c.id,
        autor_id: c.autor_id,
        autor_nombre: autoresMap.get(c.autor_id)?.nombre || 'Usuario',
        autor_foto: autoresMap.get(c.autor_id)?.foto_perfil || null,
        contenido: c.comentario,
        fecha: c.creado_en,
        solicitud_id: c.solicitud_id,
      }));

      // Agrupar detailResult por catorcena (post-procesamiento sin queries).
      let incompletenessDetail: any[] = [];
      if (detailResult.length > 0) {
        const byCat: Record<string, any> = {};
        // Demo (PERIODOS_LIBRES): agrupa por periodo (rango de fechas del circuito).
        for (const r of detailResult) {
          const key = PERIODOS_LIBRES ? `${r.inicio_periodo}|${r.fin_periodo}` : `${r.anio}-${r.catorcena}`;
          if (!byCat[key]) {
            byCat[key] = {
              catorcena: PERIODOS_LIBRES ? null : Number(r.catorcena),
              anio: Number(r.anio),
              ...(PERIODOS_LIBRES ? { inicio_periodo: r.inicio_periodo, fin_periodo: r.fin_periodo } : {}),
              caras_esperadas: 0,
              reservas_count: 0,
              grupos: [],
            };
          }
          const esperadas = Number(r.caras_esperadas);
          const reservadas = Number(r.reservas_count);
          byCat[key].caras_esperadas += esperadas;
          byCat[key].reservas_count += reservadas;
          if (reservadas < esperadas) {
            byCat[key].grupos.push({
              articulo: r.articulo || 'SIN-ART',
              ciudad: r.ciudad || '',
              caras_esperadas: esperadas,
              reservas_count: reservadas,
              faltantes: esperadas - reservadas,
            });
          }
        }
        incompletenessDetail = Object.values(byCat)
          .map((c: any) => ({
            ...c,
            completa: c.reservas_count >= c.caras_esperadas,
          }))
          .filter((c: any) => c.caras_esperadas > 0);
      }

      // Combinar toda la info
      const campanaCompleta = {
        ...campana,
        // Info del cliente - priorizar datos de solicitud sobre cliente
        T0_U_Asesor: solicitud?.asesor || cliente?.T0_U_Asesor || null,
        T0_U_IDAsesor: cliente?.T0_U_IDAsesor || null,
        T0_U_IDAgencia: cliente?.T0_U_IDAgencia || null,
        T0_U_Agencia: solicitud?.agencia || cliente?.T0_U_Agencia || null,
        T0_U_Cliente: cliente?.T0_U_Cliente || null,
        T0_U_RazonSocial: cliente?.T0_U_RazonSocial || solicitud?.razon_social || null,
        T0_U_IDACA: cliente?.T0_U_IDACA || null,
        cuic: solicitud?.cuic ? parseInt(solicitud.cuic) : cliente?.CUIC || null,
        T1_U_Cliente: cliente?.T1_U_Cliente || null,
        T1_U_IDACA: cliente?.T1_U_IDACA || null,
        T1_U_IDCM: cliente?.T1_U_IDCM || null,
        T1_U_IDMarca: cliente?.T1_U_IDMarca || null,
        T1_U_UnidadNegocio: solicitud?.unidad_negocio || cliente?.T1_U_UnidadNegocio || null,
        T1_U_ValidFrom: cliente?.T1_U_ValidFrom || null,
        T1_U_ValidTo: cliente?.T1_U_ValidTo || null,
        T2_U_IDCategoria: cliente?.T2_U_IDCategoria || null,
        T2_U_Categoria: solicitud?.categoria_nombre || cliente?.T2_U_Categoria || null,
        T2_U_IDCM: cliente?.T2_U_IDCM || null,
        T2_U_IDProducto: cliente?.T2_U_IDProducto || null,
        T2_U_Marca: solicitud?.marca_nombre || cliente?.T2_U_Marca || null,
        T2_U_Producto: solicitud?.producto_nombre || cliente?.T2_U_Producto || null,
        T2_U_ValidFrom: cliente?.T2_U_ValidFrom || null,
        T2_U_ValidTo: cliente?.T2_U_ValidTo || null,
        // Info de solicitud
        creador_nombre: solicitud?.nombre_usuario || null,
        cliente_nombre: cliente?.T0_U_Cliente || null,
        cliente_razon_social: cliente?.T0_U_RazonSocial || null,
        // Info de catorcenas
        catorcena_inicio_num: catorcenas.catorcena_inicio_num || null,
        catorcena_inicio_anio: catorcenas.catorcena_inicio_anio || null,
        catorcena_fin_num: catorcenas.catorcena_fin_num || null,
        catorcena_fin_anio: catorcenas.catorcena_fin_anio || null,
        // Info de cotizacion
        tipo_periodo: cotizacion?.tipo_periodo || 'catorcena',
        user_id: cotizacion?.user_id || null,
        clientes_id: cotizacion?.clientes_id || null,
        nombre_campania: cotizacion?.nombre_campania || null,
        numero_caras: cotizacion?.numero_caras || null,
        frontal: cotizacion?.frontal || null,
        cruzada: cotizacion?.cruzada || null,
        nivel_socioeconomico: cotizacion?.nivel_socioeconomico || null,
        observaciones: cotizacion?.observaciones || null,
        descuento: cotizacion?.descuento || null,
        precio: cotizacion?.precio || null,
        contacto: cotizacion?.contacto || null,
        fecha_expiracion: cotizacion?.fecha_expiracion || null,
        // Info de propuesta
        propuesta_id: cotizacion?.id_propuesta || null,
        fecha: propuesta?.fecha || null,
        descripcion: propuesta?.descripcion || null,
        notas: propuesta?.notas || null,
        deleted_at: propuesta?.deleted_at || null,
        solicitud_id: propuesta?.solicitud_id || null,
        precio_simulado: propuesta?.precio_simulado || null,
        asignado: propuesta?.asignado || null,
        id_asignado: propuesta?.id_asignado || null,
        inversion: propuesta?.inversion || null,
        comentario_cambio_status: propuesta?.comentario_cambio_status || null,
        updated_at: propuesta?.updated_at || null,
        // Archivo: vive en propuesta.archivo (subido desde el modal de propuestas);
        // tipo_archivo se hereda de solicitud.tipo_archivo (propuesta no tiene esa columna).
        archivo: propuesta?.archivo || solicitud?.archivo || null,
        tipo_archivo: solicitud?.tipo_archivo || null,
        // Info de SAP desde solicitud
        card_code: solicitud?.card_code || null,
        salesperson_code: solicitud?.salesperson_code || null,
        sap_database: solicitud?.sap_database || null,
        IMU: solicitud?.IMU ?? 0,
        posted_to_sap: (campana as any).posted_to_sap ? true : false,
        posted_aps: postedAps,
        prefactura_aps: prefacturaAps,
        // Reservas count para detectar campañas incompletas
        reservas_count: reservasCount,
        reservas_count_ultima_cat: reservasCountUltimaCat,
        caras_ultima_cat: carasUltimaCat,
        // Desglose de completitud por catorcena
        incompleteness_detail: incompletenessDetail,
        // Comentarios
        comentarios,
      };

      const campanaSerializable = serializeBigInt(campanaCompleta);

      res.json({
        success: true,
        data: campanaSerializable,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener campana';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async updateStatus(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { status } = req.body;
      const userId = req.user?.userId || 0;
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = parseInt(id);

      // Obtener campaña antes de actualizar
      const campanaAnterior = await prisma.campania.findUnique({
        where: { id: campanaId },
        select: CAMPANIA_SAFE_SELECT,
      });

      if (!campanaAnterior) {
        res.status(404).json({ success: false, error: 'Campaña no encontrada' });
        return;
      }

      // Si intenta cambiar a "Aprobada" o similar status de aprobación, verificar autorizaciones
      if (status === 'Aprobada' || status === 'En pauta') {
        // Get the propuesta linked to this campana
        if (campanaAnterior.cotizacion_id) {
          const cotizacion = await prisma.cotizacion.findUnique({
            where: { id: campanaAnterior.cotizacion_id },
            select: { id_propuesta: true }
          });
          if (cotizacion?.id_propuesta) {
            // Feedback 2026-08-15: incluir 'correccion' + 'rechazado' ademas
            // de 'pendiente' — antes solo se bloqueaba por pendiente, con lo
            // que activar la campana con circuitos en correccion pasaba sin
            // alerta. Reusa verificarCarasRechazadas (que incluye ambos).
            const autorizacion = await verificarCarasPendientes(cotizacion.id_propuesta.toString());
            const bloqueo = await verificarCarasRechazadas(cotizacion.id_propuesta.toString());
            if (autorizacion.tienePendientes || bloqueo.tieneRechazadas) {
              const partes: string[] = [];
              const totalPendientes = autorizacion.pendientesDg.length + autorizacion.pendientesDcm.length;
              if (totalPendientes > 0) partes.push(`${totalPendientes} pendiente(s)`);
              const totalRech = bloqueo.rechazadasDg.length + bloqueo.rechazadasDcm.length;
              if (totalRech > 0) partes.push(`${totalRech} rechazado(s)`);
              const totalCorr = bloqueo.correccionDg.length + bloqueo.correccionDcm.length;
              if (totalCorr > 0) partes.push(`${totalCorr} en correccion`);
              res.status(400).json({
                success: false,
                error: `No se puede activar la campaña: hay circuitos que impiden el avance — ${partes.join(', ')}. Corrigelos y espera la autorizacion antes de continuar.`,
                autorizacion: {
                  pendientesDg: autorizacion.pendientesDg.length,
                  pendientesDcm: autorizacion.pendientesDcm.length,
                  rechazadasDg: bloqueo.rechazadasDg.length,
                  rechazadasDcm: bloqueo.rechazadasDcm.length,
                  correccionDg: bloqueo.correccionDg.length,
                  correccionDcm: bloqueo.correccionDcm.length,
                },
              });
              return;
            }
          }
        }
      }

      // Si tiene APS, no permitir rechazo/cancelación
      const STATUS_LIBERA = ['Rechazada', 'Cancelada'];
      if (STATUS_LIBERA.includes(status) && campanaAnterior.cotizacion_id) {
        // Guard de cierre — feedback 2026-08-14/18/31. Bloquea con
        // pendiente/correccion. Los rechazado solo bloquean si hay MEZCLA
        // con aprobado (Jos 2026-08-31: si TODOS estan rechazados se puede
        // cerrar limpio; con aprobados mezclados se tiraria trabajo bueno).
        const cotizacionParaAuth = await prisma.cotizacion.findUnique({
          where: { id: campanaAnterior.cotizacion_id },
          select: { id_propuesta: true },
        });
        if (cotizacionParaAuth?.id_propuesta) {
          const propuestaIdStr = cotizacionParaAuth.id_propuesta.toString();
          const autorizacion = await verificarCarasPendientes(propuestaIdStr);
          const bloqueo = await verificarCarasRechazadas(propuestaIdStr);
          const totalPend = autorizacion.pendientesDg.length + autorizacion.pendientesDcm.length;
          const totalCorr = bloqueo.correccionDg.length + bloqueo.correccionDcm.length;
          const totalRech = bloqueo.rechazadasDg.length + bloqueo.rechazadasDcm.length;
          const totalAprob = await prisma.solicitudCaras.count({
            where: {
              idquote: propuestaIdStr,
              autorizacion_dg: 'aprobado',
              autorizacion_dcm: 'aprobado',
            },
          });
          // Cierre (Rechazada/Cancelada): SOLO bloquea con pendiente. Aprobado
          // + rechazado + correccion se permiten en cualquier mezcla — feedback
          // Jos 2026-09-11.
          const bloquea = totalPend > 0;
          if (bloquea) {
            const partes: string[] = [];
            if (totalPend > 0) partes.push(`${totalPend} pendiente(s)`);
            res.status(400).json({
              success: false,
              error: `No se puede ${status === 'Cancelada' ? 'cancelar' : 'rechazar'} la campaña: hay circuitos que impiden el cierre — ${partes.join(', ')}. Resuelve los circuitos abiertos o mezclados antes de continuar.`,
              autorizacion: {
                pendientesDg: autorizacion.pendientesDg.length,
                pendientesDcm: autorizacion.pendientesDcm.length,
                rechazadasDg: bloqueo.rechazadasDg.length,
                rechazadasDcm: bloqueo.rechazadasDcm.length,
                correccionDg: bloqueo.correccionDg.length,
                correccionDcm: bloqueo.correccionDcm.length,
                aprobadas: totalAprob,
              },
            });
            return;
          }
        }

        const hasAps = await prisma.$queryRawUnsafe<{ has_aps: number }[]>(`
          SELECT MAX(CASE WHEN rsv.APS IS NOT NULL AND rsv.APS > 0 THEN 1 ELSE 0 END) as has_aps
          FROM reservas rsv
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          WHERE ct.id = ? AND rsv.deleted_at IS NULL
        `, campanaAnterior.cotizacion_id);
        if (hasAps[0]?.has_aps === 1) {
          res.status(400).json({ success: false, error: `No se puede ${status === 'Cancelada' ? 'cancelar' : 'rechazar'} una campaña que ya tiene ODC asignada.` });
          return;
        }
      }

      const statusAnterior = campanaAnterior.status;

      const campana = await prisma.campania.update({
        where: { id: campanaId },
        data: { status },
      });

      // Si se rechaza o cancela, liberar reservas (soft-delete).
      // NO se eliminan SC ni otras tablas — solo reservas.
      // El bloqueo por APS arriba garantiza que solo se ejecuta antes
      // de comprometer inventario.
      if (STATUS_LIBERA.includes(status) && campana.cotizacion_id) {
        const cotizacionData = await prisma.cotizacion.findUnique({
          where: { id: campana.cotizacion_id },
          select: { id_propuesta: true },
        });
        if (cotizacionData?.id_propuesta) {
          const caras = await prisma.solicitudCaras.findMany({
            where: { idquote: String(cotizacionData.id_propuesta) },
          });
          if (caras.length > 0) {
            const carasIds = caras.map(c => c.id);
            const liberadas = await prisma.reservas.updateMany({
              where: { solicitudCaras_id: { in: carasIds }, deleted_at: null },
              data: { deleted_at: new Date() },
            });
            console.log(`[Campaña #${campanaId} → ${status}] ${liberadas.count} reservas liberadas (soft-delete)`);

            await prisma.historial.create({
              data: {
                tipo: 'Campaña',
                ref_id: cotizacionData.id_propuesta,
                accion: 'Liberación de reservas',
                fecha_hora: new Date(),
                detalles: JSON.stringify({
                  usuario: req.user?.nombre || 'Usuario',
                  origen: 'campaña',
                  motivo: `${status} de campaña`,
                  reservas_liberadas: liberadas.count,
                  circuitos_afectados: caras.length,
                }),
              },
            });
          }

          // Solo regresar la propuesta a 'Abierto' cuando se rechaza (la
          // intención es revertir a estado pre-aprobación). En 'Cancelada' la
          // propuesta puede haberse cumplido y luego anulado — dejamos status.
          if (status === 'Rechazada') {
            await prisma.propuesta.update({
              where: { id: cotizacionData.id_propuesta },
              data: { status: 'Abierto' },
            });
            console.log(`[Rechazada] Campaña #${campanaId}: propuesta #${cotizacionData.id_propuesta} regresada a Abierto`);
          }
        }
      }

      // Si se rechaza o cancela, finalizar tareas de autorización pendientes
      if (STATUS_LIBERA.includes(status)) {
        const tareasAuth = await prisma.tareas.updateMany({
          where: {
            campania_id: campanaId,
            tipo: { contains: 'Autorización' },
            estatus: { notIn: ['Atendido', 'Cancelado', 'Rechazado'] },
          },
          data: { estatus: 'Atendido' },
        });
        if (tareasAuth.count > 0) {
          console.log(`[${status}] Campaña #${campanaId}: ${tareasAuth.count} tareas de autorización finalizadas`);
        }
      }

      // Invalidar caché de listados de campañas al cambiar status
      cache.deletePattern('campanas:list:');

      // Obtener datos relacionados
      const cotizacion = campana.cotizacion_id
        ? await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } })
        : null;
      const propuesta = cotizacion?.id_propuesta
        ? await prisma.propuesta.findUnique({ where: { id: cotizacion.id_propuesta } })
        : null;
      const solicitud = propuesta?.solicitud_id
        ? await prisma.solicitud.findUnique({ where: { id: propuesta.solicitud_id } })
        : null;

      // Crear notificaciones para los involucrados
      const nombreCampana = campana.nombre || `Campaña #${campanaId}`;
      const tituloNotificacion = `Cambio de estado en campaña: ${nombreCampana}`;
      const descripcionNotificacion = `${userName} cambió el estado de "${statusAnterior}" a "${status}"`;

      // Recopilar involucrados (sin duplicados, excluyendo al autor)
      const involucrados = new Set<number>();

      // Agregar usuarios asignados de la propuesta
      if (propuesta?.id_asignado) {
        propuesta.id_asignado.split(',').forEach(id => {
          const parsed = parseInt(id.trim());
          if (!isNaN(parsed) && parsed !== userId) {
            involucrados.add(parsed);
          }
        });
      }

      // Agregar creador de la solicitud
      if (solicitud?.usuario_id && solicitud.usuario_id !== userId) {
        involucrados.add(solicitud.usuario_id);
      }

      // Crear notificación para cada involucrado
      const now = new Date();
      const fechaFin = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      for (const responsableId of involucrados) {
        await prisma.tareas.create({
          data: {
            titulo: tituloNotificacion,
            descripcion: descripcionNotificacion,
            tipo: 'Notificación',
            categoria: 'cambio_estatus',
            estatus: 'Pendiente',
            id_responsable: responsableId,
            responsable: '',
            id_solicitud: solicitud?.id?.toString() || '',
            id_propuesta: propuesta?.id?.toString() || '',
            campania_id: campanaId,
            fecha_inicio: now,
            fecha_fin: fechaFin,
            asignado: userName,
            id_asignado: userId.toString(),
          },
        });
      }

      // Registrar en historial
      await prisma.historial.create({
        data: {
          tipo: 'Campaña',
          ref_id: propuesta?.id || campanaId,
          accion: 'Cambio de estado',
          fecha_hora: now,
          detalles: JSON.stringify({ usuario: userName, cambios: [{ campo: 'Estado', label: 'Estado', antes: statusAnterior, despues: status }] }),
        },
      });

      // --- Estatus manuales de bitácora ---
      const nombreCampanaStatus = campana.nombre || `Campaña #${campanaId}`;

      if (status === 'Ajuste CTO Cliente') {
        const idsAsignados = propuesta?.id_asignado
          ? propuesta.id_asignado.split(',').map(i => parseInt(i.trim())).filter(i => !isNaN(i) && i !== userId)
          : [];

        const usuariosAsignados = idsAsignados.length > 0
          ? await prisma.usuario.findMany({
              where: { id: { in: idsAsignados }, deleted_at: null },
              select: { id: true, nombre: true, correo_electronico: true },
            })
          : [];

        for (const u of usuariosAsignados) {
          await prisma.tareas.create({
            data: {
              titulo: 'Ajuste de campaña',
              descripcion: `Ajuste CTO Cliente - ${nombreCampanaStatus}`,
              tipo: 'Ajuste Cto Cliente',
              estatus: 'Pendiente',
              fecha_inicio: now,
              fecha_fin: fechaFin,
              id_responsable: u.id,
              responsable: u.nombre,
              asignado: u.nombre,
              id_asignado: u.id.toString(),
              id_solicitud: solicitud?.id?.toString() || '',
              id_propuesta: propuesta?.id?.toString() || '',
              campania_id: campanaId,
            },
          });
        }

        // Tarea de seguimiento para Analista (asignados de la propuesta)
        if (propuesta?.id_asignado) {
          for (const idStr of propuesta.id_asignado.split(',')) {
            const analistaId = parseInt(idStr.trim());
            if (isNaN(analistaId)) continue;
            const analista = await prisma.usuario.findUnique({ where: { id: analistaId }, select: { nombre: true } });
            await prisma.tareas.create({
              data: {
                titulo: 'Seguimiento ajuste de campaña',
                descripcion: `Seguimiento Ajuste CTO Cliente - ${nombreCampanaStatus}`,
                tipo: 'Seguimiento',
                estatus: 'Pendiente',
                fecha_inicio: now,
                fecha_fin: fechaFin,
                id_responsable: analistaId,
                responsable: analista?.nombre || '',
                asignado: analista?.nombre || '',
                id_asignado: analistaId.toString(),
                id_solicitud: solicitud?.id?.toString() || '',
                id_propuesta: propuesta?.id?.toString() || '',
                campania_id: campanaId,
              },
            });
          }
        }
      }

      if (status === 'Ajuste Comercial') {
        // Tarea de ajuste para el asesor (creador de la solicitud)
        if (solicitud?.usuario_id) {
          const asesor = await prisma.usuario.findUnique({ where: { id: solicitud.usuario_id }, select: { nombre: true } });
          await prisma.tareas.create({
            data: {
              titulo: 'Ajuste de campaña',
              descripcion: `Ajuste Comercial - ${nombreCampanaStatus}`,
              tipo: 'Ajuste Comercial',
              estatus: 'Pendiente',
              fecha_inicio: now,
              fecha_fin: fechaFin,
              id_responsable: solicitud.usuario_id,
              responsable: asesor?.nombre || '',
              asignado: asesor?.nombre || '',
              id_asignado: solicitud.usuario_id.toString(),
              id_solicitud: solicitud.id.toString(),
              id_propuesta: propuesta?.id?.toString() || '',
              campania_id: campanaId,
            },
          });
        }

        // Tarea de seguimiento para Analista
        if (propuesta?.id_asignado) {
          for (const idStr of propuesta.id_asignado.split(',')) {
            const analistaId = parseInt(idStr.trim());
            if (isNaN(analistaId)) continue;
            const analista = await prisma.usuario.findUnique({ where: { id: analistaId }, select: { nombre: true } });
            await prisma.tareas.create({
              data: {
                titulo: 'Seguimiento ajuste de campaña',
                descripcion: `Seguimiento Ajuste Comercial - ${nombreCampanaStatus}`,
                tipo: 'Seguimiento',
                estatus: 'Pendiente',
                fecha_inicio: now,
                fecha_fin: fechaFin,
                id_responsable: analistaId,
                responsable: analista?.nombre || '',
                asignado: analista?.nombre || '',
                id_asignado: analistaId.toString(),
                id_solicitud: solicitud?.id?.toString() || '',
                id_propuesta: propuesta?.id?.toString() || '',
                campania_id: campanaId,
              },
            });
          }
        }
      }

      if (status === 'Atendido') {
        // Notificación al Analista asignado
        if (propuesta?.id_asignado) {
          for (const idStr of propuesta.id_asignado.split(',')) {
            const analistaId = parseInt(idStr.trim());
            if (isNaN(analistaId)) continue;
            await prisma.tareas.create({
              data: {
                titulo: `Campaña atendida: ${nombreCampanaStatus}`,
                descripcion: `${userName} marcó la campaña como Atendido`,
                tipo: 'Notificación',
                categoria: 'cambio_estatus',
                estatus: 'Pendiente',
                fecha_inicio: now,
                fecha_fin: fechaFin,
                id_responsable: analistaId,
                responsable: '',
                id_solicitud: solicitud?.id?.toString() || '',
                id_propuesta: propuesta?.id?.toString() || '',
                campania_id: campanaId,
                asignado: userName,
                id_asignado: userId.toString(),
              },
            });
          }
        }

      }

      res.json({
        success: true,
        data: campana,
      });

      // Emitir eventos WebSocket
      emitToCampana(campanaId, SOCKET_EVENTS.CAMPANA_STATUS_CHANGED, {
        campanaId,
        statusAnterior,
        statusNuevo: status,
        usuario: userName,
      });
      emitToCampanas(SOCKET_EVENTS.CAMPANA_STATUS_CHANGED, {
        campanaId,
        statusAnterior,
        statusNuevo: status,
        usuario: userName,
      });
      emitToDashboard(SOCKET_EVENTS.DASHBOARD_UPDATED, { tipo: 'campana', accion: 'status_changed' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al actualizar status';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async update(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const {
        nombre,
        status,
        descripcion,
        notas,
        catorcenaInicioNum,
        catorcenaInicioAnio,
        catorcenaFinNum,
        catorcenaFinAnio,
        asignados,
        id_asignado,
        IMU,
        cliente_id,
        cuic,
        razon_social,
        marca_nombre,
        asesor,
        sap_database,
        // Campos derivados del cliente que el front puede mandar (opcionales).
        // Si no vienen, se rellenan desde la tabla `cliente` con el cliente_id resuelto.
        card_code,
        salesperson_code,
        unidad_negocio,
        marca_id,
        producto_id,
        producto_nombre,
        agencia,
        categoria_id,
        categoria_nombre,
      } = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';

      const campanaId = parseInt(id);

      // Contadores del candado anti-ocupación al recorrer (paso 4c más abajo).
      let reservasSoltadasPorChoque = 0;
      let codigosSoltadosPorChoque: string[] = [];

      // Obtener la campaña actual para conseguir cotizacion_id
      const campanaActual = await prisma.campania.findUnique({
        where: { id: campanaId },
        select: CAMPANIA_SAFE_SELECT,
      });

      if (!campanaActual) {
        res.status(404).json({ success: false, error: 'Campaña no encontrada' });
        return;
      }

      // Resolver cliente_id y derivar card_code/salesperson_code/sap_database desde la
      // tabla `cliente` cuando viene un cliente_id (caso: usuario cambia CUIC en la
      // campaña). Sin esto, solicitud.card_code se quedaba con el card_code del
      // cliente anterior — y el post a SAP terminaba mandando el cardcode mal.
      // Mismo patrón que propuestas.controller (línea ~3725).
      let cliente_id_final: number | null = cliente_id !== undefined ? Number(cliente_id) : null;
      let card_code_final: string | null = card_code ?? null;
      let salesperson_code_final: number | null = salesperson_code != null ? Number(salesperson_code) : null;
      let sap_database_final: string | null = sap_database ?? null;
      let clienteRow: { id: number; card_code: string | null; salesperson_code: number | null; sap_database: string | null } | null = null;
      if (cliente_id !== undefined) {
        clienteRow = await prisma.cliente.findFirst({
          where: { id: Number(cliente_id) },
          select: { id: true, card_code: true, salesperson_code: true, sap_database: true },
        });
        // No fallback por CUIC (puede duplicarse). El front resuelve antes.
        if (clienteRow) {
          cliente_id_final = clienteRow.id;
          card_code_final = card_code_final ?? clienteRow.card_code ?? null;
          salesperson_code_final = salesperson_code_final ?? clienteRow.salesperson_code ?? null;
          sap_database_final = sap_database_final ?? clienteRow.sap_database ?? null;
        } else {
          res.status(400).json({
            success: false,
            error: `cliente_id inválido (${cliente_id}). Debe ser un cliente.id existente.`,
          });
          return;
        }
      }

      // Obtener fechas según tipo_periodo de la cotización (catorcena vs mensual)
      let fechaInicio: Date | null = null;
      let fechaFin: Date | null = null;

      // Detectar tipo_periodo de la cotización asociada a la campaña
      const cotizacionId = campanaActual.cotizacion_id;
      let tipoPeriodo: string = 'catorcena';
      if (cotizacionId) {
        const cot = await prisma.cotizacion.findUnique({
          where: { id: cotizacionId },
          select: { tipo_periodo: true },
        });
        tipoPeriodo = cot?.tipo_periodo || 'catorcena';
      }

      if (tipoPeriodo === 'mensual') {
        // En mensual, los "Num" son mes 1-12. Construir primer/último día del mes.
        if (catorcenaInicioNum && catorcenaInicioAnio) {
          fechaInicio = new Date(Date.UTC(catorcenaInicioAnio, catorcenaInicioNum - 1, 1));
        }
        if (catorcenaFinNum && catorcenaFinAnio) {
          // Último día del mes: día 0 del mes siguiente
          fechaFin = new Date(Date.UTC(catorcenaFinAnio, catorcenaFinNum, 0));
        }
      } else {
        if (catorcenaInicioNum && catorcenaInicioAnio) {
          const catIni = await prisma.catorcenas.findFirst({
            where: { numero_catorcena: catorcenaInicioNum, a_o: catorcenaInicioAnio },
          });
          if (catIni) fechaInicio = catIni.fecha_inicio;
        }
        if (catorcenaFinNum && catorcenaFinAnio) {
          const catFin = await prisma.catorcenas.findFirst({
            where: { numero_catorcena: catorcenaFinNum, a_o: catorcenaFinAnio },
          });
          if (catFin) fechaFin = catFin.fecha_fin;
        }
      }

      if (cotizacionId) {
        // Obtener propuesta y solicitud relacionadas
        const cotizacion = await prisma.cotizacion.findUnique({
          where: { id: cotizacionId },
        });

        if (cotizacion?.id_propuesta) {
          const propuesta = await prisma.propuesta.findUnique({
            where: { id: cotizacion.id_propuesta },
          });

          // 1. Actualizar solicitud — incluye TODOS los campos derivados del cliente
          // cuando cambia el cliente_id. Antes solo se escribían cuic/razon_social/marca/
          // asesor/sap_database y card_code/salesperson_code quedaban con valores
          // del cliente anterior → cardcodes mal en SAP.
          if (propuesta?.solicitud_id) {
            await prisma.solicitud.update({
              where: { id: propuesta.solicitud_id },
              data: {
                ...(descripcion !== undefined && { descripcion }),
                ...(notas !== undefined && { notas }),
                ...(IMU !== undefined && { IMU: IMU ? 1 : 0 }),
                ...(cuic !== undefined && { cuic: String(cuic) }),
                ...(razon_social !== undefined && { razon_social }),
                ...(marca_nombre !== undefined && { marca_nombre }),
                ...(asesor !== undefined && { asesor }),
                ...(sap_database_final !== null && { sap_database: sap_database_final }),
                ...(cliente_id_final !== null && { cliente_id: cliente_id_final }),
                ...(card_code_final !== null && { card_code: card_code_final }),
                ...(salesperson_code_final !== null && { salesperson_code: salesperson_code_final }),
                ...(unidad_negocio !== undefined && { unidad_negocio }),
                ...(marca_id !== undefined && { marca_id }),
                ...(producto_id !== undefined && { producto_id }),
                ...(producto_nombre !== undefined && { producto_nombre }),
                ...(agencia !== undefined && { agencia }),
                ...(categoria_id !== undefined && { categoria_id }),
                ...(categoria_nombre !== undefined && { categoria_nombre }),
              },
            });
          }

          // 2. Actualizar propuesta
          await prisma.propuesta.update({
            where: { id: cotizacion.id_propuesta },
            data: {
              ...(descripcion !== undefined && { descripcion }),
              ...(notas !== undefined && { notas }),
              ...(asignados !== undefined && { asignado: asignados }),
              ...(id_asignado !== undefined && { id_asignado }),
              ...(cliente_id_final !== null && { cliente_id: cliente_id_final }),
            },
          });
        }

        // 3. Actualizar cotizacion — incluye clientes_id cuando cambia el cliente,
        // para que el cliente_id del cliente nuevo se refleje en TODA la cadena.
        await prisma.cotizacion.update({
          where: { id: cotizacionId },
          data: {
            ...(fechaInicio && { fecha_inicio: fechaInicio }),
            ...(fechaFin && { fecha_fin: fechaFin }),
            // Espejar nombre en cotizacion.nombre_campania para que el modal de
            // propuestas (que lee de cotizacion) no muestre el valor viejo.
            ...(nombre !== undefined && { nombre_campania: nombre }),
            ...(cliente_id_final !== null && { clientes_id: cliente_id_final }),
          },
        });

        // 4. Actualizar solicitudCaras y calendario si cambian las fechas.
        // OJO: si el rango original del SC no se solapa con el nuevo rango de la
        // campania, GREATEST/LEAST mueve las fechas a extremos opuestos y termina
        // invirtiéndolas (fin < inicio). Antes de hoy esto generaba SCs con fechas
        // invertidas (caso BIG MIX cam 80060: SC quedó con ini=2026-09-01,
        // fin=2026-05-11). Ahora si no hay overlap, REEMPLAZAMOS completo con el
        // nuevo rango.
        //
        // Calendarios COMPARTIDOS: desde sep-2026 resolverCalendarioReserva reusa UNA fila
        // de `calendario` por catorcena para TODAS las propuestas. Editar esa fila al recorrer
        // una campaña movía las reservas de todas las demás: el buscador (lee el calendario)
        // las veía libres y el candado (lee el sc) ocupadas — cal 1150/1151/1171, ~13.5K
        // reservas fantasma (campaña 81908, 20-oct-2026). Por eso solo se ajusta un calendario
        // PRIVADO de esta propuesta (legacy); las reservas en calendarios compartidos que
        // quedan fuera del nuevo periodo las libera el candado anti-desfase de abajo.
        if (fechaInicio && fechaFin && cotizacion?.id_propuesta) {
          // Las caras se filtran por slc.idquote = '<id_propuesta>' (texto, igual que la
          // columna) para que use solicitudCaras_idquote_idx. Antes el join
          // pr.id = slc.idquote comparaba INT con VARCHAR: MySQL no usaba el índice y
          // recorría solicitudCaras/reservas completas → 504 en campañas grandes
          // (81569 PROFUTURO, 80617 TELCEL 4,973 reservas, oct-2026).
          const idquoteRecorrer = String(cotizacion.id_propuesta);
          const calsCompartidos = await prisma.$queryRaw<{ id: number }[]>`
            SELECT DISTINCT rs.calendario_id AS id
            FROM reservas rs
            INNER JOIN solicitudCaras slc ON slc.id = rs.solicitudCaras_id
            WHERE slc.idquote = ${idquoteRecorrer}
              AND rs.calendario_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM reservas ro
                INNER JOIN solicitudCaras sco ON sco.id = ro.solicitudCaras_id
                WHERE ro.calendario_id = rs.calendario_id
                  AND sco.idquote <> slc.idquote
              )
          `;
          const idsCompartidos = calsCompartidos.map((c) => Number(c.id));

          // 4a. Calendarios PRIVADOS de esta campaña. Va antes que 4b porque el WHERE
          // lee el periodo del sc ANTES de moverlo.
          await prisma.$executeRaw`
            UPDATE calendario cl
            INNER JOIN reservas rs ON rs.calendario_id = cl.id
            INNER JOIN solicitudCaras slc ON slc.id = rs.solicitudCaras_id
            SET
              cl.fecha_inicio = CASE
                WHEN cl.fecha_fin < ${fechaInicio} OR cl.fecha_inicio > ${fechaFin}
                  THEN ${fechaInicio}
                ELSE GREATEST(cl.fecha_inicio, ${fechaInicio})
              END,
              cl.fecha_fin = CASE
                WHEN cl.fecha_fin < ${fechaInicio} OR cl.fecha_inicio > ${fechaFin}
                  THEN ${fechaFin}
                ELSE LEAST(cl.fecha_fin, ${fechaFin})
              END
            WHERE slc.idquote = ${idquoteRecorrer}
              AND (slc.inicio_periodo < ${fechaInicio} OR slc.fin_periodo > ${fechaFin})
              ${idsCompartidos.length > 0 ? Prisma.sql`AND cl.id NOT IN (${Prisma.join(idsCompartidos)})` : Prisma.empty}
          `;

          // 4b. Periodo de los circuitos.
          await prisma.$executeRaw`
            UPDATE solicitudCaras slc
            INNER JOIN reservas rs ON rs.solicitudCaras_id = slc.id
            INNER JOIN calendario cl ON cl.id = rs.calendario_id
            SET
              slc.inicio_periodo = CASE
                WHEN slc.fin_periodo < ${fechaInicio} OR slc.inicio_periodo > ${fechaFin}
                  THEN ${fechaInicio}
                ELSE GREATEST(slc.inicio_periodo, ${fechaInicio})
              END,
              slc.fin_periodo = CASE
                WHEN slc.fin_periodo < ${fechaInicio} OR slc.inicio_periodo > ${fechaFin}
                  THEN ${fechaFin}
                ELSE LEAST(slc.fin_periodo, ${fechaFin})
              END
            WHERE slc.idquote = ${idquoteRecorrer}
              AND (slc.inicio_periodo < ${fechaInicio} OR slc.fin_periodo > ${fechaFin})
          `;

          // CANDADO anti-desfase: tras mover el periodo, liberar (soft-delete)
          // las reservas cuyo calendario quedó FUERA de su propio periodo (sc).
          // Antes se quedaban "tatuadas" en la catorcena vieja (bug
          // periodo↔calendario, caso BAIT jul-2026): este flujo de campaña movía
          // el periodo pero NO tocaba las reservas, y quedaban invisibles en su
          // catorcena real → la cara salía "libre" y se generaba el duplicado.
          // Solo toca las genuinamente desfasadas (misma condición que el
          // detector de auditoria); una reserva dentro de su periodo NO se toca.
          await prisma.$executeRaw`
            UPDATE reservas rs
            INNER JOIN solicitudCaras slc ON slc.id = rs.solicitudCaras_id
            INNER JOIN calendario cl ON cl.id = rs.calendario_id
            SET rs.deleted_at = NOW()
            WHERE slc.idquote = ${idquoteRecorrer}
              AND rs.deleted_at IS NULL
              AND (cl.fecha_inicio < slc.inicio_periodo OR cl.fecha_inicio > slc.fin_periodo)
          `;

          // 4c. CANDADO anti-ocupación al recorrer (fix duplicados AEROPOSTALE/Monster Jam).
          // Recorrer una campaña a otra catorcena MUEVE sus reservas en su lugar (4a/4b)
          // sin revisar ocupación → caían sobre caras ya vendidas por OTRA campaña en la
          // catorcena nueva y generaban duplicados invisibles (el candado normal solo corre
          // AL RESERVAR, no al recorrer). Aquí, tras mover, soltamos (soft-delete) SOLO las
          // reservas de ESTA campaña que quedaron encima de una cara ya ocupada por otra
          // campaña en el periodo solapado (Tradicional; los Digitales comparten pantalla y
          // no cuentan). Las que cayeron en cara libre se conservan; el asesor re-reserva las
          // soltadas por el buscador (que sí corre el candado). El mueble físico se resuelve
          // por COALESCE(espacio_inventario, reserva) para cubrir el inventario_id polimórfico.
          const colisionesRecorrer = await prisma.$queryRaw<{ id: number; codigo: string | null }[]>`
            SELECT rs.id AS id, i.codigo_unico AS codigo
            FROM reservas rs
            INNER JOIN solicitudCaras slc ON slc.id = rs.solicitudCaras_id
            LEFT JOIN espacio_inventario ei ON ei.id = rs.inventario_id
            INNER JOIN inventarios i ON i.id = COALESCE(ei.inventario_id, rs.inventario_id)
            WHERE slc.idquote = ${idquoteRecorrer}
              AND rs.deleted_at IS NULL
              AND rs.estatus IN ('Reservado','Bonificado','Vendido','Vendido bonificado','Con Arte','Sin Arte')
              AND (i.tradicional_digital IS NULL OR i.tradicional_digital <> 'Digital')
              -- Mismo match que COALESCE(eio.inventario_id, ro.inventario_id) = i.id, partido
              -- en dos ramas para que usen idx_rsv_conflict / espacio_inventario.idx_inventario_id
              -- (con el COALESCE MySQL recorría solicitudCaras por cada reserva).
              AND (
                EXISTS (
                  SELECT 1 FROM reservas ro
                  INNER JOIN solicitudCaras sco ON sco.id = ro.solicitudCaras_id
                  WHERE ro.inventario_id = i.id
                    AND NOT EXISTS (SELECT 1 FROM espacio_inventario e2 WHERE e2.id = ro.inventario_id AND e2.inventario_id IS NOT NULL)
                    AND ro.deleted_at IS NULL
                    AND ro.id <> rs.id
                    AND sco.idquote <> slc.idquote
                    AND ro.estatus IN ('Reservado','Bonificado','Vendido','Vendido bonificado','Con Arte','Sin Arte')
                    AND sco.inicio_periodo <= slc.fin_periodo
                    AND sco.fin_periodo >= slc.inicio_periodo
                )
                OR EXISTS (
                  SELECT 1 FROM espacio_inventario eio
                  INNER JOIN reservas ro ON ro.inventario_id = eio.id
                  INNER JOIN solicitudCaras sco ON sco.id = ro.solicitudCaras_id
                  WHERE eio.inventario_id = i.id
                    AND ro.deleted_at IS NULL
                    AND ro.id <> rs.id
                    AND sco.idquote <> slc.idquote
                    AND ro.estatus IN ('Reservado','Bonificado','Vendido','Vendido bonificado','Con Arte','Sin Arte')
                    AND sco.inicio_periodo <= slc.fin_periodo
                    AND sco.fin_periodo >= slc.inicio_periodo
                )
              )
          `;
          if (colisionesRecorrer.length > 0) {
            const idsSoltar = colisionesRecorrer.map(r => Number(r.id));
            await prisma.$executeRawUnsafe(
              `UPDATE reservas SET deleted_at = NOW() WHERE id IN (${idsSoltar.join(',')}) AND deleted_at IS NULL`
            );
            reservasSoltadasPorChoque = idsSoltar.length;
            codigosSoltadosPorChoque = colisionesRecorrer.map(r => r.codigo || '').filter(Boolean);
            await prisma.historial.create({
              data: {
                tipo: 'Campaña',
                ref_id: campanaId,
                accion: 'Reservas liberadas por choque al recorrer',
                fecha_hora: new Date(),
                detalles: JSON.stringify({
                  usuario: userName,
                  origen: 'campaña',
                  reservas_liberadas: reservasSoltadasPorChoque,
                  codigos: codigosSoltadosPorChoque.slice(0, 50),
                }),
              },
            });
          }
        }
      }

      // 5. Actualizar campania
      const campana = await prisma.campania.update({
        where: { id: campanaId },
        data: {
          ...(nombre !== undefined && { nombre }),
          ...(status !== undefined && { status }),
          ...(fechaInicio && { fecha_inicio: fechaInicio }),
          ...(fechaFin && { fecha_fin: fechaFin }),
          ...(cliente_id_final !== null && { cliente_id: cliente_id_final }),
        },
      });

      // Crear notificaciones para usuarios involucrados
      if (cotizacionId) {
        const cotizacion = await prisma.cotizacion.findUnique({
          where: { id: cotizacionId },
        });

        if (cotizacion?.id_propuesta) {
          const propuesta = await prisma.propuesta.findUnique({
            where: { id: cotizacion.id_propuesta },
          });

          if (propuesta?.id_asignado) {
            const involucrados = new Set<number>();
            propuesta.id_asignado.split(',').forEach(idStr => {
              const parsed = parseInt(idStr.trim());
              if (!isNaN(parsed) && parsed !== userId) {
                involucrados.add(parsed);
              }
            });

            const now = new Date();
            for (const responsableId of involucrados) {
              await prisma.tareas.create({
                data: {
                  titulo: 'Campaña actualizada',
                  descripcion: `${userName} ha actualizado la campaña "${campana.nombre || campanaId}"`,
                  tipo: 'Notificación',
                  estatus: 'Pendiente',
                  id_responsable: responsableId,
                  asignado: userName,
                  id_asignado: userId?.toString() || '',
                  id_solicitud: propuesta.solicitud_id?.toString() || '',
                  id_propuesta: propuesta.id.toString(),
                  campania_id: campanaId,
                  fecha_inicio: now,
                  fecha_fin: now,
                },
              });
            }

            // Registrar en historial con detalle de qué cambió
            const cambiosDetalle: { campo: string; label: string; antes: string; despues: string }[] = [];
            const addC = (label: string, antes: unknown, despues: unknown) => {
              cambiosDetalle.push({ campo: label, label, antes: antes != null ? String(antes) : '', despues: despues != null ? String(despues) : '' });
            };
            if (nombre !== undefined && nombre !== campanaActual.nombre) addC('Nombre', campanaActual.nombre, nombre);
            if (notas !== undefined) addC('Notas', '', notas || '');
            if (descripcion !== undefined) addC('Descripción', '', descripcion || '');
            if (catorcenaInicioNum !== undefined || catorcenaFinNum !== undefined) {
              // Historial: periodo ANTES→DESPUÉS para que el BI muestre el traslado.
              // ANTES = fechas viejas de la campaña (campanaActual, aún en memoria);
              // DESPUÉS = fechas nuevas calculadas (o la vieja si ese extremo no cambió).
              const fmtP = (d?: Date | null): string => d ? `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}` : '';
              const oldIni = (campanaActual as { fecha_inicio?: Date | null }).fecha_inicio ?? null;
              const oldFin = (campanaActual as { fecha_fin?: Date | null }).fecha_fin ?? null;
              const newIni = fechaInicio ?? oldIni;
              const newFin = fechaFin ?? oldFin;
              // Mostrar CATORCENA (no solo fechas, que confundían — feedback Jos):
              // "Cat N/AAAA – Cat M/AAAA (fecha – fecha)".
              const [cAI, cAF, cDI, cDF] = await Promise.all([
                catorcenaLabel(oldIni), catorcenaLabel(oldFin),
                catorcenaLabel(newIni), catorcenaLabel(newFin),
              ]);
              const rangoLabel = (ci: string, cf: string, di?: Date | null, df?: Date | null): string => {
                const cats = ci && cf ? (ci === cf ? ci : `${ci} – ${cf}`) : '';
                const fechas = `${fmtP(di)} – ${fmtP(df)}`;
                return cats ? `${cats} (${fechas})` : fechas;
              };
              const periodoAntes = rangoLabel(cAI, cAF, oldIni, oldFin);
              const periodoDespues = rangoLabel(cDI, cDF, newIni, newFin);
              addC('Período', periodoAntes, periodoDespues || 'modificado');
            }
            if (reservasSoltadasPorChoque > 0) addC('Reservas liberadas por choque', '', String(reservasSoltadasPorChoque));
            if (asignados !== undefined && asignados !== propuesta?.asignado) addC('Asignados', propuesta?.asignado, asignados);
            if (IMU !== undefined) addC('Impresión incluida', '', IMU ? 'Sí' : 'No');
            if (cuic !== undefined) addC('ID Cliente', '', String(cuic));
            if (marca_nombre !== undefined) addC('Marca', '', marca_nombre);

            await prisma.historial.create({
              data: {
                tipo: 'Campaña',
                ref_id: campanaId,
                accion: 'Actualización',
                fecha_hora: now,
                detalles: JSON.stringify({ usuario: userName, cambios: cambiosDetalle }),
              },
            });
          }
        }
      }

      cache.deletePattern('propuestas:list:');
      cache.deletePattern('campanas:list:');

      res.json({
        success: true,
        data: campana,
        ...(reservasSoltadasPorChoque > 0
          ? {
              reservasLiberadas: reservasSoltadasPorChoque,
              message: `Campaña recorrida. ${reservasSoltadasPorChoque} cara(s) ya estaban ocupadas en el periodo nuevo y se liberaron — vuelve a reservarlas por el buscador.`,
            }
          : {}),
      });

      // Emitir eventos WebSocket
      emitToCampana(campanaId, SOCKET_EVENTS.CAMPANA_ACTUALIZADA, {
        campanaId,
        usuario: userName,
      });
      emitToCampanas(SOCKET_EVENTS.CAMPANA_ACTUALIZADA, {
        campanaId,
        usuario: userName,
      });
      emitToDashboard(SOCKET_EVENTS.DASHBOARD_UPDATED, { tipo: 'campana', accion: 'actualizada' });
    } catch (error) {
      console.error('Error updating campana:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar campaña';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getStats(req: AuthRequest, res: Response): Promise<void> {
    try {
      const status = req.query.status as string;
      const search = req.query.search as string;
      // Periodo por fechas (meses o días); tiene prioridad sobre año/catorcena.
      const rangoPeriodo = parseRangoPeriodo(req.query.fechaInicio, req.query.fechaFin);
      const yearInicio = req.query.yearInicio ? parseInt(req.query.yearInicio as string) : undefined;
      const yearFin = req.query.yearFin ? parseInt(req.query.yearFin as string) : undefined;
      const catorcenaInicio = req.query.catorcenaInicio ? parseInt(req.query.catorcenaInicio as string) : undefined;
      const catorcenaFin = req.query.catorcenaFin ? parseInt(req.query.catorcenaFin as string) : undefined;
      const tipoPeriodo = req.query.tipoPeriodo as string;
      // Filtros por historial — mismo contrato que getAll (modo + fecha + estatusValor).
      const modoHistorial = req.query.modo as string;
      const fechaDesde = req.query.fechaDesde as string;
      const fechaHasta = req.query.fechaHasta as string;
      const estatusValor = req.query.estatusValor as string;
      const cambioEstatusDesde = (modoHistorial === 'cambio_estatus' ? fechaDesde : '') || (req.query.cambioEstatusDesde as string);
      const cambioEstatusHasta = (modoHistorial === 'cambio_estatus' ? fechaHasta : '') || (req.query.cambioEstatusHasta as string);
      const creacionDesde = (modoHistorial === 'creacion' ? fechaDesde : '') || (req.query.creacionDesde as string);
      const creacionHasta = (modoHistorial === 'creacion' ? fechaHasta : '') || (req.query.creacionHasta as string);
      const excludeRechazadas = req.query.excludeRechazadas === 'true';
      // Universo explícito de campañas (ids). Lo manda el front cuando aplica
      // filtros en cliente (avanzados, catorcena de inicio, incompletas) para
      // que inversión y posteo cuadren con lo que lista. Llega por body (POST)
      // para no reventar el límite de URL con cientos de ids, o por query CSV.
      const idsRaw = (req.body && Array.isArray(req.body.ids)) ? req.body.ids : (req.query.ids as string | undefined);
      const ids: number[] | null = idsRaw === undefined || idsRaw === null
        ? null
        : (Array.isArray(idsRaw) ? idsRaw : String(idsRaw).split(','))
            .map((v: unknown) => parseInt(String(v), 10))
            .filter((n: number) => Number.isInteger(n) && n > 0);

      const userId = req.user?.userId;
      const userRol = req.user?.rol || '';
      // Filtro por autorización de circuitos — mismo contrato que getAll.
      const autorizacionKeys = parseAutorizacionFiltro(req.query.autorizacion);
      const estatusValorLista = parseEstatusValorLista(estatusValor);

      const cacheKey = CACHE_KEYS.CAMPANAS_STATS(JSON.stringify({
        u: userId, status, search, yearInicio, yearFin, catorcenaInicio, catorcenaFin, tipoPeriodo, rangoPeriodo,
        cambioEstatusDesde, cambioEstatusHasta, creacionDesde, creacionHasta, estatusValor, excludeRechazadas,
        ids: ids ? [...ids].sort((a, b) => a - b) : undefined,
        autorizacion: autorizacionKeys,
      }));
      const cached = cache.get<any>(cacheKey);
      if (cached) {
        res.json(cached);
        return;
      }

      // Rango de fechas del filtro de catorcena — para prorratear la inversión
      // y el posteo por días de solape, EXACTAMENTE como getAll (`inversion_filtrada`).
      let filterFechaInicio: Date | null = null;
      let filterFechaFin: Date | null = null;
      if (yearInicio && yearFin && catorcenaInicio && catorcenaFin) {
        const [catIniData, catFinData] = await Promise.all([
          prisma.catorcenas.findFirst({ where: { a_o: Number(yearInicio), numero_catorcena: Number(catorcenaInicio) } }),
          prisma.catorcenas.findFirst({ where: { a_o: Number(yearFin), numero_catorcena: Number(catorcenaFin) } }),
        ]);
        if (catIniData && catFinData) {
          filterFechaInicio = catIniData.fecha_inicio;
          filterFechaFin = catFinData.fecha_fin;
        }
      }
      const emptyStats = {
        total: 0, activas: 0, inactivas: 0, byStatus: {}, conAps: 0, sinAps: 0,
        montoTotal: 0,
        posteo: { pendientes: { count: 0, monto: 0 }, posteadas: { count: 0, monto: 0 }, total: { count: 0, monto: 0 } },
      };
      if (ids && ids.length === 0) {
        res.json({ success: true, data: emptyStats });
        return;
      }

      const conditions: string[] = ['cm.id IS NOT NULL'];
      const params: (string | number)[] = [];

      // Multiselect (CSV); con `autorizacion` el IN va en OR más abajo (igual que getAll).
      const statusLista = parseStatusLista(status)
        .filter(s => !excludeRechazadas || (s !== 'Rechazada' && s !== 'Cancelada'));
      const statusEnOr = autorizacionKeys.length > 0;
      if (statusLista.length > 0 && !statusEnOr) {
        conditions.push(`cm.status IN (${statusLista.map(() => '?').join(',')})`);
        params.push(...statusLista);
      } else if (!statusLista.includes('inactiva')) {
        conditions.push("cm.status != 'inactiva'");
      }
      if (excludeRechazadas) {
        conditions.push("cm.status NOT IN ('Rechazada', 'Cancelada')");
      }

      if (tipoPeriodo && tipoPeriodo !== 'todas') {
        conditions.push("COALESCE(ct.tipo_periodo, 'catorcena') = ?");
        params.push(tipoPeriodo);
      }

      const searchCondition = await buildCampanaSearchCondition(search, params);
      if (searchCondition) conditions.push(searchCondition);

      // Filtros por historial (cambio de estatus / creacion) en rango de fechas.
      // Mismo EXISTS que getAll: si los KPIs no lo aplican, el total se queda en
      // el universo sin filtrar y no cuadra con el listado.
      const endOfDayStr = (s: string): string => `${s} 23:59:59`;
      if (cambioEstatusDesde || cambioEstatusHasta) {
        // "Cambió a ..." es multiselect: OR entre estatus de la entidad (EXISTS
        // sobre "Cambio de estado") y estatus de autorización de circuitos
        // (historial de autorización de la propuesta; ver utils/autorizacionFiltro).
        // Sin selección, cualquier cambio de estado en el rango.
        const ors: string[] = [];
        if (estatusValorLista.estatus.length > 0 || estatusValorLista.auth.length === 0) {
          let sub = `EXISTS (SELECT 1 FROM historial h_ce WHERE h_ce.ref_id = cm.id AND h_ce.tipo = 'Campaña' AND h_ce.accion = 'Cambio de estado'`;
          if (cambioEstatusDesde) { sub += ` AND h_ce.fecha_hora >= ?`; params.push(cambioEstatusDesde); }
          if (cambioEstatusHasta) { sub += ` AND h_ce.fecha_hora <= ?`; params.push(endOfDayStr(cambioEstatusHasta)); }
          const d = sqlDetallesDespuesEn('h_ce.detalles', estatusValorLista.estatus);
          if (d.sql) { sub += ` AND ${d.sql}`; params.push(...d.params); }
          sub += `)`;
          ors.push(sub);
        }
        if (estatusValorLista.auth.length > 0) {
          const sub = sqlPropuestasConCambioAutorizacion(estatusValorLista.auth, cambioEstatusDesde, cambioEstatusHasta);
          ors.push(`ct.id_propuesta IN (${sub.sql})`);
          params.push(...(sub.params as (string | number)[]));
        }
        conditions.push(ors.length === 1 ? ors[0] : `(${ors.join(' OR ')})`);
      }
      if (creacionDesde || creacionHasta) {
        let sub = `EXISTS (SELECT 1 FROM historial h_cr WHERE h_cr.ref_id = cm.id AND h_cr.tipo = 'Campaña' AND h_cr.accion IN ('Creación','Creacion','Inicio')`;
        if (creacionDesde) { sub += ` AND h_cr.fecha_hora >= ?`; params.push(creacionDesde); }
        if (creacionHasta) { sub += ` AND h_cr.fecha_hora <= ?`; params.push(endOfDayStr(creacionHasta)); }
        sub += `)`;
        conditions.push(sub);
      }

      // Filtro por autorización de circuitos (mismo EXISTS y recorte por
      // periodo que getAll) para que los KPIs cuadren con el listado.
      if (autorizacionKeys.length > 0) {
        const ex = sqlStatusOAutorizacion('cm.status', statusLista, sqlExisteCaraConAutorizacion(
          autorizacionKeys,
          'ct.id_propuesta',
          periodoDesdeFiltro(rangoPeriodo ?? (filterFechaInicio && filterFechaFin ? { inicio: filterFechaInicio, fin: filterFechaFin } : null), yearInicio, yearFin),
        ));
        conditions.push(ex.sql);
        params.push(...(ex.params as (string | number)[]));
      }

      if (rangoPeriodo) {
        conditions.push(SQL_CAMPANIA_EN_RANGO);
        params.push(...paramsCampaniaEnRango(rangoPeriodo));
      } else if (yearInicio && yearFin) {
        if (catorcenaInicio && catorcenaFin) {
          conditions.push(`
            cm.fecha_inicio <= (SELECT fecha_fin FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1)
            AND cm.fecha_fin >= (SELECT fecha_inicio FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1)
          `);
          params.push(yearFin, catorcenaFin, yearInicio, catorcenaInicio);
        } else {
          conditions.push('YEAR(cm.fecha_inicio) <= ? AND YEAR(cm.fecha_fin) >= ?');
          params.push(yearFin, yearInicio);
        }
      }

      if (userId && !hasFullVisibility(userRol)) {
        const teamIds = hasTeamVisibility(userRol) ? await getTeamMemberIds(prisma, userId) : undefined;
        const visibleIds = await getVisibleCampanaIds(prisma, userId, teamIds);
        if (visibleIds.length === 0) {
          res.json({ success: true, data: emptyStats });
          return;
        }
        const visiblePh = visibleIds.map(() => '?').join(',');
        conditions.push(`cm.id IN (${visiblePh})`);
        params.push(...visibleIds);
      }

      if (ids) {
        conditions.push(`cm.id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids);
      }

      const whereClause = conditions.join(' AND ');

      // EXISTS correlacionado reescrito como LEFT JOIN agregado: en lugar de
      // ejecutar la subquery por CADA fila de campania (N veces), pre-calculamos
      // UNA vez qué propuestas tienen al menos una reserva con APS válido y
      // hacemos un único JOIN. Mismo resultado, mucho menos costo cuando hay
      // muchas campañas.
      const rows = await prisma.$queryRawUnsafe<Array<{
        status: string | null;
        cnt: bigint;
        con_aps: bigint;
      }>>(`
        SELECT /*+ MAX_EXECUTION_TIME(30000) */
          cm.status,
          COUNT(*) as cnt,
          SUM(CASE WHEN aps_props.idquote_str IS NOT NULL THEN 1 ELSE 0 END) as con_aps
        FROM campania cm
        LEFT JOIN cliente cl ON cm.cliente_id = cl.id
        LEFT JOIN cotizacion ct ON ct.id = cm.cotizacion_id
        LEFT JOIN propuesta pr ON pr.id = ct.id_propuesta
        LEFT JOIN solicitud s ON s.id = pr.solicitud_id
        LEFT JOIN (
          SELECT DISTINCT sc_a.idquote AS idquote_str
          FROM solicitudCaras sc_a
          INNER JOIN reservas rsv_a ON rsv_a.solicitudCaras_id = sc_a.id
          WHERE rsv_a.deleted_at IS NULL AND rsv_a.APS IS NOT NULL AND rsv_a.APS > 0
        ) aps_props ON aps_props.idquote_str = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
        WHERE ${whereClause}
        GROUP BY cm.status
      `, ...params);

      const byStatus: Record<string, number> = {};
      let total = 0;
      let conAps = 0;
      for (const row of rows) {
        const s = row.status || 'Sin status';
        const cnt = Number(row.cnt);
        byStatus[s] = cnt;
        total += cnt;
        conAps += Number(row.con_aps);
      }

      // Inversión total y estado de POST a SAP sobre el MISMO universo de
      // campañas (mismo whereClause). La inversión por campaña se calcula con
      // la misma query que getAll (SUM(sc.costo) por propuesta, prorrateada
      // por días de solape si hay filtro de catorcena), así el KPI cuadra con
      // la sumatoria de la columna Inversión del listado, con o sin filtro.
      // Dos campañas que comparten propuesta suman cada una (igual que en la
      // tabla, donde cada fila muestra su inversión).
      const idRows = await prisma.$queryRawUnsafe<Array<{ id: number; propuesta_id: number | null }>>(`
        SELECT /*+ MAX_EXECUTION_TIME(30000) */ cm.id, ct.id_propuesta AS propuesta_id
        FROM campania cm
        LEFT JOIN cliente cl ON cm.cliente_id = cl.id
        LEFT JOIN cotizacion ct ON ct.id = cm.cotizacion_id
        LEFT JOIN propuesta pr ON pr.id = ct.id_propuesta
        LEFT JOIN solicitud s ON s.id = pr.solicitud_id
        WHERE ${whereClause}
      `, ...params);
      const campaniaIds = idRows.map((r) => Number(r.id));
      const propuestaIds = Array.from(new Set(
        idRows.map((r) => Number(r.propuesta_id)).filter((n) => Number.isInteger(n) && n > 0)
      ));

      const usarFiltroC = !!(filterFechaInicio && filterFechaFin);
      const inversionQuery = propuestaIds.length === 0
        ? null
        : (usarFiltroC
          ? `SELECT pr.id as propuesta_id,
                    COALESCE(SUM(
                      sc.costo
                      * (DATEDIFF(LEAST(sc.fin_periodo, ?), GREATEST(sc.inicio_periodo, ?)) + 1)
                      / (DATEDIFF(sc.fin_periodo, sc.inicio_periodo) + 1)
                    ), 0) as inversion_filtrada
             FROM propuesta pr
             LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
               AND sc.inicio_periodo <= ?
               AND sc.fin_periodo >= ?
             WHERE pr.id IN (${propuestaIds.map(() => '?').join(',')})
             GROUP BY pr.id`
          : `SELECT pr.id as propuesta_id,
                    COALESCE(SUM(sc.costo), 0) as inversion_filtrada
             FROM propuesta pr
             LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
             WHERE pr.id IN (${propuestaIds.map(() => '?').join(',')})
             GROUP BY pr.id`);
      const inversionParams = usarFiltroC
        ? [filterFechaFin, filterFechaInicio, filterFechaFin, filterFechaInicio, ...propuestaIds]
        : [...propuestaIds];

      const [inversionData, posteo] = await Promise.all([
        inversionQuery
          ? prisma.$queryRawUnsafe<{ propuesta_id: number; inversion_filtrada: number }[]>(inversionQuery, ...inversionParams)
          : Promise.resolve([] as { propuesta_id: number; inversion_filtrada: number }[]),
        computePosteoStats({ fi: filterFechaInicio, ff: filterFechaFin, campaniaIds }),
      ]);
      const inversionMap = new Map(inversionData.map((p) => [Number(p.propuesta_id), Number(p.inversion_filtrada) || 0]));
      let montoTotal = 0;
      for (const r of idRows) {
        montoTotal += inversionMap.get(Number(r.propuesta_id)) ?? 0;
      }
      montoTotal = Math.round(montoTotal * 100) / 100;

      const response = {
        success: true,
        data: {
          total,
          activas: byStatus['Aprobada'] || 0,
          inactivas: byStatus['inactiva'] || 0,
          byStatus,
          conAps,
          sinAps: total - conAps,
          montoTotal,
          posteo,
        },
      };

      cache.set(cacheKey, response, CACHE_TTL.SHORT);

      res.json(response);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener estadisticas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getCaras(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      console.log('[getCaras Campaña] Buscando caras para campaña:', campanaId);

      // Obtener campaña para conseguir cotizacion_id
      const campana = await prisma.campania.findUnique({
        where: { id: campanaId },
        select: CAMPANIA_SAFE_SELECT,
      });

      if (!campana) {
        console.log('[getCaras Campaña] Campaña no encontrada');
        res.status(404).json({ success: false, error: 'Campaña no encontrada' });
        return;
      }

      console.log('[getCaras Campaña] cotizacion_id:', campana.cotizacion_id);

      if (!campana.cotizacion_id) {
        console.log('[getCaras Campaña] No tiene cotizacion_id, retornando []');
        res.json({ success: true, data: [] });
        return;
      }

      // Obtener cotizacion para conseguir id_propuesta
      const cotizacion = await prisma.cotizacion.findUnique({
        where: { id: campana.cotizacion_id },
      });

      console.log('[getCaras Campaña] cotizacion:', cotizacion?.id, 'id_propuesta:', cotizacion?.id_propuesta);

      if (!cotizacion?.id_propuesta) {
        console.log('[getCaras Campaña] Cotización sin id_propuesta, retornando []');
        res.json({ success: true, data: [] });
        return;
      }

      // Obtener caras de la propuesta
      const caras = await prisma.solicitudCaras.findMany({
        where: { idquote: String(cotizacion.id_propuesta) },
        orderBy: { id: 'asc' },
      });

      console.log('[getCaras Campaña] Encontradas', caras.length, 'caras para idquote:', String(cotizacion.id_propuesta));

      // Enriquecer con grupo_masivo_id (campo no presente en Prisma client cacheado)
      let carasEnriched: any[] = caras;
      if (caras.length > 0) {
        const ids = caras.map(c => c.id);
        const ph = ids.map(() => '?').join(',');
        const masivoRows = await prisma.$queryRawUnsafe<{ id: number; grupo_masivo_id: number | null }[]>(
          `SELECT id, grupo_masivo_id FROM solicitudCaras WHERE id IN (${ph})`,
          ...ids
        );
        const map = new Map(masivoRows.map(r => [Number(r.id), r.grupo_masivo_id]));
        carasEnriched = caras.map(c => ({ ...c, grupo_masivo_id: map.get(c.id) ?? null }));
      }

      // pendiente_eliminacion: caras con una tarea de eliminación abierta (Filtro GC
      // o DG). Mismo criterio de dedup que crearAutorizacionEliminacionCampana. Sirve
      // para pintar el badge "Pend. DG (elim.)" en la cara del modal de campaña.
      if (carasEnriched.length > 0) {
        const tareasElim = await prisma.tareas.findMany({
          where: {
            campania_id: campanaId,
            tipo: { in: [TIPO_FILTRO_ELIMINACION, TIPO_AUTORIZACION_ELIMINACION] },
            estatus: { notIn: ['Atendido', 'Cancelado', 'Rechazado'] },
          },
          select: { ids_reservas: true },
        });
        const pendSet = new Set<number>();
        for (const t of tareasElim) {
          (t.ids_reservas || '').split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n)).forEach(n => pendSet.add(n));
        }
        carasEnriched = carasEnriched.map((c: any) => ({ ...c, pendiente_eliminacion: pendSet.has(Number(c.id)) }));
      }

      // Etapa visual del filtro DG (mismo criterio que propuestas.controller:970).
      // Si la campaña tiene una tarea 'Filtro Autorización DG' abierta (gerente
      // comercial aun revisando), el front pinta un embudo ambar junto al "Pend. DG"
      // para distinguirlo del rojo normal (que corresponde al director general).
      const filtroDgAbierto = await prisma.tareas.count({
        where: {
          campania_id: campanaId,
          tipo: 'Filtro Autorización DG',
          estatus: { in: ['Pendiente', 'En proceso', 'En Proceso'] },
        },
      });
      const enFiltroDg = filtroDgAbierto > 0;
      carasEnriched = carasEnriched.map((c: any) => ({ ...c, en_filtro_dg: enFiltroDg }));

      const carasSerializable = serializeBigInt(carasEnriched);

      res.json({
        success: true,
        data: carasSerializable,
      });
    } catch (error) {
      console.error('Error en getCaras:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener caras';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getInventarioReservado(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      console.log('Fetching inventario for campana:', campanaId);

      // Resolver el id_propuesta de la campaña con un lookup indexado (campania PK →
      // cotizacion PK). Así las queries de inventario filtran por sc.idquote = ? (índice
      // idquote usable) en vez de unir cotizacion con CAST(id_propuesta AS CHAR) COLLATE,
      // que era no-sargable y forzaba scans de tablas completas (llamadas de 26s).
      const cotRow = await prisma.$queryRawUnsafe<{ id_propuesta: number | null }[]>(
        `SELECT ct.id_propuesta FROM campania cm INNER JOIN cotizacion ct ON cm.cotizacion_id = ct.id WHERE cm.id = ? LIMIT 1`,
        campanaId
      );
      const idPropuesta = cotRow?.[0]?.id_propuesta != null ? String(cotRow[0].id_propuesta) : null;
      if (!idPropuesta) {
        res.json({ success: true, data: [] });
        return;
      }

      const query = `
        SELECT
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') as rsv_ids,
          MIN(i.id) as id,
          CASE
            WHEN rsv.grupo_completo_id IS NOT NULL
            THEN CONCAT(SUBSTRING_INDEX(MIN(i.codigo_unico), '_', 1), '_completo_', SUBSTRING_INDEX(MIN(i.codigo_unico), '_', -1))
            ELSE MIN(i.codigo_unico)
          END as codigo_unico,
          MIN(i.mueble) as mueble,
          MIN(i.estado) as estado,
          CASE
            WHEN rsv.grupo_completo_id IS NOT NULL THEN 'Completo'
            ELSE MIN(i.tipo_de_cara)
          END as tipo_de_cara,
          MIN(i.latitud) as latitud,
          MIN(i.longitud) as longitud,
          MIN(i.ancho) as ancho,
          MIN(i.alto) as alto,
          MIN(i.plaza) as plaza,
          MIN(i.tradicional_digital) as tradicional_digital,
          MIN(i.tarifa_publica) as tarifa_publica,
          MIN(i.estatus) as estatus_inventario,
          MAX(rsv.estatus) as estatus_reserva,
          MAX(rsv.archivo) as archivo,
          MAX(rsv.calendario_id) as calendario_id,
          MAX(rsv.arte_aprobado) as arte_aprobado,
          MIN(rsv.instalado) as instalado,
          COALESCE(rsv.grupo_completo_id, rsv.id) as grupo_completo_id,
          MAX(sc.id) AS solicitud_caras_id,
          MAX(sc.articulo) as articulo,
          MAX(sc.tipo) as tipo_medio,
          MAX(sc.inicio_periodo) as inicio_periodo,
          MAX(sc.fin_periodo) as fin_periodo,
          MAX(sc.hora_inicio) as hora_inicio,
          MAX(sc.hora_fin) as hora_fin,
          MAX(sc.formato) as formato,
          COALESCE(MAX(sc.tarifa_publica), MIN(i.tarifa_publica), 0) as tarifa_publica_sc,
          COALESCE(MAX(sc.costo / NULLIF(sc.caras, 0)), 0) as tarifa_bruta_sc,
          MAX(sc.bonificacion) as bonificacion_sc,
          MAX(sc.costo) as renta,
          MAX(sc.cortesia) as cortesia,
          cat.numero_catorcena,
          cat.año as anio_catorcena,
          CAST(COUNT(DISTINCT rsv.id) AS UNSIGNED) AS caras_totales,
          CAST(SUM(CASE WHEN rsv.estatus IN ('Bonificado', 'Vendido bonificado') OR sc.articulo LIKE 'BF%' OR (sc.articulo LIKE 'CF%' AND sc.articulo NOT REGEXP '^CF-?[0-9]') THEN 1 ELSE 0 END) AS UNSIGNED) AS caras_bonificadas,
          CAST(SUM(CASE WHEN rsv.estatus NOT IN ('Bonificado', 'Vendido bonificado') AND sc.articulo NOT LIKE 'BF%' AND (sc.articulo NOT LIKE 'CF%' OR sc.articulo REGEXP '^CF-?[0-9]') THEN 1 ELSE 0 END) AS UNSIGNED) AS caras_renta
        FROM solicitudCaras sc
          INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL
          INNER JOIN espacio_inventario epIn ON epIn.id = rsv.inventario_id
          INNER JOIN inventarios i ON i.id = epIn.inventario_id
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE
          sc.idquote = ?
          AND (rsv.APS IS NULL OR rsv.APS = 0)
        GROUP BY COALESCE(rsv.grupo_completo_id, rsv.id), cat.numero_catorcena, cat.año
        ORDER BY MIN(rsv.id) DESC
      `;

      const tareasQuery = `
        SELECT id, tipo, estatus, ids_reservas, contenido, evidencia
        FROM tareas
        WHERE campania_id = ?
          AND tipo IN ('Impresión', 'Re-impresión', 'Recepción', 'Programación', 'Instalación', 'Orden de Instalación', 'Orden de Programación')
      `;

      // Query para artículos IM sin reservas (impresión) que pertenecen a esta campaña
      const imQuery = `
        SELECT
          CONCAT('sc_', sc.id) as rsv_ids,
          0 as id,
          sc.articulo as codigo_unico,
          NULL as mueble,
          sc.estados as estado,
          'Impresión' as tipo_de_cara,
          NULL as latitud,
          NULL as longitud,
          NULL as ancho,
          NULL as alto,
          COALESCE((SELECT inv_pl.plaza FROM inventarios inv_pl WHERE inv_pl.municipio = SUBSTRING_INDEX(sc.ciudad, ',', 1) AND inv_pl.plaza IS NOT NULL LIMIT 1), sc.ciudad) as plaza,
          NULL as tradicional_digital,
          NULL as tarifa_publica,
          'Impresión' as estatus_reserva,
          NULL as archivo,
          NULL as calendario_id,
          NULL as arte_aprobado,
          0 as instalado,
          CONCAT('sc_', sc.id) as grupo_completo_id,
          sc.id AS solicitud_caras_id,
          sc.articulo as articulo,
          sc.tipo as tipo_medio,
          sc.inicio_periodo as inicio_periodo,
          sc.fin_periodo as fin_periodo,
          sc.hora_inicio as hora_inicio,
          sc.hora_fin as hora_fin,
          sc.formato as formato,
          COALESCE(sc.tarifa_publica, 0) as tarifa_publica_sc,
          COALESCE(sc.costo / NULLIF(sc.caras, 0), 0) as tarifa_bruta_sc,
          sc.bonificacion as bonificacion_sc,
          sc.costo as renta,
          sc.cortesia as cortesia,
          sc.ciudad as ciudad,
          sc.estados as estados,
          sc.nivel_socioeconomico as nivel_socioeconomico,
          cat.numero_catorcena,
          cat.año as anio_catorcena,
          sc.caras AS caras_totales
        FROM solicitudCaras sc
          -- La reserva VIRTUAL de IM (inventario_id = 0) SIN APS —posteada y luego
          -- desposteada— se ignora para la visibilidad: si contara como "ya tiene
          -- reserva", la IM desposteada no salía ni en Sin APS ni en Con APS y no se
          -- le podía re-asignar APS (ticket #599 / campaña 81060). assignAPS hace
          -- UPDATE de esa reserva virtual al re-asignar, no crea duplicado.
          LEFT JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL
            AND NOT (rsv.inventario_id = 0 AND (rsv.APS IS NULL OR rsv.APS = 0))
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE
          sc.idquote = ?
          AND (UPPER(sc.articulo) LIKE 'IM%' OR UPPER(sc.articulo) LIKE 'ESP%' OR UPPER(sc.articulo) LIKE 'ES-%' OR UPPER(sc.articulo) REGEXP '^CF-?[0-9]')
          AND rsv.id IS NULL
      `;

      const [inventario, tareas, imArticulos] = await Promise.all([
        prisma.$queryRawUnsafe(query, idPropuesta),
        prisma.$queryRawUnsafe(tareasQuery, campanaId),
        prisma.$queryRawUnsafe(imQuery, idPropuesta),
      ]);

      const inventarioArr = inventario as any[];
      const tareasArr = tareas as any[];
      const imArr = imArticulos as any[];

      // Combinar inventario normal + artículos IM sin reservas
      const combinedArr = [...inventarioArr, ...imArr];

      if (!combinedArr.length) {
        res.json({ success: true, data: [] });
        return;
      }

      // Indexar tareas por reserva_id
      const impresionByReserva = new Map<number, any>();
      const recepcionByReserva = new Map<number, any>();
      const programacionByReserva = new Map<number, any>();
      const instalacionByReserva = new Map<number, any>();

      for (const tarea of tareasArr) {
        if (!tarea.ids_reservas) continue;
        const ids = String(tarea.ids_reservas).split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n));
        const map = (tarea.tipo === 'Impresión' || tarea.tipo === 'Re-impresión') ? impresionByReserva
                  : (tarea.tipo === 'Programación' || tarea.tipo === 'Orden de Programación') ? programacionByReserva
                  : (tarea.tipo === 'Instalación' || tarea.tipo === 'Orden de Instalación') ? instalacionByReserva
                  : recepcionByReserva;
        for (const rsvId of ids) {
          map.set(rsvId, tarea);
        }
      }

      const inventarioConEstatus = combinedArr.map((row: any) => {
        // Los artículos IM no tienen rsv_ids numéricos, skip tarea lookup
        const isIM = String(row.rsv_ids).startsWith('sc_');
        const rsvIds = isIM ? [] : String(row.rsv_ids).split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n));
        const tImpresion = rsvIds.map(id => impresionByReserva.get(id)).find(Boolean);
        const tRecepcion = rsvIds.map(id => recepcionByReserva.get(id)).find(Boolean);
        const tProg = rsvIds.map(id => programacionByReserva.get(id)).find(Boolean);

        let estatus_arte: string;
        if (isIM) {
          estatus_arte = 'Impresión';
        } else if (Number(row.instalado) === 1) {
          estatus_arte = 'Instalado';
        } else if (tRecepcion && (tRecepcion.estatus === 'Completado' || tRecepcion.estatus === 'Atendido')) {
          estatus_arte = 'Artes Recibidos';
        } else if ((tImpresion && (tImpresion.estatus === 'Activo' || tImpresion.estatus === 'Atendido' || tImpresion.estatus === 'Completado')) ||
                   (tProg && (tProg.estatus === 'Activo' || tProg.estatus === 'Atendido' || tProg.estatus === 'Completado'))) {
          estatus_arte = 'En Impresion';
        } else if (String(row.arte_aprobado || '').trim().toLowerCase() === 'aprobado') {
          estatus_arte = 'Artes Aprobados';
        } else if (row.archivo != null && row.archivo !== '') {
          estatus_arte = 'Revision Artes';
        } else {
          estatus_arte = 'Carga Artes';
        }

        // Indicaciones de programación
        let indicaciones_programacion: string | null = null;
        if (tProg && tProg.evidencia) {
          try {
            const evidenciaJson = typeof tProg.evidencia === 'string'
              ? JSON.parse(tProg.evidencia)
              : tProg.evidencia;
            const raw = evidenciaJson.indicaciones || evidenciaJson.indicaciones_programacion || null;
            if (typeof raw === 'string') indicaciones_programacion = raw;
            else if (raw && typeof raw === 'object') indicaciones_programacion = Object.values(raw).filter(Boolean).join(' | ');
          } catch { /* ignore parse errors */ }
        }

        // Indicaciones de instalación
        const tInstalacion = rsvIds.map(id => instalacionByReserva.get(id)).find(Boolean);
        let indicaciones_instalacion: string | null = null;
        if (tInstalacion && tInstalacion.evidencia) {
          try {
            const evidenciaJson = typeof tInstalacion.evidencia === 'string'
              ? JSON.parse(tInstalacion.evidencia)
              : tInstalacion.evidencia;
            const raw = evidenciaJson.indicaciones || evidenciaJson.indicaciones_instalacion || null;
            if (typeof raw === 'string') indicaciones_instalacion = raw;
            else if (raw && typeof raw === 'object') indicaciones_instalacion = Object.values(raw).filter(Boolean).join(' | ');
          } catch { /* ignore parse errors */ }
        }

        return { ...row, estatus_arte, indicaciones_programacion, indicaciones_instalacion, caras_totales: Number(row.caras_totales), caras_bonificadas: Number(row.caras_bonificadas || 0), caras_renta: Number(row.caras_renta || 0) };
      });

      // Convertir BigInt a Number para que JSON.stringify funcione
      const inventarioSerializable = serializeBigInt(inventarioConEstatus);

      res.json({
        success: true,
        data: inventarioSerializable,
      });
    } catch (error) {
      console.error('Error en getInventarioReservado:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener inventario reservado';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getInventarioConAPS(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      // Resolver id_propuesta con lookup indexado para filtrar por sc.idquote = ? (índice
      // idquote) en vez del join no-sargable a cotizacion con CAST+COLLATE. Ver nota en
      // getInventarioReservado.
      const cotRow = await prisma.$queryRawUnsafe<{ id_propuesta: number | null }[]>(
        `SELECT ct.id_propuesta FROM campania cm INNER JOIN cotizacion ct ON cm.cotizacion_id = ct.id WHERE cm.id = ? LIMIT 1`,
        campanaId
      );
      const idPropuesta = cotRow?.[0]?.id_propuesta != null ? String(cotRow[0].id_propuesta) : null;
      if (!idPropuesta) {
        res.json({ success: true, data: [] });
        return;
      }

      const query = `
        SELECT /*+ MAX_EXECUTION_TIME(30000) */
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') as rsv_ids,
          MIN(i.id) as id,
          CASE
            WHEN rsv.grupo_completo_id IS NOT NULL
            THEN CONCAT(SUBSTRING_INDEX(MIN(i.codigo_unico), '_', 1), '_completo_', SUBSTRING_INDEX(MIN(i.codigo_unico), '_', -1))
            ELSE MIN(i.codigo_unico)
          END as codigo_unico,
          MIN(i.ubicacion) as ubicacion,
          CASE
            WHEN rsv.grupo_completo_id IS NOT NULL THEN 'Completo'
            ELSE MIN(i.tipo_de_cara)
          END as tipo_de_cara,
          MIN(i.cara) as cara,
          MIN(i.mueble) as mueble,
          MIN(i.latitud) as latitud,
          MIN(i.longitud) as longitud,
          MIN(i.plaza) as plaza,
          MIN(i.estado) as estado,
          MIN(i.municipio) as municipio,
          MIN(i.mueble) as tipo_de_mueble,
          MIN(i.ancho) as ancho,
          MIN(i.alto) as alto,
          MIN(i.nivel_socioeconomico) as nivel_socioeconomico,
          MIN(i.tarifa_publica) as tarifa_publica,
          MIN(i.tradicional_digital) as tradicional_digital,
          MIN(i.estatus) as estatus_inventario,
          MAX(rsv.archivo) as archivo,
          MAX(at_grp.artes_detalle) as artes_detalle,
          MAX(rsv.estatus) as estatus_reserva,
          MAX(rsv.calendario_id) as calendario_id,
          MAX(rsv.APS) as aps,
          COALESCE(rsv.grupo_completo_id, rsv.id) as grupo_completo_id,
          MIN(epIn.numero_espacio) as espacios,
          MAX(sc.id) AS solicitud_caras_id,
          MAX(sc.articulo) as articulo,
          MAX(sc.tipo) as tipo_medio,
          MAX(sc.inicio_periodo) as inicio_periodo,
          MAX(sc.fin_periodo) as fin_periodo,
          CAST(COUNT(DISTINCT rsv.id) AS UNSIGNED) AS caras_totales,
          MAX(rsv.arte_aprobado) as arte_aprobado,
          MIN(rsv.instalado) as instalado,
          MAX(sc.formato) as formato,
          COALESCE(MAX(sc.tarifa_publica), MIN(i.tarifa_publica), 0) as tarifa_publica_sc,
          COALESCE(MAX(sc.costo / NULLIF(sc.caras, 0)), 0) as tarifa_bruta_sc,
          MAX(sc.bonificacion) as bonificacion_sc,
          MAX(sc.costo) as renta,
          MAX(sc.cortesia) as cortesia
        FROM solicitudCaras sc
          INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL
          INNER JOIN espacio_inventario epIn ON epIn.id = rsv.inventario_id
          INNER JOIN inventarios i ON i.id = epIn.inventario_id
          LEFT JOIN (
            SELECT id_reserva,
                   CAST(
                     JSON_ARRAYAGG(
                       JSON_OBJECT('archivo', archivo, 'nota', COALESCE(nota, ''), 'spot', spot, 'nombre_arte', nombre_arte, 'estatus_operaciones', estatus_operaciones, 'nombre_generico', nombre_generico)
                     ) AS CHAR
                   ) as artes_detalle
            FROM artes_tradicionales
            GROUP BY id_reserva
          ) at_grp ON at_grp.id_reserva = rsv.id
        WHERE
          sc.idquote = ?
          AND rsv.APS IS NOT NULL
          AND rsv.APS > 0
        GROUP BY COALESCE(rsv.grupo_completo_id, rsv.id), sc.id
        ORDER BY MIN(rsv.id) DESC
      `;

      const tareasQuery = `
        SELECT id, tipo, estatus, ids_reservas, contenido, evidencia
        FROM tareas
        WHERE campania_id = ?
          AND tipo IN ('Impresión', 'Re-impresión', 'Recepción', 'Programación', 'Instalación', 'Orden de Instalación', 'Orden de Programación')
      `;

      const catorcenasQuery = `
        SELECT numero_catorcena, año as anio_catorcena, fecha_inicio, fecha_fin
        FROM catorcenas
        ORDER BY fecha_inicio
      `;

      // Las 3 queries en paralelo con timeout de 45s para no colgar el servidor
      const QUERY_TIMEOUT = 45000;
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Query timeout: las consultas tardaron más de 45s')), QUERY_TIMEOUT)
      );

      // Query para artículos IM con reservas que ya tienen APS asignado (inventario_id = 0)
      const imAPSQuery = `
        SELECT
          CONCAT('sc_', sc.id) as rsv_ids,
          0 as id,
          sc.articulo as codigo_unico,
          NULL as ubicacion,
          'Impresión' as tipo_de_cara,
          NULL as cara,
          NULL as mueble,
          NULL as latitud,
          NULL as longitud,
          COALESCE((SELECT inv_pl.plaza FROM inventarios inv_pl WHERE inv_pl.municipio = SUBSTRING_INDEX(sc.ciudad, ',', 1) AND inv_pl.plaza IS NOT NULL LIMIT 1), sc.ciudad) as plaza,
          sc.estados as estado,
          NULL as municipio,
          NULL as tipo_de_mueble,
          NULL as ancho,
          NULL as alto,
          sc.nivel_socioeconomico as nivel_socioeconomico,
          NULL as tarifa_publica,
          NULL as tradicional_digital,
          NULL as archivo,
          'Impresión' as estatus_reserva,
          NULL as calendario_id,
          MAX(rsv.APS) as aps,
          CONCAT('sc_', sc.id) as grupo_completo_id,
          NULL as espacios,
          sc.id AS solicitud_caras_id,
          sc.articulo as articulo,
          sc.tipo as tipo_medio,
          sc.inicio_periodo as inicio_periodo,
          sc.fin_periodo as fin_periodo,
          sc.caras AS caras_totales,
          NULL as arte_aprobado,
          0 as instalado,
          sc.formato as formato,
          COALESCE(sc.tarifa_publica, 0) as tarifa_publica_sc,
          COALESCE(sc.costo / NULLIF(sc.caras, 0), 0) as tarifa_bruta_sc,
          sc.bonificacion as bonificacion_sc,
          sc.costo as renta,
          sc.cortesia as cortesia,
          sc.ciudad as ciudad,
          sc.estados as estados
        FROM solicitudCaras sc
          INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL AND rsv.inventario_id = 0
        WHERE
          sc.idquote = ?
          AND (UPPER(sc.articulo) LIKE 'IM%' OR UPPER(sc.articulo) LIKE 'ESP%' OR UPPER(sc.articulo) LIKE 'ES-%' OR UPPER(sc.articulo) REGEXP '^CF-?[0-9]')
          AND rsv.APS IS NOT NULL
          AND rsv.APS > 0
        GROUP BY sc.id
      `;

      const [inventario, tareas, catorcenas, imAPSArticulos] = await Promise.race([
        Promise.all([
          prisma.$queryRawUnsafe(query, idPropuesta),
          prisma.$queryRawUnsafe(tareasQuery, campanaId),
          prisma.$queryRawUnsafe(catorcenasQuery),
          prisma.$queryRawUnsafe(imAPSQuery, idPropuesta),
        ]),
        timeoutPromise as never,
      ]);

      const inventarioArr = inventario as any[];
      const tareasArr = tareas as any[];
      const catorcenasArr = catorcenas as any[];
      const imAPSArr = imAPSArticulos as any[];

      // Combinar inventario normal + artículos IM con APS
      const combinedArr = [...inventarioArr, ...imAPSArr];

      if (!combinedArr.length) {
        res.json({ success: true, data: [] });
        return;
      }

      // Indexar tareas por reserva_id para lookup O(1)
      const impresionByReserva = new Map<number, any>();
      const recepcionByReserva = new Map<number, any>();
      const programacionByReserva = new Map<number, any>();
      const instalacionByReserva = new Map<number, any>();

      for (const tarea of tareasArr) {
        if (!tarea.ids_reservas) continue;
        const ids = String(tarea.ids_reservas).split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n));
        const map = (tarea.tipo === 'Impresión' || tarea.tipo === 'Re-impresión') ? impresionByReserva
                  : (tarea.tipo === 'Programación' || tarea.tipo === 'Orden de Programación') ? programacionByReserva
                  : (tarea.tipo === 'Instalación' || tarea.tipo === 'Orden de Instalación') ? instalacionByReserva
                  : recepcionByReserva;
        for (const rsvId of ids) {
          map.set(rsvId, tarea);
        }
      }

      // Pre-computar timestamps de catorcenas ordenadas para búsqueda binaria O(log n)
      const catorcenaRanges = catorcenasArr.map((cat: any) => ({
        inicio: new Date(cat.fecha_inicio).getTime(),
        fin: new Date(cat.fecha_fin).getTime(),
        numero_catorcena: cat.numero_catorcena,
        anio_catorcena: cat.anio_catorcena,
      }));

      function findCatorcena(fecha: Date) {
        const ts = fecha.getTime();
        let lo = 0, hi = catorcenaRanges.length - 1;
        let result = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (catorcenaRanges[mid].inicio <= ts) {
            result = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (result >= 0 && ts <= catorcenaRanges[result].fin) {
          return catorcenaRanges[result];
        }
        return null;
      }

      // posted_aps/posted_to_sap de la campaña (columna puede no existir en prod).
      // Un item se marca `posted` si su APS ya se posteó a SAP: la campaña entera
      // (posted_to_sap=1) o su APS específico está en posted_aps.
      let postedAll = false;
      let postedApsSet = new Set<number>();
      try {
        const pr = await prisma.$queryRawUnsafe<{ posted_aps: string | null; posted_to_sap: number | null }[]>(
          `SELECT posted_aps, posted_to_sap FROM campania WHERE id = ?`, campanaId
        );
        if (pr[0]?.posted_to_sap === 1) postedAll = true;
        if (pr[0]?.posted_aps) {
          const arr = JSON.parse(pr[0].posted_aps);
          if (Array.isArray(arr)) postedApsSet = new Set(arr.map((a: any) => Number(a)).filter((n: number) => !isNaN(n)));
        }
      } catch { /* columna ausente o JSON inválido — sin posted */ }

      // Calcular estatus_arte y catorcena en código
      const inventarioConEstatus = combinedArr.map((row: any) => {
        const isIM = String(row.rsv_ids).startsWith('sc_');
        const rsvIds = isIM ? [] : String(row.rsv_ids).split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n));
        const tImpresion = rsvIds.map(id => impresionByReserva.get(id)).find(Boolean);
        const tRecepcion = rsvIds.map(id => recepcionByReserva.get(id)).find(Boolean);
        const tProg = rsvIds.map(id => programacionByReserva.get(id)).find(Boolean);

        // estatus_arte
        let estatus_arte: string;
        if (isIM) {
          estatus_arte = 'Impresión';
        } else if (Number(row.instalado) === 1) {
          estatus_arte = 'Instalado';
        } else if (tRecepcion && (tRecepcion.estatus === 'Completado' || tRecepcion.estatus === 'Atendido')) {
          estatus_arte = 'Artes Recibidos';
        } else if ((tImpresion && (tImpresion.estatus === 'Activo' || tImpresion.estatus === 'Atendido' || tImpresion.estatus === 'Completado')) ||
                   (tProg && (tProg.estatus === 'Activo' || tProg.estatus === 'Atendido' || tProg.estatus === 'Completado'))) {
          estatus_arte = 'En Impresion';
        } else if (String(row.arte_aprobado || '').trim().toLowerCase() === 'aprobado') {
          estatus_arte = 'Artes Aprobados';
        } else if (row.archivo != null && row.archivo !== '') {
          estatus_arte = 'Revision Artes';
        } else {
          estatus_arte = 'Carga Artes';
        }

        // catorcena matching con búsqueda binaria
        let numero_catorcena = null;
        let anio_catorcena = null;
        if (row.inicio_periodo) {
          const cat = findCatorcena(new Date(row.inicio_periodo));
          if (cat) {
            numero_catorcena = cat.numero_catorcena;
            anio_catorcena = cat.anio_catorcena;
          }
        }

        // Indicaciones de programación desde la tarea
        let indicaciones_programacion: string | null = null;
        if (tProg && tProg.evidencia) {
          try {
            const evidenciaJson = typeof tProg.evidencia === 'string'
              ? JSON.parse(tProg.evidencia)
              : tProg.evidencia;
            const raw = evidenciaJson.indicaciones || evidenciaJson.indicaciones_programacion || null;
            if (typeof raw === 'string') indicaciones_programacion = raw;
            else if (raw && typeof raw === 'object') indicaciones_programacion = Object.values(raw).filter(Boolean).join(' | ');
          } catch { /* ignore parse errors */ }
        }

        // Indicaciones de instalación desde la tarea
        const tInstalacion = rsvIds.map(id => instalacionByReserva.get(id)).find(Boolean);
        let indicaciones_instalacion: string | null = null;
        if (tInstalacion && tInstalacion.evidencia) {
          try {
            const evidenciaJson = typeof tInstalacion.evidencia === 'string'
              ? JSON.parse(tInstalacion.evidencia)
              : tInstalacion.evidencia;
            const raw = evidenciaJson.indicaciones || evidenciaJson.indicaciones_instalacion || null;
            if (typeof raw === 'string') indicaciones_instalacion = raw;
            else if (raw && typeof raw === 'object') indicaciones_instalacion = Object.values(raw).filter(Boolean).join(' | ');
          } catch { /* ignore parse errors */ }
        }

        const apsNum = Number(row.aps);
        const posted = apsNum > 0 && (postedAll || postedApsSet.has(apsNum));

        return { ...row, estatus_arte, numero_catorcena, anio_catorcena, indicaciones_programacion, indicaciones_instalacion, caras_totales: Number(row.caras_totales), posted };
      });

      // Convertir BigInt a Number para que JSON.stringify funcione
      const inventarioSerializable = serializeBigInt(inventarioConEstatus);

      res.json({
        success: true,
        data: inventarioSerializable,
      });
    } catch (error) {
      console.error('Error en getInventarioConAPS:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener inventario con ODC';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getBatchInventarios(req: AuthRequest, res: Response): Promise<void> {
    try {
      const idsParam = req.query.ids as string;
      if (!idsParam) {
        res.status(400).json({ success: false, error: 'ids parameter is required' });
        return;
      }

      const ids = idsParam.split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n) && n > 0);
      if (!ids.length || ids.length > 50) {
        res.status(400).json({ success: false, error: 'Provide 1-50 valid campaign IDs' });
        return;
      }

      const placeholders = ids.map(() => '?').join(',');

      // ── sinAPS query (same as getInventarioReservado, batched) ──
      const sinAPSQuery = `
        SELECT
          cm.id as campana_id,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') as rsv_ids,
          MIN(i.id) as id,
          CASE
            WHEN rsv.grupo_completo_id IS NOT NULL
            THEN CONCAT(SUBSTRING_INDEX(MIN(i.codigo_unico), '_', 1), '_completo_', SUBSTRING_INDEX(MIN(i.codigo_unico), '_', -1))
            ELSE MIN(i.codigo_unico)
          END as codigo_unico,
          MIN(i.mueble) as mueble,
          MIN(i.estado) as estado,
          CASE
            WHEN rsv.grupo_completo_id IS NOT NULL THEN 'Completo'
            ELSE MIN(i.tipo_de_cara)
          END as tipo_de_cara,
          MIN(i.latitud) as latitud,
          MIN(i.longitud) as longitud,
          MIN(i.ancho) as ancho,
          MIN(i.alto) as alto,
          MIN(i.plaza) as plaza,
          MIN(i.tradicional_digital) as tradicional_digital,
          MIN(i.tarifa_publica) as tarifa_publica,
          MIN(i.estatus) as estatus_inventario,
          MAX(rsv.estatus) as estatus_reserva,
          MAX(rsv.archivo) as archivo,
          MAX(rsv.calendario_id) as calendario_id,
          MAX(rsv.arte_aprobado) as arte_aprobado,
          MIN(rsv.instalado) as instalado,
          COALESCE(rsv.grupo_completo_id, rsv.id) as grupo_completo_id,
          MAX(sc.id) AS solicitud_caras_id,
          MAX(sc.articulo) as articulo,
          MAX(sc.tipo) as tipo_medio,
          MAX(sc.inicio_periodo) as inicio_periodo,
          MAX(sc.fin_periodo) as fin_periodo,
          MAX(sc.hora_inicio) as hora_inicio,
          MAX(sc.hora_fin) as hora_fin,
          MAX(sc.formato) as formato,
          COALESCE(MAX(sc.tarifa_publica), MIN(i.tarifa_publica), 0) as tarifa_publica_sc,
          COALESCE(MAX(sc.costo / NULLIF(sc.caras, 0)), 0) as tarifa_bruta_sc,
          MAX(sc.bonificacion) as bonificacion_sc,
          MAX(sc.costo) as renta,
          MAX(sc.cortesia) as cortesia,
          cat.numero_catorcena,
          cat.año as anio_catorcena,
          CAST(COUNT(DISTINCT rsv.id) AS UNSIGNED) AS caras_totales,
          CAST(SUM(CASE WHEN rsv.estatus IN ('Bonificado', 'Vendido bonificado') OR sc.articulo LIKE 'BF%' OR (sc.articulo LIKE 'CF%' AND sc.articulo NOT REGEXP '^CF-?[0-9]') THEN 1 ELSE 0 END) AS UNSIGNED) AS caras_bonificadas,
          CAST(SUM(CASE WHEN rsv.estatus NOT IN ('Bonificado', 'Vendido bonificado') AND sc.articulo NOT LIKE 'BF%' AND (sc.articulo NOT LIKE 'CF%' OR sc.articulo REGEXP '^CF-?[0-9]') THEN 1 ELSE 0 END) AS UNSIGNED) AS caras_renta,
          0 as aps
        FROM inventarios i
          INNER JOIN espacio_inventario epIn ON i.id = epIn.inventario_id
          INNER JOIN reservas rsv ON epIn.id = rsv.inventario_id AND rsv.deleted_at IS NULL
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE
          cm.id IN (${placeholders})
          AND (rsv.APS IS NULL OR rsv.APS = 0)
        GROUP BY cm.id, COALESCE(rsv.grupo_completo_id, rsv.id), cat.numero_catorcena, cat.año
        ORDER BY cm.id, MIN(rsv.id) DESC
      `;

      // ── conAPS query (same as getInventarioConAPS, batched) ──
      const conAPSQuery = `
        SELECT /*+ MAX_EXECUTION_TIME(30000) */
          cm.id as campana_id,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') as rsv_ids,
          MIN(i.id) as id,
          CASE
            WHEN rsv.grupo_completo_id IS NOT NULL
            THEN CONCAT(SUBSTRING_INDEX(MIN(i.codigo_unico), '_', 1), '_completo_', SUBSTRING_INDEX(MIN(i.codigo_unico), '_', -1))
            ELSE MIN(i.codigo_unico)
          END as codigo_unico,
          MIN(i.ubicacion) as ubicacion,
          CASE
            WHEN rsv.grupo_completo_id IS NOT NULL THEN 'Completo'
            ELSE MIN(i.tipo_de_cara)
          END as tipo_de_cara,
          MIN(i.cara) as cara,
          MIN(i.mueble) as mueble,
          MIN(i.latitud) as latitud,
          MIN(i.longitud) as longitud,
          MIN(i.plaza) as plaza,
          MIN(i.estado) as estado,
          MIN(i.municipio) as municipio,
          MIN(i.mueble) as tipo_de_mueble,
          MIN(i.ancho) as ancho,
          MIN(i.alto) as alto,
          MIN(i.nivel_socioeconomico) as nivel_socioeconomico,
          MIN(i.tarifa_publica) as tarifa_publica,
          MIN(i.tradicional_digital) as tradicional_digital,
          MIN(i.estatus) as estatus_inventario,
          MAX(rsv.archivo) as archivo,
          MAX(at_grp.artes_detalle) as artes_detalle,
          MAX(rsv.estatus) as estatus_reserva,
          MAX(rsv.calendario_id) as calendario_id,
          MAX(rsv.APS) as aps,
          COALESCE(rsv.grupo_completo_id, rsv.id) as grupo_completo_id,
          MIN(epIn.numero_espacio) as espacios,
          MAX(sc.id) AS solicitud_caras_id,
          MAX(sc.articulo) as articulo,
          MAX(sc.tipo) as tipo_medio,
          MAX(sc.inicio_periodo) as inicio_periodo,
          MAX(sc.fin_periodo) as fin_periodo,
          CAST(COUNT(DISTINCT rsv.id) AS UNSIGNED) AS caras_totales,
          CAST(SUM(CASE WHEN rsv.estatus IN ('Bonificado', 'Vendido bonificado') OR sc.articulo LIKE 'BF%' OR (sc.articulo LIKE 'CF%' AND sc.articulo NOT REGEXP '^CF-?[0-9]') THEN 1 ELSE 0 END) AS UNSIGNED) AS caras_bonificadas,
          CAST(SUM(CASE WHEN rsv.estatus NOT IN ('Bonificado', 'Vendido bonificado') AND sc.articulo NOT LIKE 'BF%' AND (sc.articulo NOT LIKE 'CF%' OR sc.articulo REGEXP '^CF-?[0-9]') THEN 1 ELSE 0 END) AS UNSIGNED) AS caras_renta,
          MAX(rsv.arte_aprobado) as arte_aprobado,
          MIN(rsv.instalado) as instalado,
          MAX(sc.formato) as formato,
          COALESCE(MAX(sc.tarifa_publica), MIN(i.tarifa_publica), 0) as tarifa_publica_sc,
          COALESCE(MAX(sc.costo / NULLIF(sc.caras, 0)), 0) as tarifa_bruta_sc,
          MAX(sc.bonificacion) as bonificacion_sc,
          MAX(sc.costo) as renta,
          MAX(sc.cortesia) as cortesia
        FROM solicitudCaras sc
          INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL
          INNER JOIN espacio_inventario epIn ON epIn.id = rsv.inventario_id
          INNER JOIN inventarios i ON i.id = epIn.inventario_id
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          LEFT JOIN (
            SELECT id_reserva,
                   CAST(
                     JSON_ARRAYAGG(
                       JSON_OBJECT('archivo', archivo, 'nota', COALESCE(nota, ''), 'spot', spot, 'nombre_arte', nombre_arte, 'estatus_operaciones', estatus_operaciones, 'nombre_generico', nombre_generico)
                     ) AS CHAR
                   ) as artes_detalle
            FROM artes_tradicionales
            GROUP BY id_reserva
          ) at_grp ON at_grp.id_reserva = rsv.id
        WHERE
          cm.id IN (${placeholders})
          AND rsv.APS IS NOT NULL
          AND rsv.APS > 0
        GROUP BY cm.id, COALESCE(rsv.grupo_completo_id, rsv.id), sc.id
        ORDER BY cm.id, MIN(rsv.id) DESC
      `;

      // ── Tareas query (batched) ──
      const tareasQuery = `
        SELECT campania_id, id, tipo, estatus, ids_reservas, contenido, evidencia
        FROM tareas
        WHERE campania_id IN (${placeholders})
          AND tipo IN ('Impresión', 'Re-impresión', 'Recepción', 'Programación', 'Instalación', 'Orden de Instalación', 'Orden de Programación')
      `;

      // ── IM sin APS (batched) ──
      const imSinAPSQuery = `
        SELECT
          cm.id as campana_id,
          CONCAT('sc_', sc.id) as rsv_ids,
          0 as id,
          sc.articulo as codigo_unico,
          NULL as mueble,
          sc.estados as estado,
          'Impresión' as tipo_de_cara,
          NULL as latitud,
          NULL as longitud,
          NULL as ancho,
          NULL as alto,
          COALESCE((SELECT inv_pl.plaza FROM inventarios inv_pl WHERE inv_pl.municipio = SUBSTRING_INDEX(sc.ciudad, ',', 1) AND inv_pl.plaza IS NOT NULL LIMIT 1), sc.ciudad) as plaza,
          NULL as tradicional_digital,
          NULL as tarifa_publica,
          'Impresión' as estatus_reserva,
          NULL as archivo,
          NULL as calendario_id,
          NULL as arte_aprobado,
          0 as instalado,
          CONCAT('sc_', sc.id) as grupo_completo_id,
          sc.id AS solicitud_caras_id,
          sc.articulo as articulo,
          sc.tipo as tipo_medio,
          sc.inicio_periodo as inicio_periodo,
          sc.fin_periodo as fin_periodo,
          sc.hora_inicio as hora_inicio,
          sc.hora_fin as hora_fin,
          sc.formato as formato,
          COALESCE(sc.tarifa_publica, 0) as tarifa_publica_sc,
          COALESCE(sc.costo / NULLIF(sc.caras, 0), 0) as tarifa_bruta_sc,
          sc.bonificacion as bonificacion_sc,
          sc.costo as renta,
          sc.cortesia as cortesia,
          sc.ciudad as ciudad,
          sc.estados as estados,
          sc.nivel_socioeconomico as nivel_socioeconomico,
          cat.numero_catorcena,
          cat.año as anio_catorcena,
          sc.caras AS caras_totales,
          0 as aps
        FROM solicitudCaras sc
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          -- Igual que el imQuery de getInventarioReservado: la reserva virtual de IM
          -- (inventario_id = 0) sin APS no cuenta como "ya tiene reserva" (IM desposteada
          -- debe volver a salir en Sin APS — ticket #599 / campaña 81060).
          LEFT JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL
            AND NOT (rsv.inventario_id = 0 AND (rsv.APS IS NULL OR rsv.APS = 0))
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE
          cm.id IN (${placeholders})
          AND (UPPER(sc.articulo) LIKE 'IM%' OR UPPER(sc.articulo) LIKE 'ESP%' OR UPPER(sc.articulo) LIKE 'ES-%' OR UPPER(sc.articulo) REGEXP '^CF-?[0-9]')
          AND rsv.id IS NULL
      `;

      // ── IM con APS (batched) ──
      const imConAPSQuery = `
        SELECT
          cm.id as campana_id,
          CONCAT('sc_', sc.id) as rsv_ids,
          0 as id,
          sc.articulo as codigo_unico,
          NULL as ubicacion,
          'Impresión' as tipo_de_cara,
          NULL as cara,
          NULL as mueble,
          NULL as latitud,
          NULL as longitud,
          COALESCE((SELECT inv_pl.plaza FROM inventarios inv_pl WHERE inv_pl.municipio = SUBSTRING_INDEX(sc.ciudad, ',', 1) AND inv_pl.plaza IS NOT NULL LIMIT 1), sc.ciudad) as plaza,
          sc.estados as estado,
          NULL as municipio,
          NULL as tipo_de_mueble,
          NULL as ancho,
          NULL as alto,
          sc.nivel_socioeconomico as nivel_socioeconomico,
          NULL as tarifa_publica,
          NULL as tradicional_digital,
          NULL as archivo,
          'Impresión' as estatus_reserva,
          NULL as calendario_id,
          MAX(rsv.APS) as aps,
          CONCAT('sc_', sc.id) as grupo_completo_id,
          NULL as espacios,
          sc.id AS solicitud_caras_id,
          sc.articulo as articulo,
          sc.tipo as tipo_medio,
          sc.inicio_periodo as inicio_periodo,
          sc.fin_periodo as fin_periodo,
          sc.caras AS caras_totales,
          NULL as arte_aprobado,
          0 as instalado,
          sc.formato as formato,
          COALESCE(sc.tarifa_publica, 0) as tarifa_publica_sc,
          COALESCE(sc.costo / NULLIF(sc.caras, 0), 0) as tarifa_bruta_sc,
          sc.bonificacion as bonificacion_sc,
          sc.costo as renta,
          sc.cortesia as cortesia,
          sc.ciudad as ciudad,
          sc.estados as estados
        FROM solicitudCaras sc
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL AND rsv.inventario_id = 0
        WHERE
          cm.id IN (${placeholders})
          AND (UPPER(sc.articulo) LIKE 'IM%' OR UPPER(sc.articulo) LIKE 'ESP%' OR UPPER(sc.articulo) LIKE 'ES-%' OR UPPER(sc.articulo) REGEXP '^CF-?[0-9]')
          AND rsv.APS IS NOT NULL
          AND rsv.APS > 0
        GROUP BY cm.id, sc.id
      `;

      // ── Catorcenas (global, para conAPS matching) ──
      const catorcenasQuery = `
        SELECT numero_catorcena, año as anio_catorcena, fecha_inicio, fecha_fin
        FROM catorcenas
        ORDER BY fecha_inicio
      `;

      // Execute all queries in parallel. Incluye posted_aps/posted_to_sap por
      // campaña (columna puede no existir en prod → .catch) para marcar `posted`.
      const [sinAPSRows, conAPSRows, tareasRows, imSinAPSRows, imConAPSRows, catorcenasRows, postedRows] = await Promise.all([
        prisma.$queryRawUnsafe(sinAPSQuery, ...ids),
        prisma.$queryRawUnsafe(conAPSQuery, ...ids),
        prisma.$queryRawUnsafe(tareasQuery, ...ids),
        prisma.$queryRawUnsafe(imSinAPSQuery, ...ids),
        prisma.$queryRawUnsafe(imConAPSQuery, ...ids),
        prisma.$queryRawUnsafe(catorcenasQuery),
        prisma.$queryRawUnsafe<{ id: number; posted_aps: string | null; posted_to_sap: number | null }[]>(
          `SELECT id, posted_aps, posted_to_sap FROM campania WHERE id IN (${placeholders})`, ...ids
        ).catch(() => [] as { id: number; posted_aps: string | null; posted_to_sap: number | null }[]),
      ]);

      // campania_id → { all, apsSet } para marcar `posted` por item.
      const postedByCampana = new Map<number, { all: boolean; apsSet: Set<number> }>();
      for (const r of (postedRows as { id: number; posted_aps: string | null; posted_to_sap: number | null }[])) {
        let apsSet = new Set<number>();
        try {
          if (r.posted_aps) {
            const arr = JSON.parse(r.posted_aps);
            if (Array.isArray(arr)) apsSet = new Set(arr.map((a: any) => Number(a)).filter((n: number) => !isNaN(n)));
          }
        } catch { /* JSON inválido — ignorar */ }
        postedByCampana.set(Number(r.id), { all: r.posted_to_sap === 1, apsSet });
      }

      // ── Pre-compute catorcena ranges for binary search ──
      const catorcenaRanges = (catorcenasRows as any[]).map((cat: any) => ({
        inicio: new Date(cat.fecha_inicio).getTime(),
        fin: new Date(cat.fecha_fin).getTime(),
        numero_catorcena: cat.numero_catorcena,
        anio_catorcena: cat.anio_catorcena,
      }));

      function findCatorcena(fecha: Date) {
        const ts = fecha.getTime();
        let lo = 0, hi = catorcenaRanges.length - 1;
        let result = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (catorcenaRanges[mid].inicio <= ts) {
            result = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (result >= 0 && ts <= catorcenaRanges[result].fin) {
          return catorcenaRanges[result];
        }
        return null;
      }

      // ── Index tareas by campana_id → reserva_id ──
      const tareasByCampana = new Map<number, { impresion: Map<number, any>; recepcion: Map<number, any>; programacion: Map<number, any>; instalacion: Map<number, any> }>();
      for (const tarea of tareasRows as any[]) {
        const cId = Number(tarea.campania_id);
        if (!tareasByCampana.has(cId)) {
          tareasByCampana.set(cId, {
            impresion: new Map(), recepcion: new Map(), programacion: new Map(), instalacion: new Map(),
          });
        }
        const maps = tareasByCampana.get(cId)!;
        if (!tarea.ids_reservas) continue;
        const rsvIds = String(tarea.ids_reservas).split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n));
        const map = (tarea.tipo === 'Impresión' || tarea.tipo === 'Re-impresión') ? maps.impresion
                  : (tarea.tipo === 'Programación' || tarea.tipo === 'Orden de Programación') ? maps.programacion
                  : (tarea.tipo === 'Instalación' || tarea.tipo === 'Orden de Instalación') ? maps.instalacion
                  : maps.recepcion;
        for (const rsvId of rsvIds) {
          map.set(rsvId, tarea);
        }
      }

      // ── Process rows and group by campana_id ──
      function processRow(row: any, maps: { impresion: Map<number, any>; recepcion: Map<number, any>; programacion: Map<number, any>; instalacion: Map<number, any> } | undefined, needsCatorcena: boolean) {
        const isIM = String(row.rsv_ids).startsWith('sc_');
        const rsvIds = isIM ? [] : String(row.rsv_ids).split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n));

        const tImpresion = maps ? rsvIds.map(id => maps.impresion.get(id)).find(Boolean) : undefined;
        const tRecepcion = maps ? rsvIds.map(id => maps.recepcion.get(id)).find(Boolean) : undefined;
        const tProgramacion = maps ? rsvIds.map(id => maps.programacion.get(id)).find(Boolean) : undefined;

        let estatus_arte: string;
        if (isIM) {
          estatus_arte = 'Impresión';
        } else if (Number(row.instalado) === 1) {
          estatus_arte = 'Instalado';
        } else if (tRecepcion && (tRecepcion.estatus === 'Completado' || tRecepcion.estatus === 'Atendido')) {
          estatus_arte = 'Artes Recibidos';
        } else if ((tImpresion && (tImpresion.estatus === 'Activo' || tImpresion.estatus === 'Atendido' || tImpresion.estatus === 'Completado')) ||
                   (tProgramacion && (tProgramacion.estatus === 'Activo' || tProgramacion.estatus === 'Atendido' || tProgramacion.estatus === 'Completado'))) {
          estatus_arte = 'En Impresion';
        } else if (String(row.arte_aprobado || '').trim().toLowerCase() === 'aprobado') {
          estatus_arte = 'Artes Aprobados';
        } else if (row.archivo != null && row.archivo !== '') {
          estatus_arte = 'Revision Artes';
        } else {
          estatus_arte = 'Carga Artes';
        }

        // Catorcena matching for conAPS rows (sinAPS already has it from SQL JOIN)
        let numero_catorcena = row.numero_catorcena ?? null;
        let anio_catorcena = row.anio_catorcena ?? null;
        if (needsCatorcena && row.inicio_periodo && numero_catorcena == null) {
          const cat = findCatorcena(new Date(row.inicio_periodo));
          if (cat) {
            numero_catorcena = cat.numero_catorcena;
            anio_catorcena = cat.anio_catorcena;
          }
        }

        // Indicaciones de programación
        let indicaciones_programacion: string | null = null;
        if (tProgramacion && tProgramacion.evidencia) {
          try {
            const evidenciaJson = typeof tProgramacion.evidencia === 'string'
              ? JSON.parse(tProgramacion.evidencia) : tProgramacion.evidencia;
            const raw = evidenciaJson.indicaciones || evidenciaJson.indicaciones_programacion || null;
            if (typeof raw === 'string') indicaciones_programacion = raw;
            else if (raw && typeof raw === 'object') indicaciones_programacion = Object.values(raw).filter(Boolean).join(' | ');
          } catch { /* ignore */ }
        }

        // Indicaciones de instalación
        const tInstalacion = maps ? rsvIds.map(id => maps.instalacion.get(id)).find(Boolean) : undefined;
        let indicaciones_instalacion: string | null = null;
        if (tInstalacion && tInstalacion.evidencia) {
          try {
            const evidenciaJson = typeof tInstalacion.evidencia === 'string'
              ? JSON.parse(tInstalacion.evidencia) : tInstalacion.evidencia;
            const raw = evidenciaJson.indicaciones || evidenciaJson.indicaciones_instalacion || null;
            if (typeof raw === 'string') indicaciones_instalacion = raw;
            else if (raw && typeof raw === 'object') indicaciones_instalacion = Object.values(raw).filter(Boolean).join(' | ');
          } catch { /* ignore */ }
        }

        const { campana_id, ...rest } = row;
        const apsNum = Number(row.aps);
        const postedInfo = postedByCampana.get(Number(campana_id));
        const posted = apsNum > 0 && !!postedInfo && (postedInfo.all || postedInfo.apsSet.has(apsNum));
        return { ...rest, estatus_arte, numero_catorcena, anio_catorcena, indicaciones_programacion, indicaciones_instalacion, caras_totales: Number(row.caras_totales), posted };
      }

      // Initialize result map
      const result: Record<number, any[]> = {};
      for (const id of ids) result[id] = [];

      // Process sinAPS + imSinAPS rows
      for (const row of [...(sinAPSRows as any[]), ...(imSinAPSRows as any[])]) {
        const cId = Number(row.campana_id);
        const maps = tareasByCampana.get(cId);
        result[cId]?.push(processRow(row, maps, false));
      }

      // Process conAPS + imConAPS rows
      for (const row of [...(conAPSRows as any[]), ...(imConAPSRows as any[])]) {
        const cId = Number(row.campana_id);
        const maps = tareasByCampana.get(cId);
        result[cId]?.push(processRow(row, maps, true));
      }

      // Serialize BigInt
      const serializable = serializeBigInt(result);

      res.json({ success: true, data: serializable });
    } catch (error) {
      console.error('Error en getBatchInventarios:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener inventarios batch';
      res.status(500).json({ success: false, error: message });
    }
  }

  async getExportLayout(req: AuthRequest, res: Response): Promise<void> {
    try {
      const status = req.query.status as string;
      const search = req.query.search as string;
      // Periodo por fechas (meses o días); tiene prioridad sobre año/catorcena.
      const rangoPeriodo = parseRangoPeriodo(req.query.fechaInicio, req.query.fechaFin);
      const yearInicio = req.query.yearInicio ? parseInt(req.query.yearInicio as string) : undefined;
      const yearFin = req.query.yearFin ? parseInt(req.query.yearFin as string) : undefined;
      const catorcenaInicio = req.query.catorcenaInicio ? parseInt(req.query.catorcenaInicio as string) : undefined;
      const catorcenaFin = req.query.catorcenaFin ? parseInt(req.query.catorcenaFin as string) : undefined;
      const tipoPeriodo = req.query.tipoPeriodo as string;
      const excludeRechazadas = req.query.excludeRechazadas === 'true';
      // Mismo filtro de Status (multiselect) + autorización de circuitos que getAll,
      // para que el export salga con lo que lista la vista.
      const autorizacionKeys = parseAutorizacionFiltro(req.query.autorizacion);

      // Build WHERE conditions (same as getAll)
      const conditions: string[] = ['cm.id IS NOT NULL'];
      const params: (string | number)[] = [];
      let filterFechaInicio: Date | null = null;
      let filterFechaFin: Date | null = null;

      const statusLista = parseStatusLista(status)
        .filter(s => !excludeRechazadas || (s !== 'Rechazada' && s !== 'Cancelada'));
      const statusEnOr = autorizacionKeys.length > 0;
      if (statusLista.length > 0 && !statusEnOr) {
        conditions.push(`cm.status IN (${statusLista.map(() => '?').join(',')})`);
        params.push(...statusLista);
      } else if (!statusLista.includes('inactiva')) {
        conditions.push("cm.status != 'inactiva'");
      }
      if (excludeRechazadas) {
        conditions.push("cm.status NOT IN ('Rechazada', 'Cancelada')");
      }

      if (tipoPeriodo && tipoPeriodo !== 'todas') {
        conditions.push("COALESCE(ct.tipo_periodo, 'catorcena') = ?");
        params.push(tipoPeriodo);
      }

      const searchCondition = await buildCampanaSearchCondition(search, params);
      if (searchCondition) conditions.push(searchCondition);

      if (rangoPeriodo) {
        conditions.push(SQL_CAMPANIA_EN_RANGO);
        params.push(...paramsCampaniaEnRango(rangoPeriodo));
      } else if (yearInicio && yearFin) {
        if (catorcenaInicio && catorcenaFin) {
          const [catIniExport, catFinExport] = await Promise.all([
            prisma.catorcenas.findFirst({ where: { a_o: yearInicio, numero_catorcena: catorcenaInicio } }),
            prisma.catorcenas.findFirst({ where: { a_o: yearFin, numero_catorcena: catorcenaFin } }),
          ]);
          if (catIniExport && catFinExport) {
            filterFechaInicio = catIniExport.fecha_inicio;
            filterFechaFin = catFinExport.fecha_fin;
          }
          conditions.push(`
            cm.fecha_inicio <= (SELECT fecha_fin FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1)
            AND cm.fecha_fin >= (SELECT fecha_inicio FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1)
          `);
          params.push(yearFin, catorcenaFin, yearInicio, catorcenaInicio);
        } else {
          conditions.push('YEAR(cm.fecha_inicio) <= ? AND YEAR(cm.fecha_fin) >= ?');
          params.push(yearFin, yearInicio);
        }
      }

      // Estatus OR autorización de circuitos (misma lista en la UI), con el
      // mismo recorte por periodo que getAll.
      if (autorizacionKeys.length > 0) {
        const ex = sqlStatusOAutorizacion('cm.status', statusLista, sqlExisteCaraConAutorizacion(
          autorizacionKeys,
          'ct.id_propuesta',
          periodoDesdeFiltro(rangoPeriodo ?? (filterFechaInicio && filterFechaFin ? { inicio: filterFechaInicio, fin: filterFechaFin } : null), yearInicio, yearFin),
        ));
        conditions.push(ex.sql);
        params.push(...(ex.params as (string | number)[]));
      }

      // Visibility filter
      const userId = req.user?.userId;
      const userRol = req.user?.rol || '';
      if (userId && !hasFullVisibility(userRol)) {
        const teamIds = hasTeamVisibility(userRol) ? await getTeamMemberIds(prisma, userId) : undefined;
        const visibleIds = await getVisibleCampanaIds(prisma, userId, teamIds);
        if (visibleIds.length === 0) {
          res.json({ success: true, data: [] });
          return;
        }
        const visiblePh = visibleIds.map(() => '?').join(',');
        conditions.push(`cm.id IN (${visiblePh})`);
        params.push(...visibleIds);
      }

      const whereClause = conditions.join(' AND ');

      // 1. Get campaign IDs matching filters (capped at 200 to prevent timeout)
      const idsQuery = `
        SELECT cm.id
        FROM campania cm
        LEFT JOIN cliente cl ON cm.cliente_id = cl.id
        LEFT JOIN cotizacion ct ON ct.id = cm.cotizacion_id
        LEFT JOIN propuesta pr ON pr.id = ct.id_propuesta
        LEFT JOIN solicitud s ON s.id = pr.solicitud_id
        WHERE ${whereClause}
        ORDER BY cm.id DESC
        LIMIT 1000
      `;
      const idsResult = await prisma.$queryRawUnsafe<{ id: number }[]>(idsQuery, ...params);
      const campaignIds = idsResult.map(r => Number(r.id));

      if (campaignIds.length === 0) {
        res.json({ success: true, data: [] });
        return;
      }

      const cmIdPh = campaignIds.map(() => '?').join(',');

      // 2. Single bulk query: campaigns + inventory (all in one)
      const bulkQuery = `
        SELECT
          cm.id AS campana_id,
          cm.nombre AS campana_nombre,
          cm.status AS campana_status,
          cm.fecha_inicio AS campana_fecha_inicio,
          cm.fecha_fin AS campana_fecha_fin,
          COALESCE(cl.T2_U_Marca, cl.T0_U_Cliente, cl.T0_U_RazonSocial, '') AS anunciante,
          cl.CUIC AS cuic,
          COALESCE(pr.inversion, 0) AS inversion,
          cm.id AS aps_global,
          s.nombre_usuario AS vendedor,
          COALESCE(ct.tipo_periodo, 'catorcena') AS tipo_periodo,
          pr.descripcion,

          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') as rsv_ids,
          -- Des-agrupado: cada cara sale con su codigo_unico real y su Flujo/Contraflujo
          -- (antes se fusionaban los muebles completos en "BASE_completo_CIUDAD" / 'Completo').
          MIN(i.codigo_unico) as codigo_unico,
          MIN(i.tipo_de_cara) as tipo_de_cara,
          MIN(i.mueble) as mueble,
          MIN(i.plaza) as plaza,
          MIN(i.estado) as estado,
          MIN(i.tradicional_digital) as tradicional_digital,
          MIN(i.tarifa_publica) as tarifa_publica,
          MAX(rsv.archivo) as archivo,
          MAX(rsv.estatus) as estatus_reserva,
          MAX(rsv.APS) as aps,
          COALESCE(rsv.grupo_completo_id, rsv.id) as grupo_completo_id,
          MAX(sc.id) AS solicitud_caras_id,
          MAX(sc.articulo) as articulo,
          MAX(sc.tipo) as tipo_medio,
          MAX(sc.inicio_periodo) as inicio_periodo,
          MAX(sc.fin_periodo) as fin_periodo,
          CAST(COUNT(DISTINCT rsv.id) AS UNSIGNED) AS caras_totales,
          MAX(rsv.arte_aprobado) as arte_aprobado,
          MIN(rsv.instalado) as instalado,
          MAX(sc.formato) as formato,
          COALESCE(MAX(sc.tarifa_publica), MIN(i.tarifa_publica), 0) as tarifa_publica_sc,
          COALESCE(MAX(sc.costo / NULLIF(sc.caras, 0)), 0) as tarifa_bruta_sc,
          MAX(sc.bonificacion) as bonificacion_sc,
          MAX(sc.costo) as renta,
          MAX(sc.cortesia) as cortesia
        FROM campania cm
          INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
          INNER JOIN propuesta pr ON pr.id = ct.id_propuesta
          INNER JOIN solicitud s ON s.id = pr.solicitud_id
          LEFT JOIN cliente cl ON cl.id = cm.cliente_id OR (cl.CUIC = cm.cliente_id AND (s.sap_database IS NULL OR cl.sap_database = s.sap_database))
          INNER JOIN solicitudCaras sc ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL
          INNER JOIN espacio_inventario epIn ON epIn.id = rsv.inventario_id
          INNER JOIN inventarios i ON i.id = epIn.inventario_id
        WHERE cm.id IN (${cmIdPh})
        GROUP BY cm.id, cm.nombre, cm.status, cm.fecha_inicio, cm.fecha_fin,
                 anunciante, cl.CUIC, pr.inversion, ct.id_propuesta,
                 s.nombre_usuario, ct.tipo_periodo, pr.descripcion,
                 rsv.id, sc.id
        ORDER BY cm.nombre, MIN(rsv.id) DESC
      `;

      // 3. IM articles query (inventario_id = 0)
      const imQuery = `
        SELECT
          cm.id AS campana_id,
          cm.nombre AS campana_nombre,
          cm.status AS campana_status,
          cm.fecha_inicio AS campana_fecha_inicio,
          cm.fecha_fin AS campana_fecha_fin,
          COALESCE(cl.T2_U_Marca, cl.T0_U_Cliente, cl.T0_U_RazonSocial, '') AS anunciante,
          cl.CUIC AS cuic,
          COALESCE(pr.inversion, 0) AS inversion,
          cm.id AS aps_global,
          s.nombre_usuario AS vendedor,
          COALESCE(ct.tipo_periodo, 'catorcena') AS tipo_periodo,
          pr.descripcion,

          CONCAT('sc_', sc.id) as rsv_ids,
          sc.articulo as codigo_unico,
          'Impresión' as tipo_de_cara,
          NULL as mueble,
          COALESCE((SELECT inv_pl.plaza FROM inventarios inv_pl WHERE inv_pl.municipio = SUBSTRING_INDEX(sc.ciudad, ',', 1) AND inv_pl.plaza IS NOT NULL LIMIT 1), sc.ciudad) as plaza,
          sc.estados as estado,
          NULL as tradicional_digital,
          NULL as tarifa_publica,
          NULL as archivo,
          'Impresión' as estatus_reserva,
          MAX(rsv.APS) as aps,
          CONCAT('sc_', sc.id) as grupo_completo_id,
          sc.id AS solicitud_caras_id,
          sc.articulo as articulo,
          sc.tipo as tipo_medio,
          sc.inicio_periodo as inicio_periodo,
          sc.fin_periodo as fin_periodo,
          sc.caras AS caras_totales,
          NULL as arte_aprobado,
          0 as instalado,
          sc.formato as formato,
          COALESCE(sc.tarifa_publica, 0) as tarifa_publica_sc,
          COALESCE(sc.costo / NULLIF(sc.caras, 0), 0) as tarifa_bruta_sc,
          sc.bonificacion as bonificacion_sc,
          sc.costo as renta,
          sc.cortesia as cortesia
        FROM campania cm
          INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
          INNER JOIN propuesta pr ON pr.id = ct.id_propuesta
          INNER JOIN solicitud s ON s.id = pr.solicitud_id
          LEFT JOIN cliente cl ON cl.id = cm.cliente_id OR (cl.CUIC = cm.cliente_id AND (s.sap_database IS NULL OR cl.sap_database = s.sap_database))
          INNER JOIN solicitudCaras sc ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL AND rsv.inventario_id = 0
        WHERE cm.id IN (${cmIdPh})
          AND (UPPER(sc.articulo) LIKE 'IM%' OR UPPER(sc.articulo) LIKE 'ESP%' OR UPPER(sc.articulo) LIKE 'ES-%' OR UPPER(sc.articulo) REGEXP '^CF-?[0-9]')
          AND rsv.APS IS NOT NULL AND rsv.APS > 0
        GROUP BY cm.id, cm.nombre, cm.status, cm.fecha_inicio, cm.fecha_fin,
                 anunciante, cl.CUIC, pr.inversion, ct.id_propuesta,
                 s.nombre_usuario, ct.tipo_periodo, pr.descripcion, sc.id
      `;

      // 4. Tareas + catorcenas in parallel
      const tareasQuery = `
        SELECT id, tipo, estatus, ids_reservas, campania_id
        FROM tareas
        WHERE campania_id IN (${cmIdPh})
          AND tipo IN ('Impresión', 'Re-impresión', 'Recepción', 'Programación', 'Instalación', 'Orden de Instalación', 'Orden de Programación')
      `;

      const catorcenasQuery = `
        SELECT numero_catorcena, año as anio_catorcena, fecha_inicio, fecha_fin
        FROM catorcenas ORDER BY fecha_inicio
      `;

      // 5. Campaigns without inventory (for rows with no APS)
      const campInfoQuery = `
        SELECT
          cm.id AS campana_id,
          cm.nombre AS campana_nombre,
          cm.status AS campana_status,
          cm.fecha_inicio AS campana_fecha_inicio,
          cm.fecha_fin AS campana_fecha_fin,
          COALESCE(cl.T2_U_Marca, cl.T0_U_Cliente, cl.T0_U_RazonSocial, '') AS anunciante,
          cl.CUIC AS cuic,
          COALESCE(pr.inversion, 0) AS inversion,
          cm.id AS aps_global,
          s.nombre_usuario AS vendedor,
          COALESCE(ct.tipo_periodo, 'catorcena') AS tipo_periodo,
          pr.descripcion,
          cat_ini.numero_catorcena AS catorcena_inicio_num,
          cat_ini.año AS catorcena_inicio_anio,
          cat_fin.numero_catorcena AS catorcena_fin_num,
          cat_fin.año AS catorcena_fin_anio,
          cat_content.catorcenas_con_contenido
        FROM campania cm
          INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
          INNER JOIN propuesta pr ON pr.id = ct.id_propuesta
          INNER JOIN solicitud s ON s.id = pr.solicitud_id
          LEFT JOIN cliente cl ON cl.id = cm.cliente_id OR (cl.CUIC = cm.cliente_id AND (s.sap_database IS NULL OR cl.sap_database = s.sap_database))
          LEFT JOIN catorcenas cat_ini ON cm.fecha_inicio BETWEEN cat_ini.fecha_inicio AND cat_ini.fecha_fin
          LEFT JOIN catorcenas cat_fin ON cm.fecha_fin BETWEEN cat_fin.fecha_inicio AND cat_fin.fecha_fin
          LEFT JOIN (
            SELECT
              ct_c.id AS cotizacion_id,
              GROUP_CONCAT(DISTINCT CONCAT(cat_c.numero_catorcena, ':', cat_c.año) ORDER BY cat_c.año, cat_c.numero_catorcena SEPARATOR ',') AS catorcenas_con_contenido
            FROM solicitudCaras sc_c
            INNER JOIN cotizacion ct_c ON sc_c.idquote = CAST(ct_c.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
            INNER JOIN catorcenas cat_c ON sc_c.inicio_periodo <= cat_c.fecha_fin AND sc_c.fin_periodo >= cat_c.fecha_inicio
            WHERE ct_c.id IN (SELECT cotizacion_id FROM campania WHERE id IN (${cmIdPh}))
            GROUP BY ct_c.id
          ) cat_content ON cat_content.cotizacion_id = ct.id
        WHERE cm.id IN (${cmIdPh})
      `;

      // Queries livianas primero (secuencial para no saturar conexiones)
      const catorcenasArr = await prisma.$queryRawUnsafe<any[]>(catorcenasQuery);
      const tareasArr = await prisma.$queryRawUnsafe<any[]>(tareasQuery, ...campaignIds);
      const campInfoArr = await prisma.$queryRawUnsafe<any[]>(campInfoQuery, ...campaignIds, ...campaignIds);

      // Inventario en batches secuenciales (1 query a la vez para no saturar conexiones)
      const BATCH_SIZE = 30;
      const inventarioArr: any[] = [];
      const imArr: any[] = [];
      for (let i = 0; i < campaignIds.length; i += BATCH_SIZE) {
        const batch = campaignIds.slice(i, i + BATCH_SIZE);
        const batchPh = batch.map(() => '?').join(',');
        const batchBulkQuery = bulkQuery.replace(`cm.id IN (${cmIdPh})`, `cm.id IN (${batchPh})`);
        const batchInv = await prisma.$queryRawUnsafe<any[]>(batchBulkQuery, ...batch);
        inventarioArr.push(...batchInv);
      }
      for (let i = 0; i < campaignIds.length; i += BATCH_SIZE) {
        const batch = campaignIds.slice(i, i + BATCH_SIZE);
        const batchPh = batch.map(() => '?').join(',');
        const batchImQuery = imQuery.replace(new RegExp(`cm\\.id IN \\(${cmIdPh.replace(/\?/g, '\\?')}\\)`, 'g'), `cm.id IN (${batchPh})`);
        const batchIm = await prisma.$queryRawUnsafe<any[]>(batchImQuery, ...batch);
        imArr.push(...batchIm);
      }

      // Index tareas by reserva_id
      const impresionByReserva = new Map<number, any>();
      const recepcionByReserva = new Map<number, any>();
      const programacionByReserva = new Map<number, any>();
      const instalacionByReserva = new Map<number, any>();
      for (const tarea of tareasArr) {
        if (!tarea.ids_reservas) continue;
        const ids = String(tarea.ids_reservas).split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n));
        const map = (tarea.tipo === 'Impresión' || tarea.tipo === 'Re-impresión') ? impresionByReserva
                  : (tarea.tipo === 'Programación' || tarea.tipo === 'Orden de Programación') ? programacionByReserva
                  : (tarea.tipo === 'Instalación' || tarea.tipo === 'Orden de Instalación') ? instalacionByReserva
                  : recepcionByReserva;
        for (const rsvId of ids) map.set(rsvId, tarea);
      }

      // Catorcena ranges for binary search
      const catorcenaRanges = catorcenasArr.map((cat: any) => ({
        inicio: new Date(cat.fecha_inicio).getTime(),
        fin: new Date(cat.fecha_fin).getTime(),
        numero_catorcena: cat.numero_catorcena,
        anio_catorcena: cat.anio_catorcena,
      }));

      function findCatorcena(fecha: Date) {
        const ts = fecha.getTime();
        let lo = 0, hi = catorcenaRanges.length - 1, result = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (catorcenaRanges[mid].inicio <= ts) { result = mid; lo = mid + 1; } else { hi = mid - 1; }
        }
        if (result >= 0 && ts <= catorcenaRanges[result].fin) return catorcenaRanges[result];
        return null;
      }

      // Process estatus_arte + catorcena for each inventory row
      const combinedArr = [...inventarioArr, ...imArr];
      const inventarioConEstatus = combinedArr.map((row: any) => {
        const isIM = String(row.rsv_ids).startsWith('sc_');
        const rsvIds = isIM ? [] : String(row.rsv_ids).split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n));
        const tImpresion = rsvIds.map(id => impresionByReserva.get(id)).find(Boolean);
        const tRecepcion = rsvIds.map(id => recepcionByReserva.get(id)).find(Boolean);
        const tProgramacion = rsvIds.map(id => programacionByReserva.get(id)).find(Boolean);

        let estatus_arte: string;
        if (isIM) estatus_arte = 'Impresión';
        else if (Number(row.instalado) === 1) estatus_arte = 'Instalado';
        else if (tRecepcion && (tRecepcion.estatus === 'Completado' || tRecepcion.estatus === 'Atendido')) estatus_arte = 'Artes Recibidos';
        else if ((tImpresion && (tImpresion.estatus === 'Activo' || tImpresion.estatus === 'Atendido' || tImpresion.estatus === 'Completado')) ||
                 (tProgramacion && (tProgramacion.estatus === 'Activo' || tProgramacion.estatus === 'Atendido' || tProgramacion.estatus === 'Completado'))) {
          estatus_arte = 'En Impresion';
        }
        else if (String(row.arte_aprobado || '').trim().toLowerCase() === 'aprobado') estatus_arte = 'Artes Aprobados';
        else if (row.archivo != null && row.archivo !== '') estatus_arte = 'Revision Artes';
        else estatus_arte = 'Carga Artes';

        let numero_catorcena = null, anio_catorcena = null;
        if (row.inicio_periodo) {
          const cat = findCatorcena(new Date(row.inicio_periodo));
          if (cat) { numero_catorcena = cat.numero_catorcena; anio_catorcena = cat.anio_catorcena; }
        }

        return { ...row, estatus_arte, numero_catorcena, anio_catorcena, caras_totales: Number(row.caras_totales) };
      });

      // Recalcular inversión por catorcena filtrada (igual que getAll)
      if (filterFechaInicio && filterFechaFin && campInfoArr.length > 0) {
        const propuestaIds = campInfoArr.map((c: any) => Number(c.aps_global)).filter(Boolean);
        if (propuestaIds.length > 0) {
          const phInv = propuestaIds.map(() => '?').join(',');
          const inversionData = await prisma.$queryRawUnsafe<any[]>(`
            SELECT pr.id as propuesta_id, COALESCE(SUM(sc.costo), 0) as inversion_filtrada
            FROM propuesta pr
            LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
              AND sc.inicio_periodo <= ?
              AND sc.fin_periodo >= ?
            WHERE pr.id IN (${phInv})
            GROUP BY pr.id
          `, filterFechaFin, filterFechaInicio, ...propuestaIds);
          const invMap = new Map(inversionData.map((p: any) => [Number(p.propuesta_id), Number(p.inversion_filtrada)]));
          campInfoArr.forEach((c: any) => {
            const filtered = invMap.get(Number(c.aps_global));
            if (filtered !== undefined) c.inversion = filtered;
          });
          // También actualizar inversión en inventarioConEstatus
          inventarioConEstatus.forEach((r: any) => {
            const filtered = invMap.get(Number(r.aps_global));
            if (filtered !== undefined) r.inversion = filtered;
          });
        }
      }

      // Build campaign info map (for campaigns without inventory)
      const campInfoMap = new Map<number, any>();
      campInfoArr.forEach((c: any) => campInfoMap.set(Number(c.campana_id), c));

      // Campaigns that have inventory
      const campaignsWithInv = new Set(inventarioConEstatus.map((r: any) => Number(r.campana_id)));

      // Serialize
      const result = serializeBigInt({
        inventarios: inventarioConEstatus,
        campaignInfo: campInfoArr,
        campaignsWithInventory: [...campaignsWithInv],
      });

      res.json({ success: true, data: result });
    } catch (error) {
      console.error('Error en getExportLayout:', error);
      const message = error instanceof Error ? error.message : 'Error al exportar layout';
      res.status(500).json({ success: false, error: message });
    }
  }

  async addComment(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { contenido } = req.body;
      const userId = req.user?.userId || 0;
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = parseInt(id);

      // UNA SOLA consulta para obtener toda la info necesaria
      const [campanaInfo] = await prisma.$queryRaw<{
        campana_id: number;
        campana_nombre: string | null;
        solicitud_id: number | null;
        propuesta_id: number | null;
        propuesta_id_asignado: string | null;
        solicitud_usuario_id: number | null;
      }[]>`
        SELECT
          cm.id as campana_id,
          cm.nombre as campana_nombre,
          s.id as solicitud_id,
          p.id as propuesta_id,
          p.id_asignado as propuesta_id_asignado,
          s.usuario_id as solicitud_usuario_id
        FROM campania cm
        LEFT JOIN cotizacion c ON cm.cotizacion_id = c.id
        LEFT JOIN propuesta p ON c.id_propuesta = p.id
        LEFT JOIN solicitud s ON p.solicitud_id = s.id
        WHERE cm.id = ${campanaId}
        LIMIT 1
      `;

      if (!campanaInfo) {
        res.status(404).json({ success: false, error: 'Campaña no encontrada' });
        return;
      }

      const solicitudId = campanaInfo.solicitud_id || 0;

      // Crear el comentario
      const comentario = await prisma.comentarios.create({
        data: {
          autor_id: userId,
          comentario: contenido,
          creado_en: new Date(),
          solicitud_id: solicitudId,
          campania_id: campanaId,
          origen: 'campana',
        },
      });

      // Emitir evento de socket para actualizar en tiempo real
      emitToCampana(campanaId, SOCKET_EVENTS.CAMPANA_COMENTARIO_CREADO, {
        campanaId,
        comentario: {
          id: comentario.id,
          autor_id: comentario.autor_id,
          autor_nombre: userName,
          autor_foto: null, // Se obtiene del cache del frontend
          contenido: comentario.comentario,
          fecha: comentario.creado_en,
        },
      });

      // Responder inmediatamente al cliente
      res.status(201).json({
        success: true,
        data: {
          id: comentario.id,
          autor_id: comentario.autor_id,
          contenido: comentario.comentario,
          fecha: comentario.creado_en,
          solicitud_id: comentario.solicitud_id,
        },
      });

      // Crear notificaciones en background (no bloquea la respuesta)
      setImmediate(async () => {
        try {
          const involucrados = new Set<number>();

          // Agregar usuarios asignados de la propuesta
          if (campanaInfo.propuesta_id_asignado) {
            campanaInfo.propuesta_id_asignado.split(',').forEach(id => {
              const parsed = parseInt(id.trim());
              if (!isNaN(parsed) && parsed !== userId) {
                involucrados.add(parsed);
              }
            });
          }

          // Agregar creador de la solicitud
          if (campanaInfo.solicitud_usuario_id && campanaInfo.solicitud_usuario_id !== userId) {
            involucrados.add(campanaInfo.solicitud_usuario_id);
          }

          if (involucrados.size === 0) return;

          const nombreCampana = campanaInfo.campana_nombre || 'Sin nombre';
          const tituloNotificacion = `Nuevo comentario en campaña #${campanaId} - ${nombreCampana}`;
          const descripcionNotificacion = `${userName} comentó: ${contenido.substring(0, 100)}${contenido.length > 100 ? '...' : ''}`;
          const now = new Date();
          const fechaFin = new Date(now.getTime() + 24 * 60 * 60 * 1000);

          // Crear todas las notificaciones en paralelo
          await Promise.all(
            Array.from(involucrados).map(responsableId =>
              prisma.tareas.create({
                data: {
                  titulo: tituloNotificacion,
                  descripcion: descripcionNotificacion,
                  tipo: 'Notificación',
                  categoria: 'comentario',
                  estatus: 'Pendiente',
                  id_responsable: responsableId,
                  id_solicitud: solicitudId.toString(),
                  id_propuesta: campanaInfo.propuesta_id?.toString() || '',
                  campania_id: campanaId,
                  fecha_inicio: now,
                  fecha_fin: fechaFin,
                  responsable: '',
                  asignado: userName,
                  id_asignado: userId.toString(),
                },
              })
            )
          );
        } catch (err) {
          console.error('Error creando notificaciones de comentario:', err);
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al agregar comentario';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async removeAPS(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { reservaIds, solicitudCarasIds } = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = id ? parseInt(id) : null;

      // reservaIds: reservas normales (una fila puede agrupar varias). solicitudCarasIds:
      // items IM (Impresión) que en la lista van como "sc_<caraId>" y NO tienen rsv id
      // directo → se limpian por cara. Antes solo se aceptaba reservaIds y el front
      // hacía parseInt() sobre "sc_..."/"a,b,c" → NaN / se perdían ids (ticket 80531/80969).
      const rIds = Array.isArray(reservaIds) ? reservaIds.map(Number).filter(n => Number.isFinite(n)) : [];
      const scIds = Array.isArray(solicitudCarasIds) ? solicitudCarasIds.map(Number).filter(n => Number.isFinite(n)) : [];

      if (rIds.length === 0 && scIds.length === 0) {
        res.status(400).json({
          success: false,
          error: 'Se requiere reservaIds o solicitudCarasIds',
        });
        return;
      }

      console.log('removeAPS - reservaIds:', rIds, '| solicitudCarasIds:', scIds);

      let totalAffected = 0;

      // ODC que tocan estas reservas, para poner al día lo facturado y sus tareas.
      const filtrosOdc: Prisma.Sql[] = [];
      if (rIds.length > 0) {
        filtrosOdc.push(Prisma.sql`id IN (${Prisma.join(rIds)})`);
        filtrosOdc.push(Prisma.sql`grupo_completo_id IN (SELECT g.grupo_completo_id FROM reservas g WHERE g.id IN (${Prisma.join(rIds)}) AND g.grupo_completo_id IS NOT NULL)`);
      }
      if (scIds.length > 0) filtrosOdc.push(Prisma.sql`solicitudCaras_id IN (${Prisma.join(scIds)})`);
      const odcAfectadas = (await prisma.$queryRaw<{ APS: number }[]>`
        SELECT DISTINCT APS FROM reservas WHERE APS > 0 AND (${Prisma.join(filtrosOdc, ' OR ')})`).map(r => Number(r.APS));

      // Reservas normales (por id) + su grupo_completo.
      if (rIds.length > 0) {
        const placeholders = rIds.map(() => '?').join(',');
        const grupos = await prisma.$queryRawUnsafe<{ grupo_completo_id: number }[]>(
          `SELECT DISTINCT grupo_completo_id FROM reservas WHERE id IN (${placeholders}) AND grupo_completo_id IS NOT NULL`,
          ...rIds
        );
        const grupoIds = grupos.map(g => g.grupo_completo_id);

        const affDirect = await prisma.$executeRawUnsafe(
          `UPDATE reservas SET APS = NULL WHERE id IN (${placeholders})`, ...rIds);
        totalAffected += Number(affDirect) || 0;

        if (grupoIds.length > 0) {
          const grupoPlaceholders = grupoIds.map(() => '?').join(',');
          const affGrupos = await prisma.$executeRawUnsafe(
            `UPDATE reservas SET APS = NULL WHERE grupo_completo_id IN (${grupoPlaceholders})`, ...grupoIds);
          totalAffected += Number(affGrupos) || 0;
        }
      }

      // IM (Impresión) / items sin rsv id directo: limpiar APS por cara.
      if (scIds.length > 0) {
        const scPlaceholders = scIds.map(() => '?').join(',');
        const affSc = await prisma.$executeRawUnsafe(
          `UPDATE reservas SET APS = NULL WHERE solicitudCaras_id IN (${scPlaceholders}) AND APS IS NOT NULL`,
          ...scIds);
        totalAffected += Number(affSc) || 0;
      }
      console.log('removeAPS - filas afectadas:', totalAffected);

      // Best-effort: las reservas ya quedaron sin ODC; un fallo aquí no debe
      // reportarse como si no se hubiera quitado.
      if (campanaId && odcAfectadas.length > 0) {
        await sincronizarOdcCampania(campanaId, { id: userId || 0, nombre: userName })
          .catch(e => console.error('removeAPS - no se actualizaron las tareas de ODC:', e));
        await quitarFacturadasSinReservas(campanaId, odcAfectadas)
          .catch(e => console.error('removeAPS - no se actualizó lo facturado:', e));
      }

      // Crear notificaciones para usuarios involucrados
      if (campanaId) {
        const campana = await prisma.campania.findUnique({
          where: { id: campanaId },
          select: CAMPANIA_SAFE_SELECT,
        });

        if (campana?.cotizacion_id) {
          const cotizacion = await prisma.cotizacion.findUnique({
            where: { id: campana.cotizacion_id },
          });

          if (cotizacion?.id_propuesta) {
            const propuesta = await prisma.propuesta.findUnique({
              where: { id: cotizacion.id_propuesta },
            });

            if (propuesta?.id_asignado) {
              const involucrados = new Set<number>();
              propuesta.id_asignado.split(',').forEach(idStr => {
                const parsed = parseInt(idStr.trim());
                if (!isNaN(parsed) && parsed !== userId) {
                  involucrados.add(parsed);
                }
              });

              const now = new Date();
              for (const responsableId of involucrados) {
                await prisma.tareas.create({
                  data: {
                    titulo: 'ODC removida de reservas',
                    descripcion: `${userName} ha removido ODC de ${totalAffected} reserva(s) en la campaña "${campana.nombre || campanaId}"`,
                    tipo: 'Notificación',
                    estatus: 'Pendiente',
                    id_responsable: responsableId,
                    asignado: userName,
                    id_asignado: userId?.toString() || '',
                    id_solicitud: propuesta.solicitud_id?.toString() || '',
                    id_propuesta: propuesta.id.toString(),
                    campania_id: campanaId,
                    fecha_inicio: now,
                    fecha_fin: now,
                  },
                });
              }

              // Registrar en historial
              await prisma.historial.create({
                data: {
                  tipo: 'Campaña',
                  ref_id: campanaId,
                  accion: 'Remoción de ODC',
                  fecha_hora: now,
                  detalles: `${userName} removió ODC de ${totalAffected} reserva(s)`,
                },
              });
            }
          }
        }
      }

      res.json({
        success: true,
        data: {
          message: `ODC eliminada de ${totalAffected} reserva(s)`,
          affected: totalAffected,
        },
      });
    } catch (error) {
      console.error('Error en removeAPS:', error);
      const message = error instanceof Error ? error.message : 'Error al quitar ODC';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getInventarioConArte(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      console.log('Fetching inventario con arte for campana:', campanaId);

      const query = `
        SELECT
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') as rsv_ids,

          MIN(inv.id) AS id,
          MIN(inv.codigo_unico) AS codigo_unico,
          MIN(inv.ubicacion) AS ubicacion,
          MIN(inv.tipo_de_cara) AS tipo_de_cara,
          MIN(inv.cara) AS cara,
          MIN(inv.mueble) AS mueble,
          MIN(inv.latitud) AS latitud,
          MIN(inv.longitud) AS longitud,
          MIN(inv.plaza) AS plaza,
          MIN(inv.estado) AS estado,
          MIN(inv.municipio) AS municipio,
          MIN(inv.mueble) AS tipo_de_mueble,
          MIN(inv.ancho) AS ancho,
          MIN(inv.alto) AS alto,
          MIN(inv.nivel_socioeconomico) AS nivel_socioeconomico,
          MAX(sc.tarifa_publica) AS tarifa_publica,
          MIN(inv.tradicional_digital) AS tradicional_digital,

          CASE
            WHEN COUNT(DISTINCT inv.id) > 1 AND MAX(rsv.grupo_completo_id) IS NOT NULL
            THEN CONCAT(
              SUBSTRING_INDEX(MIN(inv.codigo_unico), '_', 1),
              '_completo_',
              SUBSTRING_INDEX(MIN(inv.codigo_unico), '_', -1)
            )
            ELSE MIN(inv.codigo_unico)
          END as codigo_unico_display,

          CASE
            WHEN COUNT(DISTINCT inv.id) > 1 AND MAX(rsv.grupo_completo_id) IS NOT NULL
            THEN 'Completo'
            ELSE MIN(inv.tipo_de_cara)
          END as tipo_de_cara_display,

          MAX(rsv.archivo) AS archivo,
          MAX(at_grp.artes_all) AS artes_multiples,
          MAX(at_grp.artes_detalle) AS artes_detalle,

          GROUP_CONCAT(DISTINCT epIn.id ORDER BY epIn.id SEPARATOR ',') AS epInId,

          MAX(rsv.estatus) AS estatus,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') AS rsvId,
          MAX(rsv.arte_aprobado) AS arte_aprobado,
          MAX(sc.id) AS solicitudCarasId,
          MAX(sc.id) AS grupo,
          MAX(sc.inicio_periodo) AS inicio_periodo,
          MAX(sc.fin_periodo) AS fin_periodo,
          MAX(rsv.comentario_rechazo) AS comentario_rechazo,
          MAX(rsv.instalado) AS instalado,
          MAX(rsv.APS) AS APS,
          MAX(rsv.tarea) AS tarea,

          MAX(CASE
            WHEN rsv.tarea IS NOT NULL AND rsv.tarea != '' THEN rsv.tarea
            ELSE rsv.estatus
          END) AS status_mostrar,

          COUNT(DISTINCT rsv.id) AS caras_totales,

          MAX(sol.IMU) AS IMU,

          MAX(sc.articulo) AS articulo,
          MAX(sc.tipo) AS tipo_medio,
          MAX(cat.numero_catorcena) AS numero_catorcena,
          MAX(cat.año) AS anio_catorcena,
          COALESCE(MAX(rsv.grupo_completo_id), MIN(inv.id)) as grupo_completo_id

        FROM inventarios inv
          INNER JOIN espacio_inventario epIn ON inv.id = epIn.inventario_id
          INNER JOIN reservas rsv ON epIn.id = rsv.inventario_id
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          LEFT JOIN propuesta pr ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
          LEFT JOIN solicitud sol ON sol.id = pr.solicitud_id
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
          LEFT JOIN (
            SELECT id_reserva,
                   GROUP_CONCAT(DISTINCT archivo ORDER BY spot SEPARATOR '||') as artes_all,
                   CAST(
                     JSON_ARRAYAGG(
                       JSON_OBJECT(
                         'archivo', archivo,
                         'nota', COALESCE(nota, ''),
                         'spot', spot,
                         'nombre_arte', nombre_arte,
                         'estatus_operaciones', estatus_operaciones,
                         'nombre_generico', nombre_generico
                       )
                     ) AS CHAR
                   ) as artes_detalle
            FROM artes_tradicionales
            GROUP BY id_reserva
          ) at_grp ON at_grp.id_reserva = rsv.id
        WHERE
          cm.id = ?
          AND rsv.deleted_at IS NULL
          AND sc.inicio_periodo <= cm.fecha_fin
          AND sc.fin_periodo >= cm.fecha_inicio
          AND rsv.APS IS NOT NULL
          AND rsv.APS > 0
          AND (
            (rsv.archivo IS NOT NULL AND rsv.archivo != '')
            OR EXISTS (
              SELECT 1
              FROM imagenes_digitales imDig
              WHERE imDig.id_reserva = rsv.id
              LIMIT 1
            )
          )
        GROUP BY COALESCE(rsv.grupo_completo_id, rsv.id), sc.id
        ORDER BY MIN(rsv.id) DESC
      `;

      const inventario = await prisma.$queryRawUnsafe(query, campanaId);

      console.log('Inventario con arte result count:', Array.isArray(inventario) ? inventario.length : 0);

      // Evitar stringify/parse en payloads grandes (puede agotar heap en producción).
      // Solo convertimos BigInt en columnas del resultado.
      const inventarioSerializable = Array.isArray(inventario)
        ? inventario.map((row) => {
            const normalized: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
              normalized[key] = typeof value === 'bigint' ? Number(value) : value;
            }
            return normalized;
          })
        : inventario;

      res.json({
        success: true,
        data: inventarioSerializable,
      });
    } catch (error) {
      console.error('Error en getInventarioConArte:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener inventario con arte';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getHistorial(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      // Obtener la campaña para conseguir el id_propuesta
      const campana = await prisma.campania.findUnique({
        where: { id: campanaId },
        select: CAMPANIA_SAFE_SELECT,
      });

      if (!campana) {
        res.status(404).json({ success: false, error: 'Campaña no encontrada' });
        return;
      }

      // Obtener id_propuesta desde cotizacion
      let propuestaId: number | null = null;

      if (campana.cotizacion_id) {
        const cotizacion = await prisma.cotizacion.findUnique({
          where: { id: campana.cotizacion_id },
        });
        if (cotizacion?.id_propuesta) {
          propuestaId = cotizacion.id_propuesta;
        }
      }

      if (!propuestaId) {
        res.json({ success: true, data: [] });
        return;
      }

      // Obtener historial donde ref_id = id_propuesta (como en Retool)
      const historial = await prisma.historial.findMany({
        where: {
          ref_id: propuestaId,
        },
        orderBy: { fecha_hora: 'asc' },
      });

      const historialSerializable = serializeBigInt(historial);

      res.json({
        success: true,
        data: historialSerializable,
      });
    } catch (error) {
      console.error('Error en getHistorial:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener historial';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // ============================================================================
  // ENDPOINTS PARA GESTION DE ARTES
  // ============================================================================

  /**
   * Obtener inventario SIN arte asignado (para tab "Subir Artes")
   * Muestra items donde archivo IS NULL
   */
  async getInventarioSinArte(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);
      // Si se pasa ?includeWithoutAps=true, devolvemos tambien items que aun
      // no tienen APS asignado (para el preview de Versionario Artes, donde
      // queremos mostrar tambien circuitos pendientes de asignacion APS).
      const includeWithoutAps = String(req.query.includeWithoutAps || '').toLowerCase() === 'true';
      // Modo agrupado por circuito (sc.id): devuelve ~1 fila por circuito en vez
      // de 1 por reserva. Solo lo usa el Versionario de Artes (que de todos modos
      // re-agrupa por sc.id). Agrupamos por sc.id + campos de estatus para que el
      // desglose de estatus se mantenga exacto (front lo pondera por caras_totales).
      const grouped = String(req.query.grouped || '').toLowerCase() === 'true';
      console.log('Fetching inventario sin arte for campana:', campanaId, '| includeWithoutAps:', includeWithoutAps, '| grouped:', grouped);

      const apsFilter = includeWithoutAps ? '' : `
          AND rsv.APS IS NOT NULL
          AND rsv.APS > 0`;

      const groupedQuery = `
        SELECT
          MAX(sc.id) AS grupo,
          MAX(sc.id) AS solicitudCarasId,
          MIN(inv.id) AS id,
          MIN(inv.codigo_unico) AS codigo_unico,
          MIN(inv.ubicacion) AS ubicacion,
          MIN(inv.tipo_de_cara) AS tipo_de_cara,
          MIN(inv.cara) AS cara,
          CASE WHEN COUNT(DISTINCT inv.mueble) > 1 THEN 'Varios' ELSE MIN(inv.mueble) END AS mueble,
          MIN(inv.latitud) AS latitud,
          MIN(inv.longitud) AS longitud,
          CASE WHEN COUNT(DISTINCT inv.plaza) > 1 THEN 'Varios' ELSE MIN(inv.plaza) END AS plaza,
          MIN(inv.estado) AS estado,
          MIN(inv.municipio) AS municipio,
          CASE WHEN COUNT(DISTINCT inv.mueble) > 1 THEN 'Varios' ELSE MIN(inv.mueble) END AS tipo_de_mueble,
          MIN(inv.ancho) AS ancho,
          MIN(inv.alto) AS alto,
          MIN(inv.nivel_socioeconomico) AS nivel_socioeconomico,
          MAX(sc.tarifa_publica) AS tarifa_publica,
          MIN(inv.tradicional_digital) AS tradicional_digital,
          MIN(inv.codigo_unico) as codigo_unico_display,
          MIN(inv.tipo_de_cara) as tipo_de_cara_display,
          NULL AS archivo,
          NULL AS epInId,
          MAX(rsv.estatus) AS estatus,
          NULL AS espacio,
          MAX(sc.inicio_periodo) AS inicio_periodo,
          MIN(sc.fin_periodo) AS fin_periodo,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') AS rsvId,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') AS rsv_id,
          GROUP_CONCAT(DISTINCT rsv.APS ORDER BY rsv.APS SEPARATOR ',') AS APS,
          MAX(rsv.tarea) AS tarea,
          MAX(rsv.instalado) AS instalado,
          MAX(rsv.arte_aprobado) AS arte_aprobado,
          MAX(CASE WHEN rsv.tarea IS NOT NULL AND rsv.tarea != '' THEN rsv.tarea ELSE rsv.estatus END) AS status_mostrar,
          COUNT(DISTINCT rsv.id) AS caras_totales,
          CASE WHEN COUNT(DISTINCT sc.articulo) > 1 THEN 'Varios' ELSE MAX(sc.articulo) END AS articulo,
          CASE WHEN COUNT(DISTINCT sc.tipo) > 1 THEN 'Varios' ELSE MAX(sc.tipo) END AS tipo_medio,
          MAX(cat.numero_catorcena) AS numero_catorcena,
          MAX(cat.año) AS anio_catorcena,
          MIN(inv.id) as grupo_completo_id
        FROM inventarios inv
          INNER JOIN espacio_inventario epIn ON inv.id = epIn.inventario_id
          INNER JOIN reservas rsv ON epIn.id = rsv.inventario_id
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          LEFT JOIN imagenes_digitales imDig ON imDig.id_reserva = rsv.id
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE
          cm.id = ?
          AND rsv.deleted_at IS NULL
          AND sc.inicio_periodo <= cm.fecha_fin
          AND sc.fin_periodo >= cm.fecha_inicio
          AND rsv.archivo IS NULL
          AND imDig.id_reserva IS NULL${apsFilter}
        GROUP BY sc.id, rsv.tarea, rsv.instalado, rsv.estatus, rsv.arte_aprobado
        ORDER BY MIN(rsv.id) DESC
      `;

      const query = `
        SELECT
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') as rsv_id,
          MIN(inv.id) AS id,
          MIN(inv.codigo_unico) AS codigo_unico,
          MIN(inv.ubicacion) AS ubicacion,
          MIN(inv.tipo_de_cara) AS tipo_de_cara,
          MIN(inv.cara) AS cara,
          MIN(inv.mueble) AS mueble,
          MIN(inv.latitud) AS latitud,
          MIN(inv.longitud) AS longitud,
          MIN(inv.plaza) AS plaza,
          MIN(inv.estado) AS estado,
          MIN(inv.municipio) AS municipio,
          MIN(inv.mueble) AS tipo_de_mueble,
          MIN(inv.ancho) AS ancho,
          MIN(inv.alto) AS alto,
          MIN(inv.nivel_socioeconomico) AS nivel_socioeconomico,
          MAX(sc.tarifa_publica) AS tarifa_publica,
          MIN(inv.tradicional_digital) AS tradicional_digital,
          CASE
            WHEN COUNT(DISTINCT inv.id) > 1 AND MAX(rsv.grupo_completo_id) IS NOT NULL
            THEN CONCAT(SUBSTRING_INDEX(MIN(inv.codigo_unico), '_', 1), '_completo_', SUBSTRING_INDEX(MIN(inv.codigo_unico), '_', -1))
            ELSE MIN(inv.codigo_unico)
          END as codigo_unico_display,
          CASE
            WHEN COUNT(DISTINCT inv.id) > 1 AND MAX(rsv.grupo_completo_id) IS NOT NULL THEN 'Completo'
            ELSE MIN(inv.tipo_de_cara)
          END as tipo_de_cara_display,
          MAX(rsv.archivo) AS archivo,
          GROUP_CONCAT(DISTINCT epIn.id ORDER BY epIn.id SEPARATOR ',') AS epInId,
          MAX(rsv.estatus) AS estatus,
          GROUP_CONCAT(DISTINCT epIn.numero_espacio ORDER BY epIn.numero_espacio SEPARATOR ',') AS espacio,
          MAX(sc.id) AS grupo,
          MAX(sc.inicio_periodo) AS inicio_periodo,
          MAX(sc.fin_periodo) AS fin_periodo,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') AS rsvId,
          MAX(rsv.APS) AS APS,
          COUNT(DISTINCT rsv.id) AS caras_totales,
          MAX(sc.articulo) AS articulo,
          MAX(sc.tipo) AS tipo_medio,
          MAX(cat.numero_catorcena) AS numero_catorcena,
          MAX(cat.año) AS anio_catorcena,
          COALESCE(MAX(rsv.grupo_completo_id), MIN(inv.id)) as grupo_completo_id
        FROM inventarios inv
          INNER JOIN espacio_inventario epIn ON inv.id = epIn.inventario_id
          INNER JOIN reservas rsv ON epIn.id = rsv.inventario_id
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          LEFT JOIN archivos arc ON inv.archivos_id = arc.id
          LEFT JOIN imagenes_digitales imDig ON imDig.id_reserva = rsv.id
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE
          cm.id = ?
          AND rsv.deleted_at IS NULL
          AND sc.inicio_periodo <= cm.fecha_fin
          AND sc.fin_periodo >= cm.fecha_inicio
          AND rsv.archivo IS NULL
          AND imDig.id_reserva IS NULL${apsFilter}
        GROUP BY COALESCE(rsv.grupo_completo_id, rsv.id), sc.id
        ORDER BY MIN(rsv.id) DESC
      `;

      const inventario = await prisma.$queryRawUnsafe(grouped ? groupedQuery : query, campanaId);

      console.log('Inventario sin arte result count:', Array.isArray(inventario) ? inventario.length : 0, grouped ? '(agrupado)' : '');

      const inventarioSerializable = serializeBigInt(inventario);

      res.json({
        success: true,
        data: inventarioSerializable,
      });
    } catch (error) {
      console.error('Error en getInventarioSinArte:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener inventario sin arte';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // BULK para el Versionario de Artes: trae inventario (con arte + sin arte) de
  // VARIAS campañas en UNA sola request usando `cm.id IN (...)`, en vez de 2
  // llamadas por cada campaña. El front lo llama en chunks. Devuelve
  // { [campaniaId]: { conArte: [...], sinArte: [...] } }.
  async getInventarioVersionarioBulk(req: AuthRequest, res: Response): Promise<void> {
    try {
      const idsParam = String(req.query.ids || '');
      const campanaIds = idsParam.split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n));
      if (campanaIds.length === 0) { res.json({ success: true, data: {} }); return; }
      const includeWithoutAps = String(req.query.includeWithoutAps || '').toLowerCase() === 'true';
      const ph = campanaIds.map(() => '?').join(',');
      const apsFilter = includeWithoutAps ? '' : `
          AND rsv.APS IS NOT NULL
          AND rsv.APS > 0`;

      const conArteQuery = `
        SELECT
          cm.id AS campania_id,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') as rsv_ids,
          MIN(inv.id) AS id,
          MIN(inv.codigo_unico) AS codigo_unico,
          MIN(inv.ubicacion) AS ubicacion,
          MIN(inv.tipo_de_cara) AS tipo_de_cara,
          MIN(inv.cara) AS cara,
          MIN(inv.mueble) AS mueble,
          MIN(inv.latitud) AS latitud,
          MIN(inv.longitud) AS longitud,
          MIN(inv.plaza) AS plaza,
          MIN(inv.estado) AS estado,
          MIN(inv.municipio) AS municipio,
          MIN(inv.mueble) AS tipo_de_mueble,
          MIN(inv.ancho) AS ancho,
          MIN(inv.alto) AS alto,
          MIN(inv.nivel_socioeconomico) AS nivel_socioeconomico,
          MAX(sc.tarifa_publica) AS tarifa_publica,
          MIN(inv.tradicional_digital) AS tradicional_digital,
          CASE
            WHEN COUNT(DISTINCT inv.id) > 1 AND MAX(rsv.grupo_completo_id) IS NOT NULL
            THEN CONCAT(SUBSTRING_INDEX(MIN(inv.codigo_unico), '_', 1), '_completo_', SUBSTRING_INDEX(MIN(inv.codigo_unico), '_', -1))
            ELSE MIN(inv.codigo_unico)
          END as codigo_unico_display,
          CASE
            WHEN COUNT(DISTINCT inv.id) > 1 AND MAX(rsv.grupo_completo_id) IS NOT NULL THEN 'Completo'
            ELSE MIN(inv.tipo_de_cara)
          END as tipo_de_cara_display,
          MAX(rsv.archivo) AS archivo,
          MAX(at_grp.artes_all) AS artes_multiples,
          MAX(at_grp.artes_detalle) AS artes_detalle,
          GROUP_CONCAT(DISTINCT epIn.id ORDER BY epIn.id SEPARATOR ',') AS epInId,
          MAX(rsv.estatus) AS estatus,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') AS rsvId,
          MAX(rsv.arte_aprobado) AS arte_aprobado,
          MAX(sc.id) AS solicitudCarasId,
          MAX(sc.id) AS grupo,
          MAX(sc.inicio_periodo) AS inicio_periodo,
          MAX(sc.fin_periodo) AS fin_periodo,
          MAX(rsv.comentario_rechazo) AS comentario_rechazo,
          MAX(rsv.instalado) AS instalado,
          MAX(rsv.APS) AS APS,
          MAX(rsv.tarea) AS tarea,
          MAX(CASE WHEN rsv.tarea IS NOT NULL AND rsv.tarea != '' THEN rsv.tarea ELSE rsv.estatus END) AS status_mostrar,
          COUNT(DISTINCT rsv.id) AS caras_totales,
          MAX(sol.IMU) AS IMU,
          MAX(sc.articulo) AS articulo,
          MAX(sc.tipo) AS tipo_medio,
          MAX(cat.numero_catorcena) AS numero_catorcena,
          MAX(cat.año) AS anio_catorcena,
          COALESCE(MAX(rsv.grupo_completo_id), MIN(inv.id)) as grupo_completo_id
        FROM inventarios inv
          INNER JOIN espacio_inventario epIn ON inv.id = epIn.inventario_id
          INNER JOIN reservas rsv ON epIn.id = rsv.inventario_id
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          LEFT JOIN propuesta pr ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
          LEFT JOIN solicitud sol ON sol.id = pr.solicitud_id
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
          LEFT JOIN (
            SELECT id_reserva,
                   GROUP_CONCAT(DISTINCT archivo ORDER BY spot SEPARATOR '||') as artes_all,
                   CAST(
                     JSON_ARRAYAGG(
                       JSON_OBJECT('archivo', archivo, 'nota', COALESCE(nota, ''), 'spot', spot, 'nombre_arte', nombre_arte, 'estatus_operaciones', estatus_operaciones, 'nombre_generico', nombre_generico)
                     ) AS CHAR
                   ) as artes_detalle
            FROM artes_tradicionales
            GROUP BY id_reserva
          ) at_grp ON at_grp.id_reserva = rsv.id
        WHERE
          cm.id IN (${ph})
          AND rsv.deleted_at IS NULL
          AND sc.inicio_periodo <= cm.fecha_fin
          AND sc.fin_periodo >= cm.fecha_inicio
          AND rsv.APS IS NOT NULL
          AND rsv.APS > 0
          AND (
            (rsv.archivo IS NOT NULL AND rsv.archivo != '')
            OR EXISTS (SELECT 1 FROM imagenes_digitales imDig WHERE imDig.id_reserva = rsv.id LIMIT 1)
          )
        GROUP BY cm.id, COALESCE(rsv.grupo_completo_id, rsv.id), sc.id
        ORDER BY MIN(rsv.id) DESC
      `;

      // sinArte AGRUPADO por circuito (sc.id) + campos de estatus: ~1 fila por
      // circuito en vez de 1 por reserva. Reduce muchísimo el payload del
      // Versionario (que de todos modos re-agrupa por sc.id y pondera el
      // desglose de estatus por caras_totales).
      const sinArteQuery = `
        SELECT
          cm.id AS campania_id,
          MAX(sc.id) AS grupo,
          MAX(sc.id) AS solicitudCarasId,
          MIN(inv.id) AS id,
          MIN(inv.codigo_unico) AS codigo_unico,
          MIN(inv.ubicacion) AS ubicacion,
          MIN(inv.tipo_de_cara) AS tipo_de_cara,
          MIN(inv.cara) AS cara,
          CASE WHEN COUNT(DISTINCT inv.mueble) > 1 THEN 'Varios' ELSE MIN(inv.mueble) END AS mueble,
          MIN(inv.latitud) AS latitud,
          MIN(inv.longitud) AS longitud,
          CASE WHEN COUNT(DISTINCT inv.plaza) > 1 THEN 'Varios' ELSE MIN(inv.plaza) END AS plaza,
          MIN(inv.estado) AS estado,
          MIN(inv.municipio) AS municipio,
          CASE WHEN COUNT(DISTINCT inv.mueble) > 1 THEN 'Varios' ELSE MIN(inv.mueble) END AS tipo_de_mueble,
          MIN(inv.ancho) AS ancho,
          MIN(inv.alto) AS alto,
          MIN(inv.nivel_socioeconomico) AS nivel_socioeconomico,
          MAX(sc.tarifa_publica) AS tarifa_publica,
          MIN(inv.tradicional_digital) AS tradicional_digital,
          MIN(inv.codigo_unico) as codigo_unico_display,
          MIN(inv.tipo_de_cara) as tipo_de_cara_display,
          NULL AS archivo,
          NULL AS epInId,
          MAX(rsv.estatus) AS estatus,
          NULL AS espacio,
          MAX(sc.inicio_periodo) AS inicio_periodo,
          MIN(sc.fin_periodo) AS fin_periodo,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') AS rsvId,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') AS rsv_id,
          GROUP_CONCAT(DISTINCT rsv.APS ORDER BY rsv.APS SEPARATOR ',') AS APS,
          MAX(rsv.tarea) AS tarea,
          MAX(rsv.instalado) AS instalado,
          MAX(rsv.arte_aprobado) AS arte_aprobado,
          MAX(CASE WHEN rsv.tarea IS NOT NULL AND rsv.tarea != '' THEN rsv.tarea ELSE rsv.estatus END) AS status_mostrar,
          COUNT(DISTINCT rsv.id) AS caras_totales,
          CASE WHEN COUNT(DISTINCT sc.articulo) > 1 THEN 'Varios' ELSE MAX(sc.articulo) END AS articulo,
          CASE WHEN COUNT(DISTINCT sc.tipo) > 1 THEN 'Varios' ELSE MAX(sc.tipo) END AS tipo_medio,
          MAX(cat.numero_catorcena) AS numero_catorcena,
          MAX(cat.año) AS anio_catorcena,
          MIN(inv.id) as grupo_completo_id
        FROM inventarios inv
          INNER JOIN espacio_inventario epIn ON inv.id = epIn.inventario_id
          INNER JOIN reservas rsv ON epIn.id = rsv.inventario_id
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          LEFT JOIN imagenes_digitales imDig ON imDig.id_reserva = rsv.id
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE
          cm.id IN (${ph})
          AND rsv.deleted_at IS NULL
          AND sc.inicio_periodo <= cm.fecha_fin
          AND sc.fin_periodo >= cm.fecha_inicio
          AND rsv.archivo IS NULL
          AND imDig.id_reserva IS NULL${apsFilter}
        GROUP BY cm.id, sc.id, rsv.tarea, rsv.instalado, rsv.estatus, rsv.arte_aprobado
        ORDER BY MIN(rsv.id) DESC
      `;

      const [conArteRows, sinArteRows] = await Promise.all([
        prisma.$queryRawUnsafe(conArteQuery, ...campanaIds),
        prisma.$queryRawUnsafe(sinArteQuery, ...campanaIds),
      ]);

      const ser = (rows: unknown): Record<string, unknown>[] =>
        Array.isArray(rows) ? rows.map((row) => {
          const n: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(row as Record<string, unknown>)) n[k] = typeof v === 'bigint' ? Number(v) : v;
          return n;
        }) : [];

      const data: Record<string, { conArte: Record<string, unknown>[]; sinArte: Record<string, unknown>[] }> = {};
      for (const cid of campanaIds) data[cid] = { conArte: [], sinArte: [] };
      for (const row of ser(conArteRows)) { const cid = Number(row.campania_id); if (data[cid]) data[cid].conArte.push(row); }
      for (const row of ser(sinArteRows)) { const cid = Number(row.campania_id); if (data[cid]) data[cid].sinArte.push(row); }

      res.json({ success: true, data });
    } catch (error) {
      console.error('Error en getInventarioVersionarioBulk:', error);
      const message = error instanceof Error ? error.message : 'Error bulk inventario versionario';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Obtener inventario para validación de instalaciones
   * Muestra items que forman parte de una tarea de tipo 'Instalación'
   */
  async getInventarioTestigos(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      console.log('Fetching inventario para instalaciones campana:', campanaId);

      const query = `
        SELECT
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') as rsv_ids,
          MIN(inv.id) AS id,
          MIN(inv.codigo_unico) AS codigo_unico,
          MIN(inv.ubicacion) AS ubicacion,
          MIN(inv.tipo_de_cara) AS tipo_de_cara,
          MIN(inv.cara) AS cara,
          MIN(inv.mueble) AS mueble,
          MIN(inv.latitud) AS latitud,
          MIN(inv.longitud) AS longitud,
          MIN(inv.plaza) AS plaza,
          MIN(inv.estado) AS estado,
          MIN(inv.municipio) AS municipio,
          MIN(inv.ancho) AS ancho,
          MIN(inv.alto) AS alto,
          MAX(sc.tarifa_publica) AS tarifa_publica,
          MIN(inv.tradicional_digital) AS tradicional_digital,
          CASE
            WHEN COUNT(DISTINCT inv.id) > 1 AND MAX(rsv.grupo_completo_id) IS NOT NULL
            THEN CONCAT(SUBSTRING_INDEX(MIN(inv.codigo_unico), '_', 1), '_completo_', SUBSTRING_INDEX(MIN(inv.codigo_unico), '_', -1))
            ELSE MIN(inv.codigo_unico)
          END as codigo_unico_display,
          CASE
            WHEN COUNT(DISTINCT inv.id) > 1 AND MAX(rsv.grupo_completo_id) IS NOT NULL THEN 'Completo'
            ELSE MIN(inv.tipo_de_cara)
          END as tipo_de_cara_display,
          MAX(rsv.archivo) AS archivo,
          MAX(rsv.estatus) AS estatus,
          MAX(rsv.arte_aprobado) AS arte_aprobado,
          MAX(rsv.fecha_testigo) AS fecha_testigo,
          MAX(rsv.imagen_testigo) AS imagen_testigo,
          MAX(rsv.instalado) AS instalado,
          MAX(rsv.tarea) AS tarea,
          MAX(rsv.APS) AS APS,
          MAX(rsv.comentario_rechazo) AS comentario_rechazo,
          MAX(sc.id) AS solicitudCarasId,
          MAX(sc.id) AS grupo,
          MAX(sc.articulo) AS articulo,
          MAX(sc.tipo) AS tipo_medio,
          MAX(sc.inicio_periodo) AS inicio_periodo,
          MAX(sc.fin_periodo) AS fin_periodo,
          MAX(cat.numero_catorcena) AS numero_catorcena,
          MAX(cat.año) AS anio_catorcena,
          COUNT(DISTINCT rsv.id) AS caras_totales,
          COALESCE(MAX(rsv.grupo_completo_id), MIN(inv.id)) as grupo_completo_id,
          MAX(tr.id) AS tarea_instalacion_id,
          MAX(tr.titulo) AS tarea_instalacion_titulo,
          MAX(tr.estatus) AS tarea_instalacion_estatus
        FROM inventarios inv
          INNER JOIN espacio_inventario epIn ON inv.id = epIn.inventario_id
          INNER JOIN reservas rsv ON epIn.id = rsv.inventario_id
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          INNER JOIN tareas tr ON tr.campania_id = cm.id
            AND tr.tipo = 'Instalación'
            AND FIND_IN_SET(rsv.id, REPLACE(tr.ids_reservas, ' ', '')) > 0
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE
          cm.id = ?
          AND rsv.deleted_at IS NULL
          AND sc.inicio_periodo <= cm.fecha_fin
          AND sc.fin_periodo >= cm.fecha_inicio
        GROUP BY COALESCE(rsv.grupo_completo_id, rsv.id), sc.id
        ORDER BY MIN(rsv.id) DESC
      `;

      const inventario = await prisma.$queryRawUnsafe(query, campanaId);

      console.log('Inventario instalaciones result count:', Array.isArray(inventario) ? inventario.length : 0);

      const inventarioSerializable = serializeBigInt(inventario);

      res.json({
        success: true,
        data: inventarioSerializable,
      });
    } catch (error) {
      console.error('Error en getInventarioTestigos:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener inventario para instalaciones';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Asignar arte (archivo) a reservas
   */
  async assignArte(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { reservaIds, archivo, markInstalado, instalacionMode, idAsignadoOperaciones, asignadoOperaciones } = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = parseInt(id);

      if (!reservaIds || !Array.isArray(reservaIds) || reservaIds.length === 0) {
        res.status(400).json({
          success: false,
          error: 'Se requiere un array de reservaIds',
        });
        return;
      }

      // Si archivo es string vacío, es una operación de limpiar arte
      const isClearing = archivo === '';

      console.log('assignArte - reservaIds:', reservaIds, 'archivo:', archivo, 'isClearing:', isClearing);

      // Obtener los grupo_completo_id de las reservas seleccionadas
      const placeholders = reservaIds.map(() => '?').join(',');

      const gruposQuery = `
        SELECT DISTINCT grupo_completo_id
        FROM reservas
        WHERE id IN (${placeholders})
        AND grupo_completo_id IS NOT NULL
      `;

      const grupos = await prisma.$queryRawUnsafe<{ grupo_completo_id: number }[]>(gruposQuery, ...reservaIds);
      const grupoIds = grupos.map(g => g.grupo_completo_id);

      if (isClearing) {
        // Limpiar arte - poner archivo NULL y resetear estados
        const updateDirectQuery = `
          UPDATE reservas
          SET archivo = NULL, arte_aprobado = ''
          WHERE id IN (${placeholders})
        `;

        await prisma.$executeRawUnsafe(updateDirectQuery, ...reservaIds);

        // Eliminar registros de imagenes_digitales para estas reservas
        const deleteImagenesQuery = `
          DELETE FROM imagenes_digitales
          WHERE id_reserva IN (${placeholders})
        `;
        await prisma.$executeRawUnsafe(deleteImagenesQuery, ...reservaIds);

        // Eliminar registros de artes_tradicionales para estas reservas
        const deleteArtTradQuery = `
          DELETE FROM artes_tradicionales
          WHERE id_reserva IN (${placeholders})
        `;
        await prisma.$executeRawUnsafe(deleteArtTradQuery, ...reservaIds);

        // Actualizar reservas del mismo grupo_completo
        if (grupoIds.length > 0) {
          const grupoPlaceholders = grupoIds.map(() => '?').join(',');
          const updateGruposQuery = `
            UPDATE reservas
            SET archivo = NULL, arte_aprobado = ''
            WHERE grupo_completo_id IN (${grupoPlaceholders})
          `;

          await prisma.$executeRawUnsafe(updateGruposQuery, ...grupoIds);

          // También eliminar imagenes_digitales de reservas del mismo grupo
          const deleteImagenesGrupoQuery = `
            DELETE FROM imagenes_digitales
            WHERE id_reserva IN (
              SELECT id FROM reservas WHERE grupo_completo_id IN (${grupoPlaceholders})
            )
          `;
          await prisma.$executeRawUnsafe(deleteImagenesGrupoQuery, ...grupoIds);

          // También eliminar artes_tradicionales de reservas del mismo grupo
          const deleteArtTradGrupoQuery = `
            DELETE FROM artes_tradicionales
            WHERE id_reserva IN (
              SELECT id FROM reservas WHERE grupo_completo_id IN (${grupoPlaceholders})
            )
          `;
          await prisma.$executeRawUnsafe(deleteArtTradGrupoQuery, ...grupoIds);
        }

        // Eliminar reservas de las tareas asociadas
        // Obtener todas las reservas afectadas (incluyendo las del grupo)
        let allAffectedReservaIds = [...reservaIds];
        if (grupoIds.length > 0) {
          const grupoPlaceholders = grupoIds.map(() => '?').join(',');
          const grupoReservasQuery = `SELECT id FROM reservas WHERE grupo_completo_id IN (${grupoPlaceholders})`;
          const grupoReservas = await prisma.$queryRawUnsafe<{ id: number }[]>(grupoReservasQuery, ...grupoIds);
          allAffectedReservaIds = [...new Set([...allAffectedReservaIds, ...grupoReservas.map(r => r.id)])];
        }

        // Buscar tareas que contengan estas reservas
        const tareasQuery = `
          SELECT id, ids_reservas
          FROM tareas
          WHERE campania_id = ?
          AND ids_reservas IS NOT NULL
          AND ids_reservas != ''
        `;
        const tareas = await prisma.$queryRawUnsafe<{ id: number; ids_reservas: string }[]>(tareasQuery, campanaId);

        for (const tarea of tareas) {
          // Parsear los IDs de reservas de la tarea (pueden estar separados por coma o asterisco)
          const tareaReservaIds = tarea.ids_reservas
            .replace(/\*/g, ',')
            .split(',')
            .map(id => parseInt(id.trim()))
            .filter(id => !isNaN(id));

          // Filtrar los IDs que NO están siendo limpiados
          const remainingIds = tareaReservaIds.filter(id => !allAffectedReservaIds.includes(id));

          if (remainingIds.length === 0) {
            // Si no quedan reservas, eliminar la tarea
            await prisma.tareas.delete({ where: { id: tarea.id } });
            console.log(`Tarea ${tarea.id} eliminada porque ya no tiene reservas asignadas`);
          } else if (remainingIds.length !== tareaReservaIds.length) {
            // Si quedan algunas reservas, actualizar la tarea
            const newIdsReservas = remainingIds.join(',');
            await prisma.tareas.update({
              where: { id: tarea.id },
              data: { ids_reservas: newIdsReservas }
            });
            console.log(`Tarea ${tarea.id} actualizada: ${tareaReservaIds.length} -> ${remainingIds.length} reservas`);
          }
        }

        // Registrar en historial
        const campana = await prisma.campania.findUnique({ where: { id: campanaId }, select: CAMPANIA_SAFE_SELECT });
        if (campana?.cotizacion_id) {
          const cotizacion = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
          if (cotizacion?.id_propuesta) {
            await prisma.historial.create({
              data: {
                tipo: 'Arte',
                ref_id: cotizacion.id_propuesta,
                accion: 'Limpieza',
                fecha_hora: new Date(),
                detalles: `${userName} limpió el arte de ${reservaIds.length} reserva(s)`,
              },
            });
          }
        }

        res.json({
          success: true,
          data: {
            message: `Arte eliminado de ${reservaIds.length} reserva(s)`,
            affected: reservaIds.length,
          },
        });
        return;
      }

      // Validar archivo si no es limpieza
      if (!archivo || typeof archivo !== 'string') {
        res.status(400).json({
          success: false,
          error: 'Se requiere la URL del archivo',
        });
        return;
      }

      const archivoFinal = await ensureStoredFileUrl(
        archivo,
        `qeb/campana-${campanaId}/artes`,
        'image'
      );

      // Actualizar reservas directamente seleccionadas
      const updateDirectQuery = `
        UPDATE reservas
        SET archivo = ?, arte_aprobado = 'Pendiente'
        WHERE id IN (${placeholders})
      `;

      await prisma.$executeRawUnsafe(updateDirectQuery, archivoFinal, ...reservaIds);

      // Actualizar reservas del mismo grupo_completo
      if (grupoIds.length > 0) {
        const grupoPlaceholders = grupoIds.map(() => '?').join(',');
        const updateGruposQuery = `
          UPDATE reservas
          SET archivo = ?, arte_aprobado = 'Pendiente'
          WHERE grupo_completo_id IN (${grupoPlaceholders})
        `;

        await prisma.$executeRawUnsafe(updateGruposQuery, archivoFinal, ...grupoIds);
      }

      // Registrar en historial
      const campana = await prisma.campania.findUnique({ where: { id: campanaId }, select: CAMPANIA_SAFE_SELECT });
      if (campana?.cotizacion_id) {
        const cotizacion = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
        if (cotizacion?.id_propuesta) {
          await prisma.historial.create({
            data: {
              tipo: 'Arte',
              ref_id: cotizacion.id_propuesta,
              accion: 'Asignación',
              fecha_hora: new Date(),
              detalles: `${userName} asignó arte a ${reservaIds.length} reserva(s)`,
            },
          });
        }
      }

      // Si el arte asignado venía de la biblioteca con estatus Instalado, marcar
      // el inventario destino segun el modo elegido por el usuario:
      // - 'instalado' (default): instalado=1, va a "Instaladas".
      // - 'rotacion': solo crea Instalacion 'Activo', va a "Por Instalar".
      // Se hace después de persistir el archivo para no romper la respuesta
      // principal si esto falla.
      if (markInstalado === true) {
        try {
          const mode: 'instalado' | 'rotacion' = instalacionMode === 'rotacion' ? 'rotacion' : 'instalado';
          await markReservasComoInstaladas({
            campanaId,
            reservaIds: reservaIds.map((n: any) => Number(n)).filter((n: number) => Number.isFinite(n)),
            userId,
            userName,
            mode,
            idAsignado: idAsignadoOperaciones,
            asignado: asignadoOperaciones,
          });
        } catch (errMark) {
          console.error('assignArte: markReservasComoInstaladas falló:', errMark);
        }
      }

      res.json({
        success: true,
        data: {
          message: `Arte asignado a ${reservaIds.length} reserva(s)`,
          affected: reservaIds.length,
          marked_instalado: markInstalado === true,
        },
      });

      // Emitir evento WebSocket para actualizar tablas de Gestión de Artes en tiempo real
      emitToCampana(campanaId, SOCKET_EVENTS.ARTE_SUBIDO, {
        campanaId,
        reservaIds,
        tipo: isClearing ? 'limpiar' : 'asignar',
        usuario: userName,
      });
    } catch (error) {
      console.error('Error en assignArte:', error);
      const message = error instanceof Error ? error.message : 'Error al asignar arte';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Asignar arte digital (múltiples archivos para rotación)
   */
  async assignArteDigital(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { reservaIds, archivos, markInstalado, instalacionMode, idAsignadoOperaciones, asignadoOperaciones } = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = parseInt(id);

      if (!reservaIds || !Array.isArray(reservaIds) || reservaIds.length === 0) {
        res.status(400).json({
          success: false,
          error: 'Se requiere un array de reservaIds',
        });
        return;
      }

      if (!archivos || !Array.isArray(archivos) || archivos.length === 0) {
        res.status(400).json({
          success: false,
          error: 'Se requiere un array de archivos',
        });
        return;
      }

      console.log(`assignArteDigital - campanaId: ${campanaId}, reservaIds: ${reservaIds.length}, archivos: ${archivos.length}`);

      // Obtener los grupo_completo_id de las reservas seleccionadas
      const placeholders = reservaIds.map(() => '?').join(',');
      const gruposQuery = `
        SELECT DISTINCT grupo_completo_id
        FROM reservas
        WHERE id IN (${placeholders})
        AND grupo_completo_id IS NOT NULL
      `;
      const grupos = await prisma.$queryRawUnsafe<{ grupo_completo_id: number }[]>(gruposQuery, ...reservaIds);
      const grupoIds = grupos.map(g => g.grupo_completo_id);

      // Obtener todas las reservas afectadas (incluyendo las del grupo)
      let allReservaIds = [...reservaIds];
      if (grupoIds.length > 0) {
        const grupoPlaceholders = grupoIds.map(() => '?').join(',');
        const grupoReservasQuery = `SELECT id FROM reservas WHERE grupo_completo_id IN (${grupoPlaceholders})`;
        const grupoReservas = await prisma.$queryRawUnsafe<{ id: number }[]>(grupoReservasQuery, ...grupoIds);
        allReservaIds = [...new Set([...allReservaIds, ...grupoReservas.map(r => r.id)])];
      }

      // Primero, eliminar registros anteriores de imagenes_digitales para estas reservas
      const deleteOldQuery = `DELETE FROM imagenes_digitales WHERE id_reserva IN (${allReservaIds.map(() => '?').join(',')})`;
      await prisma.$executeRawUnsafe(deleteOldQuery, ...allReservaIds);

      // Subir cada archivo (a Cloudinary si está configurado, sino base64 en BD)
      const savedFiles: string[] = [];
      for (const archivo of archivos) {
        const { archivo: base64Data, spot, nombre, tipo, nombre_arte, estatus_operaciones, nombre_generico, cantidad_inicial } = archivo;

        // Extraer extensión del nombre o del tipo MIME
        let extension = nombre.split('.').pop() || 'jpg';
        if (tipo === 'video' && !['mp4', 'mov', 'webm', 'avi'].includes(extension.toLowerCase())) {
          extension = 'mp4';
        }

        // Generar nombre único para referencia
        const timestamp = Date.now();
        const uniqueFilename = `digital-${campanaId}-${timestamp}-${spot}.${extension}`;

        // Intentar subir a Cloudinary, si falla usar base64 directamente
        const resourceType = tipo === 'video' ? 'video' : 'image';
        const archivoData = await ensureStoredFileUrl(
          base64Data,
          `qeb/campana-${campanaId}/digitales`,
          resourceType
        );

        // Guardar la referencia
        savedFiles.push(archivoData);

        const nombreArteVal = (nombre_arte && String(nombre_arte).trim()) || null;
        const estatusOpVal = (estatus_operaciones && String(estatus_operaciones).trim()) || null;
        const nombreGenericoVal = (nombre_generico && String(nombre_generico).trim()) || null;
        // Insertar registro en imagenes_digitales para cada reserva
        for (const reservaId of allReservaIds) {
          await prisma.$executeRawUnsafe(`
            INSERT INTO imagenes_digitales (id_reserva, archivo, archivo_data, comentario, aprobado_rechazado, respuesta, spot, fecha_testigo, imagen_testigo, nombre_arte, estatus_operaciones, nombre_generico)
            VALUES (?, ?, ?, '', 'Pendiente', '', ?, CURDATE(), '', ?, ?, ?)
          `, reservaId, uniqueFilename, archivoData, spot, nombreArteVal, estatusOpVal, nombreGenericoVal);
        }

        // Biblioteca persistente: idempotente por (campania, archivo).
        await prisma.$executeRawUnsafe(`
          INSERT INTO biblioteca_artes (campania_id, archivo, tipo, nombre_arte, nota, estatus_operaciones, nombre_generico, created_by_id)
          VALUES (?, ?, 'digital', ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            nombre_arte = COALESCE(VALUES(nombre_arte), nombre_arte),
            nota = COALESCE(VALUES(nota), nota),
            estatus_operaciones = COALESCE(VALUES(estatus_operaciones), estatus_operaciones),
            nombre_generico = COALESCE(VALUES(nombre_generico), nombre_generico)
        `, campanaId, uniqueFilename, nombreArteVal, '', estatusOpVal, nombreGenericoVal, userId || null);

        // Alta inicial del almacen (mismo patron que assignArteTradicional).
        // #1219184885843086
        const cantInicial = Number(cantidad_inicial);
        if (Number.isFinite(cantInicial) && cantInicial > 0) {
          try {
            const biblio = await prisma.biblioteca_artes.findUnique({
              where: { campania_id_archivo: { campania_id: campanaId, archivo: uniqueFilename } },
              select: { id: true },
            });
            if (biblio) {
              const yaAlta = await prisma.almacen_artes_movimientos.findFirst({
                where: { biblioteca_artes_id: biblio.id, tipo: 'alta_inicial' },
                select: { id: true },
              });
              if (!yaAlta) {
                await registrarMovimiento(prisma, {
                  biblioteca_artes_id: biblio.id,
                  campania_id: campanaId,
                  tipo: 'alta_inicial',
                  cantidad: cantInicial,
                  usuario_id: userId ?? null,
                  usuario_nombre: userName,
                  nota: 'Alta inicial al cargar el arte digital',
                });
              }
            }
          } catch (errAlm) {
            console.error('Almacen Artes alta_inicial digital fallo (no bloquea):', errAlm);
          }
        }
      }

      // Actualizar el campo archivo en reservas con el primer archivo (para mostrar preview)
      const firstFileUrl = savedFiles[0] || '';
      const updateReservasQuery = `
        UPDATE reservas
        SET archivo = ?, arte_aprobado = 'Pendiente'
        WHERE id IN (${allReservaIds.map(() => '?').join(',')})
      `;
      await prisma.$executeRawUnsafe(updateReservasQuery, firstFileUrl, ...allReservaIds);

      // Registrar en historial
      const campana = await prisma.campania.findUnique({ where: { id: campanaId }, select: CAMPANIA_SAFE_SELECT });
      if (campana?.cotizacion_id) {
        const cotizacion = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
        if (cotizacion?.id_propuesta) {
          await prisma.historial.create({
            data: {
              tipo: 'Arte Digital',
              ref_id: cotizacion.id_propuesta,
              accion: 'Asignación',
              fecha_hora: new Date(),
              detalles: `${userName} asignó ${archivos.length} archivo(s) digital(es) a ${allReservaIds.length} reserva(s)`,
            },
          });
        }
      }

      // Auto-instalación cuando se asigna arte digital de biblioteca ya instalado
      // en otro inventario (ver assignArte para detalles del flujo + modos).
      if (markInstalado === true) {
        try {
          const mode: 'instalado' | 'rotacion' = instalacionMode === 'rotacion' ? 'rotacion' : 'instalado';
          await markReservasComoInstaladas({
            campanaId,
            reservaIds: allReservaIds.map((n: any) => Number(n)).filter((n: number) => Number.isFinite(n)),
            userId,
            userName,
            mode,
            idAsignado: idAsignadoOperaciones,
            asignado: asignadoOperaciones,
          });
        } catch (errMark) {
          console.error('assignArteDigital: markReservasComoInstaladas falló:', errMark);
        }
      }

      res.json({
        success: true,
        data: {
          message: `Arte digital asignado: ${archivos.length} archivo(s) a ${allReservaIds.length} reserva(s)`,
          affected: allReservaIds.length,
          files: savedFiles,
          marked_instalado: markInstalado === true,
        },
      });

      // Emitir evento WebSocket
      emitToCampana(campanaId, SOCKET_EVENTS.ARTE_SUBIDO, {
        campanaId,
        reservaIds: allReservaIds,
        tipo: 'digital',
        usuario: userName,
        archivosCount: archivos.length,
      });
    } catch (error) {
      console.error('Error en assignArteDigital:', error);
      const message = error instanceof Error ? error.message : 'Error al asignar arte digital';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Agregar archivos digitales SIN eliminar los existentes
   * Útil para editar/añadir archivos manteniendo los que ya están
   */
  async addArteDigital(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { reservaIds, archivos } = req.body;
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = parseInt(id);

      if (!reservaIds || !Array.isArray(reservaIds) || reservaIds.length === 0) {
        res.status(400).json({
          success: false,
          error: 'Se requiere un array de reservaIds',
        });
        return;
      }

      if (!archivos || !Array.isArray(archivos) || archivos.length === 0) {
        res.status(400).json({
          success: false,
          error: 'Se requiere un array de archivos',
        });
        return;
      }

      // Obtener grupos de las reservas para aplicar a todo el grupo
      const placeholders = reservaIds.map(() => '?').join(',');
      const gruposQuery = `SELECT DISTINCT grupo_completo_id FROM reservas WHERE id IN (${placeholders}) AND grupo_completo_id IS NOT NULL`;
      const grupos = await prisma.$queryRawUnsafe<{ grupo_completo_id: number }[]>(gruposQuery, ...reservaIds);
      const grupoIds = grupos.map(g => g.grupo_completo_id);

      let allReservaIds = [...reservaIds];
      if (grupoIds.length > 0) {
        const grupoPlaceholders = grupoIds.map(() => '?').join(',');
        const grupoReservasQuery = `SELECT id FROM reservas WHERE grupo_completo_id IN (${grupoPlaceholders})`;
        const grupoReservas = await prisma.$queryRawUnsafe<{ id: number }[]>(grupoReservasQuery, ...grupoIds);
        allReservaIds = [...new Set([...allReservaIds, ...grupoReservas.map(r => r.id)])];
      }

      // NO eliminamos archivos existentes - solo agregamos nuevos

      // Subir cada archivo (a Cloudinary si está configurado, sino base64 en BD)
      const savedFiles: string[] = [];
      for (const archivo of archivos) {
        const { archivo: base64Data, spot, nombre, tipo, nombre_arte, estatus_operaciones, nombre_generico, cantidad_inicial } = archivo;

        // Extraer extensión del nombre o del tipo MIME
        let extension = nombre.split('.').pop() || 'jpg';
        if (tipo === 'video' && !['mp4', 'mov', 'webm', 'avi'].includes(extension.toLowerCase())) {
          extension = 'mp4';
        }

        // Generar nombre único para referencia
        const timestamp = Date.now();
        const uniqueFilename = `digital-${campanaId}-${timestamp}-${spot}.${extension}`;

        // Intentar subir a Cloudinary, si falla usar base64 directamente
        const resourceType = tipo === 'video' ? 'video' : 'image';
        const archivoData = await ensureStoredFileUrl(
          base64Data,
          `qeb/campana-${campanaId}/digitales`,
          resourceType
        );

        // Guardar la referencia
        savedFiles.push(archivoData);

        const nombreArteVal = (nombre_arte && String(nombre_arte).trim()) || null;
        const estatusOpVal = (estatus_operaciones && String(estatus_operaciones).trim()) || null;
        const nombreGenericoVal = (nombre_generico && String(nombre_generico).trim()) || null;
        // Insertar registro en imagenes_digitales para cada reserva
        for (const reservaId of allReservaIds) {
          await prisma.$executeRawUnsafe(`
            INSERT INTO imagenes_digitales (id_reserva, archivo, archivo_data, comentario, aprobado_rechazado, respuesta, spot, fecha_testigo, imagen_testigo, nombre_arte, estatus_operaciones, nombre_generico)
            VALUES (?, ?, ?, '', 'Pendiente', '', ?, CURDATE(), '', ?, ?, ?)
          `, reservaId, uniqueFilename, archivoData, spot, nombreArteVal, estatusOpVal, nombreGenericoVal);
        }

        // Biblioteca persistente: idempotente por (campania, archivo).
        await prisma.$executeRawUnsafe(`
          INSERT INTO biblioteca_artes (campania_id, archivo, tipo, nombre_arte, nota, estatus_operaciones, nombre_generico, created_by_id)
          VALUES (?, ?, 'digital', ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            nombre_arte = COALESCE(VALUES(nombre_arte), nombre_arte),
            nota = COALESCE(VALUES(nota), nota),
            estatus_operaciones = COALESCE(VALUES(estatus_operaciones), estatus_operaciones),
            nombre_generico = COALESCE(VALUES(nombre_generico), nombre_generico)
        `, campanaId, uniqueFilename, nombreArteVal, '', estatusOpVal, nombreGenericoVal, req.user?.userId || null);

        // Alta inicial del almacen (addArteDigital). #1219184885843086
        const cantInicial = Number(cantidad_inicial);
        if (Number.isFinite(cantInicial) && cantInicial > 0) {
          try {
            const biblio = await prisma.biblioteca_artes.findUnique({
              where: { campania_id_archivo: { campania_id: campanaId, archivo: uniqueFilename } },
              select: { id: true },
            });
            if (biblio) {
              const yaAlta = await prisma.almacen_artes_movimientos.findFirst({
                where: { biblioteca_artes_id: biblio.id, tipo: 'alta_inicial' },
                select: { id: true },
              });
              if (!yaAlta) {
                await registrarMovimiento(prisma, {
                  biblioteca_artes_id: biblio.id,
                  campania_id: campanaId,
                  tipo: 'alta_inicial',
                  cantidad: cantInicial,
                  usuario_id: req.user?.userId ?? null,
                  usuario_nombre: userName,
                  nota: 'Alta inicial al agregar arte digital',
                });
              }
            }
          } catch (errAlm) {
            console.error('Almacen Artes alta_inicial addArteDigital fallo (no bloquea):', errAlm);
          }
        }
      }

      // Registrar en historial
      const campana = await prisma.campania.findUnique({ where: { id: campanaId }, select: CAMPANIA_SAFE_SELECT });
      if (campana?.cotizacion_id) {
        const cotizacion = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
        if (cotizacion?.id_propuesta) {
          await prisma.historial.create({
            data: {
              tipo: 'Arte Digital',
              ref_id: cotizacion.id_propuesta,
              accion: 'Adición',
              fecha_hora: new Date(),
              detalles: `${userName} agregó ${archivos.length} archivo(s) digital(es) a ${allReservaIds.length} reserva(s)`,
            },
          });
        }
      }

      res.json({
        success: true,
        data: {
          message: `Arte digital agregado: ${archivos.length} archivo(s) a ${allReservaIds.length} reserva(s)`,
          affected: allReservaIds.length,
          files: savedFiles,
        },
      });

      // Emitir evento WebSocket
      emitToCampana(campanaId, SOCKET_EVENTS.ARTE_SUBIDO, {
        campanaId,
        reservaIds: allReservaIds,
        tipo: 'digital',
        usuario: userName,
        archivosCount: archivos.length,
      });
    } catch (error) {
      console.error('Error en addArteDigital:', error);
      const message = error instanceof Error ? error.message : 'Error al agregar arte digital';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Obtener imágenes digitales de una reserva
   */
  async getImagenesDigitales(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id, reservaId } = req.params;
      const campanaId = parseInt(id);

      // Soportar múltiples reserva IDs separados por coma
      const reservaIds = reservaId.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id));

      if (reservaIds.length === 0) {
        res.status(400).json({
          success: false,
          error: 'ID de reserva inválido',
        });
        return;
      }

      // Obtener imágenes digitales ordenadas por spot para todas las reservas
      // Usar DISTINCT para evitar duplicados si el mismo archivo está asociado a múltiples reservas
      const placeholders = reservaIds.map(() => '?').join(',');
      const imagenes = await prisma.$queryRawUnsafe<{
        id: number;
        id_reserva: number;
        archivo: string;
        archivo_data: string | null;
        comentario: string;
        aprobado_rechazado: string;
        respuesta: string;
        spot: number;
        fecha_testigo: Date;
        imagen_testigo: string;
        nombre_arte: string | null;
        estatus_operaciones: string | null;
        nombre_generico: string | null;
      }[]>(`
        SELECT DISTINCT archivo, archivo_data, MIN(id) as id, MIN(id_reserva) as id_reserva,
               comentario, aprobado_rechazado, respuesta, spot, fecha_testigo, imagen_testigo,
               MAX(nombre_arte) as nombre_arte, MAX(estatus_operaciones) as estatus_operaciones,
               MAX(nombre_generico) as nombre_generico
        FROM imagenes_digitales
        WHERE id_reserva IN (${placeholders})
        GROUP BY archivo, archivo_data, comentario, aprobado_rechazado, respuesta, spot, fecha_testigo, imagen_testigo
        ORDER BY spot ASC
      `, ...reservaIds);

      res.json({
        success: true,
        data: imagenes.map(img => ({
          id: img.id,
          idReserva: img.id_reserva,
          archivo: img.archivo,
          archivoData: img.archivo_data, // Base64 data URL
          comentario: img.comentario,
          estado: img.aprobado_rechazado,
          respuesta: img.respuesta,
          spot: img.spot,
          tipo: img.archivo.match(/\.(mp4|mov|webm|avi)$/i) ? 'video' : 'image',
          nombre_arte: img.nombre_arte || null,
          estatus_operaciones: img.estatus_operaciones || null,
          nombre_generico: img.nombre_generico || null,
        })),
      });
    } catch (error) {
      console.error('Error en getImagenesDigitales:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener imágenes digitales';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Obtener resumen de archivos digitales por reserva para toda la campaña
   * Devuelve cantidad de imágenes y videos por cada reserva
   */
  async getDigitalFileSummaries(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      if (isNaN(campanaId)) {
        res.status(400).json({
          success: false,
          error: 'ID de campaña inválido',
        });
        return;
      }

      // Obtener todas las reservas digitales de la campaña con conteo de archivos
      // Join path: imagenes_digitales -> reservas -> solicitudCaras -> cotizacion -> campania
      const summaries = await prisma.$queryRaw<{
        id_reserva: number;
        total_archivos: number;
        count_imagenes: number;
        count_videos: number;
      }[]>`
        SELECT
          img.id_reserva,
          COUNT(*) as total_archivos,
          SUM(CASE WHEN LOWER(img.archivo) REGEXP '\\.(jpg|jpeg|png|gif|webp|bmp)$' THEN 1 ELSE 0 END) as count_imagenes,
          SUM(CASE WHEN LOWER(img.archivo) REGEXP '\\.(mp4|mov|avi|webm|mkv|wmv)$' THEN 1 ELSE 0 END) as count_videos
        FROM imagenes_digitales img
        INNER JOIN reservas r ON r.id = img.id_reserva
        INNER JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
        INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
        INNER JOIN campania cm ON cm.cotizacion_id = ct.id
        WHERE cm.id = ${campanaId}
        GROUP BY img.id_reserva
      `;

      res.json({
        success: true,
        data: summaries.map(s => ({
          idReserva: Number(s.id_reserva),
          totalArchivos: Number(s.total_archivos),
          countImagenes: Number(s.count_imagenes),
          countVideos: Number(s.count_videos),
        })),
      });
    } catch (error) {
      console.error('Error en getDigitalFileSummaries:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener resumen de archivos digitales';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * BULK: todas las imágenes/videos digitales de UNA campaña en una sola request,
   * conservando el `id_reserva` REAL de cada archivo (a diferencia de
   * getImagenesDigitales que colapsa con MIN(id_reserva)). Lo usa el Versionario
   * de Artes para no pedir 1 request por reserva al descargar el Excel.
   */
  async getImagenesDigitalesBulk(req: AuthRequest, res: Response): Promise<void> {
    try {
      const campanaId = parseInt(req.params.id);
      if (isNaN(campanaId)) {
        res.status(400).json({ success: false, error: 'ID de campaña inválido' });
        return;
      }
      const rows = await prisma.$queryRawUnsafe<{
        id_reserva: number;
        archivo: string;
        archivo_data: string | null;
        comentario: string | null;
        nombre_arte: string | null;
        estatus_operaciones: string | null;
        nombre_generico: string | null;
        spot: number;
      }[]>(`
        SELECT DISTINCT img.id_reserva, img.archivo, img.archivo_data,
               img.comentario, img.nombre_arte, img.estatus_operaciones, img.nombre_generico, img.spot
        FROM imagenes_digitales img
          INNER JOIN reservas r ON r.id = img.id_reserva
          INNER JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
        WHERE cm.id = ? AND r.deleted_at IS NULL
        ORDER BY img.id_reserva, img.spot ASC
      `, campanaId);

      res.json({
        success: true,
        data: rows.map(img => ({
          idReserva: Number(img.id_reserva),
          archivo: img.archivo,
          archivoData: img.archivo_data,
          comentario: img.comentario || '',
          nombre_arte: img.nombre_arte || null,
          estatus_operaciones: img.estatus_operaciones || null,
          nombre_generico: img.nombre_generico || null,
          spot: Number(img.spot),
          tipo: img.archivo && img.archivo.match(/\.(mp4|mov|webm|avi)$/i) ? 'video' : 'image',
        })),
      });
    } catch (error) {
      console.error('Error en getImagenesDigitalesBulk:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener imágenes digitales bulk';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Eliminar archivos digitales por IDs o por archivo paths + reservaIds
   * Soporta dos modos:
   * 1. Por imageIds: elimina registros específicos por ID
   * 2. Por archivos + reservaIds: elimina todos los registros que coincidan con esos archivos en esas reservas
   */
  async deleteImagenesDigitales(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { imageIds, archivos, reservaIds } = req.body;

      // Modo 2: Eliminar por archivo paths y reservaIds (para eliminar de múltiples items)
      if (archivos && Array.isArray(archivos) && archivos.length > 0 &&
          reservaIds && Array.isArray(reservaIds) && reservaIds.length > 0) {

        // Construir query para eliminar archivos que coincidan con los paths en las reservas especificadas
        const archivoPlaceholders = archivos.map(() => '?').join(',');
        const reservaPlaceholders = reservaIds.map(() => '?').join(',');
        const deleteQuery = `
          DELETE FROM imagenes_digitales
          WHERE archivo IN (${archivoPlaceholders})
          AND id_reserva IN (${reservaPlaceholders})
        `;
        await prisma.$executeRawUnsafe(deleteQuery, ...archivos, ...reservaIds);

        res.json({
          success: true,
          message: `Se eliminaron archivos digitales de ${reservaIds.length} reserva(s)`,
        });
        return;
      }

      // Modo 1: Eliminar por imageIds (comportamiento original)
      if (!imageIds || !Array.isArray(imageIds) || imageIds.length === 0) {
        res.status(400).json({
          success: false,
          error: 'Se requiere un array de imageIds, o archivos + reservaIds',
        });
        return;
      }

      const placeholders = imageIds.map(() => '?').join(',');
      const deleteQuery = `DELETE FROM imagenes_digitales WHERE id IN (${placeholders})`;
      await prisma.$executeRawUnsafe(deleteQuery, ...imageIds);

      res.json({
        success: true,
        message: `Se eliminaron ${imageIds.length} archivo(s) digital(es)`,
      });
    } catch (error) {
      console.error('Error en deleteImagenesDigitales:', error);
      const message = error instanceof Error ? error.message : 'Error al eliminar archivos digitales';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Actualizar estado de arte (aprobar/rechazar)
   */
  async updateArteStatus(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { reservaIds, status, comentarioRechazo } = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = parseInt(id);

      if (!reservaIds || !Array.isArray(reservaIds) || reservaIds.length === 0) {
        res.status(400).json({
          success: false,
          error: 'Se requiere un array de reservaIds',
        });
        return;
      }

      if (!status || !['Aprobado', 'Rechazado', 'Pendiente'].includes(status)) {
        res.status(400).json({
          success: false,
          error: 'Status debe ser "Aprobado", "Rechazado" o "Pendiente"',
        });
        return;
      }

      console.log('updateArteStatus - reservaIds:', reservaIds, 'status:', status);

      const placeholders = reservaIds.map(() => '?').join(',');

      // Obtener grupo_completo_id
      const gruposQuery = `
        SELECT DISTINCT grupo_completo_id
        FROM reservas
        WHERE id IN (${placeholders})
        AND grupo_completo_id IS NOT NULL
      `;

      const grupos = await prisma.$queryRawUnsafe<{ grupo_completo_id: number }[]>(gruposQuery, ...reservaIds);
      const grupoIds = grupos.map(g => g.grupo_completo_id);

      // Construir query de actualización según el estado
      // IMPORTANTE: solo actualizamos arte_aprobado (y comentario_rechazo si aplica).
      // El campo `estatus` representa el estado COMERCIAL (Vendido/Reservado/Bonificado/...)
      // y NO se debe machacar con el estado del arte. Antes lo hacía y eso provocaba que
      // getDisponibles dejara de bloquear el inventario porque ya no veía 'Vendido' allí
      // (causaba duplicados de reservas en el mismo inv+catorcena).
      let updateFields: string;
      let updateParams: (string | number)[];

      // 'Rechazado' y 'Pendiente' guardan el motivo en comentario_rechazo
      // (la columna de BD se llama así por legado; no se expone al usuario
      // con ese nombre — se renderea como motivo del estado actual).
      if (status === 'Rechazado' || status === 'Pendiente') {
        if (comentarioRechazo) {
          updateFields = `arte_aprobado = ?, comentario_rechazo = ?`;
          updateParams = [status, comentarioRechazo, ...reservaIds];
        } else {
          updateFields = `arte_aprobado = ?`;
          updateParams = [status, ...reservaIds];
        }
      } else {
        // 'Aprobado'
        updateFields = `arte_aprobado = ?`;
        updateParams = [status, ...reservaIds];
      }

      // Actualizar reservas directas
      const updateDirectQuery = `
        UPDATE reservas
        SET ${updateFields}
        WHERE id IN (${placeholders})
      `;

      await prisma.$executeRawUnsafe(updateDirectQuery, ...updateParams);

      // Actualizar reservas del mismo grupo
      if (grupoIds.length > 0) {
        const grupoPlaceholders = grupoIds.map(() => '?').join(',');
        let grupoParams: (string | number)[];

        if (status === 'Rechazado' || status === 'Pendiente') {
          if (comentarioRechazo) {
            grupoParams = [status, comentarioRechazo, ...grupoIds];
          } else {
            grupoParams = [status, ...grupoIds];
          }
        } else {
          grupoParams = [status, ...grupoIds];
        }

        const updateGruposQuery = `
          UPDATE reservas
          SET ${updateFields}
          WHERE grupo_completo_id IN (${grupoPlaceholders})
        `;

        await prisma.$executeRawUnsafe(updateGruposQuery, ...grupoParams);
      }

      // Registrar en historial
      const campana = await prisma.campania.findUnique({ where: { id: campanaId }, select: CAMPANIA_SAFE_SELECT });
      let propuestaIdStr = '';
      if (campana?.cotizacion_id) {
        const cotizacion = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
        if (cotizacion?.id_propuesta) {
          propuestaIdStr = cotizacion.id_propuesta.toString();
          await prisma.historial.create({
            data: {
              tipo: 'Arte',
              ref_id: cotizacion.id_propuesta,
              accion: status === 'Aprobado' ? 'Aprobación' : status === 'Pendiente' ? 'Pendiente' : 'Rechazo',
              fecha_hora: new Date(),
              detalles: `${userName} ${status === 'Aprobado' ? 'aprobó' : status === 'Pendiente' ? 'marcó como pendiente' : 'rechazó'} arte de ${reservaIds.length} reserva(s)${comentarioRechazo ? ': ' + comentarioRechazo : ''}`,
            },
          });
        }
      }

      // Si es aprobación, notificar al creador (responsable) de la tarea de Revision de artes.
      // Misma lógica que rechazo pero sin rotar roles: la tarea Revision sigue como está
      // y solo se crea una Notificación al diseñador para avisarle "tu arte fue aprobado".
      if (status === 'Aprobado') {
        console.log('updateArteStatus(Aprobado) - Buscando tareas de Revision de artes para notificar al creador...');
        const tareasRevisionAprob = await prisma.$queryRawUnsafe<{
          id: number;
          ids_reservas: string;
          id_responsable: number;
          responsable: string | null;
          estatus: string | null;
        }[]>(`
          SELECT id, ids_reservas, id_responsable, responsable, estatus
          FROM tareas
          WHERE campania_id = ?
          AND tipo IN ('Revision de artes', 'Revisión de artes')
          AND ids_reservas IS NOT NULL
          AND ids_reservas != ''
          AND (estatus IS NULL OR estatus NOT IN ('Atendido', 'Completado', 'Cancelado', 'Rechazado', 'Finalizada'))
        `, campanaId);
        console.log('updateArteStatus(Aprobado) - Tareas Revision encontradas:', tareasRevisionAprob.length, tareasRevisionAprob);

        const nombreCampana = campana?.nombre || 'Campaña';
        const responsablesNotificados = new Set<number>();

        for (const tarea of tareasRevisionAprob) {
          const tareaReservaIds = tarea.ids_reservas
            .replace(/\*/g, ',')
            .split(',')
            .map(id => parseInt(id.trim()))
            .filter(id => !isNaN(id));

          const tieneReservasAprobadas = reservaIds.some(rId => tareaReservaIds.includes(rId));
          if (!tieneReservasAprobadas) {
            console.log(`updateArteStatus(Aprobado) - Tarea ${tarea.id} no incluye las reservas aprobadas, skip`);
            continue;
          }
          if (!tarea.id_responsable) {
            console.log(`updateArteStatus(Aprobado) - Tarea ${tarea.id} sin id_responsable, skip`);
            continue;
          }
          if (userId && tarea.id_responsable === userId) {
            console.log(`updateArteStatus(Aprobado) - Tarea ${tarea.id} id_responsable === userId (no auto-notifica), skip`);
            continue;
          }
          if (responsablesNotificados.has(tarea.id_responsable)) continue;
          responsablesNotificados.add(tarea.id_responsable);

          const now = new Date();
          const fechaFin = new Date(now.getTime() + 24 * 60 * 60 * 1000);
          const creada = await prisma.tareas.create({
            data: {
              titulo: `Artes aprobados - ${nombreCampana}`,
              descripcion: `${userName} aprobó arte de ${reservaIds.length} reserva(s)`,
              tipo: 'Notificación',
              estatus: 'Pendiente',
              id_responsable: tarea.id_responsable,
              responsable: '',
              id_solicitud: '',
              id_propuesta: propuestaIdStr,
              campania_id: campanaId,
              fecha_inicio: now,
              fecha_fin: fechaFin,
              asignado: userName,
              id_asignado: userId ? userId.toString() : '',
            },
          });
          console.log(`updateArteStatus(Aprobado) - Notificación creada id=${creada.id} para id_responsable=${tarea.id_responsable} (${tarea.responsable || 'sin nombre'})`);
        }
        if (responsablesNotificados.size === 0) {
          console.log('updateArteStatus(Aprobado) - NINGUNA notificación creada. Revisar logs anteriores para la razón.');
        }
      }

      // Si es rechazo o pendiente, intercambiar creador y asignado en la tarea
      // de Revision de artes. Pendiente es un caso espejo de Rechazo: misma
      // rotación, misma notificación, misma creación de Corrección, pero
      // textualmente "Pendiente" no "Rechazado" en mensajes al usuario.
      console.log('updateArteStatus - Status:', status, '- CampanaId:', campanaId);
      if (status === 'Rechazado' || status === 'Pendiente') {
        const accionLabel = status === 'Rechazado' ? 'rechazó' : 'marcó como pendiente';
        const tituloLabel = status === 'Rechazado' ? 'rechazados' : 'pendientes';
        console.log(`updateArteStatus(${status}) - Buscando tareas de Revision de artes para rotar roles...`);
        // Buscar la tarea de Revision de artes que contiene estas reservas
        const tareasRevision = await prisma.$queryRawUnsafe<{
          id: number;
          ids_reservas: string;
          responsable: string | null;
          id_responsable: number;
          asignado: string | null;
          id_asignado: string | null;
        }[]>(`
          SELECT id, ids_reservas, responsable, id_responsable, asignado, id_asignado
          FROM tareas
          WHERE campania_id = ?
          AND tipo IN ('Revision de artes', 'Revisión de artes')
          AND ids_reservas IS NOT NULL
          AND ids_reservas != ''
          AND (estatus IS NULL OR estatus NOT IN ('Atendido', 'Completado', 'Cancelado', 'Rechazado', 'Finalizada'))
        `, campanaId);

        console.log(`updateArteStatus(${status}) - Tareas encontradas:`, tareasRevision.length, tareasRevision);

        const responsablesAnalistas = new Map<number, string | null>();

        // Encontrar la tarea que contiene alguna de las reservas afectadas
        for (const tarea of tareasRevision) {
          const tareaReservaIds = tarea.ids_reservas
            .replace(/\*/g, ',')
            .split(',')
            .map(id => parseInt(id.trim()))
            .filter(id => !isNaN(id));

          const tieneReservasAfectadas = reservaIds.some(rId => tareaReservaIds.includes(rId));

          if (tieneReservasAfectadas) {
            // Guardar el creador ORIGINAL (analista) antes de rotar para la notificacion
            if (tarea.id_responsable) {
              responsablesAnalistas.set(tarea.id_responsable, tarea.responsable);
            }

            // Rotar: el asignado original se vuelve creador, el creador original se vuelve asignado
            const nuevoResponsable = tarea.asignado;
            const nuevoIdResponsable = tarea.id_asignado ? parseInt(tarea.id_asignado) : tarea.id_responsable;
            const nuevoAsignado = tarea.responsable;
            const nuevoIdAsignado = String(tarea.id_responsable);

            await prisma.tareas.update({
              where: { id: tarea.id },
              data: {
                responsable: nuevoResponsable,
                id_responsable: nuevoIdResponsable,
                asignado: nuevoAsignado,
                id_asignado: nuevoIdAsignado,
              },
            });

            console.log(`Tarea ${tarea.id} - Roles rotados (${status}): Creador ahora es ${nuevoResponsable}, Asignado ahora es ${nuevoAsignado}`);
          }
        }

        // Notificar al creador original (analista) de la Revision
        const nombreCampana = campana?.nombre || 'Campaña';
        const motivoTxt = comentarioRechazo ? `: ${comentarioRechazo}` : '';
        for (const [responsableId] of responsablesAnalistas) {
          if (userId && responsableId === userId) continue;
          const now = new Date();
          const fechaFin = new Date(now.getTime() + 24 * 60 * 60 * 1000);
          await prisma.tareas.create({
            data: {
              titulo: `Artes ${tituloLabel} - ${nombreCampana}`,
              descripcion: `${userName} ${accionLabel} arte de ${reservaIds.length} reserva(s)${motivoTxt}`,
              tipo: 'Notificación',
              estatus: 'Pendiente',
              id_responsable: responsableId,
              responsable: '',
              id_solicitud: '',
              id_propuesta: propuestaIdStr,
              campania_id: campanaId,
              fecha_inicio: now,
              fecha_fin: fechaFin,
              asignado: userName,
              id_asignado: userId ? userId.toString() : '',
            },
          });
        }
      }

      res.json({
        success: true,
        data: {
          message: `Arte ${status.toLowerCase()} para ${reservaIds.length} reserva(s)`,
          affected: reservaIds.length,
        },
      });

      // Emitir evento WebSocket para actualizar tablas de Gestión de Artes en tiempo real
      const socketEvent = status === 'Aprobado' ? SOCKET_EVENTS.ARTE_APROBADO : SOCKET_EVENTS.ARTE_RECHAZADO;
      emitToCampana(campanaId, socketEvent, {
        campanaId,
        reservaIds,
        status,
        usuario: userName,
      });
      // También emitir INVENTARIO_ACTUALIZADO para refrescar todas las tablas
      emitToCampana(campanaId, SOCKET_EVENTS.INVENTARIO_ACTUALIZADO, { campanaId });
      // Emitir globalmente para que la página de Notificaciones/Mis Tareas se actualice (roles rotados en rechazo)
      emitToAll(SOCKET_EVENTS.TAREA_ACTUALIZADA, { campanaId, status });
    } catch (error) {
      console.error('Error en updateArteStatus:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar estado de arte';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Cerrar una tarea de Corrección y abrir la nueva Revisión de artes en una sola
   * operación atómica. Reemplaza al flujo antiguo del front que hacía 3 llamadas
   * separadas (updateArteStatus + createTarea + updateTarea Atendido); si alguna
   * fallaba, quedaban estados inconsistentes (arte Pendiente sin Revisión, o
   * Corrección Activa con Revisión ya creada).
   *
   * Todo lo crítico va dentro de prisma.$transaction — si algo falla, se revierte
   * entero. WebSocket / notificaciones / historial se emiten después (best-effort).
   */
  async completarCorreccionEnviarRevision(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { correccionId, reservaIds, asignadoNombres, asignadoIds } = req.body as {
        correccionId?: number;
        reservaIds?: number[];
        asignadoNombres?: string;
        asignadoIds?: string;
      };
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = parseInt(id);

      if (!correccionId) {
        res.status(400).json({ success: false, error: 'correccionId requerido' });
        return;
      }
      if (!reservaIds || !Array.isArray(reservaIds) || reservaIds.length === 0) {
        res.status(400).json({ success: false, error: 'reservaIds requerido' });
        return;
      }
      if (!asignadoNombres) {
        res.status(400).json({ success: false, error: 'asignadoNombres requerido' });
        return;
      }

      const placeholders = reservaIds.map(() => '?').join(',');
      const comentario = 'Arte corregido y enviado a revisión';

      // Obtener grupo_completo_id ANTES de la transacción (solo lectura)
      const grupos = await prisma.$queryRawUnsafe<{ grupo_completo_id: number }[]>(
        `SELECT DISTINCT grupo_completo_id FROM reservas WHERE id IN (${placeholders}) AND grupo_completo_id IS NOT NULL`,
        ...reservaIds
      );
      const grupoIds = grupos.map(g => g.grupo_completo_id);

      // Verificar que la Corrección exista y esté activa (idempotencia)
      const correccion = await prisma.tareas.findUnique({
        where: { id: correccionId },
        select: { id: true, estatus: true, campania_id: true, tipo: true },
      });
      if (!correccion) {
        res.status(404).json({ success: false, error: 'Corrección no encontrada' });
        return;
      }
      if (correccion.estatus === 'Atendido' || correccion.estatus === 'Completado') {
        // Ya se completó antes — no volver a crear Revisión duplicada
        res.json({
          success: true,
          data: { message: 'La Corrección ya estaba completada', alreadyDone: true },
        });
        return;
      }

      // Buscar tarea(s) de Revisión de artes previas para rotar roles
      const tareasRevisionPrev = await prisma.$queryRawUnsafe<{
        id: number;
        ids_reservas: string;
        responsable: string | null;
        id_responsable: number;
        asignado: string | null;
        id_asignado: string | null;
      }[]>(`
        SELECT id, ids_reservas, responsable, id_responsable, asignado, id_asignado
        FROM tareas
        WHERE campania_id = ?
          AND tipo IN ('Revision de artes', 'Revisión de artes')
          AND ids_reservas IS NOT NULL AND ids_reservas != ''
          AND (estatus IS NULL OR estatus NOT IN ('Atendido', 'Completado', 'Cancelado', 'Rechazado', 'Finalizada'))
      `, campanaId);

      const rotaciones: Array<{
        tareaId: number;
        nuevoResponsable: string | null;
        nuevoIdResponsable: number;
        nuevoAsignado: string | null;
        nuevoIdAsignado: string;
      }> = [];
      for (const t of tareasRevisionPrev) {
        const tareaReservaIds = t.ids_reservas
          .replace(/\*/g, ',')
          .split(',')
          .map(x => parseInt(x.trim()))
          .filter(x => !isNaN(x));
        const afecta = reservaIds.some(r => tareaReservaIds.includes(r));
        if (!afecta) continue;
        rotaciones.push({
          tareaId: t.id,
          nuevoResponsable: t.asignado,
          nuevoIdResponsable: t.id_asignado ? parseInt(t.id_asignado) : t.id_responsable,
          nuevoAsignado: t.responsable,
          nuevoIdAsignado: String(t.id_responsable),
        });
      }

      // TRANSACCIÓN — todo o nada
      const nuevaTareaId = await prisma.$transaction(async (tx) => {
        // 1) Reservas directas: arte_aprobado='Pendiente' + comentario_rechazo
        await tx.$executeRawUnsafe(
          `UPDATE reservas SET arte_aprobado = ?, comentario_rechazo = ? WHERE id IN (${placeholders})`,
          'Pendiente', comentario, ...reservaIds
        );

        // 2) Reservas del mismo grupo (si hay)
        if (grupoIds.length > 0) {
          const grupoPh = grupoIds.map(() => '?').join(',');
          await tx.$executeRawUnsafe(
            `UPDATE reservas SET arte_aprobado = ?, comentario_rechazo = ? WHERE grupo_completo_id IN (${grupoPh})`,
            'Pendiente', comentario, ...grupoIds
          );
        }

        // 3) Rotar roles en Revisión anterior
        for (const rot of rotaciones) {
          await tx.tareas.update({
            where: { id: rot.tareaId },
            data: {
              responsable: rot.nuevoResponsable,
              id_responsable: rot.nuevoIdResponsable,
              asignado: rot.nuevoAsignado,
              id_asignado: rot.nuevoIdAsignado,
            },
          });
        }

        // 4) Crear nueva tarea de Revisión de artes
        const nueva = await tx.tareas.create({
          data: {
            titulo: 'Revisión de artes - Corrección enviada',
            descripcion: 'Los artes han sido corregidos y están listos para revisión.',
            tipo: 'Revisión de artes',
            estatus: 'Pendiente',
            asignado: asignadoNombres,
            id_asignado: asignadoIds || '',
            responsable: userName,
            id_responsable: userId ?? 0,
            campania_id: campanaId,
            ids_reservas: reservaIds.join(','),
            id_solicitud: '',
            id_propuesta: '',
            fecha_inicio: new Date(),
            fecha_fin: new Date(Date.now() + 24 * 60 * 60 * 1000),
          },
        });

        // 5) Cerrar la Corrección como Atendida
        await tx.tareas.update({
          where: { id: correccionId },
          data: { estatus: 'Atendido' },
        });

        return nueva.id;
      });

      res.json({
        success: true,
        data: {
          message: 'Corrección completada y Revisión creada',
          nuevaRevisionId: nuevaTareaId,
          affected: reservaIds.length,
        },
      });

      // Post-commit best-effort: historial + WebSocket. Si fallan, no afectan
      // la consistencia — el flujo ya se completó atómicamente.
      try {
        const campana = await prisma.campania.findUnique({
          where: { id: campanaId },
          select: CAMPANIA_SAFE_SELECT,
        });
        if (campana?.cotizacion_id) {
          const cot = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
          if (cot?.id_propuesta) {
            await prisma.historial.create({
              data: {
                tipo: 'Arte',
                ref_id: cot.id_propuesta,
                accion: 'Pendiente',
                fecha_hora: new Date(),
                detalles: `${userName} envió corrección a revisión de ${reservaIds.length} reserva(s)`,
              },
            });
          }
        }
      } catch (histErr) {
        console.error('completarCorreccion: fallo al registrar historial (no crítico):', histErr);
      }

      try {
        emitToCampana(campanaId, SOCKET_EVENTS.ARTE_RECHAZADO, {
          campanaId, reservaIds, status: 'Pendiente', usuario: userName,
        });
        emitToCampana(campanaId, SOCKET_EVENTS.INVENTARIO_ACTUALIZADO, { campanaId });
        emitToAll(SOCKET_EVENTS.TAREA_ACTUALIZADA, { campanaId, status: 'Pendiente' });
      } catch (sockErr) {
        console.error('completarCorreccion: fallo al emitir WebSocket (no crítico):', sockErr);
      }
    } catch (error) {
      console.error('Error en completarCorreccionEnviarRevision:', error);
      const message = error instanceof Error ? error.message : 'Error al completar la corrección';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Actualizar estatus_operaciones de un arte para TODAS las reservas que comparten
   * el mismo archivo dentro de la campaña. El campo es del arte (no de la reserva
   * individual), así que un solo cambio se propaga a todas las filas que tienen
   * ese archivo en artes_tradicionales / imagenes_digitales.
   */
  async updateArteEstatusOperaciones(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { archivo, estatus_operaciones } = req.body as { archivo?: string; estatus_operaciones?: string | null };
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = parseInt(id);

      if (!campanaId || Number.isNaN(campanaId)) {
        res.status(400).json({ success: false, error: 'campanaId inválido' });
        return;
      }
      if (!archivo || typeof archivo !== 'string') {
        res.status(400).json({ success: false, error: 'Se requiere archivo (URL)' });
        return;
      }

      const nuevoValor = (estatus_operaciones && String(estatus_operaciones).trim()) || null;

      const updateTradSql = `
        UPDATE artes_tradicionales at
        JOIN reservas r ON r.id = at.id_reserva
        JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
        JOIN cotizacion ct ON CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci = sc.idquote
        JOIN campania camp ON camp.cotizacion_id = ct.id
        SET at.estatus_operaciones = ?
        WHERE at.archivo = ? AND camp.id = ?
      `;
      const affectedTrad = await prisma.$executeRawUnsafe(updateTradSql, nuevoValor, archivo, campanaId);

      const updateDigSql = `
        UPDATE imagenes_digitales img
        JOIN reservas r ON r.id = img.id_reserva
        JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
        JOIN cotizacion ct ON CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci = sc.idquote
        JOIN campania camp ON camp.cotizacion_id = ct.id
        SET img.estatus_operaciones = ?
        WHERE img.archivo = ? AND camp.id = ?
      `;
      const affectedDig = await prisma.$executeRawUnsafe(updateDigSql, nuevoValor, archivo, campanaId);

      const totalAffected = Number(affectedTrad || 0) + Number(affectedDig || 0);

      res.json({
        success: true,
        data: {
          affected: totalAffected,
          tradicional: Number(affectedTrad || 0),
          digital: Number(affectedDig || 0),
          archivo,
          estatus_operaciones: nuevoValor,
        },
      });

      emitToCampana(campanaId, SOCKET_EVENTS.ARTE_ESTATUS_OPERACIONES_ACTUALIZADO, {
        campanaId,
        archivo,
        estatus_operaciones: nuevoValor,
        affected: totalAffected,
        usuario: userName,
      });
    } catch (error) {
      console.error('Error en updateArteEstatusOperaciones:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar estatus_operaciones';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Actualizar estado de instalación (testigo)
   */
  async updateInstalado(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { reservaIds, instalado, imagenTestigo, fechaTestigo } = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = parseInt(id);

      if (!reservaIds || !Array.isArray(reservaIds) || reservaIds.length === 0) {
        res.status(400).json({
          success: false,
          error: 'Se requiere un array de reservaIds',
        });
        return;
      }

      console.log('updateInstalado - reservaIds:', reservaIds, 'instalado:', instalado);

      const placeholders = reservaIds.map(() => '?').join(',');

      // Construir campos a actualizar
      const updateFields: string[] = ['instalado = ?'];
      const updateParams: (boolean | string | number)[] = [instalado ? 1 : 0];

      if (imagenTestigo && typeof imagenTestigo === 'string' && imagenTestigo.trim()) {
        const imagenTestigoUrl = await ensureStoredFileUrl(
          imagenTestigo,
          `qeb/campana-${campanaId}/testigos`,
          'image'
        );
        updateFields.push('imagen_testigo = ?');
        updateParams.push(imagenTestigoUrl);
      }

      if (fechaTestigo) {
        updateFields.push('fecha_testigo = ?');
        updateParams.push(fechaTestigo);
      }

      // NO pisamos `estatus` al instalar (antes ponia 'Instalado' y borraba la
      // ocupacion real). La instalacion ya queda registrada en `instalado`.

      const updateQuery = `
        UPDATE reservas
        SET ${updateFields.join(', ')}
        WHERE id IN (${placeholders})
      `;

      await prisma.$executeRawUnsafe(updateQuery, ...updateParams, ...reservaIds);

      // Registrar en historial
      const campana = await prisma.campania.findUnique({ where: { id: campanaId }, select: CAMPANIA_SAFE_SELECT });
      if (campana?.cotizacion_id) {
        const cotizacion = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
        if (cotizacion?.id_propuesta) {
          await prisma.historial.create({
            data: {
              tipo: 'Instalación',
              ref_id: cotizacion.id_propuesta,
              accion: instalado ? 'Validación' : 'Rechazo',
              fecha_hora: new Date(),
              detalles: `${userName} ${instalado ? 'validó' : 'rechazó'} instalación de ${reservaIds.length} reserva(s)`,
            },
          });
        }
      }

      res.json({
        success: true,
        data: {
          message: `Instalación ${instalado ? 'validada' : 'rechazada'} para ${reservaIds.length} reserva(s)`,
          affected: reservaIds.length,
        },
      });
    } catch (error) {
      console.error('Error en updateInstalado:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar estado de instalación';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Verificar si reservas tienen tareas asociadas (para confirmar antes de limpiar arte)
   */
  async checkReservasTareas(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { reservaIds } = req.body;
      const campanaId = parseInt(id);

      if (!reservaIds || !Array.isArray(reservaIds) || reservaIds.length === 0) {
        res.json({ success: true, data: { hasTareas: false, tareas: [] } });
        return;
      }

      // Buscar tareas que contengan estas reservas (excluir completadas, atendidas y canceladas)
      const tareasQuery = `
        SELECT id, titulo, tipo, estatus, ids_reservas, responsable
        FROM tareas
        WHERE campania_id = ?
        AND ids_reservas IS NOT NULL
        AND ids_reservas != ''
        AND estatus NOT IN ('Atendido', 'Cancelado', 'Completado')
      `;
      const tareas = await prisma.$queryRawUnsafe<{
        id: number;
        titulo: string | null;
        tipo: string | null;
        estatus: string | null;
        ids_reservas: string;
        responsable: string | null;
      }[]>(tareasQuery, campanaId);

      // Filtrar solo las tareas que contienen alguna de las reservas
      const tareasAfectadas = tareas.filter(tarea => {
        const tareaReservaIds = tarea.ids_reservas
          .replace(/\*/g, ',')
          .split(',')
          .map(id => parseInt(id.trim()))
          .filter(id => !isNaN(id));
        return reservaIds.some((rid: number) => tareaReservaIds.includes(rid));
      });

      res.json({
        success: true,
        data: {
          hasTareas: tareasAfectadas.length > 0,
          tareas: tareasAfectadas.map(t => ({
            id: t.id,
            titulo: t.titulo,
            tipo: t.tipo,
            estatus: t.estatus,
            responsable: t.responsable,
            ids_reservas: t.ids_reservas,
          }))
        }
      });
    } catch (error) {
      console.error('Error en checkReservasTareas:', error);
      res.status(500).json({
        success: false,
        error: 'Error al verificar tareas de reservas'
      });
    }
  }

  /**
   * Obtener tareas de una campaña específica (versión completa con JOINs)
   */
  async getTareas(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);
      const estatus = req.query.estatus as string;
      const activas = req.query.activas === 'true';

      console.log('Fetching tareas for campana:', campanaId, 'activas:', activas);

      // Si se piden tareas activas, usar query completa con JOINs
      if (activas) {
        let estatusFilter = '';
        if (estatus) {
          estatusFilter = `AND tr.estatus = '${estatus}'`;
        }

        const tareasActivas = await prisma.$queryRaw<Array<{
          id: number;
          titulo: string | null;
          descripcion: string | null;
          contenido: string | null;
          tipo: string | null;
          estatus: string | null;
          fecha_inicio: Date;
          fecha_fin: Date;
          responsable: string | null;
          id_responsable: number;
          asignado: string | null;
          id_asignado: string | null;
          archivo: string | null;
          evidencia: string | null;
          ids_reservas: string | null;
          listado_inventario: string | null;
          proveedores_id: number | null;
          nombre_proveedores: string | null;
          num_impresiones: number | null;
          archivo_testigo: string | null;
          nombre: string | null;
          correo_electronico: string | null;
          inventario_id: string | null;
          APS: string | null;
          tarea_reserva: string | null;
          Archivo_reserva: string | null;
        }>>`
          SELECT tr.*,
                 us.nombre,
                 us.correo_electronico,
                 GROUP_CONCAT(DISTINCT COALESCE(inv.id, inv2.id) SEPARATOR ', ') as inventario_id,
                 GROUP_CONCAT(DISTINCT COALESCE(sc.id, sc2.id) SEPARATOR ', ') as APS,
                 GROUP_CONCAT(DISTINCT COALESCE(rsv.tarea, rsv2.tarea) SEPARATOR ', ') as tarea_reserva,
                 GROUP_CONCAT(DISTINCT COALESCE(rsv.Archivo, rsv2.Archivo) SEPARATOR ', ') as Archivo_reserva
          FROM tareas tr
          INNER JOIN usuario us ON us.id = tr.id_responsable
          LEFT JOIN reservas rsv ON FIND_IN_SET(rsv.id, REPLACE(tr.ids_reservas, '*', '')) > 0
          LEFT JOIN espacio_inventario epIn ON epIn.id = rsv.inventario_id
          LEFT JOIN inventarios inv ON inv.id = epIn.inventario_id
          LEFT JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
          LEFT JOIN reservas rsv2 ON FIND_IN_SET(rsv2.id, tr.listado_inventario) > 0
          LEFT JOIN espacio_inventario epIn2 ON epIn2.id = rsv2.inventario_id
          LEFT JOIN inventarios inv2 ON inv2.id = epIn2.inventario_id
          LEFT JOIN solicitudCaras sc2 ON sc2.id = rsv2.solicitudCaras_id
          WHERE tr.campania_id = ${campanaId}
            AND tr.estatus != 'Atendido'
            AND tr.estatus != 'Pendiente'
            AND tr.estatus != 'Notificación nueva'
            AND COALESCE(tr.tipo, '') NOT IN (${Prisma.join(TIPOS_TAREA_ODC)})
            AND (rsv.tarea IS NULL OR rsv.tarea != 'Aprobado')
            AND (rsv2.tarea IS NULL OR rsv2.tarea != 'Aprobado')
            ${estatus ? Prisma.sql`AND tr.estatus = ${estatus}` : Prisma.empty}
          GROUP BY tr.id, us.nombre, us.correo_electronico
          ORDER BY tr.id DESC
        `;

        const tareasFormateadas = tareasActivas.map(t => ({
          id: t.id,
          titulo: t.titulo,
          descripcion: t.descripcion,
          contenido: t.contenido,
          tipo: t.tipo,
          estatus: t.estatus,
          fecha_inicio: t.fecha_inicio,
          fecha_fin: t.fecha_fin,
          responsable: t.responsable,
          id_responsable: t.id_responsable,
          responsable_nombre: t.nombre,
          correo_electronico: t.correo_electronico,
          asignado: t.asignado,
          id_asignado: t.id_asignado,
          archivo: t.archivo,
          evidencia: t.evidencia,
          ids_reservas: t.ids_reservas,
          listado_inventario: t.listado_inventario,
          proveedores_id: t.proveedores_id,
          nombre_proveedores: t.nombre_proveedores,
          num_impresiones: t.num_impresiones,
          archivo_testigo: t.archivo_testigo,
          inventario_id: t.inventario_id,
          APS: t.APS,
          tarea_reserva: t.tarea_reserva,
          Archivo_reserva: t.Archivo_reserva,
        }));

        res.json({
          success: true,
          data: tareasFormateadas,
        });
        return;
      }

      // Query simple para todas las tareas
      const where: Record<string, unknown> = {
        campania_id: campanaId,
        // Las de ODC se atienden en Mis Tareas, no en el gestor de artes.
        tipo: { notIn: ['Notificación', ...TIPOS_TAREA_ODC] },
      };

      if (estatus) {
        where.estatus = estatus;
      }

      const tareas = await prisma.tareas.findMany({
        where,
        orderBy: { fecha_fin: 'asc' },
      });

      // Obtener nombres de responsables
      const responsableIds = [...new Set(tareas.map(t => t.id_responsable).filter(id => id > 0))];
      const usuarios = await prisma.usuario.findMany({
        where: { id: { in: responsableIds } },
        select: { id: true, nombre: true, foto_perfil: true, correo_electronico: true },
      });
      const usuarioMap = new Map(usuarios.map(u => [u.id, u]));

      const tareasConNombres = tareas.map(t => ({
        id: t.id,
        titulo: t.titulo,
        descripcion: t.descripcion,
        contenido: t.contenido,
        tipo: t.tipo,
        estatus: t.estatus,
        fecha_inicio: t.fecha_inicio,
        fecha_fin: t.fecha_fin,
        responsable: t.responsable,
        id_responsable: t.id_responsable,
        responsable_nombre: usuarioMap.get(t.id_responsable)?.nombre || t.responsable,
        responsable_foto: usuarioMap.get(t.id_responsable)?.foto_perfil || null,
        correo_electronico: usuarioMap.get(t.id_responsable)?.correo_electronico || null,
        asignado: t.asignado,
        id_asignado: t.id_asignado,
        archivo: t.archivo,
        evidencia: t.evidencia,
        ids_reservas: t.ids_reservas,
        listado_inventario: t.listado_inventario,
        proveedores_id: t.proveedores_id,
        nombre_proveedores: t.nombre_proveedores,
        num_impresiones: t.num_impresiones,
        archivo_testigo: t.archivo_testigo,
      }));

      res.json({
        success: true,
        data: tareasConNombres,
      });
    } catch (error) {
      console.error('Error en getTareas:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener tareas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Crear tarea para una campaña
   */
  async createTarea(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const {
        titulo,
        descripcion,
        tipo,
        fecha_fin,
        id_responsable,
        responsable,
        asignado,
        id_asignado,
        ids_reservas,
        proveedores_id,
        nombre_proveedores,
        contenido,
        listado_inventario,
        creador,
        impresiones, // Número de impresiones por inventario { inventario_id: cantidad }
        num_impresiones, // Total de impresiones (enviado desde frontend)
        evidencia, // Evidencia para tareas de Recepción Faltantes
      } = req.body;
      const campanaId = parseInt(id);

      // Obtener el ID y nombre del responsable desde el token JWT del usuario logueado
      const responsableId = req.user?.userId || 0;
      const responsableNombre = req.user?.nombre || '';

      // Debug: Ver qué recibimos
      console.log('createTarea - Body recibido:', { asignado, id_asignado, tipo, titulo, id_responsable });
      console.log('createTarea - Token user:', { userId: req.user?.userId, nombre: req.user?.nombre });
      console.log('createTarea - Responsable final:', { responsableId, responsableNombre });

      // Validación de campos requeridos según tipo de tarea
      if (tipo === 'Impresión') {
        if (num_impresiones === undefined || num_impresiones === null || Number(num_impresiones) <= 0) {
          res.status(400).json({
            success: false,
            error: 'El número de impresiones es requerido para tareas de tipo Impresión',
          });
          return;
        }
        if (!ids_reservas) {
          res.status(400).json({
            success: false,
            error: 'Se requieren IDs de reservas para tareas de tipo Impresión',
          });
          return;
        }
      }

      if (tipo === 'Revision de artes' || tipo === 'Revisión de artes' || tipo === 'Correccion' || tipo === 'Corrección') {
        if (!ids_reservas) {
          res.status(400).json({
            success: false,
            error: 'Se requieren IDs de reservas para tareas de Revision de artes',
          });
          return;
        }
      }

      if (tipo === 'Testigo' || tipo === 'Instalación') {
        if (!ids_reservas) {
          res.status(400).json({
            success: false,
            error: 'Se requieren IDs de reservas para tareas de Testigo/Instalación',
          });
          return;
        }
      }

      // Obtener info de la campaña para el id_propuesta
      const campana = await prisma.campania.findUnique({ where: { id: campanaId }, select: CAMPANIA_SAFE_SELECT });
      let propuestaId = '';
      let solicitudId = '';
      const campanaNombre = campana?.nombre || 'Campaña';

      if (campana?.cotizacion_id) {
        const cotizacion = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
        if (cotizacion?.id_propuesta) {
          propuestaId = cotizacion.id_propuesta.toString();
          const propuesta = await prisma.propuesta.findUnique({ where: { id: cotizacion.id_propuesta } });
          if (propuesta?.solicitud_id) {
            solicitudId = propuesta.solicitud_id.toString();
          }
        }
      }

      // Determinar fecha_fin y estatus según el tipo de tarea
      const ahora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
      const fechaFinFinal = new Date(ahora);
      fechaFinFinal.setDate(fechaFinFinal.getDate() + 7);
      let estatusFinal = 'Pendiente';

      // Para Revision de artes, Impresión, Re-impresión y Programación, estatus siempre es Activo.
      // Acepta 'Revisión de artes' (con tilde, como manda el front) y 'Revision de artes'.
      if (tipo === 'Revision de artes' || tipo === 'Revisión de artes' || tipo === 'Impresión' || tipo === 'Re-impresión' || tipo === 'Programación') {
        estatusFinal = 'Activo';
      }

      // Preparar datos de impresiones como JSON para almacenar en evidencia
      let evidenciaData: string | null = null;
      let numImpresionesTotal: number | null = null;

      // DEBUG: Log de todo el body para ver qué llega
      console.log('createTarea - tipo:', tipo, 'num_impresiones:', num_impresiones, 'impresiones:', JSON.stringify(impresiones));

      if (tipo === 'Impresión' && impresiones) {
        evidenciaData = JSON.stringify({ impresiones: impresiones || {} });
        // Usar num_impresiones enviado desde el frontend directamente
        if (num_impresiones !== undefined && num_impresiones !== null) {
          numImpresionesTotal = Number(num_impresiones);
          console.log('createTarea - numImpresionesTotal asignado:', numImpresionesTotal);
        } else {
          console.log('createTarea - num_impresiones NO llegó del frontend');
        }
      }

      // Guardar num_impresiones para cualquier tipo de tarea (Recepción, etc.)
      if (numImpresionesTotal === null && num_impresiones !== undefined && num_impresiones !== null && Number(num_impresiones) > 0) {
        numImpresionesTotal = Number(num_impresiones);
      }

      if (evidencia && !evidenciaData) {
        // Usar evidencia enviada desde el frontend (ej: para Recepción Faltantes, Programación)
        // IMPORTANTE: Limpiar archivoData de la evidencia para evitar problemas de memoria y truncamiento
        // Los archivos base64/URLs son muy grandes y deben cargarse desde la API cuando se necesiten
        try {
          const evidenciaObj = JSON.parse(evidencia);
          // Backend guard: si Recepción Faltantes llega sin guia_pdf, heredarla de la última Recepción de la campaña.
          if (
            tipo === 'Recepción' &&
            evidenciaObj?.tipo === 'recepcion_faltantes' &&
            !evidenciaObj?.guia_pdf
          ) {
            try {
              const ultimaRecepcionConGuia = await prisma.tareas.findFirst({
                where: {
                  campania_id: campanaId,
                  tipo: 'Recepción',
                  evidencia: { contains: 'guia_pdf' },
                },
                orderBy: { id: 'desc' },
                select: { evidencia: true },
              });
              if (ultimaRecepcionConGuia?.evidencia) {
                const evidenciaPrev = JSON.parse(ultimaRecepcionConGuia.evidencia);
                if (evidenciaPrev?.guia_pdf) {
                  evidenciaObj.guia_pdf = evidenciaPrev.guia_pdf;
                }
              }
            } catch (inheritErr) {
              console.warn('createTarea - no se pudo heredar guia_pdf para recepcion_faltantes:', inheritErr);
            }
          }
          // Enriquecer faltantesPorArte con nombre_arte desde biblioteca_artes.
          // Feedback Jos 2026-10-06: el drawer ASC mostraba el nombre del archivo
          // (ej. 1790963-xyz-Captura.png) en vez del nombre legible del arte.
          // Al guardar aqui el nombre_arte, el drawer y las tareas ASC derivadas
          // tienen el display correcto sin necesidad de un extra fetch desde el front.
          if (
            tipo === 'Recepción' &&
            evidenciaObj?.tipo === 'recepcion_faltantes' &&
            Array.isArray(evidenciaObj.faltantesPorArte) &&
            evidenciaObj.faltantesPorArte.length > 0
          ) {
            try {
              const urls: string[] = evidenciaObj.faltantesPorArte
                .map((f: any) => f?.arte)
                .filter((a: unknown): a is string => typeof a === 'string' && !!a);
              if (urls.length > 0) {
                const biblio = await prisma.biblioteca_artes.findMany({
                  where: { campania_id: campanaId, archivo: { in: urls } },
                  select: { archivo: true, nombre_arte: true, nombre_generico: true },
                });
                const nombrePorUrl = new Map<string, string | null>(
                  biblio.map(b => [b.archivo, b.nombre_arte || b.nombre_generico || null])
                );
                evidenciaObj.faltantesPorArte = evidenciaObj.faltantesPorArte.map((f: any) => ({
                  ...f,
                  nombre_arte: f?.nombre_arte || nombrePorUrl.get(f?.arte) || null,
                }));
              }
            } catch (nombErr) {
              console.warn('createTarea - no se pudo enriquecer faltantesPorArte con nombre_arte:', nombErr);
            }
          }

          if (evidenciaObj.archivos && Array.isArray(evidenciaObj.archivos)) {
            // Eliminar archivoData de cada archivo para reducir el tamaño
            evidenciaObj.archivos = evidenciaObj.archivos.map((a: any) => ({
              archivo: a.archivo,
              spot: a.spot,
              tipo: a.tipo,
              // NO incluir archivoData
            }));
            evidenciaData = JSON.stringify(evidenciaObj);
          } else {
            evidenciaData = JSON.stringify(evidenciaObj);
          }
        } catch (parseError) {
          // Si no es JSON válido, usar como está
          evidenciaData = evidencia;
        }
      }

      const tarea = await prisma.tareas.create({
        data: {
          titulo: titulo || 'Nueva tarea',
          descripcion,
          tipo: tipo || 'Producción',
          estatus: estatusFinal,
          fecha_inicio: ahora,
          fecha_fin: fechaFinFinal,
          id_responsable: responsableId,
          responsable: responsableNombre || null,
          // Para Revisión de artes nunca fallbackear al creador — debe venir
          // un diseñador del equipo. Si llega vacío es un error del front;
          // dejamos NULL para que sea visible y no se autoasigne en silencio.
          asignado: (tipo === 'Impresión')
            ? (responsableNombre || null)
            : (tipo === 'Revision de artes')
              ? (asignado || null)
              : (asignado || responsableNombre || null),
          // Normalizar id_asignado eliminando espacios para que el filtro
          // idAsignadoMatch del controlador de notificaciones sí matchee con
          // contains/startsWith/endsWith por coma sin espacio.
          id_asignado: ((): string | null => {
            const raw = (tipo === 'Impresión')
              ? String(responsableId)
              : (tipo === 'Revision de artes')
                ? (id_asignado || null)
                : (id_asignado || String(responsableId));
            return raw ? String(raw).replace(/\s+/g, '') : raw;
          })(),
          id_solicitud: solicitudId,
          id_propuesta: propuestaId,
          campania_id: campanaId,
          ids_reservas: ids_reservas || null,
          proveedores_id: proveedores_id || null,
          nombre_proveedores: nombre_proveedores || null,
          contenido: contenido || null,
          listado_inventario: listado_inventario || null,
          evidencia: evidenciaData, // Datos de impresiones para tipo Impresión
          num_impresiones: numImpresionesTotal,
        },
      });

      // [Side-effect] Si esta tarea es una Recepción Faltantes (resultado de
      // marcar una Recepción como parcial/incompleta), generar una tarea
      // informativa "Gestión de Recepción Parcial" por cada Analista de
      // Servicio al Cliente activo. Cada ASC ve su propia tarea, hereda la
      // evidencia con el detalle por arte y solo necesita finalizarla.
      try {
        let esRecepcionParcial = false;
        let evidenciaParcialObj: any = null;
        if (tipo === 'Recepción' && evidenciaData) {
          try {
            const evObj = JSON.parse(evidenciaData);
            if (evObj?.tipo === 'recepcion_faltantes') {
              esRecepcionParcial = true;
              evidenciaParcialObj = evObj;
            }
          } catch {}
        }

        if (esRecepcionParcial) {
          const ascs = await prisma.usuario.findMany({
            where: {
              deleted_at: null,
              user_role: 'Analista de Servicio al Cliente',
            },
            select: { id: true, nombre: true },
          });

          const totalFaltantes = Number(evidenciaParcialObj?.totalFaltantes || numImpresionesTotal || 0);
          const detallePorArte = Array.isArray(evidenciaParcialObj?.faltantesPorArte)
            ? evidenciaParcialObj.faltantesPorArte
            : [];

          const evidenciaAsc = JSON.stringify({
            tipo: 'gestion_recepcion_parcial',
            recepcionFaltantesId: tarea.id,
            recepcionFaltantesTitulo: tarea.titulo,
            totalFaltantes,
            faltantesPorArte: detallePorArte,
            campania_nombre: campanaNombre,
          });

          const descripcionAsc = `Tarea informativa: la recepción "${tarea.titulo}" se atendió de forma parcial.\n\nTotal faltantes: ${totalFaltantes}\n\nDetalle por arte:\n${detallePorArte.map((f: any) => {
            // Preferimos nombre_arte legible; fallback al nombre del archivo.
            // Feedback Jos 2026-10-06.
            const nombre = f?.nombre_arte || (f?.arte ? (String(f.arte).split('/').pop() || 'Sin arte') : 'Sin arte');
            return `- ${nombre}: ${f?.cantidad ?? 0} faltante(s)`;
          }).join('\n')}\n\nRevisa el detalle y marca como atendida cuando hayas dado seguimiento.`;

          for (const asc of ascs) {
            try {
              const tareaAsc = await prisma.tareas.create({
                data: {
                  titulo: `Recepción Parcial - ${campanaNombre}`,
                  descripcion: descripcionAsc,
                  tipo: 'Gestión de Recepción Parcial',
                  estatus: 'Activo',
                  fecha_inicio: ahora,
                  fecha_fin: fechaFinFinal,
                  id_responsable: asc.id,
                  responsable: asc.nombre,
                  asignado: asc.nombre,
                  id_asignado: String(asc.id),
                  id_solicitud: solicitudId,
                  id_propuesta: propuestaId,
                  campania_id: campanaId,
                  ids_reservas: ids_reservas || null,
                  evidencia: evidenciaAsc,
                },
              });
              emitToCampana(campanaId, SOCKET_EVENTS.TAREA_CREADA, {
                tareaId: tareaAsc.id,
                campanaId,
                tipo: tareaAsc.tipo,
                titulo: tareaAsc.titulo,
              });
              emitToAll(SOCKET_EVENTS.TAREA_CREADA, { tareaId: tareaAsc.id, tipo: tareaAsc.tipo });
            } catch (errAsc) {
              console.error(`createTarea[Recepción Parcial]: error creando tarea ASC id=${asc.id}:`, errAsc);
            }
          }
          console.log(`createTarea[Recepción Parcial]: ${ascs.length} tarea(s) creada(s) para ASC desde tarea ${tarea.id}`);
        }
      } catch (errParcial) {
        console.error('createTarea: error en side-effect Recepción Parcial:', errParcial);
      }

      // Actualizar campo tarea en las reservas si se proporcionaron ids
      if (ids_reservas) {
        const reservaIdArray = ids_reservas.split(',').map((id: string) => parseInt(id.trim())).filter((id: number) => !isNaN(id));
        if (reservaIdArray.length > 0) {
          const placeholders = reservaIdArray.map(() => '?').join(',');
          // Determinar valor de tarea según tipo
          let tareaValue = tipo || 'Producción';
          if (tipo === 'Revision de artes' || tipo === 'Revisión de artes') {
            tareaValue = 'En revisión';
          } else if (tipo === 'Impresión') {
            tareaValue = 'Pedido Solicitado';
          } else if (tipo === 'Recepción') {
            tareaValue = 'Por Recibir';
          } else if (tipo === 'Correccion' || tipo === 'Corrección') {
            tareaValue = 'En corrección';
          } else if (tipo === 'Testigo') {
            tareaValue = 'Pendiente testigo';
          } else if (tipo === 'Programación') {
            tareaValue = 'En programación';
          } else if (tipo === 'Orden de Programación') {
            tareaValue = 'Orden de programación';
          } else if (tipo === 'Instalación') {
            tareaValue = 'Pendiente instalación';
          } else if (tipo === 'Orden de Instalación') {
            tareaValue = 'Orden de instalación';
          } else if (tipo === 'Re-impresión') {
            tareaValue = 'Re-impresión Solicitada';
          }
          await prisma.$executeRawUnsafe(
            `UPDATE reservas SET tarea = ? WHERE id IN (${placeholders})`,
            tareaValue,
            ...reservaIdArray
          );
        }
      }

      // Enviar respuesta inmediatamente
      res.status(201).json({
        success: true,
        data: {
          id: tarea.id,
          titulo: tarea.titulo,
          descripcion: tarea.descripcion,
          tipo: tarea.tipo,
          estatus: tarea.estatus,
          fecha_inicio: tarea.fecha_inicio,
          fecha_fin: tarea.fecha_fin,
          campania_id: tarea.campania_id,
        },
      });

      // Emitir evento de WebSocket para notificar a otros usuarios
      emitToCampana(campanaId, SOCKET_EVENTS.TAREA_CREADA, {
        tareaId: tarea.id,
        campanaId,
        tipo: tarea.tipo,
        titulo: tarea.titulo,
      });
      // También emitir globalmente para que la página de Notificaciones/Mis Tareas se actualice
      emitToAll(SOCKET_EVENTS.TAREA_CREADA, { tareaId: tarea.id, tipo: tarea.tipo });

      // Enviar correo cuando se crea una Orden de Impresión
      if (tipo === 'Impresión') {
        const destinatarioId = parseInt(tarea.id_asignado || '0');
        if (!isNaN(destinatarioId) && destinatarioId > 0) {
          prisma.usuario.findUnique({
            where: { id: destinatarioId },
            select: { correo_electronico: true, nombre: true },
          }).then(usuarioImpresion => {
            if (usuarioImpresion?.correo_electronico && process.env.SMTP_USER && process.env.SMTP_PASS) {
              const htmlImpresion = `
              <!DOCTYPE html>
              <html>
              <head>
                <meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
              </head>
              <body style="margin: 0; padding: 0; background-color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
                <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f3f4f6; padding: 40px 20px;">
                  <tr>
                    <td align="center">
                      <table width="500" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);">
                        <tr>
                          <td style="background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); padding: 32px 40px; text-align: center;">
                            <h1 style="color: #ffffff; margin: 0; font-size: 32px; font-weight: 700; letter-spacing: -0.5px;">QEB</h1>
                            <p style="color: rgba(255,255,255,0.85); margin: 6px 0 0 0; font-size: 13px; font-weight: 500;">OOH Management</p>
                          </td>
                        </tr>
                        <tr>
                          <td style="padding: 40px;">
                            <h2 style="color: #1f2937; margin: 0 0 8px 0; font-size: 22px; font-weight: 600;">Nueva Orden de Impresión</h2>
                            <p style="color: #6b7280; margin: 0 0 24px 0; font-size: 15px; line-height: 1.5;">
                              Hola <strong style="color: #374151;">${usuarioImpresion.nombre}</strong>, se ha creado una nueva orden de impresión.
                            </p>

                            <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f9fafb; border-radius: 12px; border: 1px solid #e5e7eb; margin-bottom: 24px;">
                              <tr>
                                <td style="padding: 20px;">
                                  <table width="100%" cellpadding="0" cellspacing="0">
                                    <tr>
                                      <td style="padding-bottom: 12px;">
                                        <span style="display: inline-block; background-color: #8b5cf6; color: #ffffff; font-size: 11px; font-weight: 600; padding: 4px 10px; border-radius: 20px; text-transform: uppercase; letter-spacing: 0.5px;">Orden de Impresión</span>
                                      </td>
                                    </tr>
                                    <tr>
                                      <td>
                                        <h3 style="color: #1f2937; margin: 0 0 8px 0; font-size: 18px; font-weight: 600;">${titulo || 'Orden de Impresión'}</h3>
                                        <p style="color: #6b7280; margin: 0; font-size: 14px; line-height: 1.5;">${contenido || descripcion || ''}</p>
                                      </td>
                                    </tr>
                                  </table>
                                </td>
                              </tr>
                            </table>

                            <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 28px;">
                              <tr>
                                <td style="padding: 12px 0; border-bottom: 1px solid #e5e7eb;">
                                  <table width="100%" cellpadding="0" cellspacing="0">
                                    <tr>
                                      <td width="24" valign="top">
                                        <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">📊</div>
                                      </td>
                                      <td style="padding-left: 12px;">
                                        <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Campaña</p>
                                        <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${campanaNombre}</p>
                                      </td>
                                    </tr>
                                  </table>
                                </td>
                              </tr>
                              <tr>
                                <td style="padding: 12px 0; border-bottom: 1px solid #e5e7eb;">
                                  <table width="100%" cellpadding="0" cellspacing="0">
                                    <tr>
                                      <td width="24" valign="top">
                                        <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">🏢</div>
                                      </td>
                                      <td style="padding-left: 12px;">
                                        <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Proveedor</p>
                                        <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${nombre_proveedores || 'No especificado'}</p>
                                      </td>
                                    </tr>
                                  </table>
                                </td>
                              </tr>
                              <tr>
                                <td style="padding: 12px 0; border-bottom: 1px solid #e5e7eb;">
                                  <table width="100%" cellpadding="0" cellspacing="0">
                                    <tr>
                                      <td width="24" valign="top">
                                        <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">🖨️</div>
                                      </td>
                                      <td style="padding-left: 12px;">
                                        <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Cantidad de Impresiones</p>
                                        <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${numImpresionesTotal || num_impresiones || 0}</p>
                                      </td>
                                    </tr>
                                  </table>
                                </td>
                              </tr>
                              <tr>
                                <td style="padding: 12px 0; border-bottom: 1px solid #e5e7eb;">
                                  <table width="100%" cellpadding="0" cellspacing="0">
                                    <tr>
                                      <td width="24" valign="top">
                                        <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">📅</div>
                                      </td>
                                      <td style="padding-left: 12px;">
                                        <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Fecha Estimada de Entrega</p>
                                        <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${fechaFinFinal.toLocaleDateString('es-MX', { day: '2-digit', month: 'long', year: 'numeric' })}</p>
                                      </td>
                                    </tr>
                                  </table>
                                </td>
                              </tr>
                              <tr>
                                <td style="padding: 12px 0;">
                                  <table width="100%" cellpadding="0" cellspacing="0">
                                    <tr>
                                      <td width="24" valign="top">
                                        <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">✨</div>
                                      </td>
                                      <td style="padding-left: 12px;">
                                        <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Creado por</p>
                                        <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${responsableNombre}</p>
                                      </td>
                                    </tr>
                                  </table>
                                </td>
                              </tr>
                            </table>

                            <table width="100%" cellpadding="0" cellspacing="0">
                              <tr>
                                <td align="center">
                                  <a href="${APP_URL}/campanas/${campanaId}/tareas" style="display: inline-block; background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); color: #ffffff; padding: 14px 40px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 15px; box-shadow: 0 4px 14px rgba(139, 92, 246, 0.4);">Ver Orden</a>
                                </td>
                              </tr>
                            </table>

                          </td>
                        </tr>
                        <tr>
                          <td style="background-color: #1f2937; padding: 24px 40px; text-align: center;">
                            <p style="color: #9ca3af; font-size: 12px; margin: 0;">Mensaje automático del sistema QEB.</p>
                            <p style="color: #6b7280; font-size: 11px; margin: 8px 0 0 0;">© ${new Date().getFullYear()} QEB OOH Management</p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                </table>
              </body>
              </html>`;

              transporter.sendMail({
                from: process.env.SMTP_FROM || '"QEB Sistema" <no-reply@qeb.mx>',
                to: usuarioImpresion.correo_electronico,
                subject: `Orden de Impresión - ${campanaNombre}`,
                html: htmlImpresion,
              }).then(() => {
                console.log('Correo de orden de impresión enviado a:', usuarioImpresion.correo_electronico);
                prisma.correos_enviados.create({
                  data: {
                    remitente: 'no-reply@qeb.mx',
                    destinatario: usuarioImpresion.correo_electronico!,
                    asunto: `Orden de Impresión - ${campanaNombre}`,
                    cuerpo: htmlImpresion,
                  },
                }).catch((err: any) => console.error('Error guardando correo de orden de impresión:', err));
              }).catch((emailError: any) => {
                console.error('Error enviando correo de orden de impresión:', emailError);
              });
            }
          }).catch((err: any) => console.error('Error buscando usuario para correo de impresión:', err));
        }
      }

      // Enviar correo al asignado de forma asíncrona (no bloquea la respuesta).
      // Para tareas de Diseño (Revisión/Corrección) tambien CC al Coordinador de Diseño.
      const EMAIL_TIPOS_ASIGNADO = ['Revision de artes', 'Revisión de artes', 'Correccion', 'Corrección', 'Instalación', 'Impresión'];
      const DISENO_TIPOS = ['Revision de artes', 'Revisión de artes', 'Correccion', 'Corrección'];
      if (EMAIL_TIPOS_ASIGNADO.includes(tipo || '') && id_asignado) {
        const asignadoIdNum = parseInt(id_asignado);
        if (!isNaN(asignadoIdNum)) {
          prisma.usuario.findUnique({
            where: { id: asignadoIdNum },
            select: { correo_electronico: true, nombre: true },
          }).then(async usuarioAsignado => {
            if (usuarioAsignado?.correo_electronico && process.env.SMTP_USER && process.env.SMTP_PASS
            && await correoPermitido(asignadoIdNum, 'tarea', tipo)) {
              // Coordinador(es) de Diseño en CC para tareas de Diseño (no duplicar si es creador o asignado)
              let ccEmails: string[] = [];
              if (DISENO_TIPOS.includes(tipo || '')) {
                const coordinadores = await prisma.usuario.findMany({
                  where: { user_role: 'Coordinador de Diseño', deleted_at: null },
                  select: { id: true, correo_electronico: true },
                });
                ccEmails = coordinadores
                  .filter(c => !!c.correo_electronico)
                  .filter(c => c.id !== responsableId && c.id !== asignadoIdNum)
                  .map(c => c.correo_electronico as string);
              }
              const htmlBody = `
              <!DOCTYPE html>
              <html>
              <head>
                <meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
              </head>
              <body style="margin: 0; padding: 0; background-color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
                <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f3f4f6; padding: 40px 20px;">
                  <tr>
                    <td align="center">
                      <table width="500" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);">
                        
                        <!-- Header -->
                        <tr>
                          <td style="background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); padding: 32px 40px; text-align: center;">
                            <h1 style="color: #ffffff; margin: 0; font-size: 32px; font-weight: 700; letter-spacing: -0.5px;">QEB</h1>
                            <p style="color: rgba(255,255,255,0.85); margin: 6px 0 0 0; font-size: 13px; font-weight: 500;">OOH Management</p>
                          </td>
                        </tr>

                        <!--Main Content-->
                        <tr>
                          <td style="padding: 40px;">
                            
                            <!-- Title -->
                            <h2 style="color: #1f2937; margin: 0 0 8px 0; font-size: 22px; font-weight: 600;">Nueva Tarea Asignada</h2>
                            <p style="color: #6b7280; margin: 0 0 24px 0; font-size: 15px; line-height: 1.5;">
                              Hola <strong style="color: #374151;">${usuarioAsignado.nombre}</strong>, se te ha asignado una nueva tarea.
                            </p>

                            <!-- Task Card -->
                            <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f9fafb; border-radius: 12px; border: 1px solid #e5e7eb; margin-bottom: 24px;">
                              <tr>
                                <td style="padding: 20px;">
                                  <table width="100%" cellpadding="0" cellspacing="0">
                                    <tr>
                                      <td style="padding-bottom: 12px;">
                                        <span style="display: inline-block; background-color: #8b5cf6; color: #ffffff; font-size: 11px; font-weight: 600; padding: 4px 10px; border-radius: 20px; text-transform: uppercase; letter-spacing: 0.5px;">${tipo}</span>
                                      </td>
                                    </tr>
                                    <tr>
                                      <td>
                                        <h3 style="color: #1f2937; margin: 0 0 8px 0; font-size: 18px; font-weight: 600;">${titulo || 'Nueva tarea'}</h3>
                                        <p style="color: #6b7280; margin: 0; font-size: 14px; line-height: 1.5;">${contenido || descripcion || ''}</p>
                                      </td>
                                    </tr>
                                  </table>
                                </td>
                              </tr>
                            </table>

                            <!-- Info Grid -->
                            <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 28px;">
                              <tr>
                                <td style="padding: 12px 0; border-bottom: 1px solid #e5e7eb;">
                                  <table width="100%" cellpadding="0" cellspacing="0">
                                    <tr>
                                      <td width="24" valign="top">
                                        <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">📊</div>
                                      </td>
                                      <td style="padding-left: 12px;">
                                        <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Campaña</p>
                                        <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${campanaNombre}</p>
                                      </td>
                                    </tr>
                                  </table>
                                </td>
                              </tr>
                              
                              <tr>
                                <td style="padding: 12px 0;">
                                  <table width="100%" cellpadding="0" cellspacing="0">
                                    <tr>
                                      <td width="24" valign="top">
                                        <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">✨</div>
                                      </td>
                                      <td style="padding-left: 12px;">
                                        <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Creado por</p>
                                        <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${responsableNombre}</p>
                                      </td>
                                    </tr>
                                  </table>
                                </td>
                              </tr>
                            </table>

                            <!-- CTA Button -->
                            <table width="100%" cellpadding="0" cellspacing="0">
                              <tr>
                                <td align="center">
                                  <a href="${APP_URL}/campanas/${campanaId}/tareas" style="display: inline-block; background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); color: #ffffff; padding: 14px 40px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 15px; box-shadow: 0 4px 14px rgba(139, 92, 246, 0.4);">Ver Tarea</a>
                                </td>
                              </tr>
                            </table>

                          </td>
                        </tr>

                        <!-- Footer -->
                        <tr>
                          <td style="background-color: #1f2937; padding: 24px 40px; text-align: center;">
                            <p style="color: #9ca3af; font-size: 12px; margin: 0;">Mensaje automático del sistema QEB.</p>
                            <p style="color: #6b7280; font-size: 11px; margin: 8px 0 0 0;">© ${new Date().getFullYear()} QEB OOH Management</p>
                          </td>
                        </tr>

                      </table>
                    </td>
                  </tr>
                </table>
              </body>
              </html>`;

              transporter.sendMail({
                from: process.env.SMTP_FROM || '"QEB Sistema" <no-reply@qeb.mx>',
                to: usuarioAsignado.correo_electronico,
                cc: ccEmails.length > 0 ? ccEmails : undefined,
                subject: `Nueva tarea: ${titulo || tipo}`,
                html: htmlBody,
              }).then(() => {
                console.log('Correo de tarea enviado a:', usuarioAsignado.correo_electronico, ccEmails.length > 0 ? `(cc: ${ccEmails.join(', ')})` : '');
                // Guardar en correos_enviados (un registro por destinatario)
                const allRecipients = [usuarioAsignado.correo_electronico, ...ccEmails];
                for (const dest of allRecipients) {
                  prisma.correos_enviados.create({
                    data: {
                      remitente: 'no-reply@qeb.mx',
                      destinatario: dest,
                      asunto: `Nueva tarea: ${titulo || tipo}`,
                      cuerpo: htmlBody,
                    },
                  }).catch(err => console.error('Error guardando correo enviado:', err));
                }
              }).catch(emailError => {
                console.error('Error enviando correo de tarea:', emailError);
              });
            }
          }).catch(err => console.error('Error buscando usuario para correo:', err));
        }
      }
    } catch (error) {
      console.error('Error en createTarea:', error);
      const message = error instanceof Error ? error.message : 'Error al crear tarea';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Actualizar tarea
   */
  async updateTarea(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id, tareaId } = req.params;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const {
        titulo,
        descripcion,
        tipo,
        estatus,
        fecha_fin,
        asignado,
        id_asignado,
        archivo,
        evidencia,
        archivo_testigo,
      } = req.body;

      // Snapshot del id_asignado previo para detectar cambios en tareas de Diseño
      const tareaPrevia = await prisma.tareas.findUnique({
        where: { id: parseInt(tareaId) },
        select: {
          tipo: true,
          titulo: true,
          id_asignado: true,
          campania_id: true,
          id_propuesta: true,
          id_solicitud: true,
        },
      });

      const esOdc = esTareaOdc(tareaPrevia?.tipo);
      if (esOdc && estatus !== undefined) {
        await cambiarEstatusTareaOdc(parseInt(tareaId), estatus, { id: userId || 0, nombre: userName, rol: req.user?.rol });
      }

      const updateData: Record<string, unknown> = {};
      if (titulo !== undefined) updateData.titulo = titulo;
      if (descripcion !== undefined) updateData.descripcion = descripcion;
      if (tipo !== undefined && !esOdc) updateData.tipo = tipo;
      if (estatus !== undefined && !esOdc) updateData.estatus = estatus;
      if (fecha_fin !== undefined) updateData.fecha_fin = new Date(fecha_fin);
      if (asignado !== undefined) updateData.asignado = asignado;
      if (id_asignado !== undefined) updateData.id_asignado = id_asignado;
      if (archivo !== undefined) {
        if (typeof archivo === 'string' && archivo.trim()) {
          updateData.archivo = await ensureStoredFileUrl(
            archivo,
            `qeb/campana-${id}/artes`,
            'image'
          );
        } else {
          updateData.archivo = archivo;
        }
      }
      if (evidencia !== undefined) updateData.evidencia = evidencia;
      if (archivo_testigo !== undefined) {
        if (typeof archivo_testigo === 'string' && archivo_testigo.trim()) {
          updateData.archivo_testigo = await ensureStoredFileUrl(
            archivo_testigo,
            `qeb/campana-${id}/testigos`,
            'image'
          );
        } else {
          updateData.archivo_testigo = archivo_testigo;
        }
      }

      const tarea = await prisma.tareas.update({
        where: { id: parseInt(tareaId) },
        data: updateData,
      });

      // Hook Prueba de Color: si la tarea es 'Seguimiento Prueba de color' y
      // acaba de pasar a Finalizada, la prueba asociada pasa a aprobada.
      // Feedback Jos 2026-09-25.
      if (
        estatus === 'Finalizada' &&
        tarea.tipo === 'Seguimiento Prueba de color' &&
        userId
      ) {
        try {
          const pruebaAprobadaId = await onFinalizarTareaSeguimiento(
            { id: tarea.id, tipo: tarea.tipo, contenido: tarea.contenido },
            userId,
            userName,
          );
          if (pruebaAprobadaId) {
            console.log(`[updateTarea] Prueba de color #${pruebaAprobadaId} marcada aprobada por finalizar tarea seguimiento #${tarea.id}`);
          }
        } catch (e) {
          console.error('[updateTarea] onFinalizarTareaSeguimiento falló:', e);
        }
      }

      // Hook Actividad Comercial: al cambiar el estatus (Finalizada/Cancelada
      // u otra transición) dejar registro en historial + espejo en el ID
      // vinculado (campaña/propuesta). Feedback Jos 2026-09-25.
      if (
        tarea.tipo === 'Actividad Comercial' &&
        userId &&
        (estatus !== undefined || fecha_fin !== undefined || asignado !== undefined || archivo !== undefined || evidencia !== undefined)
      ) {
        try {
          const contenidoJson = tarea.contenido ? (() => {
            try { return JSON.parse(tarea.contenido); } catch { return null; }
          })() : null;
          const detalle = contenidoJson
            ? [contenidoJson.subtipo, contenidoJson.ref_id ? `#${contenidoJson.ref_id}` : null].filter(Boolean).join(' ')
            : '';

          // Cambios relevantes en el UPDATE genérico.
          const cambios: Array<{ campo: string; label: string; antes: unknown; despues: unknown }> = [];
          if (estatus !== undefined && tareaPrevia && (tareaPrevia as { estatus?: string }).estatus !== estatus) {
            cambios.push({ campo: 'estatus', label: 'Estatus', antes: (tareaPrevia as { estatus?: string }).estatus, despues: estatus });
          }

          const esFinalizacion = estatus === 'Finalizada' || estatus === 'Cerrado';
          const accionBase = esFinalizacion
            ? 'Finalizó actividad comercial'
            : 'Actualizó actividad comercial';

          await logHistorial({
            tipo: 'Tarea',
            refId: tarea.id,
            accion: detalle ? `${accionBase} (${detalle})` : accionBase,
            usuario: userName,
            usuarioId: userId,
            origen: 'notificaciones_actividad_comercial',
            cambios: cambios.length ? cambios : undefined,
            extras: contenidoJson ? {
              cliente: contenidoJson.cliente,
              marca: contenidoJson.marca,
              subtipo: contenidoJson.subtipo,
              ref_id: contenidoJson.ref_id,
            } : undefined,
          });

          // Espejo en el historial del ID vinculado.
          if (tarea.campania_id) {
            await logHistorial({
              tipo: 'Campaña', refId: tarea.campania_id,
              accion: detalle ? `Actividad comercial #${tarea.id} ${esFinalizacion ? 'finalizada' : 'actualizada'} (${detalle})` : `Actividad comercial #${tarea.id} ${esFinalizacion ? 'finalizada' : 'actualizada'}`,
              usuario: userName, usuarioId: userId,
              origen: 'notificaciones_actividad_comercial',
              extras: { tareaId: tarea.id, estatus: estatus ?? undefined },
            });
          } else if (tarea.id_propuesta) {
            const propuestaIdNum = Number(tarea.id_propuesta);
            if (Number.isFinite(propuestaIdNum) && propuestaIdNum > 0) {
              await logHistorial({
                tipo: 'Propuesta', refId: propuestaIdNum,
                accion: detalle ? `Actividad comercial #${tarea.id} ${esFinalizacion ? 'finalizada' : 'actualizada'} (${detalle})` : `Actividad comercial #${tarea.id} ${esFinalizacion ? 'finalizada' : 'actualizada'}`,
                usuario: userName, usuarioId: userId,
                origen: 'notificaciones_actividad_comercial',
                extras: { tareaId: tarea.id, estatus: estatus ?? undefined },
              });
            }
          }
        } catch (e) {
          console.error('[updateTarea] hook Actividad Comercial falló:', e);
        }
      }

      // [Fix #264] Hook Recepción: dejar registro en historial cuando cambia
      // el estatus de una tarea de Recepción o Recepción Parcial (atender,
      // completar). Jos pidió integrar las recepciones al Historial de
      // Acciones para que operaciones vea cuando se gestionan.
      const esRecepcion = tarea.tipo === 'Recepción';
      let esRecepcionParcial = false;
      try {
        if (tarea.evidencia) {
          const ev = JSON.parse(tarea.evidencia);
          esRecepcionParcial = ev?.tipo === 'recepcion_parcial' || ev?.tipo === 'recepcion_faltantes';
        }
      } catch {}
      if ((esRecepcion || esRecepcionParcial) && userId && estatus !== undefined) {
        try {
          const nombreTipo = esRecepcionParcial ? 'Recepción Parcial' : 'Recepción';
          const esAtencion = estatus === 'Atendido' || estatus === 'Completado' || estatus === 'Finalizada';
          const accionBase = esAtencion ? `Atendió ${nombreTipo.toLowerCase()}` : `Actualizó ${nombreTipo.toLowerCase()}`;
          const detalleCampana = tarea.campania_id ? ` de campaña #${tarea.campania_id}` : '';
          const accionFinal = `${accionBase} #${tarea.id}${detalleCampana}`;

          await logHistorial({
            tipo: 'Tarea',
            refId: tarea.id,
            accion: accionFinal,
            usuario: userName,
            usuarioId: userId,
            origen: 'gestor_artes_recepcion',
            extras: {
              tareaId: tarea.id,
              tareaTipo: nombreTipo,
              estatus: estatus,
              campaniaId: tarea.campania_id ?? undefined,
              titulo: tarea.titulo ?? undefined,
            },
          });

          // Espejo en el historial de la campaña para que aparezca al filtrar
          // por esa campaña en el Historial de Acciones.
          if (tarea.campania_id) {
            await logHistorial({
              tipo: 'Campaña',
              refId: tarea.campania_id,
              accion: `${nombreTipo} #${tarea.id} ${esAtencion ? 'atendida' : 'actualizada'}`,
              usuario: userName,
              usuarioId: userId,
              origen: 'gestor_artes_recepcion',
              extras: { tareaId: tarea.id, estatus },
            });
          }
        } catch (e) {
          console.error('[updateTarea] hook Recepción falló:', e);
        }
      }

      // Hook Almacen Artes — al atender una tarea de Recepción, sumar al
      // stock los artes recibidos (num_impresiones - faltantes). Idempotente
      // por tarea_id. #1219184885843086
      if (esRecepcion && tarea.campania_id && (estatus === 'Atendido' || estatus === 'Completado' || estatus === 'Finalizada')) {
        try {
          const idsReservas = String(tarea.ids_reservas || '')
            .split(',').map(s => parseInt(s.trim())).filter(n => Number.isFinite(n) && n > 0);
          let faltantesPorArte: Array<{ arte: string; cantidad_faltante: number }> = [];
          if (tarea.evidencia) {
            try {
              const ev = JSON.parse(tarea.evidencia);
              if (Array.isArray(ev?.faltantesPorArte)) faltantesPorArte = ev.faltantesPorArte;
            } catch {}
          }
          await aplicarHookRecepcion(prisma, {
            tareaId: tarea.id,
            campaniaId: tarea.campania_id,
            numImpresiones: Number(tarea.num_impresiones || 0),
            idsReservas,
            faltantesPorArte,
            usuarioId: userId ?? null,
            usuarioNombre: userName,
          });
        } catch (e) {
          console.error('[updateTarea] hook Almacen Artes Recepcion fallo (no bloquea):', e);
        }
      }

      // Hook Almacen Artes — al atender una tarea de Instalación (flujo normal
      // del usuario, no la auto-creada por markReservasComoInstaladas), restar
      // 1 del stock por cada reserva marcada como instalada. Idempotente.
      // #1219184885843086
      if (tarea.tipo === 'Instalación' && tarea.campania_id && (estatus === 'Atendido' || estatus === 'Completado' || estatus === 'Finalizada')) {
        try {
          const idsReservas = String(tarea.ids_reservas || '')
            .split(',').map(s => parseInt(s.trim())).filter(n => Number.isFinite(n) && n > 0);
          if (idsReservas.length > 0) {
            await aplicarHookInstalacion(prisma, {
              tareaId: tarea.id,
              campaniaId: tarea.campania_id,
              idsReservas,
              usuarioId: userId ?? null,
              usuarioNombre: userName,
            });
          }
        } catch (e) {
          console.error('[updateTarea] hook Almacen Artes Instalacion fallo (no bloquea):', e);
        }
      }

      // Notificar cambios de asignado en tareas de Diseño (Revisión/Corrección):
      // al nuevo asignado le llega una notificación de "te asignaron", al anterior
      // le llega "tu tarea fue reasignada" y la tarea desaparece de su bandeja porque
      // el filtro de notificaciones empareja id_asignado.
      const TIPOS_DISENO = ['Revision de artes', 'Revisión de artes', 'Correccion', 'Corrección'];
      const tareaEsDiseno = tareaPrevia && TIPOS_DISENO.includes(tareaPrevia.tipo || '');
      if (id_asignado !== undefined && tareaEsDiseno) {
        const parseIds = (raw: string | null | undefined) => new Set(
          String(raw || '')
            .split(',')
            .map(s => s.trim())
            .filter(s => s.length > 0 && !isNaN(parseInt(s)))
            .map(s => parseInt(s)),
        );
        const idsAntes = parseIds(tareaPrevia?.id_asignado);
        const idsAhora = parseIds(typeof id_asignado === 'string' ? id_asignado : String(id_asignado));
        const removidos = [...idsAntes].filter(uid => !idsAhora.has(uid));
        const agregados = [...idsAhora].filter(uid => !idsAntes.has(uid));

        if (removidos.length > 0 || agregados.length > 0) {
          let nombreCampana = 'Campaña';
          if (tareaPrevia?.campania_id) {
            const camp = await prisma.campania.findUnique({
              where: { id: tareaPrevia.campania_id },
              select: { nombre: true },
            });
            nombreCampana = camp?.nombre || 'Campaña';
          }

          const tituloTarea = tareaPrevia?.titulo || tarea.titulo || 'Tarea de Diseño';
          const tipoLabel = (tareaPrevia?.tipo || '').toLowerCase().includes('correc')
            ? 'Corrección'
            : 'Revisión de artes';
          const now = new Date();
          const fechaFinNotif = new Date(now.getTime() + 24 * 60 * 60 * 1000);

          for (const uidRemovido of removidos) {
            if (userId && uidRemovido === userId) continue;
            await prisma.tareas.create({
              data: {
                titulo: `Tarea de Diseño reasignada - ${nombreCampana}`,
                descripcion: `${userName} reasignó la tarea "${tituloTarea}" (${tipoLabel}) a otro diseñador.`,
                tipo: 'Notificación',
                estatus: 'Pendiente',
                id_responsable: uidRemovido,
                responsable: '',
                id_solicitud: tareaPrevia?.id_solicitud || '',
                id_propuesta: tareaPrevia?.id_propuesta || '',
                campania_id: tareaPrevia?.campania_id || null,
                fecha_inicio: now,
                fecha_fin: fechaFinNotif,
                asignado: userName,
                id_asignado: userId ? userId.toString() : '',
              },
            });
          }

          for (const uidAgregado of agregados) {
            if (userId && uidAgregado === userId) continue;
            await prisma.tareas.create({
              data: {
                titulo: `Te asignaron una tarea de Diseño - ${nombreCampana}`,
                descripcion: `${userName} te asignó la tarea "${tituloTarea}" (${tipoLabel}).`,
                tipo: 'Notificación',
                estatus: 'Pendiente',
                id_responsable: uidAgregado,
                responsable: '',
                id_solicitud: tareaPrevia?.id_solicitud || '',
                id_propuesta: tareaPrevia?.id_propuesta || '',
                campania_id: tareaPrevia?.campania_id || null,
                fecha_inicio: now,
                fecha_fin: fechaFinNotif,
                asignado: userName,
                id_asignado: userId ? userId.toString() : '',
              },
            });
          }
        }
      }

      // Si es una tarea de Programación que se completa y tiene orden padre, auto-finalizar la orden
      if (tarea.tipo === 'Programación' && estatus === 'Completado' && tarea.evidencia) {
        try {
          const ev = JSON.parse(tarea.evidencia);
          if (ev.orden_programacion_id) {
            await prisma.tareas.update({
              where: { id: ev.orden_programacion_id },
              data: { estatus: 'Finalizada' },
            });
            console.log(`Orden de Programación ${ev.orden_programacion_id} auto-finalizada`);

            // Emitir evento WebSocket para la orden actualizadaa
            if (tarea.campania_id) {
              emitToCampana(tarea.campania_id, SOCKET_EVENTS.TAREA_ACTUALIZADA, {
                tareaId: ev.orden_programacion_id,
                campanaId: tarea.campania_id,
                estatus: 'Finalizada',
              });
            }
          }
        } catch (e) {
          console.error('Error auto-finalizando orden de programación:', e);
        }
      }

      // Si es una tarea de Instalación que se completa y tiene orden padre, auto-finalizar la orden
      if (tarea.tipo === 'Instalación' && estatus === 'Completado' && tarea.evidencia) {
        try {
          const ev = JSON.parse(tarea.evidencia);
          if (ev.orden_instalacion_id) {
            await prisma.tareas.update({
              where: { id: ev.orden_instalacion_id },
              data: { estatus: 'Finalizada' },
            });
            console.log(`Orden de Instalación ${ev.orden_instalacion_id} auto-finalizada`);

            // Emitir evento WebSocket para la orden actualizada
            if (tarea.campania_id) {
              emitToCampana(tarea.campania_id, SOCKET_EVENTS.TAREA_ACTUALIZADA, {
                tareaId: ev.orden_instalacion_id,
                campanaId: tarea.campania_id,
                estatus: 'Finalizada',
              });
            }
          }
        } catch (e) {
          console.error('Error auto-finalizando orden de instalación:', e);
        }
      }

      // Si es una tarea de tipo Testigo y se está completando, actualizar el estado de instalación a validado
      if (tipo === 'Testigo' && estatus === 'Completado' && tarea.ids_reservas) {
        const reservaIds = tarea.ids_reservas.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id));
        if (reservaIds.length > 0) {
          // Actualizar las reservas a instalado = true (validado)
          await prisma.reservas.updateMany({
            where: { id: { in: reservaIds } },
            data: { instalado: true },
          });
          console.log(`Testigo completado: ${reservaIds.length} reservas marcadas como validadas`);
        }
      }

      // [Auto-Instalación] Si una Recepción pasa a Atendido/Completado, crear automáticamente
      // una tarea de Instalación (Pendiente) para los ids_reservas que aún no tengan tarea
      // de Instalación / Orden de Instalación. Aplica al flujo normal Impresión→Recepción
      // y al flujo "Cliente imprime" (que sólo crea Recepción). Las Recepciones de tipo
      // "Faltantes" se ignoran porque representan inventario aún no recibido.
      if (
        tarea.tipo === 'Recepción' &&
        (estatus === 'Atendido' || estatus === 'Completado') &&
        tarea.campania_id
      ) {
        try {
          let esRecepcionFaltantes = false;
          if (tarea.evidencia) {
            try {
              const ev = JSON.parse(tarea.evidencia);
              esRecepcionFaltantes = ev?.tipo === 'recepcion_faltantes';
            } catch {}
          }

          const idsReservasRaw = tarea.ids_reservas || '';
          const reservaIdsArray = idsReservasRaw
            .split(',')
            .map((s: string) => parseInt(s.trim()))
            .filter((n: number) => !isNaN(n));

          if (!esRecepcionFaltantes && reservaIdsArray.length > 0) {
            // Reservas que ya están cubiertas por una Instalación u Orden de Instalación
            const tareasInstalacionExistentes = await prisma.tareas.findMany({
              where: {
                campania_id: tarea.campania_id,
                tipo: { in: ['Instalación', 'Orden de Instalación'] },
              },
              select: { id: true, ids_reservas: true },
            });

            const idsCubiertos = new Set<number>();
            tareasInstalacionExistentes.forEach(t => {
              (t.ids_reservas || '')
                .split(',')
                .map((s: string) => parseInt(s.trim()))
                .filter((n: number) => !isNaN(n))
                .forEach(n => idsCubiertos.add(n));
            });

            const idsSinInstalacion = reservaIdsArray.filter((n: number) => !idsCubiertos.has(n));

            if (idsSinInstalacion.length > 0) {
              const ahoraInst = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
              const fechaFinDefault = new Date(ahoraInst.getTime() + 7 * 24 * 60 * 60 * 1000);

              const tituloInst = tarea.titulo
                ? tarea.titulo.replace(/^Recepción\s*-\s*/i, 'Instalación - ')
                : 'Instalación';

              const tareaInstalacion = await prisma.tareas.create({
                data: {
                  titulo: tituloInst,
                  descripcion: tarea.descripcion || null,
                  tipo: 'Instalación',
                  estatus: 'Pendiente',
                  fecha_inicio: ahoraInst,
                  fecha_fin: fechaFinDefault,
                  id_responsable: req.user?.userId || 0,
                  responsable: req.user?.nombre || '',
                  asignado: null,
                  id_asignado: null,
                  id_solicitud: tarea.id_solicitud || '',
                  id_propuesta: tarea.id_propuesta || '',
                  campania_id: tarea.campania_id,
                  ids_reservas: idsSinInstalacion.join(','),
                  listado_inventario: tarea.listado_inventario || idsSinInstalacion.join(','),
                  evidencia: JSON.stringify({ origen: 'auto_from_recepcion', recepcion_id: tarea.id }),
                },
              });

              // Marcar reservas como "Pendiente instalación"
              const placeholdersInst = idsSinInstalacion.map(() => '?').join(',');
              await prisma.$executeRawUnsafe(
                `UPDATE reservas SET tarea = ? WHERE id IN (${placeholdersInst})`,
                'Pendiente instalación',
                ...idsSinInstalacion
              );

              emitToCampana(tarea.campania_id, SOCKET_EVENTS.TAREA_CREADA, {
                tareaId: tareaInstalacion.id,
                campanaId: tarea.campania_id,
                tipo: 'Instalación',
                titulo: tareaInstalacion.titulo,
              });
              emitToAll(SOCKET_EVENTS.TAREA_CREADA, { tareaId: tareaInstalacion.id, tipo: 'Instalación' });

              console.log(
                `Auto-Instalación creada (id=${tareaInstalacion.id}) desde Recepción ${tarea.id}: ${idsSinInstalacion.length} reservas`
              );
            } else {
              console.log(
                `Recepción ${tarea.id} atendida: todas las reservas ya tienen Instalación/Orden, no se autocrea.`
              );
            }
          }
        } catch (errAutoInst) {
          console.error('Error auto-creando Instalación desde Recepción:', errAutoInst);
        }
      }

      // Si es tarea de ajuste y se finaliza, verificar si todas las hermanas ya están finalizadas
      if (
        ['Atendido', 'Completado', 'Finalizada'].includes(tarea.estatus || '') &&
        ['Ajuste Cto Cliente', 'Ajuste de Caras', 'Ajuste Comercial'].includes(tarea.tipo || '') &&
        tarea.id_propuesta
      ) {
        const tareasHermanas = await prisma.tareas.findMany({
          where: {
            id_propuesta: tarea.id_propuesta,
            tipo: tarea.tipo,
          },
          select: { id: true, estatus: true },
        });

        const todasFinalizadas = tareasHermanas.every(t =>
          ['Atendido', 'Completado', 'Cancelado', 'Finalizada'].includes(t.estatus || '')
        );

        if (todasFinalizadas) {
          const { count } = await prisma.propuesta.updateMany({
            where: { id: parseInt(tarea.id_propuesta), status: { not: 'Atendida' } },
            data: { status: 'Atendida', updated_at: new Date() },
          });

          // Si count === 0 ya estaba en "Atendida" (cambio manual previo), no duplicar notificaciónn
          if (count === 0) return;

          const propuestaAtendida = await prisma.propuesta.findUnique({
            where: { id: parseInt(tarea.id_propuesta) },
            select: { solicitud_id: true, id_asignado: true },
          });

          const cotizacionAjuste = await prisma.cotizacion.findFirst({
            where: { id_propuesta: parseInt(tarea.id_propuesta) },
            select: { nombre_campania: true },
          });
          const nombreCampaniaAjuste = cotizacionAjuste?.nombre_campania || 'Propuesta';

          // Para "Ajuste Comercial", notificar a los asignados de tráfico (inverso)
          if (tarea.tipo === 'Ajuste Comercial' && propuestaAtendida?.id_asignado) {
            const idsTrafico = propuestaAtendida.id_asignado
              .split(',')
              .map(i => parseInt(i.trim()))
              .filter(i => !isNaN(i));

            const usuariosTrafico = idsTrafico.length > 0
              ? await prisma.usuario.findMany({
                  where: { id: { in: idsTrafico }, deleted_at: null },
                  select: { id: true, nombre: true, correo_electronico: true },
                })
              : [];

            const nowNotif = new Date();
            for (const usuarioTrafico of usuariosTrafico) {
              await prisma.tareas.create({
                data: {
                  titulo: `Ajuste completado: ${nombreCampaniaAjuste}`,
                  descripcion: 'Todos los ajustes comerciales han sido atendidos. El estado de la propuesta cambió a Atendida.',
                  tipo: 'Notificación',
                  estatus: 'Pendiente',
                  id_responsable: usuarioTrafico.id,
                  responsable: '',
                  id_solicitud: tarea.id_solicitud || '',
                  id_propuesta: tarea.id_propuesta,
                  campania_id: tarea.campania_id,
                  fecha_inicio: nowNotif,
                  fecha_fin: new Date(nowNotif.getTime() + 24 * 60 * 60 * 1000),
                  asignado: req.user?.nombre || 'Usuario',
                  id_asignado: (req.user?.userId || 0).toString(),
                },
              });

              if (usuarioTrafico.correo_electronico) {
                const nombrePropuesta = nombreCampaniaAjuste;
                const htmlBody = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
                <body style="margin: 0; padding: 0; background-color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
                  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f3f4f6; padding: 40px 20px;">
                    <tr><td align="center">
                      <table width="500" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);">
                        <tr><td style="background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); padding: 32px 40px; text-align: center;">
                          <h1 style="color: #ffffff; margin: 0; font-size: 32px; font-weight: 700;">QEB</h1>
                          <p style="color: rgba(255,255,255,0.85); margin: 6px 0 0 0; font-size: 13px; font-weight: 500;">OOH Management</p>
                        </td></tr>
                        <tr><td style="padding: 40px;">
                          <h2 style="color: #1f2937; margin: 0 0 8px 0; font-size: 22px; font-weight: 600;">Ajuste Comercial Completado</h2>
                          <p style="color: #6b7280; margin: 0 0 24px 0; font-size: 15px; line-height: 1.5;">
                            Hola <strong style="color: #374151;">${usuarioTrafico.nombre}</strong>, todos los ajustes comerciales de la siguiente propuesta han sido atendidos.
                          </p>
                          <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f9fafb; border-radius: 12px; border: 1px solid #e5e7eb; margin-bottom: 24px;">
                            <tr><td style="padding: 20px;">
                              <span style="display: inline-block; background-color: #10b981; color: #ffffff; font-size: 11px; font-weight: 600; padding: 4px 10px; border-radius: 20px; text-transform: uppercase; letter-spacing: 0.5px;">Atendida</span>
                              <h3 style="color: #1f2937; margin: 8px 0; font-size: 18px; font-weight: 600;">${nombrePropuesta}</h3>
                            </td></tr>
                          </table>
                          <table width="100%" cellpadding="0" cellspacing="0">
                            <tr><td align="center">
                              <a href="${APP_URL}/propuestas?viewId=${tarea.id_propuesta}" style="display: inline-block; background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); color: #ffffff; padding: 14px 40px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 15px; box-shadow: 0 4px 14px rgba(139, 92, 246, 0.4);">Ver Propuesta</a>
                            </td></tr>
                          </table>
                        </td></tr>
                        <tr><td style="background-color: #1f2937; padding: 24px 40px; text-align: center;">
                          <p style="color: #9ca3af; font-size: 12px; margin: 0;">Mensaje automático del sistema QEB.</p>
                          <p style="color: #6b7280; font-size: 11px; margin: 8px 0 0 0;">© ${new Date().getFullYear()} QEB OOH Management</p>
                        </td></tr>
                      </table>
                    </td></tr>
                  </table>
                </body></html>`;

                transporter.sendMail({
                  from: process.env.SMTP_FROM || '"QEB Sistema" <no-reply@qeb.mx>',
                  to: usuarioTrafico.correo_electronico,
                  subject: `Ajuste comercial completado: ${nombrePropuesta}`,
                  html: htmlBody,
                }).then(() => {
                  prisma.correos_enviados.create({
                    data: {
                      remitente: 'no-reply@qeb.mx',
                      destinatario: usuarioTrafico.correo_electronico!,
                      asunto: `Ajuste comercial completado: ${nombrePropuesta}`,
                      cuerpo: htmlBody,
                    },
                  }).catch((err: any) => console.error('Error guardando correo ajuste comercial completado:', err));
                }).catch((err: any) => console.error('Error enviando correo ajuste comercial completado:', err));
              }
            }
          }

          // Notificar al creador al cambiar el status (para Ajuste CTO y Ajuste de Caras)
          if (tarea.tipo !== 'Ajuste Comercial' && propuestaAtendida?.solicitud_id) {
            const solicitudCreador = await prisma.solicitud.findUnique({
              where: { id: propuestaAtendida.solicitud_id },
              select: { usuario_id: true },
            });
            if (solicitudCreador?.usuario_id) {
              const nowNotif = new Date();
              await prisma.tareas.create({
                data: {
                  titulo: `Ajuste completado: ${nombreCampaniaAjuste}`,
                  descripcion: 'Todos los ajustes han sido atendidos. El estado de la propuesta cambió a Atendida.',
                  tipo: 'Notificación',
                  estatus: 'Pendiente',
                  id_responsable: solicitudCreador.usuario_id,
                  responsable: '',
                  id_solicitud: tarea.id_solicitud || '',
                  id_propuesta: tarea.id_propuesta,
                  campania_id: tarea.campania_id,
                  fecha_inicio: nowNotif,
                  fecha_fin: new Date(nowNotif.getTime() + 24 * 60 * 60 * 1000),
                  asignado: req.user?.nombre || 'Usuario',
                  id_asignado: (req.user?.userId || 0).toString(),
                },
              });

              // Enviar correo al creador
              const creador = await prisma.usuario.findUnique({
                where: { id: solicitudCreador.usuario_id },
                select: { nombre: true, correo_electronico: true },
              });
              if (creador?.correo_electronico) {
                const nombrePropuesta = nombreCampaniaAjuste;
                const htmlBody = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
                <body style="margin: 0; padding: 0; background-color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
                  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f3f4f6; padding: 40px 20px;">
                    <tr><td align="center">
                      <table width="500" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);">
                        <tr><td style="background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); padding: 32px 40px; text-align: center;">
                          <h1 style="color: #ffffff; margin: 0; font-size: 32px; font-weight: 700;">QEB</h1>
                          <p style="color: rgba(255,255,255,0.85); margin: 6px 0 0 0; font-size: 13px; font-weight: 500;">OOH Management</p>
                        </td></tr>
                        <tr><td style="padding: 40px;">
                          <h2 style="color: #1f2937; margin: 0 0 8px 0; font-size: 22px; font-weight: 600;">Ajuste Completado</h2>
                          <p style="color: #6b7280; margin: 0 0 24px 0; font-size: 15px; line-height: 1.5;">
                            Hola <strong style="color: #374151;">${creador.nombre}</strong>, todos los ajustes de la siguiente propuesta han sido atendidos.
                          </p>
                          <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f9fafb; border-radius: 12px; border: 1px solid #e5e7eb; margin-bottom: 24px;">
                            <tr><td style="padding: 20px;">
                              <span style="display: inline-block; background-color: #10b981; color: #ffffff; font-size: 11px; font-weight: 600; padding: 4px 10px; border-radius: 20px; text-transform: uppercase; letter-spacing: 0.5px;">Atendida</span>
                              <h3 style="color: #1f2937; margin: 8px 0; font-size: 18px; font-weight: 600;">${nombrePropuesta}</h3>
                            </td></tr>
                          </table>
                          <table width="100%" cellpadding="0" cellspacing="0">
                            <tr><td align="center">
                              <a href="${APP_URL}/propuestas?viewId=${tarea.id_propuesta}" style="display: inline-block; background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); color: #ffffff; padding: 14px 40px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 15px; box-shadow: 0 4px 14px rgba(139, 92, 246, 0.4);">Ver Propuesta</a>
                            </td></tr>
                          </table>
                        </td></tr>
                        <tr><td style="background-color: #1f2937; padding: 24px 40px; text-align: center;">
                          <p style="color: #9ca3af; font-size: 12px; margin: 0;">Mensaje automático del sistema QEB.</p>
                          <p style="color: #6b7280; font-size: 11px; margin: 8px 0 0 0;">© ${new Date().getFullYear()} QEB OOH Management</p>
                        </td></tr>
                      </table>
                    </td></tr>
                  </table>
                </body></html>`;

                transporter.sendMail({
                  from: process.env.SMTP_FROM || '"QEB Sistema" <no-reply@qeb.mx>',
                  to: creador.correo_electronico,
                  subject: `Ajuste completado: ${nombrePropuesta}`,
                  html: htmlBody,
                }).then(() => {
                  prisma.correos_enviados.create({
                    data: {
                      remitente: 'no-reply@qeb.mx',
                      destinatario: creador.correo_electronico!,
                      asunto: `Ajuste completado: ${nombrePropuesta}`,
                      cuerpo: htmlBody,
                    },
                  }).catch((err: any) => console.error('Error guardando correo ajuste completado:', err));
                }).catch((err: any) => console.error('Error enviando correo ajuste completado:', err));
              }
            }
          }
        }
      }

      res.json({
        success: true,
        data: tarea,
      });

      // Emitir evento de WebSocket para notificar a otros usuarios
      if (tarea.campania_id) {
        emitToCampana(tarea.campania_id, SOCKET_EVENTS.TAREA_ACTUALIZADA, {
          tareaId: tarea.id,
          campanaId: tarea.campania_id,
          estatus: tarea.estatus,
        });
      }
      // También emitir globalmente para que la página de Notificaciones/Mis Tareas se actualice
      emitToAll(SOCKET_EVENTS.TAREA_ACTUALIZADA, { tareaId: tarea.id });

      // Notificar al asignado por correo cuando la tarea pasa a "Atendido"
      // (excluir tipos de ajuste: su notificación se envía una sola vez al cambiar el status)
      if (['Atendido', 'Finalizada'].includes(estatus || '') && tarea.id_asignado && !['Ajuste Cto Cliente', 'Ajuste de Caras'].includes(tarea.tipo || '')) {
        const userName = req.user?.nombre || 'Usuario';
        const asignadoId = parseInt(tarea.id_asignado);
        if (!isNaN(asignadoId)) prisma.usuario.findUnique({ where: { id: asignadoId } })
          .then((responsable: any) => {
            if (responsable?.correo_electronico) {
              const htmlBody = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
              <body style="margin: 0; padding: 0; background-color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
                <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f3f4f6; padding: 40px 20px;">
                  <tr><td align="center">
                    <table width="500" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);">
                      <tr><td style="background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); padding: 32px 40px; text-align: center;">
                        <h1 style="color: #ffffff; margin: 0; font-size: 32px; font-weight: 700;">QEB</h1>
                        <p style="color: rgba(255,255,255,0.85); margin: 6px 0 0 0; font-size: 13px; font-weight: 500;">OOH Management</p>
                      </td></tr>
                      <tr><td style="padding: 40px;">
                        <h2 style="color: #1f2937; margin: 0 0 8px 0; font-size: 22px; font-weight: 600;">Tarea Atendida</h2>
                        <p style="color: #6b7280; margin: 0 0 24px 0; font-size: 15px; line-height: 1.5;">
                          Hola <strong style="color: #374151;">${responsable.nombre}</strong>, la siguiente tarea ha sido marcada como <strong>Atendida</strong> por <strong>${userName}</strong>.
                        </p>
                        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f9fafb; border-radius: 12px; border: 1px solid #e5e7eb; margin-bottom: 24px;">
                          <tr><td style="padding: 20px;">
                            <span style="display: inline-block; background-color: #10b981; color: #ffffff; font-size: 11px; font-weight: 600; padding: 4px 10px; border-radius: 20px; text-transform: uppercase; letter-spacing: 0.5px;">Atendido</span>
                            <h3 style="color: #1f2937; margin: 8px 0; font-size: 18px; font-weight: 600;">${tarea.titulo}</h3>
                            <p style="color: #6b7280; margin: 0; font-size: 14px;">${tarea.tipo || ''}</p>
                          </td></tr>
                        </table>
                        <table width="100%" cellpadding="0" cellspacing="0">
                          <tr><td align="center">
                            <a href="${APP_URL}/campanas/${tarea.campania_id}/tareas" style="display: inline-block; background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); color: #ffffff; padding: 14px 40px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 15px; box-shadow: 0 4px 14px rgba(139, 92, 246, 0.4);">Ver Tarea</a>
                          </td></tr>
                        </table>
                      </td></tr>
                      <tr><td style="background-color: #1f2937; padding: 24px 40px; text-align: center;">
                        <p style="color: #9ca3af; font-size: 12px; margin: 0;">Mensaje automático del sistema QEB.</p>
                        <p style="color: #6b7280; font-size: 11px; margin: 8px 0 0 0;">© ${new Date().getFullYear()} QEB OOH Management</p>
                      </td></tr>
                    </table>
                  </td></tr>
                </table>
              </body></html>`;

              transporter.sendMail({
                from: process.env.SMTP_FROM || '"QEB Sistema" <no-reply@qeb.mx>',
                to: responsable.correo_electronico,
                subject: `Tarea atendida: ${tarea.titulo || tarea.tipo}`,
                html: htmlBody,
              }).then(() => {
                console.log('Correo de tarea atendida enviado a:', responsable.correo_electronico);
                prisma.correos_enviados.create({
                  data: {
                    remitente: 'no-reply@qeb.mx',
                    destinatario: responsable.correo_electronico,
                    asunto: `Tarea atendida: ${tarea.titulo || tarea.tipo}`,
                    cuerpo: htmlBody,
                  },
                }).catch((err: any) => console.error('Error guardando correo enviado:', err));
              }).catch((emailError: any) => {
                console.error('Error enviando correo de tarea atendida:', emailError);
              });
            }
          }).catch((err: any) => console.error('Error buscando responsable para correo:', err));
      }
    } catch (error) {
      console.error('Error en updateTarea:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar tarea';
      res.status(error instanceof OdcError ? error.status : 500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Enviar una Orden de Programación: crea tarea hija "Programación" para Operaciones
   */
  async enviarOrdenProgramacion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id, tareaId } = req.params;
      const campanaId = parseInt(id);
      const tareaIdNum = parseInt(tareaId);

      // Buscar la orden de programación
      const orden = await prisma.tareas.findUnique({
        where: { id: tareaIdNum },
      });

      if (!orden) {
        res.status(404).json({ success: false, error: 'Orden de Programación no encontrada' });
        return;
      }

      if (orden.tipo !== 'Orden de Programación') {
        res.status(400).json({ success: false, error: 'La tarea no es de tipo Orden de Programación' });
        return;
      }

      if (orden.estatus !== 'Pendiente') {
        res.status(400).json({ success: false, error: 'La orden ya fue enviada' });
        return;
      }

      // Parsear evidencia de la orden
      let evidenciaOrden: any = {};
      try {
        if (orden.evidencia) {
          evidenciaOrden = JSON.parse(orden.evidencia);
        }
      } catch (e) {
        console.error('Error parsing orden evidencia:', e);
      }

      // Crear tarea hija de tipo "Programación"
      const ahora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
      const childEvidencia = JSON.stringify({
        ...evidenciaOrden,
        programados: {},
        orden_programacion_id: tareaIdNum,
      });

      const tareaProgramacion = await prisma.tareas.create({
        data: {
          titulo: orden.titulo || 'Programación',
          descripcion: orden.descripcion || null,
          tipo: 'Programación',
          estatus: 'Activo',
          fecha_inicio: ahora,
          fecha_fin: orden.fecha_fin,
          id_responsable: req.user?.userId || 0,
          responsable: req.user?.nombre || '',
          asignado: orden.asignado || null,
          id_asignado: orden.id_asignado || null,
          id_solicitud: orden.id_solicitud || '',
          id_propuesta: orden.id_propuesta || '',
          campania_id: campanaId,
          ids_reservas: orden.ids_reservas || null,
          listado_inventario: orden.listado_inventario || null,
          evidencia: childEvidencia,
        },
      });

      // Actualizar reservas: tarea = 'En programación'
      if (orden.ids_reservas) {
        const reservaIdArray = orden.ids_reservas.split(',').map((id: string) => parseInt(id.trim())).filter((id: number) => !isNaN(id));
        if (reservaIdArray.length > 0) {
          const placeholders = reservaIdArray.map(() => '?').join(',');
          await prisma.$executeRawUnsafe(
            `UPDATE reservas SET tarea = ? WHERE id IN (${placeholders})`,
            'En programación',
            ...reservaIdArray
          );
        }
      }

      // Actualizar la orden: estatus = 'Enviada', agregar ID de la tarea hija
      const ordenEvidenciaActualizada = JSON.stringify({
        ...evidenciaOrden,
        tarea_programacion_id: tareaProgramacion.id,
      });

      await prisma.tareas.update({
        where: { id: tareaIdNum },
        data: {
          estatus: 'Enviada',
          evidencia: ordenEvidenciaActualizada,
        },
      });

      res.json({
        success: true,
        data: {
          orden: { id: tareaIdNum, estatus: 'Enviada' },
          programacion: { id: tareaProgramacion.id, estatus: 'Activo' },
        },
      });

      // Emitir eventos WebSocket
      emitToCampana(campanaId, SOCKET_EVENTS.TAREA_ACTUALIZADA, {
        tareaId: tareaIdNum,
        campanaId,
        estatus: 'Enviada',
      });
      emitToCampana(campanaId, SOCKET_EVENTS.TAREA_CREADA, {
        tareaId: tareaProgramacion.id,
        campanaId,
        tipo: 'Programación',
        titulo: tareaProgramacion.titulo,
      });
      emitToAll(SOCKET_EVENTS.TAREA_CREADA, { tareaId: tareaProgramacion.id, tipo: 'Programación' });

    } catch (error) {
      console.error('Error en enviarOrdenProgramacion:', error);
      const message = error instanceof Error ? error.message : 'Error al enviar orden de programación';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Activar una Orden de Instalación: crea tarea hija "Instalación" para Operaciones
   */
  async activarOrdenInstalacion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id, tareaId } = req.params;
      const campanaId = parseInt(id);
      const tareaIdNum = parseInt(tareaId);

      // Buscar la orden de instalación
      const orden = await prisma.tareas.findUnique({
        where: { id: tareaIdNum },
      });

      if (!orden) {
        res.status(404).json({ success: false, error: 'Orden de Instalación no encontrada' });
        return;
      }

      if (orden.tipo !== 'Orden de Instalación') {
        res.status(400).json({ success: false, error: 'La tarea no es de tipo Orden de Instalación' });
        return;
      }

      if (orden.estatus !== 'Pendiente') {
        res.status(400).json({ success: false, error: 'La orden ya fue activada' });
        return;
      }

      // Parsear evidencia de la orden
      let evidenciaOrden: any = {};
      try {
        if (orden.evidencia) {
          evidenciaOrden = JSON.parse(orden.evidencia);
        }
      } catch (e) {
        console.error('Error parsing orden evidencia:', e);
      }

      // Crear tarea hija de tipo "Instalación"
      const ahora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
      const childEvidencia = JSON.stringify({
        ...evidenciaOrden,
        orden_instalacion_id: tareaIdNum,
      });

      const tareaInstalacion = await prisma.tareas.create({
        data: {
          titulo: orden.titulo || 'Instalación',
          descripcion: orden.descripcion || null,
          tipo: 'Instalación',
          estatus: 'Activo',
          fecha_inicio: ahora,
          fecha_fin: orden.fecha_fin,
          id_responsable: req.user?.userId || 0,
          responsable: req.user?.nombre || '',
          asignado: orden.asignado || null,
          id_asignado: orden.id_asignado || null,
          id_solicitud: orden.id_solicitud || '',
          id_propuesta: orden.id_propuesta || '',
          campania_id: campanaId,
          ids_reservas: orden.ids_reservas || null,
          listado_inventario: orden.listado_inventario || null,
          evidencia: childEvidencia,
        },
      });

      // Actualizar reservas: tarea = 'Pendiente instalación'
      if (orden.ids_reservas) {
        const reservaIdArray = orden.ids_reservas.split(',').map((id: string) => parseInt(id.trim())).filter((id: number) => !isNaN(id));
        if (reservaIdArray.length > 0) {
          const placeholders = reservaIdArray.map(() => '?').join(',');
          await prisma.$executeRawUnsafe(
            `UPDATE reservas SET tarea = ? WHERE id IN (${placeholders})`,
            'Pendiente instalación',
            ...reservaIdArray
          );
        }
      }

      // Actualizar la orden: estatus = 'Activada', agregar ID de la tarea hija
      const ordenEvidenciaActualizada = JSON.stringify({
        ...evidenciaOrden,
        tarea_instalacion_id: tareaInstalacion.id,
      });

      await prisma.tareas.update({
        where: { id: tareaIdNum },
        data: {
          estatus: 'Activada',
          evidencia: ordenEvidenciaActualizada,
        },
      });

      res.json({
        success: true,
        data: {
          orden: { id: tareaIdNum, estatus: 'Activada' },
          instalacion: { id: tareaInstalacion.id, estatus: 'Activo' },
        },
      });

      // Emitir eventos WebSocket
      emitToCampana(campanaId, SOCKET_EVENTS.TAREA_ACTUALIZADA, {
        tareaId: tareaIdNum,
        campanaId,
        estatus: 'Activada',
      });
      emitToCampana(campanaId, SOCKET_EVENTS.TAREA_CREADA, {
        tareaId: tareaInstalacion.id,
        campanaId,
        tipo: 'Instalación',
        titulo: tareaInstalacion.titulo,
      });
      emitToAll(SOCKET_EVENTS.TAREA_CREADA, { tareaId: tareaInstalacion.id, tipo: 'Instalación' });

    } catch (error) {
      console.error('Error en activarOrdenInstalacion:', error);
      const message = error instanceof Error ? error.message : 'Error al activar orden de instalación';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Eliminar una tarea
  async deleteTarea(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { tareaId } = req.params;
      const tareaIdNum = parseInt(tareaId);

      // Verificar que la tarea existe
      const tarea = await prisma.tareas.findUnique({
        where: { id: tareaIdNum },
      });

      if (!tarea) {
        res.status(404).json({
          success: false,
          error: 'Tarea no encontrada',
        });
        return;
      }

      if (esTareaOdc(tarea.tipo)) {
        res.status(409).json({ success: false, error: 'Las tareas de ODC no se eliminan: cancela la ODC desde la campaña' });
        return;
      }

      // Si la tarea tiene ids_reservas, limpiar el campo tarea de esas reservas
      if (tarea.ids_reservas) {
        const reservaIds = tarea.ids_reservas.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id));
        if (reservaIds.length > 0) {
          // Usar query parametrizada para evitar SQL injection
          const placeholders = reservaIds.map(() => '?').join(',');
          await prisma.$executeRawUnsafe(
            `UPDATE reservas SET tarea = NULL WHERE id IN (${placeholders})`,
            ...reservaIds
          );
        }
      }

      // Guardar campanaId antes de eliminar
      const campanaId = tarea.campania_id;

      // Eliminar la tarea
      await prisma.tareas.delete({
        where: { id: tareaIdNum },
      });

      res.json({
        success: true,
        message: 'Tarea eliminada correctamente',
      });

      // Emitir evento de WebSocket para notificar a otros usuarios
      if (campanaId) {
        emitToCampana(campanaId, SOCKET_EVENTS.TAREA_ELIMINADA, {
          tareaId: tareaIdNum,
          campanaId,
        });
      }
    } catch (error) {
      console.error('Error en deleteTarea:', error);
      const message = error instanceof Error ? error.message : 'Error al eliminar tarea';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async markPostedToSAP(req: AuthRequest, res: Response): Promise<void> {
    try {
      const campanaId = parseInt(req.params.id);

      // Snapshot previo para auditar contexto financiero del POST SAP
      const [before] = await prisma.$queryRawUnsafe<any[]>(
        `SELECT c.id, c.nombre, c.posted_to_sap, c.posted_aps, c.prefactura_aps,
                s.razon_social, s.id as solicitud_id, p.id as propuesta_id
         FROM campania c
         LEFT JOIN cotizacion cot ON c.cotizacion_id = cot.id
         LEFT JOIN propuesta p ON cot.id_propuesta = p.id
         LEFT JOIN solicitud s ON p.solicitud_id = s.id
         WHERE c.id = ?`,
        campanaId,
      );

      await prisma.$queryRawUnsafe('UPDATE campania SET posted_to_sap = 1 WHERE id = ?', campanaId);

      await logHistorial({
        // tipo 'Campaña' + ref_id = propuesta para que SÍ salga en el tab
        // Historial de la campaña (filtra por ref_id=propuestaId). Antes usaba
        // 'campana'/campanaId y no aparecía (feedback Jos).
        tipo: 'Campaña',
        refId: before?.propuesta_id ?? campanaId,
        accion: `Facturado en campaña #${campanaId} ${before?.nombre ? `"${before.nombre}"` : ''}`.trim(),
        usuario: req.user?.nombre || 'Usuario',
        usuarioId: req.user?.userId,
        usuarioRol: req.user?.rol,
        origen: 'campana_sap',
        extras: {
          campana: {
            id: campanaId,
            nombre: before?.nombre,
            cliente: before?.razon_social,
            solicitudId: before?.solicitud_id,
            propuestaId: before?.propuesta_id,
            postedAps: before?.posted_aps,
            prefacturaAps: before?.prefactura_aps,
            yaEstabaPosteado: !!before?.posted_to_sap,
          },
        },
      });

      res.json({ success: true });
    } catch (error) {
      console.error('Error en markPostedToSAP:', error);
      res.status(500).json({ success: false, error: 'Error al marcar como facturado' });
    }
  }

  async markPostedAPS(req: AuthRequest, res: Response): Promise<void> {
    try {
      const campanaId = parseInt(req.params.id);
      const { aps } = req.body as { aps: number[] };
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';

      const current = await prisma.$queryRawUnsafe<any[]>(
        'SELECT posted_aps FROM campania WHERE id = ?', campanaId
      );
      const existing: number[] = JSON.parse(current[0]?.posted_aps || '[]');
      const merged = Array.from(new Set([...existing, ...aps]));
      // APS realmente nuevos (no estaban antes) — para no loggear no-ops.
      const apsNuevos = (aps || []).filter(a => !existing.includes(a));

      await prisma.$queryRawUnsafe(
        'UPDATE campania SET posted_aps = ? WHERE id = ?',
        JSON.stringify(merged), campanaId
      );

      // Registrar quién clickeó "POST" y qué APS marcó. ref_id usa propuesta_id
      // (vía cotizacion) porque la pestaña "Historial" de la campaña filtra
      // por ese id — si usamos campanaId, las entradas no se muestran.
      if (apsNuevos.length > 0) {
        const camp = await prisma.campania.findUnique({
          where: { id: campanaId },
          select: { cotizacion_id: true },
        });
        let propuestaId: number | null = null;
        if (camp?.cotizacion_id) {
          const cot = await prisma.cotizacion.findUnique({
            where: { id: camp.cotizacion_id },
            select: { id_propuesta: true },
          });
          propuestaId = cot?.id_propuesta ?? null;
        }
        // Qué se posteó (feedback Jos: antes solo salían los números de APS):
        // artículo · catorcena · caras · $monto de las reservas de esos APS.
        const rsvAps = await prisma.reservas.findMany({
          where: { APS: { in: apsNuevos }, deleted_at: null },
          select: { solicitudCaras_id: true },
        });
        const caraIdsAps = [...new Set(rsvAps.map(r => r.solicitudCaras_id).filter(Boolean))];
        const carasAps = caraIdsAps.length > 0 ? await prisma.solicitudCaras.findMany({
          where: { id: { in: caraIdsAps as number[] } },
          select: { articulo: true, formato: true, inicio_periodo: true, costo: true, caras: true },
        }) : [];
        const circuitosAps = await Promise.all(carasAps.map(async c => ({
          articulo: c.articulo,
          formato: c.formato,
          catorcena: await catorcenaLabel(c.inicio_periodo),
          caras: c.caras,
          monto: c.costo != null ? Number(c.costo) : null,
        })));
        await prisma.historial.create({
          data: {
            tipo: 'Campaña',
            ref_id: propuestaId ?? campanaId,
            accion: 'Facturado de ODC',
            fecha_hora: new Date(),
            detalles: JSON.stringify({
              usuario: userName,
              usuarioId: userId,
              campaniaId: campanaId,
              apsPosteados: apsNuevos,
              totalApsPosteados: apsNuevos.length,
              circuitos: circuitosAps,
            }),
          },
        }).catch(err => console.error('Error guardando historial POST ODC:', err));
      }

      emitToCampana(campanaId, SOCKET_EVENTS.CAMPANA_APS_POSTED, { campanaId, posted_aps: merged });
      res.json({ success: true, posted_aps: merged });
    } catch (error) {
      console.error('Error en markPostedAPS:', error);
      res.status(500).json({ success: false, error: 'Error al marcar ODC como facturadas' });
    }
  }

  // Bitácora de POSTs a SAP: registra una fila por APS enviado con el SNAPSHOT
  // del destino (card_code/cuic/razón social/marca) al momento del envío.
  // Se llama desde el front justo después de postear, con el resultado de SAP.
  // Append-only a propósito: si luego le cambian el cliente a la campaña, el
  // histórico de a quién se mandó cada APS se conserva.
  async registrarPostLog(req: AuthRequest, res: Response): Promise<void> {
    try {
      const campanaId = parseInt(req.params.id);
      const { entries } = req.body as { entries?: PostLogEntry[] };
      const userId = req.user?.userId ?? null;
      const userName = req.user?.nombre || 'Usuario';

      if (!Array.isArray(entries) || entries.length === 0) {
        res.status(400).json({ success: false, error: 'No hay entradas para registrar' });
        return;
      }

      const num = (v: unknown): number | null => {
        if (v === undefined || v === null || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      const str = (v: unknown, max: number): string | null => {
        if (v === undefined || v === null) return null;
        const s = String(v).trim();
        return s === '' ? null : s.slice(0, max);
      };

      let creadas = 0;
      for (const e of entries) {
        const aps = num(e.aps);
        if (aps === null) continue; // sin APS no hay nada que registrar
        await prisma.$executeRawUnsafe(
          `INSERT INTO campania_post_log
            (campania_id, aps, card_code, cuic, razon_social, marca, cliente_nombre,
             sap_database, salesperson_code, solicitud_caras_ids, success, doc_entry,
             doc_num, error_msg, payload_json, usuario_id, usuario_nombre, posted_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NOW())`,
          campanaId,
          aps,
          str(e.card_code, 50),
          num(e.cuic),
          str(e.razon_social, 255),
          str(e.marca, 255),
          str(e.cliente_nombre, 255),
          str(e.sap_database, 20),
          num(e.salesperson_code),
          str(Array.isArray(e.solicitud_caras_ids) ? e.solicitud_caras_ids.join(',') : e.solicitud_caras_ids, 65000),
          e.success ? 1 : 0,
          num(e.doc_entry),
          num(e.doc_num),
          str(e.error_msg, 65000),
          typeof e.payload_json === 'string' ? e.payload_json : (e.payload_json ? JSON.stringify(e.payload_json) : null),
          userId,
          userName,
        );
        creadas++;
      }

      res.json({ success: true, registradas: creadas });
    } catch (error) {
      console.error('Error en registrarPostLog:', error);
      res.status(500).json({ success: false, error: 'Error al registrar la bitácora de facturado' });
    }
  }

  // Devuelve la bitácora de POSTs de una campaña (más reciente primero).
  async getPostLog(req: AuthRequest, res: Response): Promise<void> {
    try {
      const campanaId = parseInt(req.params.id);
      const rows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT id, campania_id, aps, card_code, cuic, razon_social, marca,
                cliente_nombre, sap_database, salesperson_code, solicitud_caras_ids,
                success, doc_entry, doc_num, error_msg, usuario_id, usuario_nombre, accion, posted_at
         FROM campania_post_log
         WHERE campania_id = ?
         ORDER BY posted_at DESC, id DESC`,
        campanaId
      );
      // Derivar la CATORCENA de cada post desde sus solicitud_caras_ids →
      // inicio_periodo de la 1ª cara → catorcena que la contiene. Sin tocar el
      // esquema; sirve para data existente/seed.
      const allCaraIds = [...new Set(rows.flatMap(r =>
        String(r.solicitud_caras_ids || '').split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n))))];
      const carasPeriodo = new Map<number, Date>();
      let catorcenas: { numero: number; anio: number; ini: Date; fin: Date }[] = [];
      if (allCaraIds.length > 0) {
        const ph = allCaraIds.map(() => '?').join(',');
        const caras = await prisma.$queryRawUnsafe<any[]>(
          `SELECT id, inicio_periodo FROM solicitudCaras WHERE id IN (${ph})`, ...allCaraIds);
        for (const cc of caras) if (cc.inicio_periodo) carasPeriodo.set(Number(cc.id), new Date(cc.inicio_periodo));
        const cats = await prisma.$queryRawUnsafe<any[]>(
          `SELECT numero_catorcena, año AS anio, fecha_inicio, fecha_fin FROM catorcenas`);
        catorcenas = cats.map(cc => ({ numero: cc.numero_catorcena, anio: cc.anio, ini: new Date(cc.fecha_inicio), fin: new Date(cc.fecha_fin) }));
      }
      const catFor = (fecha?: Date): { numero: number | null; anio: number | null } => {
        if (!fecha) return { numero: null, anio: null };
        const m = catorcenas.find(cc => fecha >= cc.ini && fecha <= cc.fin);
        return m ? { numero: m.numero, anio: m.anio } : { numero: null, anio: null };
      };
      // success viene como 0/1 desde MySQL — normalizar a boolean para el front.
      const data = rows.map(r => {
        const firstCara = String(r.solicitud_caras_ids || '').split(',').map(s => parseInt(s.trim(), 10)).find(n => !isNaN(n));
        const cat = catFor(firstCara != null ? carasPeriodo.get(firstCara) : undefined);
        return { ...r, success: !!r.success, catorcena_numero: cat.numero, catorcena_anio: cat.anio };
      });
      res.json({ success: true, data });
    } catch (error) {
      console.error('Error en getPostLog:', error);
      res.status(500).json({ success: false, error: 'Error al obtener la bitácora de facturado' });
    }
  }

  async unmarkPostedAPS(req: AuthRequest, res: Response): Promise<void> {
    try {
      const campanaId = parseInt(req.params.id);
      const { aps, bypass_motivo } = req.body as { aps?: number[]; bypass_motivo?: string };
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const rol = req.user?.rol;

      // Guard Filtro Autorizacion Desposteo:
      //   - TI solo puede cancelar POST si hay solicitud de desposteo aprobada
      //     para cada (campaña, aps). Se cierra auto al ejecutar.
      //   - DEV/Administrador pueden hacer bypass con motivo (queda registrado
      //     en desposteo_solicitudes con sin_autorizacion=true).
      //   - Cualquier otro rol se bloquea (aunque canCancelPostSAP=true en
      //     front, el back es la verdad).
      const esTI = esRolTI(rol);
      const puedeBypass = puedeBypassearDesposteo(rol);
      if (!esTI && !puedeBypass) {
        res.status(403).json({ success: false, error: 'Tu rol no puede cancelar lo facturado' });
        return;
      }
      if (!aps || aps.length === 0) {
        res.status(400).json({ success: false, error: 'Debes especificar las ODC a cancelar' });
        return;
      }

      // Validar autorizacion por APS. Recopilar solicitudes aprobadas y APS
      // sin autorizacion — TI se bloquea si alguno no tiene; bypass sigue.
      const solicitudesAprobadas = new Map<number, number>();
      const noAutorizados: Array<{ aps: number; motivo: string }> = [];
      for (const apsX of aps) {
        const r = await verificarAutorizacionEjecucion(campanaId, apsX);
        if (r.ok) solicitudesAprobadas.set(apsX, r.solicitudId);
        else noAutorizados.push({ aps: apsX, motivo: r.motivo });
      }
      if (noAutorizados.length > 0 && !puedeBypass) {
        res.status(403).json({
          success: false,
          error: 'Falta solicitud de cancelación de facturado aprobada para una o mas ODC',
          detalles: noAutorizados,
        });
        return;
      }

      const current = await prisma.$queryRawUnsafe<any[]>(
        'SELECT posted_aps FROM campania WHERE id = ?', campanaId
      );
      const existing: number[] = JSON.parse(current[0]?.posted_aps || '[]');

      const remaining = existing.filter(id => !aps.includes(id));
      const apsQuitados = existing.filter(a => !remaining.includes(a));

      await prisma.$queryRawUnsafe(
        'UPDATE campania SET posted_aps = ? WHERE id = ?',
        JSON.stringify(remaining), campanaId
      );

      if (apsQuitados.length > 0) {
        // ref_id = propuesta_id (igual que el resto del historial de campañas;
        // el tab Historial filtra por ese id).
        const camp = await prisma.campania.findUnique({
          where: { id: campanaId },
          select: { cotizacion_id: true },
        });
        let propuestaId: number | null = null;
        if (camp?.cotizacion_id) {
          const cot = await prisma.cotizacion.findUnique({
            where: { id: camp.cotizacion_id },
            select: { id_propuesta: true },
          });
          propuestaId = cot?.id_propuesta ?? null;
        }
        await prisma.historial.create({
          data: {
            tipo: 'Campaña',
            ref_id: propuestaId ?? campanaId,
            accion: 'Cancelar facturado de ODC',
            fecha_hora: new Date(),
            detalles: JSON.stringify({
              usuario: userName,
              usuarioId: userId,
              campaniaId: campanaId,
              apsCancelados: apsQuitados,
              totalApsCancelados: apsQuitados.length,
            }),
          },
        }).catch(err => console.error('Error guardando historial cancel POST ODC:', err));

        // Guardar la CANCELACIÓN en la bitácora de posteos (campania_post_log) para que
        // aparezca en el "Historial de posteos" (con su catorcena), copiando el snapshot
        // del POST original (cuic/BD/razón social) de cada APS cancelado.
        for (const apsX of apsQuitados) {
          try {
            const orig = await prisma.$queryRawUnsafe<any[]>(
              `SELECT card_code, cuic, razon_social, marca, cliente_nombre, sap_database, salesperson_code, solicitud_caras_ids
                 FROM campania_post_log WHERE campania_id=? AND aps=? AND accion='POST' ORDER BY posted_at DESC, id DESC LIMIT 1`,
              campanaId, apsX);
            const o = orig[0] || {};
            await prisma.$executeRawUnsafe(
              `INSERT INTO campania_post_log
                (campania_id, aps, card_code, cuic, razon_social, marca, cliente_nombre, sap_database,
                 salesperson_code, solicitud_caras_ids, success, error_msg, usuario_id, usuario_nombre, accion, posted_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,1,'Cancelación de POST',?,?, 'CANCELACION', NOW())`,
              campanaId, apsX, o.card_code ?? null, o.cuic ?? null, o.razon_social ?? null, o.marca ?? null,
              o.cliente_nombre ?? null, o.sap_database ?? null, o.salesperson_code ?? null,
              o.solicitud_caras_ids ?? null, userId ?? null, userName);
          } catch (err) { console.error('Error guardando cancelación en post_log:', err); }
        }
      }

      // Cerrar solicitudes de desposteo asociadas / registrar bypass. Cada
      // APS efectivamente quitado dispara una de las dos acciones. Se hace
      // best-effort — si falla no revierte el unmark (ya se ejecuto en SAP
      // conceptualmente y forzar rollback dejaria estado peor).
      const actor = { id: userId ?? 0, nombre: userName };
      for (const apsX of apsQuitados) {
        const solicitudId = solicitudesAprobadas.get(apsX);
        try {
          if (solicitudId) {
            await cerrarPorEjecucion(solicitudId, actor, bypass_motivo || null);
          } else if (puedeBypass) {
            await registrarBypass(campanaId, apsX, actor, bypass_motivo || 'Bypass sin motivo');
          }
        } catch (err) {
          console.error(`[unmarkPostedAPS] cierre solicitud ODC ${apsX} fallo:`, err);
        }
      }

      emitToCampana(campanaId, SOCKET_EVENTS.CAMPANA_APS_POSTED, { campanaId, posted_aps: remaining });
      res.json({ success: true, posted_aps: remaining });
    } catch (error) {
      console.error('Error en unmarkPostedAPS:', error);
      res.status(500).json({ success: false, error: 'Error al cancelar lo facturado de la ODC' });
    }
  }

  // Cancela la etiqueta Pre Factura de uno o más APS de la campaña. A
  // diferencia de unmarkPostedAPS (que solo quita el badge), aquí también
  // se eliminan los APS de las reservas — pasan a Sin APS — para que se
  // les pueda asignar después un APS real. La decisión del producto fue
  // "que no haya tanto show" y forzar reasignación con número distinto.
  async cancelPrefactura(req: AuthRequest, res: Response): Promise<void> {
    try {
      const campanaId = parseInt(req.params.id);
      const { aps } = req.body as { aps: number[] };
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';

      if (!aps || aps.length === 0) {
        res.status(400).json({ success: false, error: 'Se requiere un array de aps' });
        return;
      }

      const current = await prisma.$queryRawUnsafe<any[]>(
        'SELECT prefactura_aps FROM campania WHERE id = ?', campanaId
      );
      const existing: number[] = JSON.parse(current[0]?.prefactura_aps || '[]');
      const remaining = existing.filter(id => !aps.includes(id));
      const apsQuitados = existing.filter(a => !remaining.includes(a));

      // Quitar de prefactura_aps
      await prisma.$queryRawUnsafe(
        'UPDATE campania SET prefactura_aps = ? WHERE id = ?',
        JSON.stringify(remaining), campanaId
      );

      // Acotar a las reservas de la campaña (no afectar otras campañas que
      // por casualidad tengan el mismo número de APS — el contador es global).
      const scIds = await prisma.$queryRawUnsafe<{ id: number }[]>(`
        SELECT sc.id FROM solicitudCaras sc
        INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
        INNER JOIN campania cm ON cm.cotizacion_id = ct.id
        WHERE cm.id = ?
      `, campanaId);
      const scIdsForCampaign = scIds.map(r => r.id);

      let reservasAfectadas = 0;
      if (apsQuitados.length > 0 && scIdsForCampaign.length > 0) {
        const scPlaceholders = scIdsForCampaign.map(() => '?').join(',');
        const apsPlaceholders = apsQuitados.map(() => '?').join(',');
        const result = await prisma.$executeRawUnsafe(
          `UPDATE reservas SET APS = NULL
           WHERE APS IN (${apsPlaceholders})
             AND solicitudCaras_id IN (${scPlaceholders})`,
          ...apsQuitados, ...scIdsForCampaign
        );
        reservasAfectadas = Number(result) || 0;
      }

      if (apsQuitados.length > 0) {
        const camp = await prisma.campania.findUnique({
          where: { id: campanaId },
          select: { cotizacion_id: true },
        });
        let propuestaId: number | null = null;
        if (camp?.cotizacion_id) {
          const cot = await prisma.cotizacion.findUnique({
            where: { id: camp.cotizacion_id },
            select: { id_propuesta: true },
          });
          propuestaId = cot?.id_propuesta ?? null;
        }
        await prisma.historial.create({
          data: {
            tipo: 'Campaña',
            ref_id: propuestaId ?? campanaId,
            accion: 'Cancelar ODC Pre Factura',
            fecha_hora: new Date(),
            detalles: JSON.stringify({
              usuario: userName,
              usuarioId: userId,
              campaniaId: campanaId,
              apsCancelados: apsQuitados,
              reservasRegresadasASinAPS: reservasAfectadas,
            }),
          },
        }).catch(err => console.error('Error guardando historial cancel Pre Factura:', err));
      }

      emitToCampana(campanaId, SOCKET_EVENTS.CAMPANA_APS_POSTED, {
        campanaId,
        prefactura_aps: remaining,
      });
      res.json({ success: true, prefactura_aps: remaining, reservas_afectadas: reservasAfectadas });
    } catch (error) {
      console.error('Error en cancelPrefactura:', error);
      res.status(500).json({ success: false, error: 'Error al cancelar Pre Factura' });
    }
  }

  async assignAPS(req: AuthRequest, res: Response): Promise<void> {
    try {
      // `prefactura` viene del endpoint /assign-aps-prefactura: además de
      // generar el APS, lo agrega al JSON `campania.prefactura_aps` para que
      // el botón POST a SAP quede deshabilitado en el front (y se pueda
      // "Cancelar POST" → que en realidad llama a cancelPrefactura y devuelve
      // las reservas a Sin APS).
      // `tarea`: configuración de la tarea de facturación (ventana "Crear ODC").
      const { inventarioIds, campanaId, solicitudCarasIds, rsvIds, prefactura, tarea: tareaInput } = req.body;
      const userId = req.user?.userId || 0;
      const userName = req.user?.nombre || 'Usuario';

      const hasInventario = inventarioIds && Array.isArray(inventarioIds) && inventarioIds.length > 0;
      const hasIM = solicitudCarasIds && Array.isArray(solicitudCarasIds) && solicitudCarasIds.length > 0;
      const hasRsvIds = rsvIds && Array.isArray(rsvIds) && rsvIds.length > 0;

      if (!hasInventario && !hasIM) {
        res.status(400).json({
          success: false,
          error: 'Se requiere un array de inventarioIds o solicitudCarasIds',
        });
        return;
      }

      if (!campanaId) {
        res.status(400).json({ success: false, error: 'Se requiere campanaId' });
        return;
      }

      const configTarea: ConfigTareaOdc | null = tareaInput ? await validarConfigTareaOdc(tareaInput) : null;

      console.log('assignAPS - inventarioIds recibidos:', inventarioIds, '| solicitudCarasIds:', solicitudCarasIds);

      // Obtener solicitudCaras de esta campaña para acotar los UPDATEs
      const campaignScIds = await prisma.$queryRawUnsafe<{ id: number }[]>(`
        SELECT sc.id FROM solicitudCaras sc
        INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
        INNER JOIN campania cm ON cm.cotizacion_id = ct.id
        WHERE cm.id = ?
      `, parseInt(campanaId));
      const scIdsForCampaign = campaignScIds.map(r => r.id);

      if (scIdsForCampaign.length === 0) {
        res.status(400).json({ success: false, error: 'No se encontraron circuitos para esta campaña' });
        return;
      }
      const scPlaceholders = scIdsForCampaign.map(() => '?').join(',');

      // Paso 0: Candado de autorización de Direcciones. Solo se puede asignar
      // APS a circuitos con autorizacion_dg Y autorizacion_dcm = 'aprobado'.
      // Un circuito pendiente, rechazado o en corrección bloquea TODA la
      // asignación (no se asigna parcialmente) y se explica el motivo.
      const scIdsObjetivo = new Set<number>();
      if (hasIM) {
        for (const scId of solicitudCarasIds) {
          const n = parseInt(String(scId));
          if (!isNaN(n)) scIdsObjetivo.add(n);
        }
      }
      if (hasInventario) {
        if (hasRsvIds) {
          // Mismo alcance que el UPDATE de abajo: las reservas seleccionadas Y
          // las de su mismo grupo_completo, acotadas a la campaña.
          const rsvPlaceholders = rsvIds.map(() => '?').join(',');
          const scRows = await prisma.$queryRawUnsafe<{ solicitudCaras_id: number | null }[]>(
            `SELECT DISTINCT r2.solicitudCaras_id
             FROM reservas r1
             JOIN reservas r2
               ON (r2.id = r1.id OR (r1.grupo_completo_id IS NOT NULL AND r2.grupo_completo_id = r1.grupo_completo_id))
             WHERE r1.id IN (${rsvPlaceholders})
               AND r2.solicitudCaras_id IN (${scPlaceholders})
               AND r2.deleted_at IS NULL
               AND (r2.APS IS NULL OR r2.APS = 0)`,
            ...rsvIds, ...scIdsForCampaign
          );
          scRows.forEach(r => { if (r.solicitudCaras_id) scIdsObjetivo.add(Number(r.solicitudCaras_id)); });
        } else {
          const invPlaceholders = inventarioIds.map(() => '?').join(',');
          const scRows = await prisma.$queryRawUnsafe<{ solicitudCaras_id: number | null }[]>(
            `SELECT DISTINCT r.solicitudCaras_id
             FROM reservas r
             JOIN espacio_inventario ei ON r.inventario_id = ei.id
             WHERE ei.inventario_id IN (${invPlaceholders})
               AND r.solicitudCaras_id IN (${scPlaceholders})
               AND r.deleted_at IS NULL`,
            ...inventarioIds, ...scIdsForCampaign
          );
          scRows.forEach(r => { if (r.solicitudCaras_id) scIdsObjetivo.add(Number(r.solicitudCaras_id)); });
        }
      }
      if (scIdsObjetivo.size > 0) {
        const carasObjetivo = await prisma.solicitudCaras.findMany({
          where: { id: { in: Array.from(scIdsObjetivo) } },
          select: { id: true, articulo: true, ciudad: true, formato: true, autorizacion_dg: true, autorizacion_dcm: true },
        });
        const bloqueadas = carasObjetivo
          .map(c => ({ cara: c, motivo: describirBloqueoAutorizacionCara(c.autorizacion_dg, c.autorizacion_dcm) }))
          .filter((x): x is { cara: typeof carasObjetivo[number]; motivo: string } => x.motivo !== null);
        if (bloqueadas.length > 0) {
          const detalle = bloqueadas
            .map(({ cara, motivo }) => `• ${[cara.articulo, cara.formato, cara.ciudad].filter(Boolean).join(' · ') || `Circuito #${cara.id}`}: ${motivo}`)
            .join('\n');
          res.status(400).json({
            success: false,
            error:
              `No se puede asignar ${prefactura ? 'ODC Pre Factura' : 'ODC'}: ${bloqueadas.length} circuito(s) seleccionado(s) ` +
              `no tienen la autorización de Dirección aprobada.\n${detalle}\n\n` +
              `Solo se puede asignar ODC a circuitos con autorización DG y DCM aprobadas. ` +
              `Deselecciona estos circuitos o espera a que Dirección los apruebe.`,
            autorizacion: {
              bloqueadas: bloqueadas.map(({ cara, motivo }) => ({
                solicitud_caras_id: cara.id,
                articulo: cara.articulo,
                ciudad: cara.ciudad,
                formato: cara.formato,
                autorizacion_dg: cara.autorizacion_dg,
                autorizacion_dcm: cara.autorizacion_dcm,
                motivo,
              })),
            },
          });
          return;
        }
      }

      // Paso 1: Obtener el siguiente número APS
      const newAPS = await siguienteNumeroOdc(parseInt(campanaId));
      console.log('assignAPS - nueva ODC:', newAPS, '| scIds campaña:', scIdsForCampaign.length);

      // Paso 2 y 3: Procesar artículos con inventario (flujo normal)
      if (hasInventario) {
        if (hasRsvIds) {
          // Usar rsvIds directos para actualizar solo las reservas seleccionadas
          const rsvPlaceholders = rsvIds.map(() => '?').join(',');

          // Obtener grupo_completo_id de las reservas seleccionadas
          const gruposQuery = `
            SELECT DISTINCT grupo_completo_id
            FROM reservas
            WHERE id IN (${rsvPlaceholders})
            AND grupo_completo_id IS NOT NULL
          `;
          const grupos = await prisma.$queryRawUnsafe<{ grupo_completo_id: number }[]>(gruposQuery, ...rsvIds);
          const grupoIds = grupos.map(g => g.grupo_completo_id);
          console.log('assignAPS - grupos encontrados:', grupoIds);

          // Actualizar solo las reservas seleccionadas (acotado a la campaña)
          const updateDirectQuery = `
            UPDATE reservas
            SET APS = ?
            WHERE id IN (${rsvPlaceholders})
            AND solicitudCaras_id IN (${scPlaceholders})
            AND (APS IS NULL OR APS = 0)
          `;
          await prisma.$executeRawUnsafe(updateDirectQuery, newAPS, ...rsvIds, ...scIdsForCampaign);
          console.log('assignAPS - actualizadas reservas directas por rsvIds');

          // Actualizar reservas del mismo grupo_completo (acotado a la campaña)
          if (grupoIds.length > 0) {
            const grupoPlaceholders = grupoIds.map(() => '?').join(',');
            const updateGruposQuery = `
              UPDATE reservas
              SET APS = ?
              WHERE grupo_completo_id IN (${grupoPlaceholders})
              AND solicitudCaras_id IN (${scPlaceholders})
              AND (APS IS NULL OR APS = 0)
            `;
            await prisma.$executeRawUnsafe(updateGruposQuery, newAPS, ...grupoIds, ...scIdsForCampaign);
            console.log('assignAPS - actualizadas reservas de grupos');
          }
        } else {
          // Fallback: comportamiento original por inventarioIds (compatibilidad)
          const placeholders = inventarioIds.map(() => '?').join(',');

          const gruposQuery = `
            SELECT DISTINCT r.grupo_completo_id
            FROM reservas r
            JOIN espacio_inventario ei ON r.inventario_id = ei.id
            WHERE ei.inventario_id IN (${placeholders})
            AND r.solicitudCaras_id IN (${scPlaceholders})
            AND r.grupo_completo_id IS NOT NULL
          `;

          const grupos = await prisma.$queryRawUnsafe<{ grupo_completo_id: number }[]>(gruposQuery, ...inventarioIds, ...scIdsForCampaign);
          const grupoIds = grupos.map(g => g.grupo_completo_id);
          console.log('assignAPS - grupos encontrados (fallback):', grupoIds);

          const updateDirectQuery = `
            UPDATE reservas r
            JOIN espacio_inventario ei ON r.inventario_id = ei.id
            SET r.APS = ?
            WHERE ei.inventario_id IN (${placeholders})
            AND r.solicitudCaras_id IN (${scPlaceholders})
            AND (r.APS IS NULL OR r.APS = 0)
          `;

          await prisma.$executeRawUnsafe(updateDirectQuery, newAPS, ...inventarioIds, ...scIdsForCampaign);
          console.log('assignAPS - actualizadas reservas directas (fallback)');

          // Actualizar reservas del mismo grupo_completo (acotado a la campaña)
          if (grupoIds.length > 0) {
            const grupoPlaceholders = grupoIds.map(() => '?').join(',');
            const updateGruposQuery = `
              UPDATE reservas
              SET APS = ?
              WHERE grupo_completo_id IN (${grupoPlaceholders})
              AND solicitudCaras_id IN (${scPlaceholders})
              AND (APS IS NULL OR APS = 0)
            `;

            await prisma.$executeRawUnsafe(updateGruposQuery, newAPS, ...grupoIds, ...scIdsForCampaign);
            console.log('assignAPS - actualizadas reservas de grupos (fallback)');
          }
        }
      }

      // Paso 2b: Procesar artículos IM (sin inventario) — crear reservas virtuales con APS
      if (hasIM) {
        // Obtener info de campaña para el calendario_id y cliente_id
        const campanaInfo = await prisma.$queryRawUnsafe<any[]>(`
          SELECT cm.id, ct.id as cotizacion_id, s.cliente_id, s.id as solicitud_id
          FROM campania cm
            INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
            INNER JOIN propuesta p ON p.id = ct.id_propuesta
            INNER JOIN solicitud s ON s.id = p.solicitud_id
          WHERE cm.id = ?
        `, parseInt(campanaId));

        const clienteId = campanaInfo[0]?.cliente_id || 0;

        for (const scId of solicitudCarasIds) {
          // Verificar que no exista ya una reserva para este solicitudCaras IM
          const existingReserva = await prisma.$queryRawUnsafe<any[]>(
            'SELECT id FROM reservas WHERE solicitudCaras_id = ? AND deleted_at IS NULL LIMIT 1',
            scId
          );

          if (existingReserva.length === 0) {
            // Crear reserva virtual para artículo IM (inventario_id = 0, sin inventario real)
            await prisma.$executeRawUnsafe(`
              INSERT INTO reservas (inventario_id, calendario_id, cliente_id, fecha_reserva, solicitudCaras_id, estatus, arte_aprobado, comentario_rechazo, estatus_original, fecha_testigo, imagen_testigo, instalado, APS, tarea)
              VALUES (0, 0, ?, NOW(), ?, 'Impresión', '', '', '', '1970-01-01', '', 0, ?, '')
            `, clienteId, scId, newAPS);
            console.log(`assignAPS - creada reserva IM para solicitudCaras ${scId}`);
          } else {
            // Ya existe reserva, solo actualizar APS
            await prisma.$executeRawUnsafe(
              'UPDATE reservas SET APS = ? WHERE solicitudCaras_id = ? AND deleted_at IS NULL AND (APS IS NULL OR APS = 0)',
              newAPS, scId
            );
            console.log(`assignAPS - actualizada reserva existente para solicitudCaras ${scId}`);
          }
        }
      }

      const totalItems = (hasInventario ? inventarioIds.length : 0) + (hasIM ? solicitudCarasIds.length : 0);

      // Paso 4: tareas de facturación y seguimiento. Si fallan se deshace la ODC:
      // no debe quedar una ODC sin la tarea que la factura.
      let tareasOdc: Awaited<ReturnType<typeof crearTareasOdc>> | null = null;
      if (configTarea) {
        try {
          tareasOdc = await crearTareasOdc(parseInt(campanaId), newAPS, configTarea, { id: userId, nombre: userName });
        } catch (e) {
          await prisma.$executeRawUnsafe(
            `UPDATE reservas SET APS = NULL WHERE APS = ? AND solicitudCaras_id IN (${scPlaceholders})`,
            newAPS, ...scIdsForCampaign
          );
          throw e;
        }
      }

      // Paso 5: Crear notificaciones para los involucrados
      let campana = null;
      let propuesta = null;
      let solicitud = null;

      if (campanaId) {
        campana = await prisma.campania.findUnique({ where: { id: parseInt(campanaId) }, select: CAMPANIA_SAFE_SELECT });
        if (campana?.cotizacion_id) {
          const cotizacion = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
          if (cotizacion?.id_propuesta) {
            propuesta = await prisma.propuesta.findUnique({ where: { id: cotizacion.id_propuesta } });
            if (propuesta?.solicitud_id) {
              solicitud = await prisma.solicitud.findUnique({ where: { id: propuesta.solicitud_id } });
            }
          }
        }
      }

      const nombreCampana = campana?.nombre || 'Campaña';
      const tipoLabel = prefactura ? 'ODC Pre Factura' : 'ODC';
      const tituloNotificacion = `${tipoLabel} #${newAPS} asignada - ${nombreCampana}`;
      const descripcionNotificacion = `${userName} asignó ${tipoLabel} #${newAPS} a ${totalItems} ubicación(es)`;

      // Pre Factura: registrar el APS en el JSON de la campaña para que el
      // front bloquee el botón POST a SAP. El front muestra el badge "PRE
      // FACTURA" leyendo este mismo campo desde el payload de campaña.
      if (prefactura) {
        const currentPF = await prisma.$queryRawUnsafe<any[]>(
          'SELECT prefactura_aps FROM campania WHERE id = ?', parseInt(String(campanaId))
        );
        const existingPF: number[] = JSON.parse(currentPF[0]?.prefactura_aps || '[]');
        const mergedPF = Array.from(new Set([...existingPF, newAPS]));
        await prisma.$queryRawUnsafe(
          'UPDATE campania SET prefactura_aps = ? WHERE id = ?',
          JSON.stringify(mergedPF), parseInt(String(campanaId))
        );
        emitToCampana(parseInt(String(campanaId)), SOCKET_EVENTS.CAMPANA_APS_POSTED, {
          campanaId: parseInt(String(campanaId)),
          prefactura_aps: mergedPF,
        });
      }

      // Recopilar involucrados
      const involucrados = new Set<number>();

      if (propuesta?.id_asignado) {
        propuesta.id_asignado.split(',').forEach(id => {
          const parsed = parseInt(id.trim());
          if (!isNaN(parsed) && parsed !== userId) {
            involucrados.add(parsed);
          }
        });
      }

      if (solicitud?.usuario_id && solicitud.usuario_id !== userId) {
        involucrados.add(solicitud.usuario_id);
      }

      const now = new Date();
      const fechaFin = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      for (const responsableId of involucrados) {
        await prisma.tareas.create({
          data: {
            titulo: tituloNotificacion,
            descripcion: descripcionNotificacion,
            tipo: 'Notificación',
            estatus: 'Pendiente',
            id_responsable: responsableId,
            responsable: '',
            id_solicitud: solicitud?.id?.toString() || '',
            id_propuesta: propuesta?.id?.toString() || '',
            campania_id: campana?.id || null,
            fecha_inicio: now,
            fecha_fin: fechaFin,
            asignado: userName,
            id_asignado: userId.toString(),
          },
        });
      }

      // Registrar en historial
      if (propuesta) {
        await prisma.historial.create({
          data: {
            tipo: 'Campaña',
            ref_id: propuesta.id,
            accion: prefactura ? 'Asignación ODC Pre Factura' : 'Asignación ODC',
            fecha_hora: now,
            detalles: `${userName} asignó ${tipoLabel} #${newAPS} a ${totalItems} ubicación(es)`,
          },
        });
      }

      res.json({
        success: true,
        data: {
          aps: newAPS,
          message: `ODC ${newAPS} asignada correctamente`,
          ...(tareasOdc ?? {}),
        },
      });
    } catch (error) {
      console.error('Error en assignAPS:', error);
      const message = error instanceof Error ? error.message : 'Error al asignar ODC';
      res.status(error instanceof OdcError ? error.status : 500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Limpiar artes de prueba (archivos con prefijo "arte-" generados con timestamp)
   * ENDPOINT TEMPORAL PARA DESARROLLO
   */
  async limpiarArtesPrueba(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      // Buscar reservas con archivos de prueba (arte-TIMESTAMP)
      const query = `
        UPDATE reservas r
        JOIN solicitudCaras sc ON r.solicitudCaras_id = sc.id
        JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
        JOIN campania cm ON cm.cotizacion_id = ct.id
        SET r.archivo = NULL, r.arte_aprobado = NULL
        WHERE cm.id = ?
          AND r.archivo IS NOT NULL
          AND (r.archivo LIKE '%arte-%' OR r.archivo LIKE '%localhost%')
      `;

      await prisma.$executeRawUnsafe(query, campanaId);

      console.log('Artes de prueba limpiados para campaña:', campanaId);

      res.json({
        success: true,
        message: 'Artes de prueba limpiados correctamente',
      });
    } catch (error) {
      console.error('Error limpiando artes de prueba:', error);
      const message = error instanceof Error ? error.message : 'Error al limpiar artes';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Verificar si un arte ya existe en la campaña por nombre de archivo
   * Retorna si existe, cuántas veces se usa y la URL existente
   */
  async verificarArteExistente(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { nombre, url } = req.body;

      // Extraer nombre del archivo de la URL o usar el nombre proporcionado
      let nombreArchivo = nombre;
      if (!nombreArchivo && url) {
        // Extraer nombre del archivo de la URL
        const urlSinParams = url.split('?')[0];
        nombreArchivo = urlSinParams.split('/').pop() || '';
      }

      if (!nombreArchivo) {
        res.status(400).json({
          success: false,
          error: 'Se requiere el nombre del archivo o URL',
        });
        return;
      }

      // Normalizar nombre para comparación
      const nombreNormalizado = nombreArchivo.trim().toLowerCase();

      const query = `
        SELECT
          r.archivo as url,
          SUBSTRING_INDEX(r.archivo, '/', -1) as nombre,
          COUNT(*) as uso_count
        FROM reservas r
        JOIN solicitudCaras sc ON r.solicitudCaras_id = sc.id
        JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
        JOIN campania cm ON cm.cotizacion_id = ct.id
        WHERE cm.id = ?
          AND r.archivo IS NOT NULL
          AND r.archivo != ''
          AND r.deleted_at IS NULL
          AND LOWER(SUBSTRING_INDEX(r.archivo, '/', -1)) = ?
        GROUP BY r.archivo
        LIMIT 1
      `;

      const result = await prisma.$queryRawUnsafe<{ url: string; nombre: string; uso_count: bigint }[]>(
        query,
        parseInt(id),
        nombreNormalizado
      );

      const existe = result.length > 0;

      res.json({
        success: true,
        data: {
          existe,
          nombre: existe ? result[0].nombre : nombreArchivo,
          usos: existe ? Number(result[0].uso_count) : 0,
          url: existe ? result[0].url : null,
        },
      });
    } catch (error) {
      console.error('Error en verificarArteExistente:', error);
      const message = error instanceof Error ? error.message : 'Error al verificar arte';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Obtener artes existentes usados en la campaña
   * Retorna URLs únicas de archivos de arte ya asignados
   */
  async getArtesExistentes(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      // Devolvemos por cada URL única: nombre archivo, conteo, nombre_arte (manual),
      // nota, estatus (arte_aprobado más común) y tiene_instalado (true si CUALQUIER
      // reserva que use este arte está marcada como instalada — sirve para mostrar el
      // badge "Instalado" en la biblioteca y disparar el flujo de auto-instalación al
      // re-asignar este arte a nuevo inventario).
      //
      // tiene_instalado se considera true si:
      //   - reservas.instalado = 1 (validado por testigo), o
      //   - alguna tarea Instalación que cubre la reserva está en Atendido/Completado
      //     (consistente con el filtro de sub-tab "Instaladas" en Validar Instalación).
      // El segundo criterio es importante porque en el flujo normal el usuario primero
      // atiende la Instalación (la deja en "Atendido") y solo después valida testigo
      // (que marca reservas.instalado=1).
      //
      // nombre_arte y nota vienen de artes_tradicionales (priorizado) y luego imagenes_digitales.
      const query = `
        SELECT
          url,
          MIN(nombre) as nombre,
          SUM(uso_count) as uso_count,
          MAX(nombre_arte) as nombre_arte,
          MAX(nota) as nota,
          MAX(estatus_operaciones) as estatus_operaciones,
          MAX(nombre_generico) as nombre_generico,
          MAX(estatus) as estatus,
          MAX(tiene_instalado) as tiene_instalado,
          MAX(origen_prueba_color) as origen_prueba_color,
          MAX(prueba_color_version) as prueba_color_version,
          MAX(prueba_color_enlace_externo) as prueba_color_enlace_externo,
          MAX(prueba_color_tipo) as prueba_color_tipo
        FROM (
          SELECT
            r.archivo COLLATE utf8mb4_unicode_ci as url,
            SUBSTRING_INDEX(r.archivo, '/', -1) COLLATE utf8mb4_unicode_ci as nombre,
            COUNT(DISTINCT r.id) as uso_count,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as nombre_arte,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as nota,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as estatus_operaciones,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as nombre_generico,
            MAX(r.arte_aprobado) COLLATE utf8mb4_unicode_ci as estatus,
            MAX(CASE
              WHEN r.instalado = 1 THEN 1
              WHEN tr.tipo = 'Instalación' AND tr.estatus IN ('Atendido','Completado') THEN 1
              ELSE 0
            END) as tiene_instalado,
            0 as origen_prueba_color,
            CAST(NULL AS SIGNED) as prueba_color_version,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as prueba_color_enlace_externo,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as prueba_color_tipo
          FROM reservas r
          JOIN solicitudCaras sc ON r.solicitudCaras_id = sc.id
          JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          JOIN campania cm ON cm.cotizacion_id = ct.id
          LEFT JOIN tareas tr ON tr.campania_id = cm.id
            AND tr.tipo = 'Instalación'
            AND FIND_IN_SET(r.id, REPLACE(tr.ids_reservas, ' ', '')) > 0
          WHERE cm.id = ?
            AND r.archivo IS NOT NULL
            AND r.archivo != ''
            AND r.deleted_at IS NULL
          GROUP BY r.archivo
          UNION ALL
          SELECT
            at2.archivo COLLATE utf8mb4_unicode_ci as url,
            SUBSTRING_INDEX(at2.archivo, '/', -1) COLLATE utf8mb4_unicode_ci as nombre,
            COUNT(DISTINCT at2.id) as uso_count,
            MAX(at2.nombre_arte) COLLATE utf8mb4_unicode_ci as nombre_arte,
            MAX(at2.nota) COLLATE utf8mb4_unicode_ci as nota,
            MAX(at2.estatus_operaciones) COLLATE utf8mb4_unicode_ci as estatus_operaciones,
            MAX(at2.nombre_generico) COLLATE utf8mb4_unicode_ci as nombre_generico,
            MAX(r2.arte_aprobado) COLLATE utf8mb4_unicode_ci as estatus,
            MAX(CASE
              WHEN r2.instalado = 1 THEN 1
              WHEN tr2.tipo = 'Instalación' AND tr2.estatus IN ('Atendido','Completado') THEN 1
              ELSE 0
            END) as tiene_instalado,
            0 as origen_prueba_color,
            CAST(NULL AS SIGNED) as prueba_color_version,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as prueba_color_enlace_externo,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as prueba_color_tipo
          FROM artes_tradicionales at2
          JOIN reservas r2 ON r2.id = at2.id_reserva
          JOIN solicitudCaras sc2 ON sc2.id = r2.solicitudCaras_id
          JOIN cotizacion ct2 ON sc2.idquote = CAST(ct2.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          JOIN campania cm2 ON cm2.cotizacion_id = ct2.id
          LEFT JOIN tareas tr2 ON tr2.campania_id = cm2.id
            AND tr2.tipo = 'Instalación'
            AND FIND_IN_SET(r2.id, REPLACE(tr2.ids_reservas, ' ', '')) > 0
          WHERE cm2.id = ?
          GROUP BY at2.archivo
          UNION ALL
          SELECT
            imd.archivo COLLATE utf8mb4_unicode_ci as url,
            SUBSTRING_INDEX(imd.archivo, '/', -1) COLLATE utf8mb4_unicode_ci as nombre,
            COUNT(DISTINCT imd.id) as uso_count,
            MAX(imd.nombre_arte) COLLATE utf8mb4_unicode_ci as nombre_arte,
            MAX(imd.comentario) COLLATE utf8mb4_unicode_ci as nota,
            MAX(imd.estatus_operaciones) COLLATE utf8mb4_unicode_ci as estatus_operaciones,
            MAX(imd.nombre_generico) COLLATE utf8mb4_unicode_ci as nombre_generico,
            MAX(r3.arte_aprobado) COLLATE utf8mb4_unicode_ci as estatus,
            MAX(CASE
              WHEN r3.instalado = 1 THEN 1
              WHEN tr3.tipo = 'Instalación' AND tr3.estatus IN ('Atendido','Completado') THEN 1
              ELSE 0
            END) as tiene_instalado,
            0 as origen_prueba_color,
            CAST(NULL AS SIGNED) as prueba_color_version,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as prueba_color_enlace_externo,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as prueba_color_tipo
          FROM imagenes_digitales imd
          JOIN reservas r3 ON r3.id = imd.id_reserva
          JOIN solicitudCaras sc3 ON sc3.id = r3.solicitudCaras_id
          JOIN cotizacion ct3 ON sc3.idquote = CAST(ct3.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          JOIN campania cm3 ON cm3.cotizacion_id = ct3.id
          LEFT JOIN tareas tr3 ON tr3.campania_id = cm3.id
            AND tr3.tipo = 'Instalación'
            AND FIND_IN_SET(r3.id, REPLACE(tr3.ids_reservas, ' ', '')) > 0
          WHERE cm3.id = ?
          GROUP BY imd.archivo
          UNION ALL
          -- Biblioteca persistente: artes ya cargados que pudieron quedar
          -- "huérfanos" si se reasignaron inventarios. uso_count = 0 para que
          -- no inflen el conteo; otros UNIONs aportan el conteo real cuando
          -- el arte sigue asignado a alguna reserva.
          -- COLLATE forzado para evitar 'Illegal mix of collations' al unir
          -- con las otras tablas (biblioteca_artes vive en utf8mb4_0900_ai_ci).
          SELECT
            ba.archivo COLLATE utf8mb4_unicode_ci as url,
            SUBSTRING_INDEX(ba.archivo, '/', -1) COLLATE utf8mb4_unicode_ci as nombre,
            0 as uso_count,
            MAX(ba.nombre_arte) COLLATE utf8mb4_unicode_ci as nombre_arte,
            MAX(ba.nota) COLLATE utf8mb4_unicode_ci as nota,
            MAX(ba.estatus_operaciones) COLLATE utf8mb4_unicode_ci as estatus_operaciones,
            MAX(ba.nombre_generico) COLLATE utf8mb4_unicode_ci as nombre_generico,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as estatus,
            0 as tiene_instalado,
            0 as origen_prueba_color,
            CAST(NULL AS SIGNED) as prueba_color_version,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as prueba_color_enlace_externo,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as prueba_color_tipo
          FROM biblioteca_artes ba
          WHERE ba.campania_id = ?
          GROUP BY ba.archivo
          UNION ALL
          -- Jos 2026-10-12: pruebas de color APROBADAS de la campaña como
          -- fuente adicional de artes en la biblioteca. Flag origen_prueba_color
          -- es un marcador ADICIONAL (no reemplaza estatus del flujo).
          -- Incluimos tanto el archivo subido como el enlace_externo si existe.
          SELECT
            COALESCE(NULLIF(pc.archivo, ''), pc.enlace_externo) COLLATE utf8mb4_unicode_ci as url,
            CONCAT('Prueba color v', pc.version, COALESCE(CONCAT(' - ', pc.nombre_arte), '')) COLLATE utf8mb4_unicode_ci as nombre,
            0 as uso_count,
            MAX(pc.nombre_arte) COLLATE utf8mb4_unicode_ci as nombre_arte,
            MAX(pc.notas) COLLATE utf8mb4_unicode_ci as nota,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as estatus_operaciones,
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as nombre_generico,
            -- Jos 2026-10-12: NO forzar estatus del flujo normal. Las esquinas
            -- derecha/izquierda son para estatus_operaciones y arte_aprobado
            -- reales. El origen prueba de color se pinta aparte en un badge
            -- combinado 'PC vN · aprobada' en una esquina dedicada.
            CAST(NULL AS CHAR) COLLATE utf8mb4_unicode_ci as estatus,
            0 as tiene_instalado,
            1 as origen_prueba_color,
            MAX(pc.version) as prueba_color_version,
            MAX(pc.enlace_externo) COLLATE utf8mb4_unicode_ci as prueba_color_enlace_externo,
            -- Jos 2026-10-23: tipo del flujo origen (prueba_color | revision_anticipada).
            -- COALESCE para registros viejos pre-migracion que podrian traer NULL.
            MAX(COALESCE(pc.tipo, 'prueba_color')) COLLATE utf8mb4_unicode_ci as prueba_color_tipo
          FROM pruebas_color pc
          WHERE pc.campania_id = ?
            -- Jos 2026-11-13: en Revision Anticipada el arte debe aparecer en
            -- la biblioteca desde que se aprueba la Revision (estatus
            -- 'arte_aprobado'), sin esperar a que se finalice el Seguimiento
            -- (estatus 'aprobada'). En Prueba de Color seguimos requiriendo
            -- 'aprobada' porque el flujo PC llega a biblioteca al cerrar
            -- Recepcion, no al aprobar la Revision.
            AND (
              pc.estatus = 'aprobada'
              OR (pc.tipo = 'revision_anticipada' AND pc.estatus = 'arte_aprobado')
            )
            AND pc.deleted_at IS NULL
            AND (NULLIF(pc.archivo, '') IS NOT NULL OR pc.enlace_externo IS NOT NULL)
          GROUP BY COALESCE(NULLIF(pc.archivo, ''), pc.enlace_externo), pc.version, pc.nombre_arte, pc.tipo
        ) combined
        GROUP BY url
        ORDER BY uso_count DESC
      `;

      const artes = await prisma.$queryRawUnsafe<{
        url: string;
        nombre: string;
        uso_count: bigint;
        nombre_arte: string | null;
        nota: string | null;
        estatus_operaciones: string | null;
        nombre_generico: string | null;
        estatus: string | null;
        tiene_instalado: number | bigint | null;
        origen_prueba_color: number | bigint | null;
        prueba_color_version: number | bigint | null;
        prueba_color_enlace_externo: string | null;
        prueba_color_tipo: string | null;
      }[]>(query, parseInt(id), parseInt(id), parseInt(id), parseInt(id), parseInt(id));

      const result = artes.map((arte, index) => ({
        id: `arte-${index + 1}`,
        nombre: arte.nombre || `Arte ${index + 1}`,
        url: arte.url,
        usos: Number(arte.uso_count),
        nombre_arte: arte.nombre_arte || null,
        nota: arte.nota || null,
        estatus_operaciones: arte.estatus_operaciones || null,
        nombre_generico: arte.nombre_generico || null,
        estatus: arte.estatus || null,
        tiene_instalado: Number(arte.tiene_instalado || 0) === 1,
        // Jos 2026-10-12: etiqueta adicional 'Prueba de color aprobada'.
        origen_prueba_color: Number(arte.origen_prueba_color || 0) === 1,
        prueba_color_version: arte.prueba_color_version != null ? Number(arte.prueba_color_version) : null,
        prueba_color_enlace_externo: arte.prueba_color_enlace_externo || null,
        // Jos 2026-10-23: 'prueba_color' | 'revision_anticipada'. El front pinta
        // el badge "PC vN" o "RA vN" segun este valor.
        prueba_color_tipo: arte.prueba_color_tipo || null,
      }));

      res.json({
        success: true,
        data: result,
      });
    } catch (error) {
      console.error('Error en getArtesExistentes:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener artes existentes';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Akary 2026-11-13: persiste un arte en biblioteca_artes DESDE que se sube
  // (antes solo entraba al completar el wizard assignArteTradicional/Digital).
  // Reporte Jos: si cargaba un arte y recargaba antes de asignar, se perdia
  // porque addedArtes del front vive solo en state React. Idempotente via
  // INSERT ... ON DUPLICATE KEY UPDATE (unique por campania_id+archivo).
  async addToBibliotecaArtes(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campaniaId = parseInt(id);
      if (!Number.isFinite(campaniaId) || campaniaId <= 0) {
        res.status(400).json({ success: false, error: 'id de campaña inválido' });
        return;
      }
      const {
        archivo,
        tipo,
        nombre_arte,
        nota,
        estatus_operaciones,
        nombre_generico,
      } = req.body as {
        archivo?: string;
        tipo?: string;
        nombre_arte?: string | null;
        nota?: string | null;
        estatus_operaciones?: string | null;
        nombre_generico?: string | null;
      };
      const archivoTrim = (archivo || '').trim();
      if (!archivoTrim) {
        res.status(400).json({ success: false, error: 'archivo (url) es requerido' });
        return;
      }
      const tipoVal = tipo === 'digital' ? 'digital' : 'tradicional';
      const userId = (req.user as any)?.id ?? null;
      await prisma.$executeRawUnsafe(
        `
        INSERT INTO biblioteca_artes (campania_id, archivo, tipo, nombre_arte, nota, estatus_operaciones, nombre_generico, created_by_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          nombre_arte = COALESCE(VALUES(nombre_arte), nombre_arte),
          nota = COALESCE(VALUES(nota), nota),
          estatus_operaciones = COALESCE(VALUES(estatus_operaciones), estatus_operaciones),
          nombre_generico = COALESCE(VALUES(nombre_generico), nombre_generico)
        `,
        campaniaId,
        archivoTrim,
        tipoVal,
        nombre_arte || null,
        nota || null,
        estatus_operaciones || null,
        nombre_generico || null,
        userId,
      );
      res.json({ success: true, data: { archivo: archivoTrim, tipo: tipoVal } });
    } catch (error) {
      console.error('Error en addToBibliotecaArtes:', error);
      const message = error instanceof Error ? error.message : 'Error al persistir arte en biblioteca';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Listar usuarios activos del área "Operaciones" — para el selector que
  // aparece en el modal Asignar Arte cuando el usuario elige Rotación, así
  // la tarea de Instalación generada queda asignada a personas de Operaciones.
  async getUsuariosOperaciones(_req: AuthRequest, res: Response): Promise<void> {
    try {
      const usuarios = await prisma.usuario.findMany({
        where: {
          deleted_at: null,
          OR: [
            { area: { contains: 'Operaciones' } },
            { puesto: { contains: 'Operaciones' } },
          ],
        },
        select: { id: true, nombre: true, area: true, puesto: true, user_role: true },
        orderBy: { nombre: 'asc' },
      });
      res.json({ success: true, data: usuarios });
    } catch (error) {
      console.error('Error en getUsuariosOperaciones:', error);
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Error al obtener usuarios de operaciones',
      });
    }
  }

// Obtener lista de usuarios para asignación (filtrado por equipo)
  async getUsuarios(req: AuthRequest, res: Response): Promise<void> {
    try {
      const filterByTeam = req.query.filterByTeam !== 'false'; // true por defecto
      const userId = req.user?.userId;

      let teamMemberIds: number[] = [];

      // Si filterByTeam es true, obtener los compañeros de equipo del usuario actual.
      // Feedback 2026-08-14: excluir equipos con proposito='filtro_autorizacion'
      // (equipos 40/41 y similares) — solo cuentan los equipos de "red de trabajo".
      if (filterByTeam && userId) {
        const userTeams = await prisma.usuario_equipo.findMany({
          where: {
            usuario_id: userId,
            equipo: {
              deleted_at: null,
              proposito: 'red_trabajo',
            },
          },
          select: {
            equipo_id: true,
          },
        });

        if (userTeams.length > 0) {
          const teamIds = userTeams.map((t: { equipo_id: number }) => t.equipo_id);
          const teamMembers = await prisma.usuario_equipo.findMany({
            where: {
              equipo_id: { in: teamIds },
              equipo: {
                deleted_at: null,
                proposito: 'red_trabajo',
              },
            },
            select: {
              usuario_id: true,
            },
          });
          teamMemberIds = [...new Set(teamMembers.map((m: { usuario_id: number }) => m.usuario_id))];
        }
      }

      // Si hay filtro por equipo y el usuario tiene equipos, filtrar por miembros
      let usuarios: { id: number; nombre: string }[];
      if (filterByTeam && teamMemberIds.length > 0) {
        usuarios = await prisma.usuario.findMany({
          where: {
            deleted_at: null,
            id: { in: teamMemberIds },
          },
          select: {
            id: true,
            nombre: true,
          },
          orderBy: { nombre: 'asc' },
        });
      } else {
        usuarios = await prisma.usuario.findMany({
          where: {
            deleted_at: null,
          },
          select: {
            id: true,
            nombre: true,
          },
          orderBy: { nombre: 'asc' },
        });
      }

      res.json({
        success: true,
        data: usuarios,
      });
    } catch (error) {
      console.error('Error en getUsuarios:', error);
      res.status(500).json({
        success: false,
        error: 'Error al obtener usuarios',
      });
    }
  }

  // ============================================================================
  // ENDPOINTS PARA ÓRDENES DE MONTAJE
  // ============================================================================

  /**
   * Obtener datos para Orden de Montaje CAT - Ocupación
   * Agrupa por campaña, artículo y tipo (RENTA/BONIFICACIÓN)
   *
   * Estrategia (espejo de getOrdenMontajeINVIAN): pre-filtramos campañas en el
   * rango, traemos sc + reservas + inventarios con queries chiquitas y
   * agregamos en JS. Antes era un UNION ALL con LEFT JOIN cliente por OR
   * (cliente.id OR cliente.CUIC), subqueries correlacionadas contra catorcenas
   * y GROUP_CONCAT — combinación que disparaba fullscans contra reservas
   * (~112K filas) y mataba el socket_timeout=30 → 500 con
   * "Code: N/A, Message: N/A".
   */
  async getOrdenMontajeCAT(req: AuthRequest, res: Response): Promise<void> {
    try {
      const status = req.query.status as string;
      let catorcenaInicio = req.query.catorcenaInicio ? parseInt(req.query.catorcenaInicio as string) : undefined;
      let catorcenaFin = req.query.catorcenaFin ? parseInt(req.query.catorcenaFin as string) : undefined;
      let yearInicio = req.query.yearInicio ? parseInt(req.query.yearInicio as string) : undefined;
      let yearFin = req.query.yearFin ? parseInt(req.query.yearFin as string) : undefined;

      // Demo (PERIODOS_LIBRES): periodo por fechas libres (Desde/Hasta), sin catorcenas.
      const rangoFechas = PERIODOS_LIBRES ? rangoFechasOrdenMontaje(req.query.fechaInicio, req.query.fechaFin) : null;

      // Si no se envían filtros de catorcena, usar la catorcena actual como default
      if (!PERIODOS_LIBRES && (!catorcenaInicio || !catorcenaFin || !yearInicio || !yearFin)) {
        const catActual = await prisma.catorcenas.findFirst({
          where: {
            fecha_inicio: { lte: new Date() },
            fecha_fin: { gte: new Date() },
          },
        });
        if (catActual) {
          if (!catorcenaInicio) catorcenaInicio = catActual.numero_catorcena;
          if (!catorcenaFin) catorcenaFin = catActual.numero_catorcena;
          if (!yearInicio) yearInicio = catActual.a_o;
          if (!yearFin) yearFin = catActual.a_o;
        }
      }

      // Caché 2 min (SHORT) — el WebSocket de órdenes de montaje invalida
      // cuando se crean/eliminan reservas, así que el cache solo se queda
      // viejo si nadie toca reservas. Reduce drásticamente el tiempo de
      // re-apertura del modal.
      // Modo de ocupación: 'vendido' (default = lo de siempre), 'disponible'
      // (solo inventario libre/reservado, sin campañas) o 'todo' (ambos).
      const ocupacion = ((req.query.ocupacion as string) || 'vendido').toLowerCase();

      const cacheKey = CACHE_KEYS.ORDEN_MONTAJE_CAT(JSON.stringify({
        u: req.user?.userId, status, catorcenaInicio, catorcenaFin, yearInicio, yearFin, ocupacion, rf: rangoFechas?.clave ?? null
      }));
      const cached = cache.get<any>(cacheKey);
      if (cached) {
        res.json(cached);
        return;
      }

      // PASO 1: Resolver fechas de la catorcena pedida (1 query corta).
      let inicioFiltro: Date | null = rangoFechas?.inicio ?? null;
      let finFiltro: Date | null = rangoFechas?.fin ?? null;
      if (!PERIODOS_LIBRES && yearInicio && catorcenaInicio && yearFin && catorcenaFin) {
        const [catRange] = await prisma.$queryRawUnsafe<{ inicio_filtro: Date | null; fin_filtro: Date | null }[]>(`
          SELECT
            (SELECT fecha_inicio FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1) AS inicio_filtro,
            (SELECT fecha_fin FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1) AS fin_filtro
        `, yearInicio, catorcenaInicio, yearFin, catorcenaFin);
        inicioFiltro = catRange?.inicio_filtro || null;
        finFiltro = catRange?.fin_filtro || null;
      }

      // MODO 'disponible': solo inventario libre/reservado (sin filas de campaña).
      // Cortocircuita antes de tocar campañas/reservas de venta.
      if (ocupacion === 'disponible') {
        const dataDisp = (inicioFiltro && finFiltro)
          ? await buildInventarioOcupacionRows(inicioFiltro, finFiltro, 'cat', catorcenaInicio ?? null, yearInicio ?? null)
          : [];
        const respDisp = {
          success: true,
          data: serializeBigInt(dataDisp),
          filtroAplicado: { catorcenaInicio, catorcenaFin, yearInicio, yearFin },
          catorcenaActual: catorcenaInicio && yearInicio ? `${catorcenaInicio}-${yearInicio}` : null,
        };
        cache.set(cacheKey, respDisp, CACHE_TTL.SHORT);
        res.json(respDisp);
        return;
      }

      // PASO 2: traer campañas + cotizacion + solicitud + solicitudCaras filtradas
      // por rango de fechas de sc (mismo criterio que la versión anterior) y
      // excluyendo inactiva/Rechazada. Sin JOIN a cliente ni a reservas todavía.
      const dateScFilter = (inicioFiltro && finFiltro)
        ? 'AND sc.inicio_periodo <= ? AND sc.fin_periodo >= ?'
        : '';
      const statusFilter = status ? 'AND cm.status = ?' : '';
      const scParams: (string | number | Date)[] = [];
      if (inicioFiltro && finFiltro) scParams.push(finFiltro, inicioFiltro);
      if (status) scParams.push(status);

      type ScRow = {
        sc_id: number;
        idquote: string | null;
        formato: string | null;
        articulo: string | null;
        bonificacion: number | null;
        caras: number;
        tarifa_publica: number | null;
        cortesia: number | null;
        sc_tipo: string | null;
        inicio_periodo: Date | string | null;
        fin_periodo: Date | string | null;
        hora_inicio: string | null;
        hora_fin: string | null;
        campania_id: number;
        campania_nombre: string | null;
        cliente_id: number | null;
        cm_status: string | null;
        id_propuesta: number | null;
        tipo_periodo: string | null;
        descuento: number | null;
        sol_nombre_usuario: string | null;
        unidad_negocio: string | null;
        sol_sap_database: string | null;
        sc_ciudad: string | null;
      };

      const scRows = await prisma.$queryRawUnsafe<ScRow[]>(`
        SELECT
          sc.id AS sc_id,
          sc.idquote,
          sc.formato,
          sc.articulo,
          sc.bonificacion,
          sc.caras,
          sc.tarifa_publica,
          sc.cortesia,
          sc.tipo AS sc_tipo,
          sc.inicio_periodo,
          sc.fin_periodo,
          sc.hora_inicio,
          sc.hora_fin,
          cm.id AS campania_id,
          cm.nombre AS campania_nombre,
          cm.cliente_id,
          cm.status AS cm_status,
          ct.id_propuesta,
          ct.tipo_periodo,
          ct.descuento,
          sol.nombre_usuario AS sol_nombre_usuario,
          sol.unidad_negocio,
          sol.sap_database AS sol_sap_database,
          sc.ciudad AS sc_ciudad
        FROM campania cm
          INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
          INNER JOIN propuesta pr ON pr.id = ct.id_propuesta
          INNER JOIN solicitud sol ON sol.id = pr.solicitud_id
          INNER JOIN solicitudCaras sc ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
        WHERE cm.status NOT IN ('inactiva', 'Rechazada')
          AND (sc.caras > 0 OR sc.bonificacion > 0)
          ${dateScFilter}
          ${statusFilter}
      `, ...scParams);

      if (scRows.length === 0) {
        // 'todo' sin campañas en el rango → aun así mostramos el inventario libre.
        const dataEmpty = (ocupacion === 'todo' && inicioFiltro && finFiltro)
          ? await buildInventarioOcupacionRows(inicioFiltro, finFiltro, 'cat', catorcenaInicio ?? null, yearInicio ?? null)
          : [];
        const respEmpty = {
          success: true,
          data: serializeBigInt(dataEmpty),
          filtroAplicado: { catorcenaInicio, catorcenaFin, yearInicio, yearFin },
          catorcenaActual: catorcenaInicio && yearInicio ? `${catorcenaInicio}-${yearInicio}` : null,
        };
        cache.set(cacheKey, respEmpty, CACHE_TTL.SHORT);
        res.json(respEmpty);
        return;
      }

      // PASO 3: Pre-fetch en paralelo de reservas (con inventario) y cliente.
      // Catorcenas las cacheamos en memoria por sesión-de-request.
      const scIds = scRows.map(r => Number(r.sc_id));
      const phSc = scIds.map(() => '?').join(',');

      type ResRow = {
        rsv_id: number;
        solicitudCaras_id: number;
        APS: number | null;
        plaza: string | null;
        tradicional_digital: string | null;
      };
      type CliRow = {
        id: number;
        CUIC: number | null;
        T1_U_Cliente: string | null;
        T2_U_Marca: string | null;
        T0_U_Asesor: string | null; // asesor del catálogo SAP (el que trae el CUIC)
        sap_database: string | null;
      };
      type CatRow = { numero_catorcena: number; ano: number; fecha_inicio: Date; fecha_fin: Date };

      // Municipios únicos del primer segmento de sc.ciudad — fuente del
      // fallback de plaza cuando el sc aún no tiene reservas (o cuando
      // inventarios.plaza venía null en la reserva). Mismo patrón que ya se
      // usa en otros endpoints del controlador (líneas 1834, 2077, 2436, 2486,
      // 2923): COALESCE(plaza_de_reserva, plaza_canonica_por_municipio, sc.ciudad).
      const municipiosBuscados = [...new Set(
        scRows
          .map(s => String(s.sc_ciudad || '').split(',')[0].trim())
          .filter(Boolean)
      )];
      const phMun = municipiosBuscados.map(() => '?').join(',');

      // Campañas únicas presentes en scRows → para traer posted_aps/posted_to_sap
      const campaniaIdsCat = [...new Set(scRows.map(s => Number(s.campania_id)).filter(Boolean))];
      const phCamp = campaniaIdsCat.map(() => '?').join(',');

      const [reservasArr, clientesArr, catorcenasArr, plazaMunicipioArr, postedRows, postLogRows] = await Promise.all([
        prisma.$queryRawUnsafe<ResRow[]>(
          `SELECT
             rsv.id AS rsv_id,
             rsv.solicitudCaras_id,
             rsv.APS,
             inv.plaza,
             inv.tradicional_digital
           FROM reservas rsv
             LEFT JOIN espacio_inventario esInv ON esInv.id = rsv.inventario_id
             LEFT JOIN inventarios inv ON inv.id = esInv.inventario_id
           WHERE rsv.solicitudCaras_id IN (${phSc})
             AND rsv.deleted_at IS NULL`,
          ...scIds
        ),
        prisma.$queryRawUnsafe<CliRow[]>(
          `SELECT id, CUIC, T1_U_Cliente, T2_U_Marca, T0_U_Asesor, sap_database FROM cliente`
        ),
        prisma.$queryRawUnsafe<CatRow[]>(
          `SELECT numero_catorcena, año as ano, fecha_inicio, fecha_fin FROM catorcenas`
        ),
        municipiosBuscados.length > 0
          ? prisma.$queryRawUnsafe<{ municipio: string; plaza: string }[]>(
              `SELECT DISTINCT municipio, plaza FROM inventarios
               WHERE municipio IN (${phMun}) AND plaza IS NOT NULL
               ORDER BY municipio, plaza`,
              ...municipiosBuscados
            )
          : Promise.resolve([]),
        // posted_aps/posted_to_sap por campaña — columna puede no existir en prod
        campaniaIdsCat.length > 0
          ? prisma.$queryRawUnsafe<{ id: number; posted_aps: string | null; posted_to_sap: number | null }[]>(
              `SELECT id, posted_aps, posted_to_sap FROM campania WHERE id IN (${phCamp})`,
              ...campaniaIdsCat
            ).catch(() => [] as { id: number; posted_aps: string | null; posted_to_sap: number | null }[])
          : Promise.resolve([] as { id: number; posted_aps: string | null; posted_to_sap: number | null }[]),
        // campania_post_log: BD SAP congelada por (campania, aps) al postear.
        // La tabla puede no existir en algún ambiente → catch a [].
        campaniaIdsCat.length > 0
          ? prisma.$queryRawUnsafe<{ campania_id: number; aps: number; sap_database: string | null }[]>(
              `SELECT campania_id, aps, sap_database FROM campania_post_log
               WHERE success = 1 AND sap_database IS NOT NULL AND campania_id IN (${phCamp})
               ORDER BY posted_at DESC`,
              ...campaniaIdsCat
            ).catch(() => [] as { campania_id: number; aps: number; sap_database: string | null }[])
          : Promise.resolve([] as { campania_id: number; aps: number; sap_database: string | null }[]),
      ]);

      // municipio → plaza canónica (toma la primera por orden alfabético, igual
      // que el LIMIT 1 del patrón SQL original).
      const plazaByMunicipio = new Map<string, string>();
      for (const r of plazaMunicipioArr) {
        if (!plazaByMunicipio.has(r.municipio)) plazaByMunicipio.set(r.municipio, r.plaza);
      }

      // campania_id → { posted_to_sap, postedApsSet } (mismo OR que CampanaDetailPage)
      const postedByCampana = new Map<number, { all: boolean; apsSet: Set<number> }>();
      for (const r of postedRows) {
        let apsSet = new Set<number>();
        try {
          if (r.posted_aps) {
            const arr = JSON.parse(r.posted_aps);
            if (Array.isArray(arr)) apsSet = new Set(arr.map((a: any) => Number(a)).filter(n => !isNaN(n)));
          }
        } catch { /* JSON inválido — ignorar */ }
        postedByCampana.set(Number(r.id), { all: r.posted_to_sap === 1, apsSet });
      }

      // (campania_id, aps) → BD SAP del POST (snapshot). Primero = más reciente
      // (ORDER BY posted_at DESC). El circuito hereda la BD de su APS posteado,
      // independiente del cliente/BD actual de la campaña (por eso "congelado").
      const postLogSapByCampAps = new Map<string, string>();
      for (const p of postLogRows) {
        if (!p.sap_database) continue;
        const key = `${Number(p.campania_id)}::${Number(p.aps)}`;
        if (!postLogSapByCampAps.has(key)) postLogSapByCampAps.set(key, p.sap_database);
      }

      // Index reservas por solicitudCaras_id
      const reservasBySc = new Map<number, ResRow[]>();
      for (const r of reservasArr) {
        const k = Number(r.solicitudCaras_id);
        const list = reservasBySc.get(k);
        if (list) list.push(r); else reservasBySc.set(k, [r]);
      }

      // Index clientes: por id (PK) y por CUIC (puede haber duplicados → desempate por sap_database)
      const clienteById = new Map<number, CliRow>();
      const clientesByCuic = new Map<number, CliRow[]>();
      for (const c of clientesArr) {
        if (c.id != null) clienteById.set(Number(c.id), c);
        if (c.CUIC != null) {
          const k = Number(c.CUIC);
          const list = clientesByCuic.get(k);
          if (list) list.push(c); else clientesByCuic.set(k, [c]);
        }
      }

      const findCliente = (cliente_id: number | null, solSapDb: string | null): CliRow | null => {
        if (cliente_id == null) return null;
        const byId = clienteById.get(cliente_id);
        if (byId) return byId;
        const cands = clientesByCuic.get(cliente_id);
        if (!cands || cands.length === 0) return null;
        if (cands.length === 1) return cands[0];
        if (solSapDb) {
          const matchSap = cands.find(c => c.sap_database === solSapDb);
          if (matchSap) return matchSap;
        }
        return cands[0];
      };

      const findCatorcena = (date: Date): { numero: number; year: number } | null => {
        for (const c of catorcenasArr) {
          const fi = c.fecha_inicio instanceof Date ? c.fecha_inicio : new Date(c.fecha_inicio);
          const ff = c.fecha_fin instanceof Date ? c.fecha_fin : new Date(c.fecha_fin);
          if (date >= fi && date <= ff) return { numero: c.numero_catorcena, year: c.ano };
        }
        return null;
      };

      // YYYY-MM-DD en UTC para replicar DATE() de MySQL sin shift de timezone
      const dateOnly = (d: Date | string | null): string | null => {
        if (!d) return null;
        const dt = d instanceof Date ? d : new Date(d);
        if (isNaN(dt.getTime())) return null;
        const yy = dt.getUTCFullYear();
        const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(dt.getUTCDate()).padStart(2, '0');
        return `${yy}-${mm}-${dd}`;
      };

      // PASO 4: armar filas (BONIFICACIÓN y/o RENTA por cada solicitudCaras)
      const result: any[] = [];
      for (const sc of scRows) {
        const reservas = reservasBySc.get(Number(sc.sc_id)) || [];
        const cliente = findCliente(
          sc.cliente_id != null ? Number(sc.cliente_id) : null,
          sc.sol_sap_database
        );

        // GROUP_CONCAT DISTINCT rsv.APS ORDER BY rsv.APS
        const apsValues = reservas
          .map(r => r.APS)
          .filter((v): v is number => v != null);
        const apsList = [...new Set(apsValues)].sort((a, b) => Number(a) - Number(b));
        const aps_especifico = apsList.length > 0 ? apsList.join(', ') : null;

        // Cascada de plaza:
        //   1) MIN(inv.plaza) de las reservas confirmadas (más fidedigna).
        //   2) inventarios.plaza canónica por municipio de sc.ciudad (cuando
        //      el sc aún no tiene reservas o inv.plaza venía null).
        //   3) sc.ciudad raw — último recurso para no devolver null al UI,
        //      ya que el front mostraba "-" y confundía al usuario.
        const plazas = reservas.map(r => r.plaza).filter((v): v is string => !!v);
        const plazaFromReservas = plazas.length > 0 ? plazas.slice().sort()[0] : null;
        const firstCiudad = String(sc.sc_ciudad || '').split(',')[0].trim();
        const plazaFromCiudad = firstCiudad ? plazaByMunicipio.get(firstCiudad) : undefined;
        const plaza = plazaFromReservas || plazaFromCiudad || sc.sc_ciudad || null;

        // COALESCE(MIN(inv.tradicional_digital), sc.tipo)
        const tds = reservas.map(r => r.tradicional_digital).filter((v): v is string => !!v);
        const tradicional_digital = tds.length > 0 ? tds.slice().sort()[0] : (sc.sc_tipo || null);

        // COUNT(DISTINCT rsv.id) — con LEFT JOIN PK 1-a-1 no se duplican, pero
        // hacemos Set por seguridad
        const rsvCount = new Set(reservas.map(r => Number(r.rsv_id))).size;
        const scCaras = Number(sc.caras) || 0;
        const scBonif = Number(sc.bonificacion) || 0;

        const articuloUp = String(sc.articulo || '').toUpperCase();

        // Para IM (Impresiones), ES/ESP (Ejec. Especiales) y CF-#### (servicio):
        // no aplican reservas de inventario físico, siempre completos (delta=0 → ✓).
        const delta_caras = (articuloUp.startsWith('IM') || articuloUp.startsWith('ESP') || articuloUp.startsWith('ES-') || esArticuloServicioCF(articuloUp))
          ? 0
          : rsvCount - (scCaras + scBonif);

        const sap_database = sc.sol_sap_database || cliente?.sap_database || null;
        const inicioDate = sc.inicio_periodo instanceof Date
          ? sc.inicio_periodo
          : (sc.inicio_periodo ? new Date(sc.inicio_periodo) : null);
        const cat = inicioDate ? findCatorcena(inicioDate) : null;
        const getNegociacion = (tipoFila: 'bonificacion' | 'renta'): string => {
          if (sc.cortesia === 1) return 'CORTESIA';
          if (articuloUp.startsWith('IN')) return 'INTERCAMBIO';
          if (articuloUp.startsWith('IM')) return 'IMPRESION';
          if (articuloUp.startsWith('ESP') || articuloUp.startsWith('ES-')) return 'EJEC_ESPECIAL';
          return tipoFila === 'bonificacion' ? 'BONIFICACION' : 'RENTA';
        };

        // posted: la fila se considera "con POST" solo si TODOS sus APS están
        // posteados (posted_to_sap=1 marca la campaña entera; en otro caso
        // requerimos que cada APS de las reservas esté en posted_aps). Si la
        // fila tiene APS mixtos (parte posteada, parte no) cuenta como "Sin POST"
        // porque sigue habiendo pendientes.
        const postedInfo = postedByCampana.get(Number(sc.campania_id));
        const posted = !!postedInfo && (
          postedInfo.all ||
          (apsList.length > 0 && apsList.every(a => postedInfo.apsSet.has(Number(a))))
        );

        // BD SAP CONGELADA a la que se posteó el circuito (por su APS). Vacío si el
        // circuito aún no tiene POST. Una misma campaña puede tener 2 bases → se unen.
        const bdSapPostSet = new Set<string>();
        for (const a of apsList) {
          const v = postLogSapByCampAps.get(`${Number(sc.campania_id)}::${Number(a)}`);
          if (v) bdSapPostSet.add(v);
        }
        const bd_sap_post = bdSapPostSet.size === 0 ? null : [...bdSapPostSet].sort().join('/');

        const base = {
          plaza,
          tipo: sc.formato,
          // Asesor = nombre del CATÁLOGO SAP que trae el CUIC (cliente.T0_U_Asesor),
          // no el nombre del usuario QEB creador. Fallback al de QEB si SAP viene vacío.
          asesor: (cliente?.T0_U_Asesor && cliente.T0_U_Asesor.trim()) || sc.sol_nombre_usuario,
          aps_especifico,
          aps_global: sc.id_propuesta != null ? Number(sc.id_propuesta) : null,
          tipo_periodo: sc.tipo_periodo || 'catorcena',
          fecha_inicio_periodo: dateOnly(sc.inicio_periodo),
          fecha_fin_periodo: dateOnly(sc.fin_periodo),
          // Horario diario del circuito digital (feature Horario inicio/fin). null si no aplica.
          hora_inicio: sc.sc_tipo === 'Digital' ? (sc.hora_inicio ?? null) : null,
          hora_fin: sc.sc_tipo === 'Digital' ? (sc.hora_fin ?? null) : null,
          catorcena_numero: cat?.numero ?? null,
          catorcena_year: cat?.year ?? null,
          cliente: cliente?.T1_U_Cliente ?? null,
          marca: cliente?.T2_U_Marca ?? null,
          cuic: cliente?.CUIC != null ? Number(cliente.CUIC) : null,
          sap_database,
          bd_sap_post, // BD SAP congelada del POST (por circuito); null si sin post
          unidad_negocio: sc.unidad_negocio,
          campania: sc.campania_nombre,
          numero_articulo: sc.articulo,
          delta_caras,
          campania_id: Number(sc.campania_id),
          grupo_id: Number(sc.sc_id),
          tradicional_digital,
          posted,
          ocupacion_estado: 'vendido', // filas de campaña = venta firme
        };

        if (scBonif > 0) {
          result.push({
            ...base,
            negociacion: getNegociacion('bonificacion'),
            caras: scBonif,
            tarifa: 0,
            monto_total: 0,
            tipo_fila: 'bonificacion',
          });
        }

        if (scCaras > 0) {
          const tarifa = Number(sc.tarifa_publica) || 0;
          const descuento = Number(sc.descuento) || 0;
          const monto_total = Math.round(scCaras * tarifa * (1 - descuento) * 100) / 100;
          result.push({
            ...base,
            negociacion: getNegociacion('renta'),
            caras: scCaras,
            tarifa: Math.round(tarifa * 100) / 100,
            monto_total,
            tipo_fila: 'renta',
          });
        }
      }

      // MODO 'todo': además de las filas vendidas, agrega el inventario
      // libre/reservado del período (las piezas vendidas se omiten dentro del
      // helper para no duplicar).
      if (ocupacion === 'todo' && inicioFiltro && finFiltro) {
        const occRows = await buildInventarioOcupacionRows(inicioFiltro, finFiltro, 'cat', catorcenaInicio ?? null, yearInicio ?? null);
        for (const r of occRows) result.push(r);
      }

      // ORDER BY campania_id, grupo_id, tipo_fila (bonificacion < renta). Null-safe:
      // las filas de ocupación (campania_id null) se ordenan al final.
      result.sort((a, b) => {
        const ca = a.campania_id ?? Number.MAX_SAFE_INTEGER;
        const cb = b.campania_id ?? Number.MAX_SAFE_INTEGER;
        if (ca !== cb) return ca - cb;
        const ga = a.grupo_id ?? 0, gb = b.grupo_id ?? 0;
        if (ga !== gb) return ga - gb;
        return String(a.tipo_fila).localeCompare(String(b.tipo_fila));
      });

      const response = {
        success: true,
        data: serializeBigInt(result),
        filtroAplicado: {
          catorcenaInicio,
          catorcenaFin,
          yearInicio,
          yearFin,
        },
        catorcenaActual: catorcenaInicio && yearInicio ? `${catorcenaInicio}-${yearInicio}` : null,
      };

      cache.set(cacheKey, response, CACHE_TTL.SHORT);
      res.json(response);
    } catch (error) {
      console.error('Error en getOrdenMontajeCAT:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener orden de montaje CAT';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Obtener datos para Orden de Montaje INVIAN QEB
   * Formato específico para exportación a sistema INVIAN
   */
  async getOrdenMontajeINVIAN(req: AuthRequest, res: Response): Promise<void> {
    try {
      const status = req.query.status as string;
      let catorcenaInicio = req.query.catorcenaInicio ? parseInt(req.query.catorcenaInicio as string) : undefined;
      let catorcenaFin = req.query.catorcenaFin ? parseInt(req.query.catorcenaFin as string) : undefined;
      let yearInicio = req.query.yearInicio ? parseInt(req.query.yearInicio as string) : undefined;
      let yearFin = req.query.yearFin ? parseInt(req.query.yearFin as string) : undefined;

      // Demo (PERIODOS_LIBRES): periodo por fechas libres (Desde/Hasta), sin catorcenas.
      const rangoFechas = PERIODOS_LIBRES ? rangoFechasOrdenMontaje(req.query.fechaInicio, req.query.fechaFin) : null;

      // Si no se envían filtros de catorcena, usar la catorcena actual como default
      if (!PERIODOS_LIBRES && (!catorcenaInicio || !catorcenaFin || !yearInicio || !yearFin)) {
        const catActual = await prisma.catorcenas.findFirst({
          where: {
            fecha_inicio: { lte: new Date() },
            fecha_fin: { gte: new Date() },
          },
        });
        if (catActual) {
          if (!catorcenaInicio) catorcenaInicio = catActual.numero_catorcena;
          if (!catorcenaFin) catorcenaFin = catActual.numero_catorcena;
          if (!yearInicio) yearInicio = catActual.a_o;
          if (!yearFin) yearFin = catActual.a_o;
        }
      }

      // Modo de ocupación: 'vendido' (default = lo de siempre), 'disponible'
      // (solo inventario libre/reservado, sin campañas) o 'todo' (ambos).
      const ocupacion = ((req.query.ocupacion as string) || 'vendido').toLowerCase();

      // Caché 2 min (SHORT) — el WebSocket invalida en cambios reales.
      const cacheKey = CACHE_KEYS.ORDEN_MONTAJE_INVIAN(JSON.stringify({
        u: req.user?.userId, status, catorcenaInicio, catorcenaFin, yearInicio, yearFin, ocupacion, rf: rangoFechas?.clave ?? null
      }));
      const cached = cache.get<any>(cacheKey);
      if (cached) {
        res.json(cached);
        return;
      }

      // PASO 1: Resolver fechas de la catorcena pedida (1 query)
      let inicioFiltro: Date | null = rangoFechas?.inicio ?? null;
      let finFiltro: Date | null = rangoFechas?.fin ?? null;
      if (!PERIODOS_LIBRES && yearInicio && catorcenaInicio && yearFin && catorcenaFin) {
        const [catRange] = await prisma.$queryRawUnsafe<{ inicio_filtro: Date | null; fin_filtro: Date | null }[]>(`
          SELECT
            (SELECT fecha_inicio FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1) AS inicio_filtro,
            (SELECT fecha_fin FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1) AS fin_filtro
        `, yearInicio, catorcenaInicio, yearFin, catorcenaFin);
        inicioFiltro = catRange?.inicio_filtro || null;
        finFiltro = catRange?.fin_filtro || null;
      }

      // MODO 'disponible': solo inventario libre/reservado (sin filas de campaña).
      if (ocupacion === 'disponible') {
        const dataDisp = (inicioFiltro && finFiltro)
          ? await buildInventarioOcupacionRows(inicioFiltro, finFiltro, 'invian', catorcenaInicio ?? null, yearInicio ?? null)
          : [];
        const respDisp = {
          success: true,
          data: serializeBigInt(dataDisp),
          filtroAplicado: { catorcenaInicio, catorcenaFin, yearInicio, yearFin },
        };
        cache.set(cacheKey, respDisp, CACHE_TTL.SHORT);
        res.json(respDisp);
        return;
      }

      // PASO 2: Pre-filtrar campañas en el rango — tabla pequeña (~758 filas).
      // Esto reduce el universo antes del query principal y evita que MySQL
      // arranque por `reservas` (~112K filas) que es lo que causa el timeout.
      const campStatusFilter = status ? 'AND cm.status = ?' : '';
      const campDateFilter = (inicioFiltro && finFiltro) ? 'AND cm.fecha_inicio <= ? AND cm.fecha_fin >= ?' : '';
      const campParams: (string | number | Date)[] = [];
      if (status) campParams.push(status);
      if (inicioFiltro && finFiltro) campParams.push(finFiltro, inicioFiltro);

      // Solo campañas cuya propuesta esté Aprobada — INVIAN VP/Digital es vista
      // de campaña activa, no de propuestas en revisión.
      const campsRows = await prisma.$queryRawUnsafe<{ id: number; cotizacion_id: number; id_propuesta: number; descuento: number | null; nombre: string; cliente_id: number; status: string; tipo_periodo: string | null }[]>(`
        SELECT cm.id, cm.cotizacion_id, ct.id_propuesta, ct.descuento, cm.nombre, cm.cliente_id, cm.status, ct.tipo_periodo
        FROM campania cm
        INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
        INNER JOIN propuesta pr ON pr.id = ct.id_propuesta AND pr.deleted_at IS NULL
        WHERE pr.status = 'Aprobada' AND cm.status NOT IN ('inactiva', 'Rechazada') ${campStatusFilter} ${campDateFilter}
      `, ...campParams);

      if (campsRows.length === 0) {
        // 'todo' sin campañas en el rango → aun así mostramos el inventario libre.
        const dataEmpty = (ocupacion === 'todo' && inicioFiltro && finFiltro)
          ? await buildInventarioOcupacionRows(inicioFiltro, finFiltro, 'invian', catorcenaInicio ?? null, yearInicio ?? null)
          : [];
        const respEmpty = { success: true, data: serializeBigInt(dataEmpty), filtroAplicado: { catorcenaInicio, catorcenaFin, yearInicio, yearFin } };
        cache.set(cacheKey, respEmpty, CACHE_TTL.SHORT);
        res.json(respEmpty);
        return;
      }

      const propuestaIdsStr = [...new Set(campsRows.map(c => String(c.id_propuesta)).filter(Boolean))];
      const campMap = new Map(campsRows.map(c => [String(c.id_propuesta), c]));

      // posted_aps/posted_to_sap por campaña — columna puede no existir en prod
      const campIdsInvian = [...new Set(campsRows.map(c => Number(c.id)).filter(Boolean))];
      const phCampInvian = campIdsInvian.map(() => '?').join(',');
      const postedRowsInvian = campIdsInvian.length > 0
        ? await prisma.$queryRawUnsafe<{ id: number; posted_aps: string | null; posted_to_sap: number | null }[]>(
            `SELECT id, posted_aps, posted_to_sap FROM campania WHERE id IN (${phCampInvian})`,
            ...campIdsInvian
          ).catch(() => [] as { id: number; posted_aps: string | null; posted_to_sap: number | null }[])
        : [];
      const postedByCampanaInvian = new Map<number, { all: boolean; apsSet: Set<number> }>();
      for (const r of postedRowsInvian) {
        let apsSet = new Set<number>();
        try {
          if (r.posted_aps) {
            const arr = JSON.parse(r.posted_aps);
            if (Array.isArray(arr)) apsSet = new Set(arr.map((a: any) => Number(a)).filter(n => !isNaN(n)));
          }
        } catch { /* JSON inválido — ignorar */ }
        postedByCampanaInvian.set(Number(r.id), { all: r.posted_to_sap === 1, apsSet });
      }

      // BD SAP congelada por (campania, aps) del POST — igual criterio que CAT.
      const postLogRowsInvian = campIdsInvian.length > 0
        ? await prisma.$queryRawUnsafe<{ campania_id: number; aps: number; sap_database: string | null }[]>(
            `SELECT campania_id, aps, sap_database FROM campania_post_log
             WHERE success = 1 AND sap_database IS NOT NULL AND campania_id IN (${phCampInvian})
             ORDER BY posted_at DESC`,
            ...campIdsInvian
          ).catch(() => [] as { campania_id: number; aps: number; sap_database: string | null }[])
        : [];
      const postLogSapByCampApsInvian = new Map<string, string>();
      for (const p of postLogRowsInvian) {
        if (!p.sap_database) continue;
        const key = `${Number(p.campania_id)}::${Number(p.aps)}`;
        if (!postLogSapByCampApsInvian.has(key)) postLogSapByCampApsInvian.set(key, p.sap_database);
      }

      // PASO 3: Pre-fetch clientes (sólo los relevantes), catorcenas y
      // propuestas. Las usamos en JS para evitar JOINs costosos: cliente con
      // OR (cliente.id OR cliente.CUIC mata el índice y dispara fullscan),
      // subqueries correlacionadas contra catorcenas, y CAST en
      // `sc.idquote = CAST(pr.id AS CHAR)`.
      //
      // OPTIMIZACIÓN: antes traíamos TODA la tabla cliente (>50K rows). Ahora
      // filtramos por los IDs/CUIC que aparecen en las campañas seleccionadas.
      // El mismo lookup `id OR CUIC` se hace en JS contra el subset.
      const propuestaIdsNum = [...new Set(campsRows.map(c => Number(c.id_propuesta)).filter(Boolean))];
      const phPr = propuestaIdsNum.map(() => '?').join(',');

      // cliente_id en `campania` puede contener el id real del cliente o el
      // CUIC (depende de cómo se creó). Buscamos los dos posibles matches.
      const cliKeys = [...new Set(campsRows.map(c => Number(c.cliente_id)).filter(Boolean))];
      const cliPlaceholders = cliKeys.map(() => '?').join(',');
      const cliClause = cliKeys.length > 0
        ? `WHERE id IN (${cliPlaceholders}) OR CUIC IN (${cliPlaceholders})`
        : 'WHERE 1=0'; // sin campañas → sin clientes

      const [clientesArr, catorcenasArr, propuestasArr] = await Promise.all([
        cliKeys.length > 0
          ? prisma.$queryRawUnsafe<{ id: number; CUIC: string | null; T1_U_Cliente: string | null; T2_U_Marca: string | null; sap_database: string | null }[]>(
              `SELECT id, CUIC, T1_U_Cliente, T2_U_Marca, sap_database FROM cliente ${cliClause}`,
              ...cliKeys, ...cliKeys
            )
          : Promise.resolve([]),
        prisma.$queryRawUnsafe<{ id: number; numero_catorcena: number; ano: number; fecha_inicio: Date; fecha_fin: Date }[]>(
          `SELECT id, numero_catorcena, año as ano, fecha_inicio, fecha_fin FROM catorcenas ORDER BY fecha_inicio`
        ),
        // Vendedor = solicitud.nombre_usuario (el creador de la solicitud, que es
        // el asesor que vende esa campaña). Antes se usaba pr.asignado (la lista
        // completa del equipo) o cliente.T0_U_Asesor (asesor genérico del cliente).
        propuestaIdsNum.length > 0
          ? prisma.$queryRawUnsafe<{ id: number; asignado: string | null; nombre_usuario: string | null }[]>(
              `SELECT pr.id, pr.asignado, sl.nombre_usuario
               FROM propuesta pr
               LEFT JOIN solicitud sl ON sl.id = pr.solicitud_id
               WHERE pr.id IN (${phPr})`,
              ...propuestaIdsNum
            )
          : Promise.resolve([]),
      ]);

      const clienteByIdMap = new Map(clientesArr.map(c => [c.id, c]));
      const clienteByCuicMap = new Map(clientesArr.filter(c => c.CUIC).map(c => [String(c.CUIC), c]));
      const propuestaByIdMap = new Map(propuestasArr.map(p => [String(p.id), p]));

      // Pre-procesar catorcenas: sort + bounds en epoch ms para hacer binary
      // search O(log N) en lugar de `.find()` lineal por cada row. Con 500
      // catorcenas y 5000 reservas, pasamos de 2.5M iteraciones a ~50K
      // (5000 × log2(500) ≈ 5000 × 9).
      const catorcenasSorted = catorcenasArr
        .map(c => ({
          ...c,
          iniMs: (c.fecha_inicio instanceof Date ? c.fecha_inicio : new Date(c.fecha_inicio)).getTime(),
          finMs: (c.fecha_fin instanceof Date ? c.fecha_fin : new Date(c.fecha_fin)).getTime(),
        }))
        .sort((a, b) => a.iniMs - b.iniMs);

      // Lookup helper — binary search del rango que contiene `inicioMs`.
      const findCatorcenaForMs = (ms: number) => {
        let lo = 0, hi = catorcenasSorted.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const c = catorcenasSorted[mid];
          if (ms < c.iniMs) hi = mid - 1;
          else if (ms > c.finMs) lo = mid + 1;
          else return c;
        }
        return undefined;
      };

      // PASO 4: Query principal — solo reservas de las propuestas filtradas.
      const ph = propuestaIdsStr.map(() => '?').join(',');
      const dateClauseSc = (inicioFiltro && finFiltro)
        ? 'AND sc.inicio_periodo <= ? AND sc.fin_periodo >= ?'
        : '';
      const queryParams: (string | number | Date)[] = [...propuestaIdsStr];
      if (inicioFiltro && finFiltro) queryParams.push(finFiltro, inicioFiltro);

      const query = `
        SELECT
          sc.idquote,
          sc.articulo,
          sc.tarifa_publica,
          sc.cortesia,
          sc.inicio_periodo,
          sc.fin_periodo,
          sc.formato AS sc_formato,
          rsv.id AS rsv_id,
          rsv.estatus AS rsv_estatus,
          rsv.archivo AS rsv_archivo,
          rsv.APS AS rsv_aps,
          inv.tradicional_digital,
          inv.codigo_unico,
          inv.tipo_de_cara,
          inv.plaza,
          inv.cto
        FROM solicitudCaras sc
          INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id
            AND rsv.deleted_at IS NULL
            AND rsv.estatus NOT IN ('eliminada', 'Eliminada')
          INNER JOIN espacio_inventario esInv ON esInv.id = rsv.inventario_id
          INNER JOIN inventarios inv ON inv.id = esInv.inventario_id
        WHERE sc.idquote IN (${ph})
          ${dateClauseSc}
        ORDER BY sc.idquote, sc.id, inv.id
      `;

      const rawData = (await prisma.$queryRawUnsafe(query, ...queryParams)) as any[];

      // PASO 5: Mapear cada fila al shape que espera el front (mismo de antes).
      const dataArr: any[] = rawData.map((r: any) => {
        const camp = campMap.get(String(r.idquote));
        const cliId = camp?.cliente_id;
        const cliente = (cliId ? clienteByIdMap.get(cliId) : undefined)
          || (cliId ? clienteByCuicMap.get(String(cliId)) : undefined);
        const inicio = r.inicio_periodo instanceof Date ? r.inicio_periodo : new Date(r.inicio_periodo);
        // Lookup O(log N) sobre catorcenasSorted (binary search).
        const cat = findCatorcenaForMs(inicio.getTime());

        const articuloUp = String(r.articulo || '').toUpperCase();
        const operacion = articuloUp.startsWith('RT') ? 'RENTA'
          : esArticuloBfCf(articuloUp) ? 'BONIFICACION'
          : articuloUp.startsWith('CT') ? 'CORTESIA'
          : articuloUp.startsWith('IN') ? 'INTERCAMBIO'
          : 'RENTA';
        const isBonificado = r.rsv_estatus === 'Vendido bonificado' || r.rsv_estatus === 'Bonificado';
        const precioPorCara = isBonificado
          ? 0
          : Math.round((Number(r.tarifa_publica) || 0) * (1 - (Number(camp?.descuento) || 0)) * 100) / 100;
        const tipoDist = r.cortesia === 1 ? 'CORTESIA'
          : isBonificado ? 'BONIFICACION'
          : 'RENTA';
        const arteFileName = r.rsv_archivo
          ? String(r.rsv_archivo).split('/').pop() || null
          : null;
        const arteUrl = r.rsv_archivo ? 'HAS_ARTE' : null;
        const inicioYear = inicio.getFullYear();
        // Mensual (gran formato / UN+) muestra MES; catorcena muestra catorcena.
        const esMensualRow = (camp?.tipo_periodo || 'catorcena') === 'mensual';
        const inicioPeriodoLabel = esMensualRow ? `Meses ${inicioYear}` : `Catorcenas ${inicioYear}`;
        const finSegmento = esMensualRow
          ? `Mes #${String(inicio.getMonth() + 1).padStart(2, '0')}`
          : `Catorcena #${String(Math.floor((Math.floor((inicio.getTime() - new Date(inicioYear, 0, 0).getTime()) / 86400000) - 1) / 14) + 1).padStart(2, '0')}`;

        // posted: mismo criterio que CAT — campaña con posted_to_sap=1 o el rsv_aps
        // de esta fila incluido en posted_aps.
        const postedInfoI = camp?.id != null ? postedByCampanaInvian.get(Number(camp.id)) : undefined;
        const apsRowNum = r.rsv_aps != null ? Number(r.rsv_aps) : null;
        const posted = !!postedInfoI && (postedInfoI.all || (apsRowNum != null && postedInfoI.apsSet.has(apsRowNum)));

        // BD SAP congelada del POST de este circuito (por su APS). Vacío si sin post.
        const bd_sap_post = (camp?.id != null && apsRowNum != null)
          ? (postLogSapByCampApsInvian.get(`${Number(camp.id)}::${apsRowNum}`) ?? null)
          : null;

        return {
          Campania: camp?.nombre || null,
          Anunciante: cliente?.T1_U_Cliente || null,
          Operacion: operacion,
          CodigoContrato: r.rsv_aps || null,
          // idquote (APS Global / id de campania) — no se muestra en la tabla,
          // pero entra al haystack del buscador para poder filtrar por id de
          // campania (ej. 80614) aunque la columna no esté visible.
          idquote: r.idquote ? Number(r.idquote) : null,
          campania_id: camp?.id ?? null,
          PrecioPorCara: precioPorCara,
          Vendedor: propuestaByIdMap.get(String(r.idquote))?.nombre_usuario || null,
          Descripcion: null,
          InicioPeriodo: inicioPeriodoLabel,
          FinSegmento: finSegmento,
          Arte: cliente?.T2_U_Marca || null,
          CodigoArte: r.rsv_id,
          ArteUrl: arteUrl,
          ArteFileName: arteFileName,
          OrigenArte: null,
          rsv_id: r.rsv_id,
          tradicional_digital: r.tradicional_digital,
          Unidad: r.codigo_unico ? String(r.codigo_unico) : null,
          Cara: r.tipo_de_cara ? String(r.tipo_de_cara) : null,
          Ciudad: r.plaza ? String(r.plaza) : null,
          // formato (sc.formato) + tipo_periodo: para la pestaña "Inventario UN+"
          // (filtrar mensual + gran formato, mismo criterio que Ocupación UN+).
          formato: r.sc_formato ? String(r.sc_formato) : null,
          tipo_periodo: camp?.tipo_periodo || 'catorcena',
          sap_database: cliente?.sap_database || null,
          bd_sap_post, // BD SAP congelada del POST (por circuito); null si sin post
          TipoDistribucion: tipoDist,
          Reproducciones: null,
          fecha_inicio: r.inicio_periodo,
          fecha_fin: r.fin_periodo,
          status_campania: camp?.status || null,
          catorcena_numero: cat?.numero_catorcena || null,
          catorcena_year: cat?.ano || null,
          cortesia: r.cortesia,
          numero_articulo: r.articulo,
          cto: r.cto || null,
          posted,
          ocupacion_estado: 'vendido', // filas de campaña = venta firme
        };
      });

      // Collect unique campania_ids and rsv_ids from results
      const campaniaIds = [...new Set(dataArr.map((r: any) => Number(r.CodigoContrato)).filter(Boolean))];
      const rsvIds = [...new Set(dataArr.map((r: any) => Number(r.rsv_id)).filter(Boolean))];

      // Query tareas (Programación e Instalación) for these campaigns
      let tareasArr: any[] = [];
      if (campaniaIds.length > 0) {
        const placeholdersCamp = campaniaIds.map(() => '?').join(',');
        const tareasQuery = `
          SELECT id, tipo, evidencia, contenido, ids_reservas, campania_id
          FROM tareas
          WHERE campania_id IN (${placeholdersCamp})
            AND tipo IN ('Programación', 'Instalación')
        `;
        tareasArr = (await prisma.$queryRawUnsafe(tareasQuery, ...campaniaIds)) as any[];
      }

      // Query imagenes_digitales count y nombres de archivos por reserva.
      // archivo: filename "código" (lo que muestra "Nombre Arte / Código").
      // archivo_data: URL completa al archivo subido (sfo3 spaces). El front
      // muestra el filename de archivo_data en la columna "Arte".
      let artesCountMap = new Map<number, number>();
      let artesNamesMap = new Map<number, string>();
      let artesDataFilenamesMap = new Map<number, string>();
      // Nuevos mapas para Orden de Montaje: nombre_arte MANUAL, notas y URL de DO.
      // Se concatenan por coma cuando hay varios artes (digital).
      let artesNombreManualMap = new Map<number, string>();
      let artesNotasMap = new Map<number, string>();
      let artesUrlsDoMap = new Map<number, string>();
      if (rsvIds.length > 0) {
        const placeholdersRsv = rsvIds.map(() => '?').join(',');
        // Traemos las filas crudas y agregamos en JS (evita el límite de
        // group_concat_max_len al concatenar URLs largas de Spaces).
        const artesRowsQuery = `
          SELECT id_reserva, archivo, archivo_data, nombre_arte, comentario, spot, nombre_generico
          FROM imagenes_digitales
          WHERE id_reserva IN (${placeholdersRsv})
          ORDER BY id_reserva, spot
        `;
        const artesRows = (await prisma.$queryRawUnsafe(artesRowsQuery, ...rsvIds)) as any[];
        const fileNameOf = (p: string | null): string => p ? (String(p).split('/').pop() || '') : '';
        const acc = new Map<number, { names: string[]; dataNames: string[]; manual: string[]; genericos: Set<string>; notas: string[]; urls: string[]; seen: Set<string> }>();
        for (const r of artesRows) {
          const rid = Number(r.id_reserva);
          if (!acc.has(rid)) acc.set(rid, { names: [], dataNames: [], manual: [], genericos: new Set(), notas: [], urls: [], seen: new Set() });
          const a = acc.get(rid)!;
          // Dedup por archivo (= versión de arte). Un mismo archivo repetido —
          // porque el arte se reasignó/recargó varias veces — cuenta como UNA
          // versión. Antes la orden de montaje mostraba el nombre N veces.
          // Mismo criterio que el Versionario (dedup por URL/archivo).
          const dedupKey = (r.archivo_data || r.archivo || '').toString().trim();
          if (dedupKey && a.seen.has(dedupKey)) continue;
          if (dedupKey) a.seen.add(dedupKey);
          a.names.push(fileNameOf(r.archivo));
          a.dataNames.push(fileNameOf(r.archivo_data));
          // nombre_arte manual; si está vacío caemos al nombre de archivo.
          a.manual.push(String(r.nombre_arte || '').trim() || fileNameOf(r.archivo_data || r.archivo));
          // Modo Genérico: el arte trae nombre_generico (mismo texto en todas las
          // ubicaciones del arte). Si existe, la columna Arte lo usa en vez del
          // nombre por-ubicación (Versionado). Set para no repetirlo.
          const gen = String(r.nombre_generico || '').trim();
          if (gen) a.genericos.add(gen);
          a.notas.push(String(r.comentario || '').trim());
          const url = (r.archivo_data || r.archivo || '').toString().trim();
          if (url) a.urls.push(url);
        }
        for (const [rid, a] of acc) {
          artesCountMap.set(rid, a.names.length);
          if (a.names.length) artesNamesMap.set(rid, a.names.filter(Boolean).join(', '));
          if (a.dataNames.length) artesDataFilenamesMap.set(rid, a.dataNames.filter(Boolean).join(', '));
          // Genérico prevalece sobre el nombre por-ubicación (Versionado).
          const genericosArr = Array.from(a.genericos).filter(Boolean);
          if (genericosArr.length) artesNombreManualMap.set(rid, genericosArr.join(', '));
          else if (a.manual.length) artesNombreManualMap.set(rid, a.manual.filter(Boolean).join(', '));
          if (a.notas.some(Boolean)) artesNotasMap.set(rid, a.notas.filter(Boolean).join(', '));
          if (a.urls.length) artesUrlsDoMap.set(rid, a.urls.join(', '));
        }
      }

      // Artes TRADICIONALES (tabla artes_tradicionales): mismo agregado por
      // reserva para nombre_arte manual, notas y URL de DO. Se usa en los items
      // tradicionales del Orden de Montaje.
      const tradNombreManualMap = new Map<number, string>();
      const tradNotasMap = new Map<number, string>();
      const tradUrlsMap = new Map<number, string>();
      if (rsvIds.length > 0) {
        const placeholdersRsv = rsvIds.map(() => '?').join(',');
        const tradRowsQuery = `
          SELECT id_reserva, archivo, nombre_arte, nota, spot, nombre_generico
          FROM artes_tradicionales
          WHERE id_reserva IN (${placeholdersRsv})
          ORDER BY id_reserva, spot
        `;
        const tradRows = (await prisma.$queryRawUnsafe(tradRowsQuery, ...rsvIds)) as any[];
        const fileNameOf = (p: string | null): string => p ? (String(p).split('/').pop() || '') : '';
        const acc = new Map<number, { manual: string[]; genericos: Set<string>; notas: string[]; urls: string[]; seen: Set<string> }>();
        for (const r of tradRows) {
          const rid = Number(r.id_reserva);
          if (!acc.has(rid)) acc.set(rid, { manual: [], genericos: new Set(), notas: [], urls: [], seen: new Set() });
          const a = acc.get(rid)!;
          // Dedup por archivo (= versión de arte): mismo archivo repetido cuenta
          // como una sola versión. Igual que el Versionario. Antes la orden de
          // montaje mostraba el nombre de arte repetido por cada renglón duplicado.
          const dedupKey = (r.archivo || '').toString().trim();
          if (dedupKey && a.seen.has(dedupKey)) continue;
          if (dedupKey) a.seen.add(dedupKey);
          a.manual.push(String(r.nombre_arte || '').trim() || fileNameOf(r.archivo));
          // Modo Genérico: mismo criterio que en digital (ver arriba).
          const gen = String(r.nombre_generico || '').trim();
          if (gen) a.genericos.add(gen);
          a.notas.push(String(r.nota || '').trim());
          const url = (r.archivo || '').toString().trim();
          if (url) a.urls.push(url);
        }
        for (const [rid, a] of acc) {
          // Genérico prevalece sobre el nombre por-ubicación (Versionado).
          const genericosArr = Array.from(a.genericos).filter(Boolean);
          if (genericosArr.length) tradNombreManualMap.set(rid, genericosArr.join(', '));
          else if (a.manual.some(Boolean)) tradNombreManualMap.set(rid, a.manual.filter(Boolean).join(', '));
          if (a.notas.some(Boolean)) tradNotasMap.set(rid, a.notas.filter(Boolean).join(', '));
          if (a.urls.length) tradUrlsMap.set(rid, a.urls.join(', '));
        }
      }

      // Index tareas by reserva_id
      const programacionByReserva = new Map<number, any>();
      const instalacionByReserva = new Map<number, any>();

      for (const tarea of tareasArr) {
        if (!tarea.ids_reservas) continue;
        const ids = String(tarea.ids_reservas).replace(/\*/g, ',').split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n));
        const map = (tarea.tipo === 'Programación' || tarea.tipo === 'Orden de Programación') ? programacionByReserva
                  : (tarea.tipo === 'Instalación' || tarea.tipo === 'Orden de Instalación') ? instalacionByReserva
                  : instalacionByReserva;
        for (const rsvId of ids) {
          if (!map.has(rsvId)) map.set(rsvId, tarea);
        }
      }

      // Map indicaciones and extra fields to each row
      const enrichedData = dataArr.map((row: any) => {
        const rsvId = Number(row.rsv_id);
        let indicaciones: string | null = null;

        const isDigital = row.tradicional_digital === 'Digital';

        if (isDigital) {
          // Digital: indicaciones from Programación task evidencia JSON
          const tProgramacion = programacionByReserva.get(rsvId);
          if (tProgramacion && tProgramacion.evidencia) {
            try {
              const evidenciaJson = typeof tProgramacion.evidencia === 'string'
                ? JSON.parse(tProgramacion.evidencia)
                : tProgramacion.evidencia;
              if (evidenciaJson.indicaciones && row.ArteUrl) {
                // Try exact match first, then try by filename
                indicaciones = evidenciaJson.indicaciones[row.ArteUrl] || null;
                if (!indicaciones) {
                  // Try matching by path variants
                  for (const [key, val] of Object.entries(evidenciaJson.indicaciones)) {
                    if (key && row.ArteUrl && (key.includes(row.ArteUrl) || row.ArteUrl.includes(key))) {
                      indicaciones = val as string;
                      break;
                    }
                  }
                }
              }
              // Fallback to general indicaciones string
              if (!indicaciones && typeof evidenciaJson.indicaciones === 'string') {
                indicaciones = evidenciaJson.indicaciones;
              }
            } catch { /* ignore parse errors */ }
          }
        } else {
          // Tradicional: indicaciones from Instalación task contenido
          const tInstalacion = instalacionByReserva.get(rsvId);
          if (tInstalacion && tInstalacion.contenido) {
            indicaciones = String(tInstalacion.contenido);
          }
        }

        // Campos de arte unificados (digital vs tradicional) para el Orden de
        // Montaje: nombre_arte manual, notas y URL de DO, separados por coma.
        const nombreArteManual = isDigital
          ? (artesNombreManualMap.get(rsvId) || null)
          : (tradNombreManualMap.get(rsvId) || null);
        const notasArtes = isDigital
          ? (artesNotasMap.get(rsvId) || null)
          : (tradNotasMap.get(rsvId) || null);
        const urlsArtesDo = isDigital
          ? (artesUrlsDoMap.get(rsvId) || null)
          : (tradUrlsMap.get(rsvId) || null);

        return {
          ...row,
          indicaciones,
          num_artes_digitales: artesCountMap.get(rsvId) || 0,
          nombres_artes_digitales: artesNamesMap.get(rsvId) || null,
          nombres_archivo_data: artesDataFilenamesMap.get(rsvId) || null,
          nombre_arte_manual: nombreArteManual,
          notas_artes: notasArtes,
          urls_artes_do: urlsArtesDo,
        };
      });

      // MODO 'todo': agrega inventario libre/reservado del período (las piezas
      // vendidas se omiten en el helper para no duplicar).
      if (ocupacion === 'todo' && inicioFiltro && finFiltro) {
        const occRows = await buildInventarioOcupacionRows(inicioFiltro, finFiltro, 'invian', catorcenaInicio ?? null, yearInicio ?? null);
        for (const r of occRows) enrichedData.push(r);
      }

      const dataSerializable = serializeBigInt(enrichedData);

      const response = {
        success: true,
        data: dataSerializable,
        filtroAplicado: {
          catorcenaInicio,
          catorcenaFin,
          yearInicio,
          yearFin,
        },
      };

      cache.set(cacheKey, response, CACHE_TTL.SHORT);
      res.json(response);
    } catch (error) {
      console.error('Error en getOrdenMontajeINVIAN:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener la orden de montaje de inventario';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Obtener comentarios de revisión de artes por tarea (incluye comentarios de tareas relacionadas)
  async getComentariosRevisionArte(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { tareaId } = req.params;
      const tareaIdInt = parseInt(tareaId);

      // Obtener la tarea actual para saber sus ids_reservas
      const [tareaActual] = await prisma.$queryRaw<{ ids_reservas: string | null; campania_id: number }[]>`
        SELECT ids_reservas, campania_id FROM tareas WHERE id = ${tareaIdInt}
      `;

      if (!tareaActual || !tareaActual.ids_reservas) {
        // Si no tiene ids_reservas, solo buscar comentarios de esta tarea
        const comentarios = await prisma.$queryRaw`
          SELECT id, tarea_id, autor_id, autor_nombre, contenido, fecha
          FROM comentarios_revision_artes
          WHERE tarea_id = ${tareaIdInt}
          ORDER BY fecha ASC
        `;
        res.json({ success: true, data: comentarios });
        return;
      }

      // Parsear los ids de reservas (pueden estar separados por coma o asterisco)
      const reservaIds = tareaActual.ids_reservas
        .replace(/\*/g, ',')
        .split(',')
        .map(id => parseInt(id.trim()))
        .filter(id => !isNaN(id));

      if (reservaIds.length === 0) {
        const comentarios = await prisma.$queryRaw`
          SELECT id, tarea_id, autor_id, autor_nombre, contenido, fecha
          FROM comentarios_revision_artes
          WHERE tarea_id = ${tareaIdInt}
          ORDER BY fecha ASC
        `;
        res.json({ success: true, data: comentarios });
        return;
      }

      // Buscar todas las tareas de la misma campaña con ids_reservas coincidentes
      const tareasRelacionadas = await prisma.$queryRaw<{ id: number; ids_reservas: string }[]>`
        SELECT id, ids_reservas FROM tareas
        WHERE campania_id = ${tareaActual.campania_id}
        AND ids_reservas IS NOT NULL
        AND ids_reservas != ''
      `;

      // Filtrar tareas que compartan al menos una reserva
      const tareasIds = tareasRelacionadas
        .filter(t => {
          const tReservaIds = t.ids_reservas
            .replace(/\*/g, ',')
            .split(',')
            .map(id => parseInt(id.trim()))
            .filter(id => !isNaN(id));
          // Verificar si hay intersección
          return tReservaIds.some(id => reservaIds.includes(id));
        })
        .map(t => t.id);

      // Si no hay tareas relacionadas, incluir al menos la actual
      if (!tareasIds.includes(tareaIdInt)) {
        tareasIds.push(tareaIdInt);
      }

      // Obtener comentarios de todas las tareas relacionadas
      const placeholders = tareasIds.map(() => '?').join(',');
      const comentarios = await prisma.$queryRawUnsafe<any[]>(`
        SELECT id, tarea_id, autor_id, autor_nombre, contenido, fecha
        FROM comentarios_revision_artes
        WHERE tarea_id IN (${placeholders})
        ORDER BY fecha ASC
      `, ...tareasIds);

      res.json({
        success: true,
        data: comentarios,
      });
    } catch (error) {
      console.error('Error en getComentariosRevisionArte:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener comentarios';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Agregar comentario de revisión de artes
  async addComentarioRevisionArte(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { tareaId } = req.params;
      const { contenido } = req.body;
      const userId = req.user?.userId || 0;

      if (!contenido || !contenido.trim()) {
        res.status(400).json({
          success: false,
          error: 'El contenido del comentario es requerido',
        });
        return;
      }

      // Obtener el nombre del usuario desde la base de datos
      const [userData] = await prisma.$queryRaw<{ nombre: string }[]>`
        SELECT nombre FROM usuario WHERE id = ${userId}
      `;
      const userName = userData?.nombre || 'Usuario';

      await prisma.$executeRaw`
        INSERT INTO comentarios_revision_artes (tarea_id, autor_id, autor_nombre, contenido, fecha)
        VALUES (${parseInt(tareaId)}, ${userId}, ${userName}, ${contenido.trim()}, NOW())
      `;

      // Obtener el comentario recién insertado
      const [comentario] = await prisma.$queryRaw<any[]>`
        SELECT id, tarea_id, autor_id, autor_nombre, contenido, fecha
        FROM comentarios_revision_artes
        WHERE tarea_id = ${parseInt(tareaId)}
        ORDER BY id DESC
        LIMIT 1
      `;

      res.json({
        success: true,
        data: comentario,
      });

      // Notificar a los participantes de la tarea (id_responsable + id_asignado),
      // excluyendo al autor. No bloquea la respuesta — corre post-res.
      try {
        const tareaIdNum = parseInt(tareaId);
        const tarea = await prisma.tareas.findUnique({
          where: { id: tareaIdNum },
          select: {
            id: true,
            titulo: true,
            tipo: true,
            id_responsable: true,
            id_asignado: true,
            campania_id: true,
            id_propuesta: true,
            id_solicitud: true,
            ids_reservas: true,
          },
        });
        if (tarea) {
          const userIds = new Set<number>();
          if (tarea.id_responsable && tarea.id_responsable !== userId) {
            userIds.add(tarea.id_responsable);
          }
          if (tarea.id_asignado) {
            for (const idStr of tarea.id_asignado.split(',')) {
              const id = parseInt(idStr.trim());
              if (!isNaN(id) && id !== userId) userIds.add(id);
            }
          }
          if (userIds.size > 0) {
            const snippet = contenido.trim().length > 160
              ? contenido.trim().slice(0, 157) + '...'
              : contenido.trim();
            const tituloNotif = `Nuevo comentario en ${tarea.titulo || `tarea #${tarea.id}`}`;
            const now = new Date();
            const fechaFin = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
            for (const destId of userIds) {
              const creada = await prisma.tareas.create({
                data: {
                  titulo: tituloNotif,
                  descripcion: `${userName}: ${snippet}`,
                  tipo: 'Notificación',
                  estatus: 'Pendiente',
                  id_responsable: destId,
                  responsable: '',
                  id_solicitud: tarea.id_solicitud || '',
                  id_propuesta: tarea.id_propuesta || '',
                  campania_id: tarea.campania_id,
                  ids_reservas: tarea.ids_reservas || null,
                  fecha_inicio: now,
                  fecha_fin: fechaFin,
                  asignado: userName,
                  id_asignado: String(userId),
                },
              });
              emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
                tareaId: creada.id,
                tipo: 'Notificación',
                origen: 'comentario',
                campaniaId: tarea.campania_id,
                tareaOrigenId: tarea.id,
              });
              emitToAll(SOCKET_EVENTS.TAREA_CREADA, { tareaId: creada.id });
            }
          }
        }
      } catch (notifErr) {
        console.error('addComentarioRevisionArte - error creando notificaciones (no bloqueante):', notifErr);
      }
    } catch (error) {
      console.error('Error en addComentarioRevisionArte:', error);
      const message = error instanceof Error ? error.message : 'Error al agregar comentario';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Eliminar comentario de revisión de artes (solo el autor puede eliminar)
  async deleteComentarioRevisionArte(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { comentarioId } = req.params;
      const userId = req.user?.userId || 0;

      // Verificar que el comentario existe y pertenece al usuario
      const [comentario] = await prisma.$queryRaw<{ id: number; autor_id: number }[]>`
        SELECT id, autor_id FROM comentarios_revision_artes WHERE id = ${parseInt(comentarioId)}
      `;

      if (!comentario) {
        res.status(404).json({
          success: false,
          error: 'Comentario no encontrado',
        });
        return;
      }

      if (comentario.autor_id !== userId) {
        res.status(403).json({
          success: false,
          error: 'No tienes permiso para eliminar este comentario',
        });
        return;
      }

      await prisma.$executeRaw`
        DELETE FROM comentarios_revision_artes WHERE id = ${parseInt(comentarioId)}
      `;

      res.json({
        success: true,
        message: 'Comentario eliminado',
      });
    } catch (error) {
      console.error('Error en deleteComentarioRevisionArte:', error);
      const message = error instanceof Error ? error.message : 'Error al eliminar comentario';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // ============================================================================
  // MÉTODOS PARA GESTIÓN DE RESERVAS (copiados de propuestas y adaptados)
  // ============================================================================

  async getReservasForModal(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      // Obtener la campaña para conseguir el cotizacion_id
      const campana = await prisma.campania.findFirst({
        where: { id: campanaId },
        select: { cotizacion_id: true }
      });

      if (!campana || !campana.cotizacion_id) {
        res.json({ success: true, data: [] });
        return;
      }

      // Obtener la propuesta asociada a la cotización
      const cotizacion = await prisma.cotizacion.findFirst({
        where: { id: campana.cotizacion_id },
        select: { id_propuesta: true }
      });

      if (!cotizacion || !cotizacion.id_propuesta) {
        res.json({ success: true, data: [] });
        return;
      }

      // Return all reservas for the propuesta (not just those with APS)
      const query = `
        SELECT
          rsv.id as reserva_id,
          rsv.inventario_id as espacio_id,
          i.id as inventario_id,
          i.codigo_unico,
          i.tipo_de_cara,
          i.latitud,
          i.longitud,
          i.plaza,
          i.mueble as formato,
          i.ubicacion,
          i.isla,
          i.estatus as estatus_inventario,
          rsv.estatus,
          rsv.grupo_completo_id,
          sc.id as solicitud_cara_id,
          rsv.APS as aps
        FROM reservas rsv
          INNER JOIN espacio_inventario epIn ON rsv.inventario_id = epIn.id
          INNER JOIN inventarios i ON epIn.inventario_id = i.id
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
        WHERE sc.idquote = ?
          AND rsv.deleted_at IS NULL
        ORDER BY rsv.id DESC
      `;

      const reservas = await prisma.$queryRawUnsafe(query, String(cotizacion.id_propuesta));

      res.json({
        success: true,
        data: reservas,
      });
    } catch (error) {
      console.error('Error en getReservasForModal:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener reservas';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Historial de inventario del circuito (campaña): reservas soft-eliminadas
  // (quitadas / desplazadas / por bloqueo) con `disponible` y `motivo_salida`.
  // Espeja getReservasHistorial de propuestas (resuelve campaña→cotización→propuesta).
  async getReservasHistorial(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      const campana = await prisma.campania.findFirst({
        where: { id: campanaId },
        select: { cotizacion_id: true },
      });
      if (!campana || !campana.cotizacion_id) { res.json({ success: true, data: [] }); return; }
      const cotizacion = await prisma.cotizacion.findFirst({
        where: { id: campana.cotizacion_id },
        select: { id_propuesta: true },
      });
      if (!cotizacion || !cotizacion.id_propuesta) { res.json({ success: true, data: [] }); return; }
      const propuestaId = cotizacion.id_propuesta;

      const query = `
        SELECT
          rsv.id as reserva_id,
          rsv.inventario_id as espacio_id,
          i.id as inventario_id,
          i.codigo_unico,
          i.tipo_de_cara,
          i.mueble as formato,
          i.ubicacion,
          i.isla,
          i.plaza,
          i.municipio,
          i.ancho,
          i.alto,
          i.tradicional_digital,
          i.estatus as estatus_inventario,
          rsv.estatus,
          rsv.estatus_original,
          rsv.deleted_at,
          rsv.APS as aps,
          sc.id as solicitud_cara_id,
          sc.articulo,
          sc.inicio_periodo,
          sc.fin_periodo,
          CASE
            WHEN i.estatus IN (${ESTATUS_INVENTARIO_NO_UTILIZABLE_SQL}) THEN 0
            -- Digital por slots: el slot se ocupa igual que un espacio tradicional.
            WHEN EXISTS (
              SELECT 1 FROM reservas r2
                INNER JOIN solicitudCaras sc2 ON sc2.id = r2.solicitudCaras_id
              WHERE r2.inventario_id = rsv.inventario_id
                AND r2.deleted_at IS NULL
                AND r2.estatus IN ('Vendido', 'Vendido bonificado', 'Con Arte', 'Sin Arte')
                AND sc2.inicio_periodo <= sc.fin_periodo
                AND sc2.fin_periodo >= sc.inicio_periodo
            ) THEN 0
            ELSE 1
          END as disponible
        FROM reservas rsv
          INNER JOIN espacio_inventario epIn ON rsv.inventario_id = epIn.id
          INNER JOIN inventarios i ON epIn.inventario_id = i.id
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
        WHERE sc.idquote = ?
          AND rsv.deleted_at IS NOT NULL
          -- R5 (Jos): si el espacio ya se REGRESÓ (existe reserva ACTIVA de la
          -- MISMA cara), sale del historial. Solo quedan los que se quitaron y
          -- siguen fuera; al regresar uno, desaparece del historial.
          AND NOT EXISTS (
            SELECT 1 FROM reservas ract
            WHERE ract.inventario_id = rsv.inventario_id
              AND ract.solicitudCaras_id = rsv.solicitudCaras_id
              AND ract.deleted_at IS NULL
          )
        ORDER BY rsv.deleted_at DESC, rsv.id DESC
      `;
      const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(query, String(propuestaId));

      const desplazados = new Set<string>();
      try {
        const hist = await prisma.historial.findMany({
          where: { ref_id: propuestaId, accion: 'Reservas desplazadas' },
          select: { detalles: true },
        });
        for (const h of hist) {
          try {
            const d = JSON.parse(h.detalles || '{}');
            const cods: string[] = Array.isArray(d?.codigos) ? d.codigos : [];
            cods.forEach(c => desplazados.add(String(c).toUpperCase()));
          } catch { /* detalles no-JSON */ }
        }
      } catch { /* sin historial */ }

      const data = rows.map(r => {
        const est = String(r.estatus_inventario || '');
        const cod = String(r.codigo_unico || '').toUpperCase();
        const bloqueado = esInventarioNoUtilizable(est);
        // 'Bloqueado' legacy conserva su etiqueta (filas pre-rename); lo demás
        // no-utilizable (No Disponible, Inactivo) sale como 'No Disponible'.
        const motivo_salida = bloqueado
          ? (est === 'Inhabilitado' ? 'Inhabilitado' : est === 'Bloqueado' ? 'Bloqueado' : 'No Disponible')
          : (desplazados.has(cod) ? 'Desplazado' : 'Quitado');
        const disponible = Number(r.disponible) === 1;
        return {
          ...r,
          disponible,
          motivo_salida,
          motivo_no_disponible: disponible ? null : (bloqueado ? (est === 'Inhabilitado' ? 'Inventario inhabilitado' : 'Inventario no disponible') : 'Ocupado en el periodo'),
        };
      });

      res.json({ success: true, data });
    } catch (error) {
      console.error('Error en getReservasHistorial (campaña):', error);
      const message = error instanceof Error ? error.message : 'Error al obtener historial';
      res.status(500).json({ success: false, error: message });
    }
  }

  async createReservas(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);
      const { reservas, solicitudCaraId, clienteId, fechaInicio, fechaFin } = req.body;
      // [Muebles completos — separación total] Ya NO se ligan las caras con
      // grupo_completo_id. Reservar-juntos sigue creando ambas caras (vienen en
      // `reservas`), pero cada una queda independiente. Se ignora a propósito el
      // flag `agruparComoCompleto` del body (línea de asignación cae a null).
      const agruparComoCompleto = false;

      if (!reservas || !Array.isArray(reservas) || reservas.length === 0) {
        res.status(400).json({ success: false, error: 'No hay reservas para guardar' });
        return;
      }

      // Bloqueo Ajuste Comercial: Tráfico no reserva mientras el asesor la tiene.
      const bloqueoAC = await bloqueoAjusteComercialCampana(prisma, campanaId, req.user?.rol);
      if (bloqueoAC) {
        res.status(403).json({ success: false, error: bloqueoAC });
        return;
      }

      // Verificar que la campaña existe
      const campana = await prisma.campania.findFirst({
        where: { id: campanaId },
        select: { cotizacion_id: true, nombre: true }
      });

      if (!campana) {
        res.status(404).json({ success: false, error: 'Campaña no encontrada' });
        return;
      }

      // Check for pending authorizations - block AP assignment if there are pending caras
      if (campana.cotizacion_id) {
        const cotizacion = await prisma.cotizacion.findUnique({
          where: { id: campana.cotizacion_id },
          select: { id_propuesta: true }
        });
        if (cotizacion?.id_propuesta) {
          const autorizacion = await verificarCarasPendientes(cotizacion.id_propuesta.toString());
          if (autorizacion.tienePendientes) {
            const totalPendientes = autorizacion.pendientesDg.length + autorizacion.pendientesDcm.length;
            res.status(400).json({
              success: false,
              error: `No se pueden asignar APs. ${totalPendientes} circuito(s) están pendientes de autorización.`,
              autorizacion: {
                pendientesDg: autorizacion.pendientesDg.length,
                pendientesDcm: autorizacion.pendientesDcm.length
              }
            });
            return;
          }
        }
      }

      // Crear calendario entry. Anti-calendario-inflado (bug 81543): para CATORCENA
      // se ancla a la catorcena real de la fecha; MENSUAL respeta el rango.
      const cotizPeriodoCal = campana.cotizacion_id
        ? await prisma.cotizacion.findUnique({
            where: { id: campana.cotizacion_id },
            select: { tipo_periodo: true },
          })
        : null;
      const calendario = await resolverCalendarioReserva(
        prisma,
        new Date(fechaInicio),
        new Date(fechaFin),
        cotizPeriodoCal?.tipo_periodo === 'mensual',
      );

      // Espacios ya bloqueados en el período. Helper centralizado: filtra por
      // el rango de fechas contra solicitudCaras (no por calendario_id, que
      // tenía data sucia y dejaba colar dupes).
      const fechaIni = new Date(fechaInicio);
      const fechaFinDate = new Date(fechaFin);
      const espaciosReservadosEnPeriodo = await getEspaciosBloqueados({
        fechaInicio: fechaIni,
        fechaFin: fechaFinDate,
      });

      let reservasCreadas = 0;
      // Determinar si el solicitudCara es BF (bonificación) por su artículo
      const scData = solicitudCaraId ? await prisma.solicitudCaras.findUnique({
        where: { id: solicitudCaraId },
        select: { articulo: true },
      }) : null;
      const isBfCara = !!(scData?.articulo && esArticuloBfCf(scData.articulo));

      let reservasOmitidas = 0;
      // grupo_completo_id: campañas usa UN solo id para todas las no-bonificación.
      // Se crea de forma perezosa la primera vez que se necesita (igual que antes).
      let currentGroupId: number | null = null;
      const getGroupId = async (): Promise<number> => {
        if (currentGroupId === null) {
          const maxGroup = await prisma.reservas.aggregate({ _max: { grupo_completo_id: true } });
          currentGroupId = (maxGroup._max.grupo_completo_id || 0) + 1;
        }
        return currentGroupId;
      };

      // PREFETCH espacios de los inventarios sin espacio_id (1 query) en vez de
      // consultar por item dentro del loop.
      const invIdsSinEspacioC = reservas.filter(r => !r.espacio_id).map(r => r.inventario_id);
      const espaciosCampMap = new Map<number, number[]>();
      if (invIdsSinEspacioC.length > 0) {
        const espC = await prisma.espacio_inventario.findMany({
          where: { inventario_id: { in: invIdsSinEspacioC } },
          orderBy: { numero_espacio: 'asc' },
        });
        for (const e of espC) {
          if (!espaciosCampMap.has(e.inventario_id)) espaciosCampMap.set(e.inventario_id, []);
          espaciosCampMap.get(e.inventario_id)!.push(e.id);
        }
      }
      const encontrarEspacioCamp = (invId: number): number | null => {
        const list = espaciosCampMap.get(invId);
        if (!list) return null;
        for (const id of list) {
          if (!espaciosReservadosEnPeriodo.has(id)) return id;
        }
        return null;
      };

      // PREFETCH dedup para la cara (activas y soft-deleted), 1 query c/u, en vez
      // de dos findFirst por item.
      const activasCaraC = new Set<number>();
      const softDeletedCaraC = new Map<number, number>(); // espacioId -> reserva soft-deleted más reciente
      if (solicitudCaraId) {
        const activas = await prisma.reservas.findMany({
          where: { solicitudCaras_id: solicitudCaraId, deleted_at: null },
          select: { inventario_id: true },
        });
        for (const r of activas) activasCaraC.add(r.inventario_id);
        const borradas = await prisma.reservas.findMany({
          where: { solicitudCaras_id: solicitudCaraId, deleted_at: { not: null } },
          select: { id: true, inventario_id: true },
          orderBy: { id: 'desc' },
        });
        for (const r of borradas) {
          if (!softDeletedCaraC.has(r.inventario_id)) softDeletedCaraC.set(r.inventario_id, r.id);
        }
      }

      // PLANIFICACIÓN serial: asigna espacio, descarta los que no aplican y separa
      // reactivaciones (soft-deleted) del trabajo de creación. Marca el Set para
      // que dos items del request no tomen el mismo espacio.
      type WorkItemCamp = { espacioId: number; estatus: string; grupoCompletoId: number | null; invId: number };
      // Detalle de lo que NO se pudo reservar, con motivo (ver propuestas: antes
      // el front solo recibia un numero y el usuario re-reservaba a ciegas).
      const omitidosDetalleCamp: { inventario_id: number; motivo: string }[] = [];
      const workListCamp: WorkItemCamp[] = [];
      // `espacioId` va aquí porque el desalojo de tentativas necesita saber qué
      // piezas quedaron firmadas, y reactivar cuenta igual que crear.
      const reactivarList: { reservaId: number; estatus: string; espacioId: number }[] = [];
      for (const reserva of reservas) {
        let espacioId: number;
        if (reserva.espacio_id) {
          espacioId = reserva.espacio_id;
        } else {
          const enc = encontrarEspacioCamp(reserva.inventario_id);
          if (enc === null) {
            if (!espaciosCampMap.has(reserva.inventario_id)) {
              console.warn(`No se encontró espacio_inventario para inventario_id: ${reserva.inventario_id}`);
              omitidosDetalleCamp.push({ inventario_id: reserva.inventario_id, motivo: 'Inventario sin espacios registrados' });
            } else {
              console.warn(`Todos los espacios del inventario ${reserva.inventario_id} están ocupados en el período`);
              omitidosDetalleCamp.push({ inventario_id: reserva.inventario_id, motivo: 'Ocupado en el periodo' });
              reservasOmitidas++;
            }
            continue;
          }
          espacioId = enc;
        }

        // Validar que el espacio no esté ya reservado en el período
        if (espaciosReservadosEnPeriodo.has(espacioId)) {
          console.warn(`El espacio ${espacioId} ya está reservado en el período`);
          omitidosDetalleCamp.push({ inventario_id: reserva.inventario_id, motivo: 'Ocupado en el periodo' });
          reservasOmitidas++;
          continue;
        }

        // Reservas de CAMPAÑA = vendidas (firmes). La bonificación de una campaña
        // es 'Vendido bonificado' (ocupa/bloquea), NO 'Bonificado' (que es el hold
        // tentativo de una PROPUESTA). Ver ESTATUS_FIRME en inventario-bloqueo.service.
        const estatus = (reserva.tipo === 'Bonificacion' || isBfCara) ? 'Vendido bonificado' : 'Vendido';

        // Fix dups PATSA-style: si ya existe reserva activa para este espacio + sc,
        // NO crear otra. Si hay una soft-deleted previa, reactivarla en vez de
        // crear nueva (flujo quitar→regresar APS). Ambos checks ahora son en
        // memoria con los prefetch de arriba.
        if (solicitudCaraId) {
          if (activasCaraC.has(espacioId)) {
            console.warn(`Reserva ya existe para inv=${espacioId} sc=${solicitudCaraId}, omitiendo`);
            omitidosDetalleCamp.push({ inventario_id: reserva.inventario_id, motivo: 'Ya está reservado para este circuito' });
            reservasOmitidas++;
            continue;
          }
          const softId = softDeletedCaraC.get(espacioId);
          if (softId) {
            // CANDADO DE ESTATUS en la reactivación: este atajo no pasa por
            // createReservaConLock, así que sin el check el flujo real
            // "bloquear libera la reserva → tráfico vuelve a agregar la pieza"
            // re-ocupaba una pieza No Disponible/Inhabilitada (QA dev 14-oct).
            // Resolución polimórfica del id (espacio_inventario.id o inventarios.id),
            // mismo patrón COALESCE que toggleBlock.
            const invEstRows = await prisma.$queryRawUnsafe<{ estatus: string | null }[]>(
              `SELECT i.estatus
               FROM inventarios i
               LEFT JOIN espacio_inventario ei ON ei.id = ?
               WHERE i.id = COALESCE(ei.inventario_id, ?)
               LIMIT 1`,
              espacioId, espacioId
            );
            if (esInventarioNoUtilizable(invEstRows[0]?.estatus)) {
              omitidosDetalleCamp.push({ inventario_id: reserva.inventario_id, motivo: 'Inventario no disponible/inhabilitado' });
              reservasOmitidas++;
              continue;
            }
            reactivarList.push({ reservaId: softId, estatus, espacioId });
            espaciosReservadosEnPeriodo.add(espacioId);
            continue;
          }
        }

        const grupoCompletoId = (agruparComoCompleto && reserva.tipo !== 'Bonificacion') ? await getGroupId() : null;
        espaciosReservadosEnPeriodo.add(espacioId);
        workListCamp.push({ espacioId, estatus, grupoCompletoId, invId: reserva.inventario_id });
      }

      // Piezas que quedan FIRMADAS en esta llamada (creadas o reactivadas). Es lo
      // que alimenta el desalojo de tentativas de otras propuestas.
      const espaciosFirmados: number[] = [];

      // REACTIVACIONES (raras, en serie): reactivar soft-deleted en vez de crear.
      for (const r of reactivarList) {
        await prisma.reservas.update({
          where: { id: r.reservaId },
          data: {
            deleted_at: null,
            calendario_id: calendario.id,
            cliente_id: clienteId || 0,
            estatus: r.estatus,
            estatus_original: '',
            APS: null,
          },
        });
        reservasCreadas++;
        // Reactivar es firmar: la pieza vuelve a ocupar, así que tiene que entrar
        // al desalojo igual que una reserva nueva. Sin esto, el flujo
        // quitar→volver a agregar inventario en campaña no desalojaba nada.
        espaciosFirmados.push(r.espacioId);
      }

      // PREFETCH invId padre en bulk (solo para el payload del emit).
      const invPadrePorEspacioCamp = new Map<number, number | null>();
      if (workListCamp.length > 0) {
        const filas = await prisma.espacio_inventario.findMany({
          where: { id: { in: workListCamp.map(w => w.espacioId) } },
          select: { id: true, inventario_id: true },
        });
        for (const f of filas) invPadrePorEspacioCamp.set(f.id, f.inventario_id);
      }

      // EJECUCIÓN paralela en lotes de 5 (mismo patrón que propuestas). El SELECT
      // FOR UPDATE dentro de createReservaConLock sigue serializando por-espacio.
      const BATCH_SIZE_CAMP = 5;
      for (let i = 0; i < workListCamp.length; i += BATCH_SIZE_CAMP) {
        const lote = workListCamp.slice(i, i + BATCH_SIZE_CAMP);
        const resultados = await Promise.all(lote.map(async (w) => {
          try {
            const lockResult = await createReservaConLock({
              solicitudCaras_id: solicitudCaraId,
              inventario_id: w.espacioId,
              calendario_id: calendario.id,
              cliente_id: clienteId || 0,
              estatus: w.estatus,
              arte_aprobado: '',
              comentario_rechazo: '',
              estatus_original: '',
              fecha_testigo: new Date(),
              imagen_testigo: '',
              instalado: false,
              tarea: '',
              grupo_completo_id: w.grupoCompletoId,
            }, fechaIni, fechaFinDate, undefined, invPadrePorEspacioCamp.get(w.espacioId) ?? null);
            return { w, lockResult, inesperado: false };
          } catch (err) {
            console.error(`[Reserva camp] error inesperado en espacio ${w.espacioId}:`, err);
            return { w, lockResult: { ok: false as const, reason: 'OCCUPIED' as const }, inesperado: true };
          }
        }));
        for (const { w, lockResult, inesperado } of resultados) {
          if (lockResult.ok) {
            reservasCreadas++;
            espaciosFirmados.push(w.espacioId);
          } else {
            console.warn(`[Race] espacio ${w.espacioId} conflicto de reserva en período`);
            const motivo = lockResult.reason === 'BLOCKED'
              ? 'Inventario no disponible/inhabilitado'
              : inesperado ? 'Error inesperado al reservar — reintenta' : 'Ocupado en el periodo (lo ganó otra reserva)';
            omitidosDetalleCamp.push({ inventario_id: w.invId, motivo });
            reservasOmitidas++;
          }
        }
      }

      // Desplazamiento: al FIRMAR inventario en campaña, robarle la pieza a las
      // propuestas que solo la tenían tentativa (mismo desalojo que el approve #4b)
      // y avisar a sus dueños. Falla suave: si algo truena aquí las reservas ya
      // quedaron creadas; solo se pierde el aviso, no la venta.
      if (espaciosFirmados.length > 0) {
        try {
          // `excludeIdquote` se compara contra solicitudCaras.idquote, que es el
          // id de la PROPUESTA, no el de la cotización. Pasar cotizacion_id no
          // excluía a la propia campaña (y podía excluir a una propuesta ajena
          // cuyo id coincidiera con ese número).
          const cotProp = campana.cotizacion_id
            ? await prisma.cotizacion.findUnique({
                where: { id: campana.cotizacion_id },
                select: { id_propuesta: true },
              })
            : null;
          const desplazadas = await desplazarTentativasEnEspacios(
            prisma, espaciosFirmados, fechaIni, fechaFinDate, String(cotProp?.id_propuesta ?? ''),
          );
          if (desplazadas.length > 0) {
            await notificarReservasDesplazadas(desplazadas, {
              usuarioNombre: req.user?.nombre,
              usuarioId: req.user?.userId,
              campanaId,
              origen: 'campana',
            });
            console.log(`[Camp ${campanaId}] desplazadas ${desplazadas.length} reserva(s) tentativa(s) de otras propuestas`);
          }
        } catch (err) {
          console.error(`[Camp ${campanaId}] error en desplazamiento/notificación de tentativas:`, err);
        }
      }

      if (reservasCreadas > 0) {
        emitToCampana(campanaId, SOCKET_EVENTS.RESERVA_CREADA, { campanaId });
        emitToAll(SOCKET_EVENTS.RESERVA_CREADA, { campanaId });
      }

      // Resolver codigos de lo omitido para que el front pueda listarlos.
      const codigosOmitidosCamp = new Map<number, string | null>();
      if (omitidosDetalleCamp.length > 0) {
        const invsOm = await prisma.inventarios.findMany({
          where: { id: { in: [...new Set(omitidosDetalleCamp.map(o => o.inventario_id))] } },
          select: { id: true, codigo_unico: true },
        });
        for (const i of invsOm) codigosOmitidosCamp.set(i.id, i.codigo_unico);
      }

      // Versionado Vista Compartir: la campaña comparte la misma propuesta
      // (idquote); si un circuito llego a N/N aqui, guardar su version.
      if (reservasCreadas > 0 && campana.cotizacion_id) {
        const cotVer = await prisma.cotizacion.findUnique({
          where: { id: campana.cotizacion_id },
          select: { id_propuesta: true },
        });
        await evaluarCompletadoSeguro(cotVer?.id_propuesta, {
          usuarioId: req.user?.userId, usuarioNombre: req.user?.nombre, origen: 'campana.createReservas',
        });
      }

      // Audit historial 'Creación de reservas' (hueco previo al caso Oral B:
      // se auditaba eliminación pero no creación). Espeja a 'Eliminación de reservas'.
      if (reservasCreadas > 0 && solicitudCaraId) {
        try {
          const caraInfo = await prisma.solicitudCaras.findUnique({
            where: { id: solicitudCaraId },
            select: { articulo: true, formato: true, inicio_periodo: true },
          });
          const catorcena = caraInfo?.inicio_periodo ? await catorcenaLabel(caraInfo.inicio_periodo) : null;
          const cotProp = campana.cotizacion_id ? await prisma.cotizacion.findUnique({
            where: { id: campana.cotizacion_id },
            select: { id_propuesta: true },
          }) : null;
          await prisma.historial.create({
            data: {
              tipo: 'Campaña',
              ref_id: cotProp?.id_propuesta || campanaId,
              accion: 'Creación de reservas',
              fecha_hora: new Date(),
              detalles: JSON.stringify({
                usuario: req.user?.nombre || 'Usuario',
                usuarioId: req.user?.userId,
                origen: 'campaña',
                campaña: campana?.nombre || campanaId,
                reservas_creadas: reservasCreadas,
                circuitos: [{ articulo: caraInfo?.articulo, formato: caraInfo?.formato, catorcena }],
              }),
            },
          });
        } catch (err) {
          console.error('[audit creación de reservas campaña] fallo:', err);
        }
      }

      res.json({
        success: true,
        data: {
          calendarioId: calendario.id,
          reservasCreadas,
          reservasOmitidas,
          // Detalle por pieza de lo que no se reservo (codigo + motivo).
          omitidos: omitidosDetalleCamp.map(o => ({
            inventario_id: o.inventario_id,
            codigo_unico: codigosOmitidosCamp.get(o.inventario_id) ?? null,
            motivo: o.motivo,
          })),
        },
      });
    } catch (error) {
      console.error('Error en createReservas:', error);
      const message = error instanceof Error ? error.message : 'Error al crear reservas';
      res.status(500).json({ success: false, error: message });
    }
  }

  async deleteReservas(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { reservaIds } = req.body;

      if (!reservaIds || !Array.isArray(reservaIds) || reservaIds.length === 0) {
        res.status(400).json({ success: false, error: 'No hay reservas para eliminar' });
        return;
      }

      // Bloqueo Ajuste Comercial: Tráfico no elimina mientras el asesor la tiene.
      const bloqueoACDel = await bloqueoAjusteComercialCampana(prisma, parseInt(req.params.id), req.user?.rol);
      if (bloqueoACDel) {
        res.status(403).json({ success: false, error: bloqueoACDel });
        return;
      }

      // Obtener info de reservas antes de eliminar para historial + emit liberación
      const reservasInfo = await prisma.reservas.findMany({
        where: { id: { in: reservaIds } },
        select: { id: true, solicitudCaras_id: true, inventario_id: true, estatus: true, APS: true },
      });

      // Guard servidor: una reserva con APS asignado NUNCA se elimina por esta vía
      // (mismo criterio que la limpieza de duplicados: el APS ya vive en SAP y
      // quitarla aquí genera desfase). El candado del front solo cubre la cara
      // seleccionada; el modo Eliminar Masivo arrastraba equivalentes posteados
      // de otras catorcenas sin revisarlos. Todo-o-nada: no se borra ninguna.
      const bloqueadasAps = reservasInfo.filter(r => r.APS != null && r.APS > 0);
      if (bloqueadasAps.length > 0) {
        res.status(409).json({
          success: false,
          error: `${bloqueadasAps.length} reserva(s) tienen ODC asignada y no se pueden eliminar`,
          bloqueadas: bloqueadasAps.map(r => ({ id: r.id, APS: r.APS })),
        });
        return;
      }
      const caraIds = [...new Set(reservasInfo.map(r => r.solicitudCaras_id).filter(Boolean))];
      const carasInfo = caraIds.length > 0 ? await prisma.solicitudCaras.findMany({
        where: { id: { in: caraIds as number[] } },
        select: { id: true, idquote: true, articulo: true, formato: true, inicio_periodo: true, fin_periodo: true },
      }) : [];

      // Soft delete reservas
      await prisma.reservas.updateMany({
        where: { id: { in: reservaIds } },
        data: { deleted_at: new Date() },
      });

      // Emitir INVENTARIO_LIBERADO por cada espacio liberado
      const carasInfoMap = new Map(carasInfo.map(c => [c.id, c]));
      const espaciosLiberados = [...new Set(reservasInfo.map(r => Number(r.inventario_id)).filter(e => e > 0))];
      if (espaciosLiberados.length > 0) {
        const invParents = await prisma.$queryRawUnsafe<{ id: number; inv_id: number | null }[]>(
          `SELECT id, inventario_id AS inv_id FROM espacio_inventario WHERE id IN (${espaciosLiberados.map(() => '?').join(',')})`,
          ...espaciosLiberados
        );
        const invIdByEspacio = new Map(invParents.map(p => [p.id, p.inv_id]));
        for (const r of reservasInfo) {
          const espacioId = Number(r.inventario_id);
          if (!espacioId) continue;
          const cara = r.solicitudCaras_id ? carasInfoMap.get(r.solicitudCaras_id) : null;
          try {
            emitToAll(SOCKET_EVENTS.INVENTARIO_LIBERADO, {
              espacioId,
              inventarioId: invIdByEspacio.get(espacioId) ?? null,
              fechaInicio: cara?.inicio_periodo?.toISOString?.() ?? null,
              fechaFin: cara?.fin_periodo?.toISOString?.() ?? null,
            });
          } catch (emitErr) {
            console.error('Error emitiendo INVENTARIO_LIBERADO:', emitErr);
          }
        }
      }

      // Registrar en historial
      const campanaId = parseInt(req.params.id);
      const campana = await prisma.campania.findUnique({ where: { id: campanaId }, select: { nombre: true, cotizacion_id: true } });
      const cotizacion = campana?.cotizacion_id ? await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id }, select: { id_propuesta: true } }) : null;
      // Enriquecer con CATORCENA (feedback Jos: antes solo decía artículo/formato,
      // no de qué catorcena salían las reservas eliminadas).
      const circuitosElim = await Promise.all(carasInfo.map(async c => ({
        articulo: c.articulo,
        formato: c.formato,
        catorcena: await catorcenaLabel(c.inicio_periodo),
      })));
      await prisma.historial.create({
        data: {
          tipo: 'Campaña',
          ref_id: cotizacion?.id_propuesta || campanaId,
          accion: 'Eliminación de reservas',
          fecha_hora: new Date(),
          detalles: JSON.stringify({
            usuario: req.user?.nombre || 'Usuario',
            origen: 'campaña',
            campaña: campana?.nombre || campanaId,
            reservas_eliminadas: reservaIds.length,
            circuitos: circuitosElim,
          }),
        },
      });

      emitToCampana(campanaId, SOCKET_EVENTS.RESERVA_ELIMINADA, { campanaId });
      emitToAll(SOCKET_EVENTS.RESERVA_ELIMINADA, { campanaId });

      res.json({
        success: true,
        message: `${reservaIds.length} reserva(s) eliminada(s)`,
      });
    } catch (error) {
      console.error('Error en deleteReservas:', error);
      const message = error instanceof Error ? error.message : 'Error al eliminar reservas';
      res.status(500).json({ success: false, error: message });
    }
  }

  // ============================================================================
  // MÉTODOS PARA GESTIÓN DE CARAS
  // ============================================================================

  async updateCara(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id, caraId } = req.params;
      const campanaId = parseInt(id);
      const data = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const userRol = req.user?.rol || '';

      // Bloqueo Edición Asesores — Estatus Ajuste CTO: un asesor comercial no puede
      // editar circuitos existentes mientras la campaña esté en "Ajuste CTO Cliente".
      if (esAsesorComercial(userRol)) {
        const campAjuste = await prisma.campania.findUnique({ where: { id: campanaId }, select: { status: true } });
        if (campAjuste?.status === 'Ajuste CTO Cliente') {
          res.status(403).json({ success: false, error: 'Los asesores comerciales no pueden editar circuitos mientras la campaña está en Ajuste CTO Cliente.' });
          return;
        }
      }

      // Validar fechas obligatorias si vienen en el payload.
      if ('inicio_periodo' in data && !data.inicio_periodo) {
        res.status(400).json({ success: false, error: 'inicio_periodo no puede ser vacío' });
        return;
      }
      if ('fin_periodo' in data && !data.fin_periodo) {
        res.status(400).json({ success: false, error: 'fin_periodo no puede ser vacío' });
        return;
      }

      // Get current cara to get idquote
      const currentCara = await prisma.solicitudCaras.findUnique({
        where: { id: parseInt(caraId) },
        select: { idquote: true }
      });

      if (!currentCara) {
        res.status(404).json({ success: false, error: 'Cara no encontrada' });
        return;
      }

      // Snapshot para historial
      const { snapshotCaras, registrarCambiosCaras } = await import('../utils/historialCaras');
      const beforeSnap = await snapshotCaras([parseInt(caraId)]);

      // Get current cara to compare auth-affecting fields
      const currentCaraFull = await prisma.solicitudCaras.findUnique({
        where: { id: parseInt(caraId) },
      });

      // Candado Tráfico (server-side): Tráfico no puede modificar tarifa/costo.
      // Espejo de la regla del front; cierra el bypass por API directa.
      const bloqTrafUp = cambiosTarifaCostoProhibidos(userRol, data, currentCaraFull);
      if (bloqTrafUp.length) {
        logIntentoTrafico({ userId, userName }, caraId, bloqTrafUp, data, currentCaraFull);
        res.status(403).json({ success: false, error: mensajeBloqueoTrafico(bloqTrafUp) });
        return;
      }

      // Only recalculate authorization if auth-affecting fields changed (not ciudad/NSE).
      // toFixed(2) en decimales evita falsos positivos por precisión float (ej.
      // 120 * 3327.28 = 399273.59999999997 en JS).
      const decimalEqC = (a: unknown, b: unknown) =>
        parseFloat(String(a)).toFixed(2) === Number(b).toFixed(2);
      const periodoCambioAuth = currentCaraFull && (
        (data.inicio_periodo !== undefined && (!currentCaraFull.inicio_periodo || new Date(data.inicio_periodo).getTime() !== new Date(currentCaraFull.inicio_periodo).getTime())) ||
        (data.fin_periodo !== undefined && (!currentCaraFull.fin_periodo || new Date(data.fin_periodo).getTime() !== new Date(currentCaraFull.fin_periodo).getTime()))
      );
      const authFieldsChanged = currentCaraFull && (
        (data.caras !== undefined && parseInt(data.caras) !== currentCaraFull.caras) ||
        (data.bonificacion !== undefined && !decimalEqC(data.bonificacion, currentCaraFull.bonificacion)) ||
        (data.tarifa_publica !== undefined && !decimalEqC(data.tarifa_publica, currentCaraFull.tarifa_publica)) ||
        (data.formato !== undefined && data.formato !== currentCaraFull.formato) ||
        (data.tipo !== undefined && data.tipo !== currentCaraFull.tipo) ||
        (data.articulo !== undefined && data.articulo !== currentCaraFull.articulo) ||
        // Cambio de periodo tambien debe recalcular autorizacion: al mover el
        // circuito a una nueva quincena las reservas se liberan y las caracteristicas
        // SAP del nuevo periodo (tarifa/caras) pueden exigir DG/DCM. Feedback
        // Jos 2026-10-06 (campania 81633): el badge Pend. DG aparecia pero no se
        // creaba la tarea porque authFieldsChanged ignoraba inicio_periodo/fin_periodo.
        periodoCambioAuth
      );

      let autorizacion_dg = currentCaraFull?.autorizacion_dg || 'aprobado';
      let autorizacion_dcm = currentCaraFull?.autorizacion_dcm || 'aprobado';

      // 'correccion' dispara recálculo = reenvío tras filtro DG (antes esa transición
      // vivía en verificarCarasPendientes y se reventaba en cualquier consulta — caso 81406).
      const wasCorreccionCm = currentCaraFull?.autorizacion_dg === 'correccion';
      if (authFieldsChanged || wasCorreccionCm) {
        const artUpperUpd = ((data.articulo || currentCaraFull?.articulo) || '').toUpperCase();
        const isRtRowUpd = !!(currentCaraFull?.grupo_rt_bf) && !artUpperUpd.startsWith('BF') && !artUpperUpd.startsWith('CF');
        let bonificacionForAuth = data.bonificacion ? parseFloat(data.bonificacion) : 0;
        if (isRtRowUpd) {
          const bfPair = await prisma.solicitudCaras.findFirst({
            where: { grupo_rt_bf: currentCaraFull!.grupo_rt_bf!, id: { not: parseInt(caraId) } },
            select: { bonificacion: true }
          });
          if (bfPair) bonificacionForAuth = Number(bfPair.bonificacion) || 0;
        }
        const estadoResultCalcCm = await calcularEstadoAutorizacion({
          ciudad: data.ciudad || undefined,
          estado: data.estados || undefined,
          formato: data.formato || '',
          tipo: data.tipo || undefined,
          caras: data.caras ? parseInt(data.caras) : 0,
          bonificacion: bonificacionForAuth,
          costo: data.costo ? parseFloat(data.costo) : 0,
          tarifa_publica: data.tarifa_publica ? parseFloat(data.tarifa_publica) : 0,
          articulo: data.articulo || null,
          sap_database: await getSapDatabaseDePropuesta(parseInt(String(currentCara.idquote || '0'))),
        }, userId);
        // Direcciones Aprobadas: conservar aprobación si costo/caras no bajan.
        const effCostoCmAuth = data.costo !== undefined && data.costo !== null ? parseFloat(data.costo) : Number(currentCaraFull?.costo || 0);
        const effCarasCmAuth = data.caras !== undefined && data.caras !== null ? parseInt(data.caras) : Number(currentCaraFull?.caras || 0);
        const estadoResult = conservarAprobacionSiIncrementa(
          estadoResultCalcCm,
          { autorizacion_dg: currentCaraFull?.autorizacion_dg, autorizacion_dcm: currentCaraFull?.autorizacion_dcm, costo: Number(currentCaraFull?.costo || 0), caras: Number(currentCaraFull?.caras || 0) },
          { costo: effCostoCmAuth, caras: effCarasCmAuth, tarifa_publica: data.tarifa_publica !== undefined && data.tarifa_publica !== null ? parseFloat(data.tarifa_publica) : Number(currentCaraFull?.tarifa_publica || 0) }
        );
        autorizacion_dg = estadoResult.autorizacion_dg;
        autorizacion_dcm = estadoResult.autorizacion_dcm;
      }

      // BF/CF/CT: conteo total a bonificacion; caras/flujo/contra = 0
      // (split de bonificadas es front-only — corrige y autocura CT-DIG).
      const effArtCm = data.articulo ?? currentCaraFull?.articulo;
      const effCarasCm = data.caras !== undefined && data.caras !== null ? data.caras : currentCaraFull?.caras;
      const effBonifCm = data.bonificacion !== undefined && data.bonificacion !== null ? data.bonificacion : currentCaraFull?.bonificacion;
      const effCfCm = data.caras_flujo !== undefined && data.caras_flujo !== null ? data.caras_flujo : currentCaraFull?.caras_flujo;
      const effCcCm = data.caras_contraflujo !== undefined && data.caras_contraflujo !== null ? data.caras_contraflujo : currentCaraFull?.caras_contraflujo;
      const bonifOvCm = bonifCaraOverride(effArtCm, effCarasCm as any, effBonifCm as any, effCfCm as any, effCcCm as any);

      // Invariante RT: caras == caras_flujo + caras_contraflujo (solo RT, no BF/CF/CT).
      // Normaliza/valida ANTES de persistir; split-only que no suma el total → 400.
      const rtInvCm = bonifOvCm ? null : rtCarasInvariante(effArtCm, data, currentCaraFull);
      if (rtInvCm && rtInvCm.ok === false) {
        res.status(400).json({ success: false, error: rtInvCm.error });
        return;
      }

      // En update: si el front no manda tipo, preservar el actual de BD
      // (NO defaultear a 'Tradicional' — eso era el bug del caso 70739).
      // Si manda tipo, debe ser Digital o Tradicional explicito.
      if (data.tipo !== undefined && data.tipo !== '' && data.tipo !== 'Digital' && data.tipo !== 'Tradicional') {
        res.status(400).json({
          success: false,
          error: `El campo 'tipo' debe ser 'Digital' o 'Tradicional' (recibido: '${data.tipo}')`,
        });
        return;
      }
      const tipoFinal = (data.tipo === undefined || data.tipo === '' || data.tipo === null)
        ? currentCaraFull?.tipo
        : data.tipo;

      const updateData: any = {
        ciudad: data.ciudad,
        estados: data.estados,
        tipo: tipoFinal,
        flujo: data.flujo,
        bonificacion: bonifOvCm ? bonifOvCm.bonificacion : data.bonificacion,
        caras: bonifOvCm ? bonifOvCm.caras : (rtInvCm ? rtInvCm.caras : data.caras),
        nivel_socioeconomico: data.nivel_socioeconomico,
        formato: data.formato,
        costo: data.costo,
        tarifa_publica: data.tarifa_publica,
        caras_flujo: bonifOvCm ? bonifOvCm.caras_flujo : (rtInvCm ? rtInvCm.caras_flujo : data.caras_flujo),
        caras_contraflujo: bonifOvCm ? bonifOvCm.caras_contraflujo : (rtInvCm ? rtInvCm.caras_contraflujo : data.caras_contraflujo),
        articulo: data.articulo,
        descuento: data.descuento,
        autorizacion_dg,
        autorizacion_dcm,
      };
      // Horario digital: undefined = no tocar; si pasa a Tradicional se limpia (null).
      updateData.hora_inicio = tipoFinal === 'Tradicional'
        ? null
        : (data.hora_inicio === undefined ? undefined : normalizaHoraHHMM(data.hora_inicio));
      updateData.hora_fin = tipoFinal === 'Tradicional'
        ? null
        : (data.hora_fin === undefined ? undefined : normalizaHoraHHMM(data.hora_fin));
      updateData.zona_mapa = normalizarZona(data.zona_mapa);
      if (data.modo_tarifa !== undefined) updateData.modo_tarifa = normalizarModoTarifa(data.modo_tarifa);
      if (data.inicio_periodo) {
        // Anclar periodo a su catorcena al editar (evita re-inflar el sc). Ver anclarPeriodoCatorcena.
        const _anc = await anclarPeriodoCatorcena(prisma, currentCara.idquote, data.inicio_periodo, data.fin_periodo || data.inicio_periodo);
        updateData.inicio_periodo = _anc.inicio;
        updateData.fin_periodo = _anc.fin;
      } else if (data.fin_periodo) {
        updateData.fin_periodo = new Date(data.fin_periodo);
      }
      if (data.grupo_rt_bf !== undefined) updateData.grupo_rt_bf = data.grupo_rt_bf || null;

      // Cambio de periodo o de ARTÍCULO con reservas: liberar el circuito completo
      // (cara + pareja RT/BF) ANTES de reubicarlo/reasignarlo, en la misma
      // transacción que el update. El inventario reservado pertenece al artículo y
      // al periodo anteriores, así que no puede arrastrarse al nuevo.
      // Respeta candado APS: la helper lanza si el grupo tiene APS y se rechaza
      // sin mutar la cara.
      const periodoCambioUpd = !!currentCaraFull && (
        (!!data.inicio_periodo && (!currentCaraFull.inicio_periodo || new Date(data.inicio_periodo).getTime() !== new Date(currentCaraFull.inicio_periodo).getTime())) ||
        (!!data.fin_periodo && (!currentCaraFull.fin_periodo || new Date(data.fin_periodo).getTime() !== new Date(currentCaraFull.fin_periodo).getTime()))
      );
      const articuloCambioUpd = !!currentCaraFull && cambioTipoOperacion(currentCaraFull.articulo, data.articulo);
      const motivoLiberacionUpd = periodoCambioUpd ? 'periodo' : 'artículo';

      let cara;
      let reservasLiberadasUpd = 0;
      try {
        cara = await prisma.$transaction(async (tx) => {
          if (periodoCambioUpd || articuloCambioUpd) {
            const { liberadas } = await liberarReservasCircuitoPorEdicion(tx, parseInt(caraId), motivoLiberacionUpd);
            reservasLiberadasUpd = liberadas;
          }
          return tx.solicitudCaras.update({
            where: { id: parseInt(caraId) },
            data: updateData,
          });
        });
      } catch (e: any) {
        res.status(400).json({ success: false, error: e?.message || 'No se pudo actualizar el circuito' });
        return;
      }

      if (reservasLiberadasUpd > 0 && currentCara.idquote) {
        await prisma.historial.create({
          data: {
            tipo: 'Campaña',
            ref_id: parseInt(currentCara.idquote) || 0,
            accion: `Liberación de reservas por cambio de ${motivoLiberacionUpd}`,
            fecha_hora: new Date(),
            detalles: JSON.stringify({ usuario: userName, origen: 'campaña', motivo: motivoLiberacionUpd, reservas_liberadas: reservasLiberadasUpd }),
          },
        });
      }

      // [APAGADO TEMPORAL 2026-05-07] Auto-reserva circuito digital al editar
      // cara en campañas — el equipo pidió tenerla deshabilitada por un rato.
      /*
      // Si cambió itemCode/fechas, re-reservar
      if (isCircuitoDigital(data.articulo) && currentCaraFull) {
        const fechasIguales = data.inicio_periodo && data.fin_periodo && currentCaraFull.inicio_periodo && currentCaraFull.fin_periodo
          && new Date(data.inicio_periodo).getTime() === new Date(currentCaraFull.inicio_periodo).getTime()
          && new Date(data.fin_periodo).getTime() === new Date(currentCaraFull.fin_periodo).getTime();
        const articuloIgual = (data.articulo || '') === (currentCaraFull.articulo || '');
        if (!fechasIguales || !articuloIgual) {
          await prisma.reservas.deleteMany({ where: { solicitudCaras_id: parseInt(caraId) } });
          try {
            const propuestaDB = await prisma.propuesta.findFirst({
              where: { id: parseInt(currentCara.idquote || '0') },
              select: { cliente_id: true },
            });
            const cotiTPCmpUpd = await prisma.$queryRawUnsafe<{ tipo_periodo: string | null }[]>(
              `SELECT tipo_periodo FROM cotizacion WHERE id_propuesta = ? LIMIT 1`,
              parseInt(currentCara.idquote || '0')
            );
            const tipoPeriodoCmpUpd = (cotiTPCmpUpd[0]?.tipo_periodo === 'mensual' ? 'mensual' : 'catorcena') as 'mensual' | 'catorcena';
            // Para BF: la cantidad real está en bonificacion (caras es 0)
            const tieneGrupoBfUpd = !!currentCaraFull?.grupo_rt_bf;
            const esBfArt = (data.articulo || '').toUpperCase().startsWith('BF') || (data.articulo || '').toUpperCase().startsWith('CF');
            const cantidadUpd = esBfArt
              ? (data.bonificacion ?? Number(currentCaraFull?.bonificacion || 0))
              : (data.caras ?? currentCaraFull?.caras ?? 0);
            await autoReservarCircuito({
              solicitudCaraId: parseInt(caraId),
              itemCode: data.articulo,
              clienteId: propuestaDB?.cliente_id || 0,
              calendarioId: null,
              fechaInicio: data.inicio_periodo ? new Date(data.inicio_periodo) : new Date(),
              fechaFin: data.fin_periodo ? new Date(data.fin_periodo) : new Date(),
              cantidad: tieneGrupoBfUpd && cantidadUpd > 0 ? cantidadUpd : undefined,
              tipoPeriodo: tipoPeriodoCmpUpd,
            });
          } catch (e: any) {
            res.status(400).json({ success: false, error: e?.message || 'Error al re-reservar circuito' });
            return;
          }
        } else if (currentCaraFull?.grupo_rt_bf) {
          // Mismas fechas + mismo articulo: solo cambió cantidad → redistribuir RT/BF
          try {
            await prisma.$transaction(async (tx) => {
              await redistribuirReservasCircuito(tx, parseInt(caraId));
            });
          } catch (e: any) {
            console.error('Error redistribuyendo reservas circuito:', e);
          }
        }
      }
      */

      // Propagate auth state to BF/RT pair in same grupo_rt_bf
      if (authFieldsChanged && currentCaraFull?.grupo_rt_bf) {
        await prisma.solicitudCaras.updateMany({
          where: { grupo_rt_bf: currentCaraFull.grupo_rt_bf, id: { not: parseInt(caraId) } },
          data: { autorizacion_dg, autorizacion_dcm },
        });
      }

      // Propagar a grupo masivo (campos no-temporales)
      if (data.aplicarAGrupo) {
        const grupoRow = await prisma.$queryRawUnsafe<{ grupo_masivo_id: number | null }[]>(
          `SELECT grupo_masivo_id FROM solicitudCaras WHERE id = ? LIMIT 1`,
          parseInt(caraId)
        );
        const grupoMasivoId = grupoRow[0]?.grupo_masivo_id;
        if (grupoMasivoId) {
          const setParts: string[] = [];
          const values: any[] = [];
          const addField = (col: string, val: any) => {
            if (val !== undefined && val !== null) { setParts.push(`${col} = ?`); values.push(val); }
          };
          addField('ciudad', data.ciudad);
          addField('estados', data.estados);
          addField('tipo', data.tipo);
          addField('flujo', data.flujo);
          addField('bonificacion', data.bonificacion);
          addField('caras', data.caras);
          addField('nivel_socioeconomico', data.nivel_socioeconomico);
          addField('formato', data.formato);
          addField('costo', data.costo);
          addField('tarifa_publica', data.tarifa_publica);
          addField('caras_flujo', data.caras_flujo);
          addField('caras_contraflujo', data.caras_contraflujo);
          addField('articulo', data.articulo);
          addField('descuento', data.descuento);
          if (setParts.length > 0) {
            const sql = `UPDATE solicitudCaras SET ${setParts.join(', ')} WHERE grupo_masivo_id = ? AND id <> ?`;
            await prisma.$executeRawUnsafe(sql, ...values, grupoMasivoId, parseInt(caraId));
          }
        }
      }

      // Registrar cambios en historial
      const refIdHistorial = parseInt(currentCara.idquote || caraId);
      await registrarCambiosCaras(refIdHistorial, 'campana', userName, beforeSnap, [parseInt(caraId)]);

      // Check for pending authorizations and create tasks if needed
      const idquote = currentCara.idquote || '';
      const autorizacion = await verificarCarasPendientes(idquote);
      if (autorizacion.tienePendientes && userId) {
        // Get solicitud_id from propuesta
        const propuesta = await prisma.propuesta.findUnique({
          where: { id: parseInt(idquote) },
          select: { solicitud_id: true }
        });

        if (propuesta?.solicitud_id) {
          await crearTareasAutorizacion(
            propuesta.solicitud_id,
            parseInt(idquote),
            userId,
            userName,
            autorizacion.pendientesDg,
            autorizacion.pendientesDcm,
            'campana',
            campanaId
          );
        }
      }
      // Reconciliar: si ya NO quedan caras pendientes, cerrar tareas de
      // autorización huérfanas (fantasmas) — ver reconciliarCierreTareasAutorizacion.
      if (userId) {
        await reconciliarCierreTareasAutorizacion(idquote, campanaId, autorizacion.pendientesDg, autorizacion.pendientesDcm);
      }

      // Build response message
      let mensaje = 'Circuito actualizado exitosamente';
      if (autorizacion.tienePendientes) {
        const totalPendientes = autorizacion.pendientesDg.length + autorizacion.pendientesDcm.length;
        mensaje = `Circuito actualizado. ${totalPendientes} circuito(s) requieren autorización.`;
      }

      // Versionado Vista Compartir (cambio de caras/bonificacion puede completar el circuito).
      await evaluarCompletadoSeguro(currentCara.idquote, {
        usuarioId: req.user?.userId, usuarioNombre: req.user?.nombre, origen: 'campana.updateCara',
      });

      res.json({
        success: true,
        data: cara,
        message: mensaje,
        autorizacion: {
          tienePendientes: autorizacion.tienePendientes,
          pendientesDg: autorizacion.pendientesDg.length,
          pendientesDcm: autorizacion.pendientesDcm.length
        }
      });
    } catch (error) {
      console.error('Error en updateCara:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar cara';
      res.status(500).json({ success: false, error: message });
    }
  }

  async createCara(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);
      const data = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';

      // [deferAuth] Durante la edición del borrador (modal), el front manda deferAuth=true
      // para poder agregar VARIOS circuitos sin que el candado 409 ni la creación de tareas
      // se disparen por circuitos recién agregados (que quedan 'pendiente'). La autorización
      // real se resuelve al Guardar (bulkUpdateCaras). Mismo mecanismo que propuestas.
      const deferAuth = data.deferAuth === true || data.deferAuth === 'true';

      // Bloqueo Ajuste Comercial: Tráfico no agrega circuitos mientras el asesor la tiene.
      const bloqueoACCreateCara = await bloqueoAjusteComercialCampana(prisma, campanaId, req.user?.rol);
      if (bloqueoACCreateCara) {
        res.status(403).json({ success: false, error: bloqueoACCreateCara });
        return;
      }

      // Validar fechas obligatorias.
      if (!data.inicio_periodo || !data.fin_periodo) {
        res.status(400).json({
          success: false,
          error: 'inicio_periodo y fin_periodo son obligatorios. Define las fechas del periodo de la cara antes de guardar.',
        });
        return;
      }

      // Validar tipo (Digital/Tradicional). Sin esto el back defaulteaba
      // silenciosamente a 'Tradicional' (caso 70739).
      if (!data.tipo || (data.tipo !== 'Digital' && data.tipo !== 'Tradicional')) {
        res.status(400).json({
          success: false,
          error: `El campo 'tipo' es obligatorio y debe ser 'Digital' o 'Tradicional' (recibido: ${data.tipo === undefined ? 'undefined' : `'${data.tipo}'`})`,
        });
        return;
      }

      // GUARD (caso 81357): una RT con bonificación SIEMPRE debe llevar su línea BF
      // aparte (par grupo_rt_bf). Rechazar crear una RT con bonificación "embebida"
      // (bonificacion>0 sin grupo_rt_bf): eso rompe el conteo de bonificadas y el
      // posteo (la bonif queda como número dentro de la RT, sin línea ni inventario).
      // No aplica a artículos que llevan la bonificación en sí mismos (BF/CF/CT) ni a
      // los que no admiten bonif (IM/IN/ESP/ES-). Solo en ALTA — el update se deja
      // libre para poder EDITAR caras legacy ya embebidas sin bloquearlas.
      {
        const artUpGuard = (data.articulo || '').toUpperCase();
        const esArtBonifOSinBonif =
          artUpGuard.startsWith('BF') || artUpGuard.startsWith('CF') ||
          artUpGuard.startsWith('CT') || artUpGuard.startsWith('IM') ||
          artUpGuard.startsWith('IN') || artUpGuard.startsWith('ESP') ||
          artUpGuard.startsWith('ES-');
        const bonifNumGuard = Number(data.bonificacion) || 0;
        if (!esArtBonifOSinBonif && bonifNumGuard > 0 && !data.grupo_rt_bf) {
          res.status(400).json({
            success: false,
            error: 'Una renta con bonificación debe crear su línea BF aparte (grupo_rt_bf). No se permite la bonificación embebida en la RT.',
          });
          return;
        }
      }

      // Obtener la campaña para conseguir el cotizacion_id/propuesta_id
      const campana = await prisma.campania.findFirst({
        where: { id: campanaId },
        select: { cotizacion_id: true }
      });

      if (!campana || !campana.cotizacion_id) {
        res.status(404).json({ success: false, error: 'Campaña no encontrada' });
        return;
      }

      // Obtener la propuesta asociada
      const cotizacion = await prisma.cotizacion.findFirst({
        where: { id: campana.cotizacion_id },
        select: { id_propuesta: true, tipo_periodo: true }
      });

      if (!cotizacion || !cotizacion.id_propuesta) {
        res.status(404).json({ success: false, error: 'Propuesta no encontrada para esta campaña' });
        return;
      }

      // Bloqueo: no permitir AGREGAR un circuito nuevo si la campaña ya tiene
      // circuito(s) con autorización de dirección pendiente (DG/DCM). Candado de
      // servidor — el front ya deshabilita el botón, esto evita saltarlo por API.
      //
      // EXCEPCIÓN pareja RT/BF: una bonificada crea su cara BF y su cara RT en la
      // misma acción (dos POST consecutivos con el mismo grupo_rt_bf; el front crea
      // la BF primero). La BF queda 'pendiente' y bloquearía a su propia pareja RT
      // con 409. Solo bloqueamos si hay pendientes que NO pertenezcan al par que se
      // está creando ahora (data.grupo_rt_bf).
      // [deferAuth] En borrador NO se aplica este candado: el asesor debe poder agregar
      // varios circuitos aunque los recién agregados queden 'pendiente' (badge informativo).
      const pendCmCr = deferAuth
        ? { tienePendientes: false, pendientesDg: [] as number[], pendientesDcm: [] as number[] }
        : await verificarCarasPendientes(cotizacion.id_propuesta.toString());
      if (pendCmCr.tienePendientes) {
        const grupoActualCr = data.grupo_rt_bf ? parseInt(data.grupo_rt_bf) : null;
        const idsPendientesCr = [...new Set([...pendCmCr.pendientesDg, ...pendCmCr.pendientesDcm])];
        let hayPendientesExternasCm = idsPendientesCr.length > 0;
        if (grupoActualCr != null && idsPendientesCr.length > 0) {
          const pendientesRowsCm = await prisma.solicitudCaras.findMany({
            where: { id: { in: idsPendientesCr } },
            select: { grupo_rt_bf: true },
          });
          // Externa = pendiente que no es de la pareja RT/BF que se crea ahora.
          hayPendientesExternasCm = pendientesRowsCm.some(c => c.grupo_rt_bf !== grupoActualCr);
        }
        if (hayPendientesExternasCm) {
          res.status(409).json({
            success: false,
            error: 'No se puede agregar un circuito: la campaña tiene circuito(s) pendientes de autorización de dirección (DG/DCM). Espera la aprobación o rechazo antes de agregar nuevos.',
          });
          return;
        }
      }

      // Get solicitud_id for task creation
      const propuesta = await prisma.propuesta.findUnique({
        where: { id: cotizacion.id_propuesta },
        select: { solicitud_id: true }
      });

      // Calculate authorization state — use BF pair's bonificacion for RT rows
      const artUpperCr = (data.articulo || '').toUpperCase();
      const isRtRowCr = !!data.grupo_rt_bf && !artUpperCr.startsWith('BF') && !artUpperCr.startsWith('CF');
      let bonificacionForAuthCr = data.bonificacion ? parseFloat(data.bonificacion) : 0;
      if (isRtRowCr) {
        const bfPairCr = await prisma.solicitudCaras.findFirst({
          where: { grupo_rt_bf: parseInt(data.grupo_rt_bf) },
          select: { bonificacion: true }
        });
        if (bfPairCr) bonificacionForAuthCr = Number(bfPairCr.bonificacion) || 0;
      }
      const estadoResult = await calcularEstadoAutorizacion({
        ciudad: data.ciudad,
        estado: data.estados,
        formato: data.formato || '',
        tipo: data.tipo,
        caras: data.caras ? parseInt(data.caras) : 0,
        bonificacion: bonificacionForAuthCr,
        costo: data.costo ? parseFloat(data.costo) : 0,
        tarifa_publica: data.tarifa_publica ? parseFloat(data.tarifa_publica) : 0,
        articulo: data.articulo || null,
        sap_database: await getSapDatabaseDePropuesta(cotizacion.id_propuesta),
      }, userId);

      // BF/CF/CT: conteo total a bonificacion; caras/flujo/contra = 0
      // (split de bonificadas es front-only — corrige CT-DIG al crear).
      const bonifOvCmCr = bonifCaraOverride(data.articulo, data.caras, data.bonificacion, data.caras_flujo, data.caras_contraflujo);

      const createData: any = {
        idquote: String(cotizacion.id_propuesta),
        ciudad: data.ciudad,
        estados: data.estados,
        tipo: data.tipo, // validado al inicio del handler (Digital/Tradicional)
        flujo: data.flujo,
        bonificacion: bonifOvCmCr ? bonifOvCmCr.bonificacion : data.bonificacion,
        caras: bonifOvCmCr ? bonifOvCmCr.caras : data.caras,
        nivel_socioeconomico: data.nivel_socioeconomico || '', // Demo: sin NSE
        formato: data.formato,
        costo: data.costo,
        tarifa_publica: data.tarifa_publica,
        caras_flujo: bonifOvCmCr ? bonifOvCmCr.caras_flujo : data.caras_flujo,
        caras_contraflujo: bonifOvCmCr ? bonifOvCmCr.caras_contraflujo : data.caras_contraflujo,
        articulo: data.articulo,
        descuento: data.descuento,
        autorizacion_dg: estadoResult.autorizacion_dg,
        autorizacion_dcm: estadoResult.autorizacion_dcm,
        // Horario diario solo para circuitos digitales (feature Horario inicio/fin).
        hora_inicio: data.tipo === 'Digital' ? normalizaHoraHHMM(data.hora_inicio) : null,
        hora_fin: data.tipo === 'Digital' ? normalizaHoraHHMM(data.hora_fin) : null,
        zona_mapa: normalizarZona(data.zona_mapa) ?? null,
        modo_tarifa: normalizarModoTarifa(data.modo_tarifa),
      };
      if (data.inicio_periodo) {
        // Anclar el periodo del sc a su catorcena real: si no, una cara CATORCENA
        // nace con `fin` inflado (fin de campaña) y el candado (getEspaciosBloqueados,
        // que filtra por sc.inicio_periodo/fin_periodo) la ve ocupada en varias
        // catorcenas. Mensual se respeta. Ver anclarPeriodoCatorcena.
        const _anc = await anclarPeriodoCatorcena(prisma, cotizacion.id_propuesta, data.inicio_periodo, data.fin_periodo || data.inicio_periodo);
        createData.inicio_periodo = _anc.inicio;
        createData.fin_periodo = _anc.fin;
      } else if (data.fin_periodo) {
        createData.fin_periodo = new Date(data.fin_periodo);
      }
      if (data.grupo_rt_bf) createData.grupo_rt_bf = data.grupo_rt_bf;

      const cara = await prisma.solicitudCaras.create({
        data: createData,
      });

      // [APAGADO TEMPORAL 2026-05-07] Auto-reserva circuito digital al crear
      // cara en campañas — el equipo pidió tenerla deshabilitada por un rato.
      /*
      // Si falla, rollback: borrar la cara.
      if (isCircuitoDigital(data.articulo)) {
        try {
          const propuestaDB = await prisma.propuesta.findUnique({
            where: { id: cotizacion.id_propuesta },
            select: { cliente_id: true },
          });
          // Para BF: la cantidad real está en bonificacion (caras es 0)
          const tieneGrupoBfNew = !!data.grupo_rt_bf;
          const esBfArtNew = (data.articulo || '').toUpperCase().startsWith('BF') || (data.articulo || '').toUpperCase().startsWith('CF');
          const cantidadNew = esBfArtNew
            ? (data.bonificacion !== undefined && data.bonificacion !== null ? data.bonificacion : 0)
            : (data.caras !== undefined && data.caras !== null ? data.caras : 0);
          await autoReservarCircuito({
            solicitudCaraId: cara.id,
            itemCode: data.articulo,
            clienteId: propuestaDB?.cliente_id || 0,
            calendarioId: null,
            fechaInicio: data.inicio_periodo ? new Date(data.inicio_periodo) : new Date(),
            fechaFin: data.fin_periodo ? new Date(data.fin_periodo) : new Date(),
            cantidad: tieneGrupoBfNew && cantidadNew > 0 ? cantidadNew : undefined,
            tipoPeriodo: cotizacion.tipo_periodo === 'mensual' ? 'mensual' : 'catorcena',
          });
        } catch (e: any) {
          console.error('[campanas createCara] Error auto-reservar circuito:', e?.message, e?.stack);
          await prisma.solicitudCaras.delete({ where: { id: cara.id } }).catch(() => {});
          res.status(400).json({ success: false, error: e?.message || 'Error al auto-reservar circuito' });
          return;
        }
      }
      */

      // Registrar nueva cara en historial
      // Demo: disponibilidad al agregar el circuito (Autoseleccionar / Elegir en el
      // mapa). En campaña lo elegido entra como vendido.
      let seleccionCircuito: Awaited<ReturnType<typeof reservarSelecciones>>[number] | null = null;
      const idsElegidos: number[] = Array.isArray(data?.inventario_ids)
        ? (data.inventario_ids as unknown[]).map(Number).filter((n) => Number.isFinite(n) && n > 0)
        : [];
      if (idsElegidos.length > 0) {
        const propSel = await prisma.propuesta.findUnique({ where: { id: cotizacion.id_propuesta }, select: { cliente_id: true } });
        const r = await reservarSelecciones(cotizacion.id_propuesta, Number(propSel?.cliente_id) || 0, new Map([[cara.id, idsElegidos]]), { vendido: true });
        seleccionCircuito = r[0] ?? null;
      }

      const { registrarCaraNueva } = await import('../utils/historialCaras');
      await registrarCaraNueva(cotizacion.id_propuesta, 'campana', userName, cara.id);

      // Mantener solicitud.presupuesto sincronizado (Jos 2026-11-10, ticket #516).
      // Las caras creadas desde campaña usan idquote = cotizacion.id_propuesta
      // = id de la solicitud original en QEB.
      void recalcularPresupuestoSolicitud(cotizacion.id_propuesta);

      // Create authorization tasks if the new cara needs approval.
      // [deferAuth] En borrador NO se crean tareas aquí: se difieren al Guardar
      // (bulkUpdateCaras las crea una sola vez). El badge Pend. es solo informativo.
      if (!deferAuth && (estadoResult.autorizacion_dg === 'pendiente' || estadoResult.autorizacion_dcm === 'pendiente')) {
        const pendientesDg = estadoResult.autorizacion_dg === 'pendiente' ? [cara.id] : [];
        const pendientesDcm = estadoResult.autorizacion_dcm === 'pendiente' ? [cara.id] : [];
        if (propuesta?.solicitud_id && userId) {
          await crearTareasAutorizacion(
            propuesta.solicitud_id,
            cotizacion.id_propuesta,
            userId,
            userName,
            pendientesDg,
            pendientesDcm,
            'campana',
            campanaId
          );
        }
      }

      let mensaje = 'Circuito creado exitosamente';
      if (estadoResult.autorizacion_dg === 'pendiente' || estadoResult.autorizacion_dcm === 'pendiente') {
        mensaje = 'Circuito creado. Requiere autorización antes de asignar inventario.';
      }

      // Versionado Vista Compartir: los circuitos digitales se auto-reservan al
      // crearse, asi que este alta puede dejar un circuito completo.
      await evaluarCompletadoSeguro(cotizacion?.id_propuesta, {
        usuarioId: req.user?.userId, usuarioNombre: req.user?.nombre, origen: 'campana.createCara',
      });

      res.json({
        success: true,
        // Con selección, el circuito queda con las caras que sí se reservaron.
        data: seleccionCircuito ? ((await prisma.solicitudCaras.findUnique({ where: { id: cara.id } })) ?? cara) : cara,
        seleccion: seleccionCircuito,
        message: mensaje,
      });
    } catch (error) {
      console.error('Error en createCara:', error);
      const message = error instanceof Error ? error.message : 'Error al crear cara';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Bulk update multiple solicitudCaras in a single transaction (1 task instead of N)
  async bulkUpdateCaras(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const userRol = req.user?.rol || '';

      // Bloqueo Edición Asesores — Estatus Ajuste CTO: un asesor comercial no puede
      // editar circuitos existentes mientras la campaña esté en "Ajuste CTO Cliente".
      if (esAsesorComercial(userRol)) {
        const campAjuste = await prisma.campania.findUnique({ where: { id: campanaId }, select: { status: true } });
        if (campAjuste?.status === 'Ajuste CTO Cliente') {
          res.status(403).json({ success: false, error: 'Los asesores comerciales no pueden editar circuitos mientras la campaña está en Ajuste CTO Cliente.' });
          return;
        }
      }

      const { caras: carasToUpdate } = req.body;

      if (!Array.isArray(carasToUpdate) || carasToUpdate.length === 0) {
        res.json({ success: true, data: [], message: 'No hay cambios que guardar' });
        return;
      }

      console.log(`[campanas.bulkUpdateCaras] Updating ${carasToUpdate.length} caras for campana ${id}`);

      // Snapshot antes de modificar para historial
      const { snapshotCaras, registrarCambiosCaras } = await import('../utils/historialCaras');
      const allCaraIds = carasToUpdate.map((item: { caraId: string | number }) => parseInt(String(item.caraId)));

      // Candado Tráfico (server-side): si Tráfico intenta cambiar tarifa/costo/caras
      // de CUALQUIER cara del batch, se rechaza TODO (nada se muta). Espejo del front.
      if (esTrafico(userRol)) {
        const actuales = await prisma.solicitudCaras.findMany({
          where: { id: { in: allCaraIds } },
          select: { id: true, tarifa_publica: true, costo: true, caras: true },
        });
        const mapActuales = new Map(actuales.map((c) => [c.id, c] as const));
        for (const item of carasToUpdate) {
          const cid = parseInt(String(item.caraId));
          const bloq = cambiosTarifaCostoProhibidos(userRol, item.data, mapActuales.get(cid));
          if (bloq.length) {
            logIntentoTrafico({ userId, userName }, cid, bloq, item.data, mapActuales.get(cid));
            res.status(403).json({ success: false, error: mensajeBloqueoTrafico(bloq) });
            return;
          }
        }
      }

      // Invariante RT (caras == flujo+contra): pre-pass ANTES de mutar nada. Un
      // cambio de split que no suma el total → 400 limpio (el catch general es 500).
      // El resultado normalizado se reusa en el loop (rtInvByCara).
      const rtInvByCara = new Map<number, { caras: number; caras_flujo: number; caras_contraflujo: number }>();
      {
        const actualesInv = await prisma.solicitudCaras.findMany({
          where: { id: { in: allCaraIds } },
          select: { id: true, articulo: true, caras: true, caras_flujo: true, caras_contraflujo: true },
        });
        const mapInv = new Map(actualesInv.map((c) => [c.id, c] as const));
        for (const item of carasToUpdate) {
          const cid = parseInt(String(item.caraId));
          const cur = mapInv.get(cid);
          const artEffInv = item.data.articulo ?? cur?.articulo;
          const inv = rtCarasInvariante(artEffInv, item.data, cur);
          if (inv && inv.ok === false) {
            res.status(400).json({ success: false, error: `Circuito ${cid}: ${inv.error}` });
            return;
          }
          if (inv && inv.ok) rtInvByCara.set(cid, { caras: inv.caras, caras_flujo: inv.caras_flujo, caras_contraflujo: inv.caras_contraflujo });
        }
      }

      const beforeSnap = await snapshotCaras(allCaraIds);

      // sap_database del origen (una sola vez): el tabulador UDC evalúa distinto.
      const propIdBulkCm = await prisma.$queryRawUnsafe<{ id_propuesta: number | null }[]>(
        `SELECT ct.id_propuesta FROM campania cm INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id WHERE cm.id = ? LIMIT 1`,
        campanaId
      );
      const sapDbAuthBulkCm = propIdBulkCm[0]?.id_propuesta
        ? await getSapDatabaseDePropuesta(Number(propIdBulkCm[0].id_propuesta))
        : null;

      // Pre-compute BF bonif map from batch for RT auth evaluation
      const bfBonifByGrupoBulk: Record<number, number> = {};
      for (const item of carasToUpdate) {
        const art = (item.data.articulo || '').toUpperCase();
        if ((art.startsWith('BF') || art.startsWith('CF')) && item.data.grupo_rt_bf) {
          bfBonifByGrupoBulk[parseInt(item.data.grupo_rt_bf)] = parseFloat(item.data.bonificacion || '0') || 0;
        }
      }

      // Run all updates in a single transaction.
      // Timeout extendido: con grupos masivos puede iterar 10+ caras,
      // cada una con evaluarAutorizacion + redistribuirReservasCircuito.
      let totalReservasLiberadas = 0;
      const motivosLiberacion = new Set<string>();
      const updatedCaras = await prisma.$transaction(async (tx) => {
        const results = [];
        // Grupos cuyas reservas se liberaron (periodo/artículo): se saltan
        // en el post-pass de redistribución (ya no tienen reservas activas).
        const gruposLiberados = new Set<number>();

        for (const item of carasToUpdate) {
          const { caraId, data } = item;

          // Get current cara to check if auth-affecting fields changed
          const currentCara = await tx.solicitudCaras.findUnique({ where: { id: parseInt(caraId) } });

          // Cambio de periodo o de ARTÍCULO con reservas: liberar el circuito
          // completo (cara + pareja RT/BF) y dejarlo en 0. El inventario reservado
          // pertenece al artículo/periodo anteriores y no puede arrastrarse.
          // Respeta candado APS (la helper lanza si el grupo tiene APS asignado).
          const periodoCambioBk = !!currentCara && (
            (!!data.inicio_periodo && (!currentCara.inicio_periodo || new Date(data.inicio_periodo).getTime() !== new Date(currentCara.inicio_periodo).getTime())) ||
            (!!data.fin_periodo && (!currentCara.fin_periodo || new Date(data.fin_periodo).getTime() !== new Date(currentCara.fin_periodo).getTime()))
          );
          const articuloCambioBk = !!currentCara && cambioTipoOperacion(currentCara.articulo, data.articulo);
          if (periodoCambioBk || articuloCambioBk) {
            const motivoBk = periodoCambioBk ? 'periodo' : 'artículo';
            const { liberadas } = await liberarReservasCircuitoPorEdicion(tx, parseInt(caraId), motivoBk);
            totalReservasLiberadas += liberadas;
            if (liberadas > 0) motivosLiberacion.add(motivoBk);
            if (currentCara?.grupo_rt_bf) gruposLiberados.add(currentCara.grupo_rt_bf);
          }

          // Decimales con toFixed(2) para evitar falsos positivos por precisión float.
          const decimalEqB = (a: unknown, b: unknown) =>
            parseFloat(String(a)).toFixed(2) === Number(b).toFixed(2);
          const authFieldsChanged = currentCara && (
            (data.caras !== undefined && parseInt(data.caras) !== currentCara.caras) ||
            (data.bonificacion !== undefined && !decimalEqB(data.bonificacion, currentCara.bonificacion)) ||
            (data.tarifa_publica !== undefined && !decimalEqB(data.tarifa_publica, currentCara.tarifa_publica)) ||
            (data.formato !== undefined && data.formato !== currentCara.formato) ||
            (data.tipo !== undefined && data.tipo !== currentCara.tipo) ||
            (data.articulo !== undefined && data.articulo !== currentCara.articulo) ||
            // Cambio de periodo tambien recalcula autorizacion (ver fix equivalente
            // en updateCara). Feedback Jos 2026-10-06 campania 81633.
            periodoCambioBk
          );

          let autorizacion_dg = currentCara?.autorizacion_dg || 'aprobado';
          let autorizacion_dcm = currentCara?.autorizacion_dcm || 'aprobado';

          // Recalcular si cambiaron campos de auth O si la cara venía rechazada / en corrección
          // (refresh/reenviar a autorización: resetea rechazado o corrección -> pendiente/aprobado).
          // 'correccion' = reenvío tras filtro DG (antes se transicionaba en
          // verificarCarasPendientes y se reventaba en cualquier consulta — caso 81406).
          const wasRejectedBulk = autorizacion_dg === 'rechazado' || autorizacion_dcm === 'rechazado' || autorizacion_dg === 'correccion';
          if (authFieldsChanged || wasRejectedBulk) {
            const artUpperBulk = ((data.articulo || currentCara?.articulo) || '').toUpperCase();
            const isRtRowBulk = !!(currentCara?.grupo_rt_bf) && !artUpperBulk.startsWith('BF') && !artUpperBulk.startsWith('CF');
            let bonificacionForAuthBulk = data.bonificacion ? parseFloat(data.bonificacion) : 0;
            if (isRtRowBulk) {
              const grupoId = currentCara!.grupo_rt_bf!;
              if (bfBonifByGrupoBulk[grupoId] !== undefined) {
                bonificacionForAuthBulk = bfBonifByGrupoBulk[grupoId];
              } else {
                const bfPairBulk = await tx.solicitudCaras.findFirst({
                  where: { grupo_rt_bf: grupoId, id: { not: parseInt(caraId) } },
                  select: { bonificacion: true }
                });
                if (bfPairBulk) bonificacionForAuthBulk = Number(bfPairBulk.bonificacion) || 0;
              }
            }
            const estadoResultCalcBulk = await calcularEstadoAutorizacion({
              ciudad: data.ciudad || undefined,
              estado: data.estados || undefined,
              formato: data.formato || '',
              tipo: data.tipo || undefined,
              caras: data.caras ? parseInt(data.caras) : 0,
              bonificacion: bonificacionForAuthBulk,
              costo: data.costo ? parseFloat(data.costo) : 0,
              tarifa_publica: data.tarifa_publica ? parseFloat(data.tarifa_publica) : 0,
              articulo: data.articulo || null,
              sap_database: sapDbAuthBulkCm,
            }, userId);
            // Direcciones Aprobadas: conservar aprobación si costo/caras no bajan.
            const effCostoBulkAuth = data.costo !== undefined && data.costo !== null ? parseFloat(data.costo) : Number(currentCara?.costo || 0);
            const effCarasBulkAuth = data.caras !== undefined && data.caras !== null ? parseInt(data.caras) : Number(currentCara?.caras || 0);
            const estadoResult = conservarAprobacionSiIncrementa(
              estadoResultCalcBulk,
              { autorizacion_dg: currentCara?.autorizacion_dg, autorizacion_dcm: currentCara?.autorizacion_dcm, costo: Number(currentCara?.costo || 0), caras: Number(currentCara?.caras || 0) },
              { costo: effCostoBulkAuth, caras: effCarasBulkAuth, tarifa_publica: data.tarifa_publica !== undefined && data.tarifa_publica !== null ? parseFloat(data.tarifa_publica) : Number(currentCara?.tarifa_publica || 0) }
            );
            autorizacion_dg = estadoResult.autorizacion_dg;
            autorizacion_dcm = estadoResult.autorizacion_dcm;
          }

          // BF/CF/CT: conteo total a bonificacion; caras/flujo/contra = 0.
          const effArtCmBk = data.articulo ?? currentCara?.articulo;
          const effCarasCmBk = data.caras !== undefined && data.caras !== null ? data.caras : currentCara?.caras;
          const effBonifCmBk = data.bonificacion !== undefined && data.bonificacion !== null ? data.bonificacion : currentCara?.bonificacion;
          const effCfCmBk = data.caras_flujo !== undefined && data.caras_flujo !== null ? data.caras_flujo : currentCara?.caras_flujo;
          const effCcCmBk = data.caras_contraflujo !== undefined && data.caras_contraflujo !== null ? data.caras_contraflujo : currentCara?.caras_contraflujo;
          const bonifOvCmBk = bonifCaraOverride(effArtCmBk, effCarasCmBk as any, effBonifCmBk as any, effCfCmBk as any, effCcCmBk as any);
          // Invariante RT ya validado/normalizado en el pre-pass.
          const rtInvCmBk = bonifOvCmBk ? undefined : rtInvByCara.get(parseInt(caraId));

          // En bulk update: preservar tipo actual si el front no lo manda.
          // NO defaultear a 'Tradicional'. Si manda valor, validar.
          if (data.tipo !== undefined && data.tipo !== '' && data.tipo !== 'Digital' && data.tipo !== 'Tradicional') {
            throw new Error(`Cara ${caraId}: el campo 'tipo' debe ser 'Digital' o 'Tradicional' (recibido: '${data.tipo}')`);
          }
          const tipoFinalBulk = (data.tipo === undefined || data.tipo === '' || data.tipo === null)
            ? currentCara?.tipo
            : data.tipo;

          const updateData: any = {
            ciudad: data.ciudad,
            estados: data.estados,
            tipo: tipoFinalBulk,
            flujo: data.flujo,
            bonificacion: bonifOvCmBk ? bonifOvCmBk.bonificacion : data.bonificacion,
            caras: bonifOvCmBk ? bonifOvCmBk.caras : (rtInvCmBk ? rtInvCmBk.caras : data.caras),
            nivel_socioeconomico: data.nivel_socioeconomico,
            formato: data.formato,
            costo: data.costo,
            tarifa_publica: data.tarifa_publica,
            caras_flujo: bonifOvCmBk ? bonifOvCmBk.caras_flujo : (rtInvCmBk ? rtInvCmBk.caras_flujo : data.caras_flujo),
            caras_contraflujo: bonifOvCmBk ? bonifOvCmBk.caras_contraflujo : (rtInvCmBk ? rtInvCmBk.caras_contraflujo : data.caras_contraflujo),
            articulo: data.articulo,
            descuento: data.descuento,
            autorizacion_dg,
            autorizacion_dcm,
          };
          // Horario digital (bulk): undefined = no tocar; Tradicional limpia a null.
          updateData.hora_inicio = tipoFinalBulk === 'Tradicional'
            ? null
            : (data.hora_inicio === undefined ? undefined : normalizaHoraHHMM(data.hora_inicio));
          updateData.hora_fin = tipoFinalBulk === 'Tradicional'
            ? null
            : (data.hora_fin === undefined ? undefined : normalizaHoraHHMM(data.hora_fin));
          updateData.zona_mapa = normalizarZona(data.zona_mapa);
          if (data.modo_tarifa !== undefined) updateData.modo_tarifa = normalizarModoTarifa(data.modo_tarifa);
          if (data.inicio_periodo) {
            // Anclar periodo del sc a su catorcena (bulk). Ver anclarPeriodoCatorcena.
            const _anc = await anclarPeriodoCatorcena(prisma, currentCara?.idquote, data.inicio_periodo, data.fin_periodo || data.inicio_periodo);
            updateData.inicio_periodo = _anc.inicio;
            updateData.fin_periodo = _anc.fin;
          } else if (data.fin_periodo) {
            updateData.fin_periodo = new Date(data.fin_periodo);
          }
          if (data.grupo_rt_bf !== undefined) updateData.grupo_rt_bf = data.grupo_rt_bf || null;

          const updatedCara = await tx.solicitudCaras.update({
            where: { id: parseInt(caraId) },
            data: updateData,
          });

          results.push(updatedCara);
        }

        // Post-pass: propagate RT auth state to BF pairs within each grupo_rt_bf
        const gruposProcessed = new Set<number>();
        for (const result of results) {
          if (!result.grupo_rt_bf || gruposProcessed.has(result.grupo_rt_bf)) continue;
          gruposProcessed.add(result.grupo_rt_bf);
          const artUp = (result.articulo || '').toUpperCase();
          if (!artUp.startsWith('BF') && !artUp.startsWith('CF')) {
            // This is the RT row — propagate its auth to the BF pair
            await tx.solicitudCaras.updateMany({
              where: { grupo_rt_bf: result.grupo_rt_bf, id: { not: result.id } },
              data: { autorizacion_dg: result.autorizacion_dg || 'aprobado', autorizacion_dcm: result.autorizacion_dcm || 'aprobado' },
            });
          }
        }

        // Post-pass: redistribuir reservas RT/BF para circuitos digitales
        const gruposRedistribuidos = new Set<number>();
        for (const result of results) {
          if (!result.grupo_rt_bf || gruposRedistribuidos.has(result.grupo_rt_bf)) continue;
          if (gruposLiberados.has(result.grupo_rt_bf)) continue; // reservas liberadas por cambio de periodo
          if (!isCircuitoDigital(result.articulo || '')) continue;
          gruposRedistribuidos.add(result.grupo_rt_bf);
          try {
            await redistribuirReservasCircuito(tx, result.id);
          } catch (e) {
            console.error('[campanas.bulkUpdateCaras] Error redistribuyendo reservas circuito:', e);
          }
        }

        return results;
      }, { maxWait: 15000, timeout: 60000 });

      // Registrar cambios en historial
      const firstCaraForRef = await prisma.solicitudCaras.findUnique({ where: { id: allCaraIds[0] }, select: { idquote: true } });
      const refIdHist = parseInt(firstCaraForRef?.idquote || '0');
      if (refIdHist) await registrarCambiosCaras(refIdHist, 'campana', userName, beforeSnap, allCaraIds);

      // Recalcular solicitud.presupuesto para la solicitud afectada
      // (Jos 2026-11-10, ticket #516). En campañas todas las caras editadas
      // pertenecen a una misma propuesta/solicitud (idquote compartido).
      if (firstCaraForRef?.idquote) {
        void recalcularPresupuestoSolicitud(firstCaraForRef.idquote);
      }

      // Historial: reservas liberadas por cambio de periodo y/o de artículo
      if (totalReservasLiberadas > 0 && refIdHist) {
        const motivosTxt = [...motivosLiberacion].join(' y ') || 'periodo';
        await prisma.historial.create({
          data: {
            tipo: 'Campaña',
            ref_id: refIdHist,
            accion: `Liberación de reservas por cambio de ${motivosTxt}`,
            fecha_hora: new Date(),
            detalles: JSON.stringify({ usuario: userName, origen: 'campaña', motivo: motivosTxt, reservas_liberadas: totalReservasLiberadas }),
          },
        });
      }

      // After ALL updates: get idquote from first cara to check pending authorizations ONCE
      const firstCara = await prisma.solicitudCaras.findUnique({
        where: { id: parseInt(carasToUpdate[0].caraId) },
        select: { idquote: true }
      });
      const idquote = firstCara?.idquote || '';

      const autorizacion = await verificarCarasPendientes(idquote);
      if (autorizacion.tienePendientes && userId) {
        const propuesta = await prisma.propuesta.findUnique({
          where: { id: parseInt(idquote) },
          select: { solicitud_id: true }
        });

        if (propuesta?.solicitud_id) {
          await crearTareasAutorizacion(
            propuesta.solicitud_id,
            parseInt(idquote),
            userId,
            userName,
            autorizacion.pendientesDg,
            autorizacion.pendientesDcm,
            'campana',
            campanaId
          );
        }
      }
      // Reconciliar: cerrar tareas de autorización huérfanas si ya no hay pendientes.
      if (userId) {
        await reconciliarCierreTareasAutorizacion(idquote, campanaId, autorizacion.pendientesDg, autorizacion.pendientesDcm);
      }

      let mensaje = `${updatedCaras.length} circuito(s) actualizados exitosamente`;
      if (autorizacion.tienePendientes) {
        const totalPendientes = autorizacion.pendientesDg.length + autorizacion.pendientesDcm.length;
        mensaje = `${updatedCaras.length} circuito(s) actualizados. ${totalPendientes} requieren autorización.`;
      }

      console.log(`[campanas.bulkUpdateCaras] Done. ${updatedCaras.length} updated, pendientes: ${autorizacion.tienePendientes}`);

      // Versionado Vista Compartir: la edicion masiva redistribuye reservas de
      // circuito, asi que puede dejar circuitos completos.
      await evaluarCompletadoSeguro(idquote, {
        usuarioId: req.user?.userId, usuarioNombre: req.user?.nombre, origen: 'campana.bulkUpdateCaras',
      });

      res.json({
        success: true,
        data: updatedCaras,
        message: mensaje,
        autorizacion: {
          tienePendientes: autorizacion.tienePendientes,
          pendientesDg: autorizacion.pendientesDg.length,
          pendientesDcm: autorizacion.pendientesDcm.length
        }
      });
    } catch (error) {
      console.error('Error in campanas.bulkUpdateCaras:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar caras en lote';
      res.status(500).json({ success: false, error: message });
    }
  }

  async deleteCara(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { caraId } = req.params;
      const id = parseInt(caraId);
      const eliminarGrupo = req.query.eliminarGrupo === 'true' || req.body?.eliminarGrupo === true;

      // Bloqueo Ajuste Comercial: Tráfico no elimina circuitos mientras el asesor
      // la tiene. OJO: aquí `id` es la CARA — la campaña viene en req.params.id.
      const bloqueoACDelCara = await bloqueoAjusteComercialCampana(prisma, parseInt(req.params.id), req.user?.rol);
      if (bloqueoACDelCara) {
        res.status(403).json({ success: false, error: bloqueoACDelCara });
        return;
      }

      let idsToDelete: number[] = [id];
      if (eliminarGrupo) {
        const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(
          `SELECT s2.id FROM solicitudCaras s1
             INNER JOIN solicitudCaras s2 ON s2.grupo_masivo_id = s1.grupo_masivo_id
            WHERE s1.id = ? AND s1.grupo_masivo_id IS NOT NULL`,
          id
        );
        if (rows.length > 0) idsToDelete = rows.map(r => Number(r.id));
      }

      // Cara-ids adicionales (ej. la pareja RT/BF) → una sola solicitud de auth.
      const caraIdsAdicionales = Array.isArray(req.body?.caraIdsAdicionales)
        ? req.body.caraIdsAdicionales.map((x: any) => parseInt(x)).filter((n: number) => !isNaN(n))
        : [];
      if (caraIdsAdicionales.length > 0) {
        idsToDelete = Array.from(new Set([...idsToDelete, ...caraIdsAdicionales]));
      }

      // Info para historial antes de eliminar
      const carasParaHistorial = await prisma.solicitudCaras.findMany({
        where: { id: { in: idsToDelete } },
        select: { id: true, idquote: true, articulo: true, formato: true },
      });
      // Feedback 2026-08-13: si alguna reserva del circuito tiene APS asignado,
      // NO se permite eliminar (independiente de lo que muestre el front).
      // El bote de basura del modal ya oculta este caso, pero blindamos backend.
      const apsAsignados = await prisma.reservas.findMany({
        where: { solicitudCaras_id: { in: idsToDelete }, deleted_at: null, APS: { not: null } },
        select: { id: true, APS: true },
      });
      if (apsAsignados.length > 0) {
        const apsList = Array.from(new Set(apsAsignados.map(r => r.APS).filter(Boolean)));
        res.status(400).json({
          success: false,
          error: `No se puede eliminar: el circuito tiene ${apsAsignados.length} reserva(s) con ODC asignada (${apsList.join(', ')}). Cancela la ODC antes de eliminar.`,
        });
        return;
      }

      // Bypass de autorización (uso INTERNO: reemplazo de par BF en edición). Borra
      // al momento — mismo efecto que antes. El borrado normal del usuario NO lo pasa.
      // Demo: sin autorización de eliminación, todo borrado es directo.
      const sinAutorizacion = !AUTORIZACION_ELIMINACION_HABILITADA
        || req.query.sinAutorizacion === 'true' || req.body?.sinAutorizacion === true;
      if (sinAutorizacion) {
        const r = await ejecutarEliminacionCarasCampana(idsToDelete, req.user?.nombre || 'Usuario');
        res.json({ success: true, message: 'Cara eliminada', eliminadas: r.eliminadas });
        return;
      }

      // [Autorización de Eliminación — SOLO campañas] En vez de borrar al instante,
      // se crea una tarea de autorización (Filtro Gerente Comercial → DG, como las
      // autorizaciones normales de DG). La cara y sus reservas quedan INTACTAS
      // (inventario sigue ocupado) hasta que DG apruebe (se borra) o rechace (no).
      const campaniaId = parseInt(req.params.id);
      const idquote = carasParaHistorial[0]?.idquote;
      const propuestaId = idquote ? parseInt(idquote) : NaN;
      if (!campaniaId || isNaN(propuestaId)) {
        res.status(400).json({ success: false, error: 'No se pudo resolver la campaña/propuesta del circuito' });
        return;
      }
      const propuesta = await prisma.propuesta.findUnique({ where: { id: propuestaId }, select: { solicitud_id: true } });
      const solicitudId = propuesta?.solicitud_id || 0;

      const resumen = carasParaHistorial
        .map(c => `${c.articulo || ''} ${c.formato || ''}`.trim())
        .filter(Boolean)
        .join(', ');
      // Nota de ELIMINACIÓN (por qué se borra) — la escribe el solicitante y viaja
      // en la tarea para que la vea el Gerente (filtro) y DG.
      const motivoEliminacion = typeof req.body?.motivoEliminacion === 'string' ? req.body.motivoEliminacion : undefined;
      const solicitud = await crearAutorizacionEliminacionCampana({
        campaniaId,
        propuestaId,
        solicitudId,
        caraIds: idsToDelete,
        solicitanteNombre: req.user?.nombre || 'Usuario',
        resumen: resumen ? `Circuitos: ${resumen}` : undefined,
        motivo: motivoEliminacion,
      });

      res.json({
        success: true,
        requiereAutorizacion: true,
        message: solicitud.tipo === 'existente'
          ? 'Ya existe una solicitud de eliminación pendiente para este circuito.'
          : 'Solicitud de eliminación enviada a autorización de Gerencia.',
        tareaId: solicitud.tareaId,
        caras: solicitud.caras,
      });
    } catch (error) {
      console.error('Error en deleteCara:', error);
      const message = error instanceof Error ? error.message : 'Error al eliminar cara';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Obtener el archivo (arte) de una reserva por su ID
   * Devuelve el contenido de rsv.archivo (base64 o URL)
   */
  async getReservaArchivo(req: AuthRequest, res: Response): Promise<void> {
    try {
      const reservaId = parseInt(req.params.reservaId);
      if (isNaN(reservaId)) {
        res.status(400).json({ success: false, error: 'ID de reserva inválido' });
        return;
      }

      const result = await prisma.$queryRawUnsafe<{ archivo: string | null }[]>(
        `SELECT archivo FROM reservas WHERE id = ? LIMIT 1`,
        reservaId
      );

      if (!result || result.length === 0) {
        res.status(404).json({ success: false, error: 'Reserva no encontrada' });
        return;
      }

      res.json({
        success: true,
        data: { archivo: result[0].archivo },
      });
    } catch (error) {
      console.error('Error en getReservaArchivo:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener archivo de reserva';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Asignar artes tradicionales (múltiples imágenes con notas obligatorias)
   */
  async assignArteTradicional(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { reservaIds, archivos, markInstalado, instalacionMode, idAsignadoOperaciones, asignadoOperaciones } = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const campanaId = parseInt(id);

      if (!reservaIds || !Array.isArray(reservaIds) || reservaIds.length === 0) {
        res.status(400).json({ success: false, error: 'Se requiere un array de reservaIds' });
        return;
      }

      if (!archivos || !Array.isArray(archivos) || archivos.length === 0) {
        res.status(400).json({ success: false, error: 'Se requiere un array de archivos con notas' });
        return;
      }

      // Validar que cada archivo tenga nota
      for (const a of archivos) {
        if (!a.archivo || !a.nota || typeof a.nota !== 'string' || a.nota.trim() === '') {
          res.status(400).json({ success: false, error: 'Cada archivo debe tener una nota obligatoria' });
          return;
        }
      }

      // Obtener grupo_completo_id de las reservas seleccionadas
      const placeholders = reservaIds.map(() => '?').join(',');
      const gruposQuery = `
        SELECT DISTINCT grupo_completo_id
        FROM reservas
        WHERE id IN (${placeholders})
        AND grupo_completo_id IS NOT NULL
      `;
      const grupos = await prisma.$queryRawUnsafe<{ grupo_completo_id: number }[]>(gruposQuery, ...reservaIds);
      const grupoIds = grupos.map(g => g.grupo_completo_id);

      // Expandir a todas las reservas del grupo
      let allReservaIds = [...reservaIds];
      if (grupoIds.length > 0) {
        const grupoPlaceholders = grupoIds.map(() => '?').join(',');
        const grupoReservasQuery = `SELECT id FROM reservas WHERE grupo_completo_id IN (${grupoPlaceholders})`;
        const grupoReservas = await prisma.$queryRawUnsafe<{ id: number }[]>(grupoReservasQuery, ...grupoIds);
        allReservaIds = [...new Set([...allReservaIds, ...grupoReservas.map(r => r.id)])];
      }

      // Eliminar registros anteriores de artes_tradicionales para estas reservas
      const deleteOldQuery = `DELETE FROM artes_tradicionales WHERE id_reserva IN (${allReservaIds.map(() => '?').join(',')})`;
      await prisma.$executeRawUnsafe(deleteOldQuery, ...allReservaIds);

      // Insertar cada archivo con su nota para cada reserva (skip duplicates)
      const savedFiles: string[] = [];
      const insertedPairs = new Set<string>();
      for (const archivo of archivos) {
        const { archivo: archivoUrl, nota, spot, nombre_arte, estatus_operaciones, nombre_generico, cantidad_inicial } = archivo;

        // Asegurar que el archivo está almacenado
        const archivoFinal = await ensureStoredFileUrl(
          archivoUrl,
          `qeb/campana-${campanaId}/artes`,
          'image'
        );
        savedFiles.push(archivoFinal);

        const nombreArteVal = (nombre_arte && String(nombre_arte).trim()) || null;
        const estatusOpVal = (estatus_operaciones && String(estatus_operaciones).trim()) || null;
        const nombreGenericoVal = (nombre_generico && String(nombre_generico).trim()) || null;
        for (const reservaId of allReservaIds) {
          const pairKey = `${reservaId}:${archivoFinal}`;
          if (insertedPairs.has(pairKey)) continue;
          insertedPairs.add(pairKey);
          await prisma.$executeRawUnsafe(`
            INSERT INTO artes_tradicionales (id_reserva, archivo, nota, spot, nombre_arte, estatus_operaciones, nombre_generico)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `, reservaId, archivoFinal, nota.trim(), spot || 1, nombreArteVal, estatusOpVal, nombreGenericoVal);
        }

        // Biblioteca persistente: guardar el arte aunque luego se desasigne de
        // todos los inventarios. Idempotente por (campania_id, archivo): si ya
        // existe actualiza los metadatos.
        await prisma.$executeRawUnsafe(`
          INSERT INTO biblioteca_artes (campania_id, archivo, tipo, nombre_arte, nota, estatus_operaciones, nombre_generico, created_by_id)
          VALUES (?, ?, 'tradicional', ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            nombre_arte = COALESCE(VALUES(nombre_arte), nombre_arte),
            nota = COALESCE(VALUES(nota), nota),
            estatus_operaciones = COALESCE(VALUES(estatus_operaciones), estatus_operaciones),
            nombre_generico = COALESCE(VALUES(nombre_generico), nombre_generico)
        `, campanaId, archivoFinal, nombreArteVal, nota.trim(), estatusOpVal, nombreGenericoVal, userId || null);

        // Alta inicial del almacen si el usuario capturo cantidad en el modal
        // de carga (feedback Jos 2026-11-05 — fase 1 cierre). Se omite si
        // cantidad_inicial no viene o es 0. Idempotente por tarea = null:
        // revisa si ya hay una alta_inicial previa para este arte, si no, la
        // crea. Asi reimprimir el modal con el mismo archivo no duplica.
        const cantInicial = Number(cantidad_inicial);
        if (Number.isFinite(cantInicial) && cantInicial > 0) {
          try {
            const biblio = await prisma.biblioteca_artes.findUnique({
              where: { campania_id_archivo: { campania_id: campanaId, archivo: archivoFinal } },
              select: { id: true },
            });
            if (biblio) {
              const yaAlta = await prisma.almacen_artes_movimientos.findFirst({
                where: { biblioteca_artes_id: biblio.id, tipo: 'alta_inicial' },
                select: { id: true },
              });
              if (!yaAlta) {
                await registrarMovimiento(prisma, {
                  biblioteca_artes_id: biblio.id,
                  campania_id: campanaId,
                  tipo: 'alta_inicial',
                  cantidad: cantInicial,
                  usuario_id: userId ?? null,
                  usuario_nombre: userName,
                  nota: 'Alta inicial al cargar el arte en el Versionario',
                });
              }
            }
          } catch (errAlm) {
            console.error('Almacen Artes alta_inicial fallo (no bloquea):', errAlm);
          }
        }
      }

      // Actualizar reservas.archivo con la primera imagen (para fallback y preview)
      const firstFileUrl = savedFiles[0] || '';
      const updateReservasQuery = `
        UPDATE reservas
        SET archivo = ?, arte_aprobado = 'Pendiente'
        WHERE id IN (${allReservaIds.map(() => '?').join(',')})
      `;
      await prisma.$executeRawUnsafe(updateReservasQuery, firstFileUrl, ...allReservaIds);

      // Registrar en historial
      const campana = await prisma.campania.findUnique({ where: { id: campanaId }, select: CAMPANIA_SAFE_SELECT });
      if (campana?.cotizacion_id) {
        const cotizacion = await prisma.cotizacion.findUnique({ where: { id: campana.cotizacion_id } });
        if (cotizacion?.id_propuesta) {
          await prisma.historial.create({
            data: {
              tipo: 'Arte Tradicional',
              ref_id: cotizacion.id_propuesta,
              accion: 'Asignación',
              fecha_hora: new Date(),
              detalles: `${userName} asignó ${archivos.length} arte(s) tradicional(es) a ${allReservaIds.length} reserva(s)`,
            },
          });
        }
      }

      // Auto-instalación cuando alguno de los artes tradicionales venía de
      // biblioteca ya instalado en otro inventario. Modo controla destino.
      if (markInstalado === true) {
        try {
          const mode: 'instalado' | 'rotacion' = instalacionMode === 'rotacion' ? 'rotacion' : 'instalado';
          await markReservasComoInstaladas({
            campanaId,
            reservaIds: allReservaIds.map((n: any) => Number(n)).filter((n: number) => Number.isFinite(n)),
            userId,
            userName,
            mode,
            idAsignado: idAsignadoOperaciones,
            asignado: asignadoOperaciones,
          });
        } catch (errMark) {
          console.error('assignArteTradicional: markReservasComoInstaladas falló:', errMark);
        }
      }

      res.json({
        success: true,
        data: {
          message: `Arte tradicional asignado: ${archivos.length} archivo(s) a ${allReservaIds.length} reserva(s)`,
          affected: allReservaIds.length,
          files: savedFiles,
          marked_instalado: markInstalado === true,
        },
      });

      // Emitir evento WebSocket
      emitToCampana(campanaId, SOCKET_EVENTS.ARTE_SUBIDO, {
        campanaId,
        reservaIds: allReservaIds,
        tipo: 'tradicional',
        usuario: userName,
        archivosCount: archivos.length,
      });
    } catch (error) {
      console.error('Error en assignArteTradicional:', error);
      const message = error instanceof Error ? error.message : 'Error al asignar arte tradicional';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Obtener artes tradicionales de una o varias reservas
   * Con fallback a reservas.archivo para campañas existentes
   */
  async getArtesTradicionales(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { reservaId } = req.params;

      // Soportar múltiples reserva IDs separados por coma
      const reservaIds = reservaId.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id));

      if (reservaIds.length === 0) {
        res.status(400).json({ success: false, error: 'ID de reserva inválido' });
        return;
      }

      const placeholders = reservaIds.map(() => '?').join(',');
      const artes = await prisma.$queryRawUnsafe<{
        id: number;
        id_reserva: number;
        archivo: string;
        nota: string;
        spot: number;
        created_at: Date;
        nombre_arte: string | null;
        estatus_operaciones: string | null;
        nombre_generico: string | null;
      }[]>(`
        SELECT DISTINCT archivo, nota, MIN(id) as id, MIN(id_reserva) as id_reserva, spot,
               MIN(created_at) as created_at, MAX(nombre_arte) as nombre_arte, MAX(estatus_operaciones) as estatus_operaciones,
               MAX(nombre_generico) as nombre_generico
        FROM artes_tradicionales
        WHERE id_reserva IN (${placeholders})
        GROUP BY archivo, nota, spot
        ORDER BY spot ASC
      `, ...reservaIds);

      if (artes.length > 0) {
        res.json({
          success: true,
          data: artes.map(a => ({
            id: a.id,
            idReserva: a.id_reserva,
            archivo: a.archivo,
            nota: a.nota,
            spot: a.spot,
            createdAt: a.created_at,
            nombre_arte: a.nombre_arte || null,
            estatus_operaciones: a.estatus_operaciones || null,
            nombre_generico: a.nombre_generico || null,
          })),
        });
        return;
      }

      // Fallback: si no hay registros en artes_tradicionales, usar reservas.archivo
      const fallback = await prisma.$queryRawUnsafe<{ id: number; archivo: string | null }[]>(
        `SELECT id, archivo FROM reservas WHERE id IN (${placeholders}) AND archivo IS NOT NULL AND archivo != '' LIMIT 1`,
        ...reservaIds
      );

      if (fallback.length > 0 && fallback[0].archivo) {
        res.json({
          success: true,
          data: [{
            id: 0,
            idReserva: fallback[0].id,
            archivo: fallback[0].archivo,
            nota: '',
            spot: 1,
            createdAt: null,
          }],
        });
        return;
      }

      res.json({ success: true, data: [] });
    } catch (error) {
      console.error('Error en getArtesTradicionales:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener artes tradicionales';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Obtener resumen de archivos tradicionales por reserva para toda la campaña
   */
  async getTradicionalFileSummaries(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campanaId = parseInt(id);

      if (isNaN(campanaId)) {
        res.status(400).json({ success: false, error: 'ID de campaña inválido' });
        return;
      }

      // COUNT(DISTINCT archivo): hay reservas con filas duplicadas en
      // artes_tradicionales (mismo archivo/spot/nota insertados >1 vez por
      // flujos antiguos sin DELETE previo). El badge del thumbnail mostraba
      // "2" para reservas con un solo arte real. La galeria que abre al
      // clickear ya deduplicaba (por eso mostraba "1 arte"), pero el badge
      // no — ahora ambos coinciden.
      const summaries = await prisma.$queryRaw<{
        id_reserva: number;
        total_archivos: number;
        first_nota: string | null;
      }[]>`
        SELECT
          at2.id_reserva,
          COUNT(DISTINCT at2.archivo) as total_archivos,
          SUBSTRING(MIN(at2.nota), 1, 80) as first_nota
        FROM artes_tradicionales at2
        INNER JOIN reservas r ON r.id = at2.id_reserva
        INNER JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
        INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
        INNER JOIN campania cm ON cm.cotizacion_id = ct.id
        WHERE cm.id = ${campanaId}
        GROUP BY at2.id_reserva
      `;

      res.json({
        success: true,
        data: summaries.map(s => ({
          idReserva: Number(s.id_reserva),
          totalArchivos: Number(s.total_archivos),
          firstNota: s.first_nota || '',
        })),
      });
    } catch (error) {
      console.error('Error en getTradicionalFileSummaries:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener resumen de artes tradicionales';
      res.status(500).json({ success: false, error: message });
    }
  }
  /**
   * Batch: obtener resumen (inversión, circuitos, bonificación, caras netas) por campaña+catorcena.
   * 1 sola query reemplaza 720 requests individuales.
   * POST /campanas/batch-inversiones  body: { ids: number[] }
   */
  async getBatchInversiones(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { ids } = req.body;
      if (!Array.isArray(ids) || ids.length === 0) {
        res.json({ success: true, data: {} });
        return;
      }

      const campanaIds = ids.map(Number).filter(id => Number.isFinite(id));
      if (campanaIds.length === 0) {
        res.json({ success: true, data: {} });
        return;
      }

      const placeholders = campanaIds.map(() => '?').join(', ');

      const query = `
        SELECT
          cm.id AS campania_id,
          cat.numero_catorcena,
          cat.año AS anio_catorcena,
          COALESCE(SUM(COALESCE(sc.tarifa_publica, i.tarifa_publica, 0)), 0) AS inversion,
          COUNT(DISTINCT COALESCE(rsv.grupo_completo_id, rsv.id)) AS circuitos,
          SUM(CASE WHEN COALESCE(sc.tarifa_publica, 0) = 0 OR COALESCE(sc.bonificacion, 0) > 0 THEN 1 ELSE 0 END) AS bonificadas,
          COUNT(*) AS total_caras
        FROM campania cm
          INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
          INNER JOIN solicitudCaras sc ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL
          INNER JOIN espacio_inventario epIn ON epIn.id = rsv.inventario_id
          INNER JOIN inventarios i ON i.id = epIn.inventario_id
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE cm.id IN (${placeholders})
          AND rsv.APS IS NOT NULL
          AND rsv.APS > 0
        GROUP BY cm.id, cat.numero_catorcena, cat.año
      `;

      const rows = await prisma.$queryRawUnsafe<Array<{
        campania_id: number;
        numero_catorcena: number | null;
        anio_catorcena: number | null;
        inversion: bigint | number;
        circuitos: bigint | number;
        bonificadas: bigint | number;
        total_caras: bigint | number;
      }>>(query, ...campanaIds);

      // Agrupar: { campania_id: { "catNum:catAnio": { inversion, circuitos, bonificadas, carasNetas }, total: {...} } }
      const result: Record<number, Record<string, { inversion: number; circuitos: number; bonificadas: number; carasNetas: number }>> = {};
      for (const row of rows) {
        const cid = Number(row.campania_id);
        if (!result[cid]) result[cid] = {};
        const inv = Number(row.inversion || 0);
        const circ = Number(row.circuitos || 0);
        const bonif = Number(row.bonificadas || 0);
        const total = Number(row.total_caras || 0);
        const netas = Math.max(total - bonif, 0);

        const entry = { inversion: inv, circuitos: circ, bonificadas: bonif, carasNetas: netas };

        if (row.numero_catorcena != null && row.anio_catorcena != null) {
          const catKey = `${row.numero_catorcena}:${row.anio_catorcena}`;
          if (!result[cid][catKey]) {
            result[cid][catKey] = { inversion: 0, circuitos: 0, bonificadas: 0, carasNetas: 0 };
          }
          result[cid][catKey].inversion += inv;
          result[cid][catKey].circuitos += circ;
          result[cid][catKey].bonificadas += bonif;
          result[cid][catKey].carasNetas += netas;
        }

        if (!result[cid]['total']) {
          result[cid]['total'] = { inversion: 0, circuitos: 0, bonificadas: 0, carasNetas: 0 };
        }
        result[cid]['total'].inversion += inv;
        result[cid]['total'].circuitos += circ;
        result[cid]['total'].bonificadas += bonif;
        result[cid]['total'].carasNetas += netas;
      }

      res.json({ success: true, data: result });
    } catch (error) {
      console.error('Error en getBatchInversiones:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener inversiones batch';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Batch de inversión (costo) por catorcena, basado en solicitudCaras.costo.
   * Mismo criterio que el filtro de catorcena en GET /campanas, pero agrupado por catorcena.
   * Body: { ids: number[] } (ids de campania)
   * Response: { campaniaId: { "numCat:anio": { inversion }, total: { inversion } } }
   */
  async getBatchInversionesCostoPorCatorcena(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { ids } = req.body;
      if (!Array.isArray(ids) || ids.length === 0) {
        res.json({ success: true, data: {} });
        return;
      }

      const campanaIds = ids.map(Number).filter(id => Number.isFinite(id));
      if (campanaIds.length === 0) {
        res.json({ success: true, data: {} });
        return;
      }

      // Cacheado (TTL corto): las 2 queries hacen GROUP BY con join CAST/COLLATE
      // (anula el indice de idquote -> full scan de solicitudCaras). El front las
      // pide repetidamente en batches; cachear por el set de ids ORDENADOS evita
      // re-escanear. La data es identica; solo se sirve de memoria por <= CACHE_TTL.SHORT.
      const invCacheKey = `campanas:inversiones-cat:${[...campanaIds].sort((a, b) => a - b).join(',')}`;
      const result = await cache.getOrSet(invCacheKey, async () => {
        const placeholders = campanaIds.map(() => '?').join(', ');

        // 1) Per-catorcena PRORRATEADO por días: solo cuenta la porción de días de la cara
        //    que cae dentro de cada catorcena. Sumar todas las catorcenas de una cara = su costo total.
        const perCatorcenaQuery = `
          SELECT /*+ MAX_EXECUTION_TIME(30000) */
            cm.id AS campania_id,
            cat.numero_catorcena,
            cat.año AS anio_catorcena,
            COALESCE(SUM(
              sc.costo
              * (DATEDIFF(LEAST(sc.fin_periodo, cat.fecha_fin), GREATEST(sc.inicio_periodo, cat.fecha_inicio)) + 1)
              / (DATEDIFF(sc.fin_periodo, sc.inicio_periodo) + 1)
            ), 0) AS inversion
          FROM campania cm
            INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
            INNER JOIN propuesta pr ON pr.id = ct.id_propuesta
            INNER JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
            INNER JOIN catorcenas cat
              ON sc.inicio_periodo <= cat.fecha_fin
             AND sc.fin_periodo    >= cat.fecha_inicio
          WHERE cm.id IN (${placeholders})
          GROUP BY cm.id, cat.numero_catorcena, cat.año
        `;

        // 2) Total real sin duplicar: SUM de todas las caras de la propuesta.
        const totalQuery = `
          SELECT /*+ MAX_EXECUTION_TIME(30000) */
            cm.id AS campania_id,
            COALESCE(SUM(sc.costo), 0) AS inversion
          FROM campania cm
            INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
            INNER JOIN propuesta pr ON pr.id = ct.id_propuesta
            LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
          WHERE cm.id IN (${placeholders})
          GROUP BY cm.id
        `;

        const [perCatorcenaRows, totalRows] = await Promise.all([
          prisma.$queryRawUnsafe<Array<{
            campania_id: number;
            numero_catorcena: number | null;
            anio_catorcena: number | null;
            inversion: bigint | number;
          }>>(perCatorcenaQuery, ...campanaIds),
          prisma.$queryRawUnsafe<Array<{
            campania_id: number;
            inversion: bigint | number;
          }>>(totalQuery, ...campanaIds),
        ]);

        const out: Record<number, Record<string, { inversion: number }>> = {};

        for (const row of perCatorcenaRows) {
          const cid = Number(row.campania_id);
          if (!out[cid]) out[cid] = {};
          const inv = Number(row.inversion || 0);
          if (row.numero_catorcena != null && row.anio_catorcena != null) {
            const catKey = `${row.numero_catorcena}:${row.anio_catorcena}`;
            if (!out[cid][catKey]) out[cid][catKey] = { inversion: 0 };
            out[cid][catKey].inversion += inv;
          }
        }

        for (const row of totalRows) {
          const cid = Number(row.campania_id);
          if (!out[cid]) out[cid] = {};
          out[cid]['total'] = { inversion: Number(row.inversion || 0) };
        }

        return out;
      }, CACHE_TTL.SHORT);

      res.json({ success: true, data: result });
    } catch (error) {
      console.error('Error en getBatchInversionesCostoPorCatorcena:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener inversiones por catorcena';
      res.status(500).json({ success: false, error: message });
    }
  }
}

export const campanasController = new CampanasController();
// force restart

