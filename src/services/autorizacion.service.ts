import { APP_URL } from '../config/appUrl';
import prisma from '../utils/prisma';
import { emitToAll, SOCKET_EVENTS } from '../config/socket';
import { correoPermitido } from '../utils/correoPrefs';
import { AUTORIZACIONES_DIRECCION_HABILITADAS } from '../config/demo';
import nodemailer from 'nodemailer';

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT || '587'),
  secure: process.env.SMTP_PORT === '465',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
  tls: { rejectUnauthorized: false },
});

// Plazas principales - todo lo demás es "OTRAS"
const PLAZAS_PRINCIPALES = ['CIUDAD DE MEXICO', 'GUADALAJARA', 'MONTERREY'];

export interface CaraData {
  ciudad?: string | null;
  estado?: string | null;  // Estado para determinar la plaza
  formato?: string;
  tipo?: string | null;
  caras: number;
  bonificacion?: number | null;
  costo: number;
  tarifa_publica?: number;
  articulo?: string | null;
  // Compañía SAP del origen (solicitud.sap_database). 'UDC' activa el tabulador
  // propio de Dirección UDC; ausente/CIMU/TRADE usa los criterios normales.
  sap_database?: string | null;
}

export interface EstadoAutorizacionResult {
  autorizacion_dg: 'aprobado' | 'pendiente' | 'rechazado';
  autorizacion_dcm: 'aprobado' | 'pendiente' | 'rechazado';
  motivo_dg?: string;
  motivo_dcm?: string;
  tarifa_efectiva?: number;
  total_caras?: number;
}

/**
 * Quita acentos de un string para comparaciones
 */
function quitarAcentos(str: string): string {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// Roles que act\u00faan como Gerente Comercial en el filtro DG (VP / Plazas / gen\u00e9rico).
const GERENTE_COMERCIAL_ROLES = [
  'Gerente Comercial V\u00eda P\u00fablica',
  'Gerente Comercial Via Publica',
  'Gerente Comercial Plazas',
  'Gerente Comercial (Plazas)',
  'Gerente Comercial',
];

// Roles que act\u00faan como Gerente Comercial en el filtro DCM (Aeropuerto).
// Feedback 2026-08-15: espejo del flujo DG pero para dimensi\u00f3n DCM.
const GERENTE_COMERCIAL_DCM_ROLES = [
  'Gerente Comercial Aeropuerto',
];

/**
 * Encuentra el Gerente Comercial l\u00edder del equipo al que pertenece el asesor
 * de una solicitud. La relaci\u00f3n se determina por la tabla usuario_equipo:
 * el equipo del asesor debe tener otro miembro cuyo user_role est\u00e9 en
 * GERENTE_COMERCIAL_ROLES.
 *
 * Estrategia de b\u00fasqueda del asesor:
 *   1. Match por solicitud.asesor (nombre exacto en usuario.nombre).
 *   2. Fallback a solicitud.usuario_id (creador).
 *
 * Devuelve null si no se puede resolver \u2014 el flujo hace fallback a DG directo.
 * Feedback 2026-07-17.
 */
async function getGerenteComercialParaSolicitud(
  solicitudId: number
): Promise<{ id: number; nombre: string } | null> {
  const sol = await prisma.solicitud.findFirst({
    where: { id: solicitudId, deleted_at: null },
    select: { asesor: true, usuario_id: true, nombre_usuario: true },
  });
  if (!sol) return null;

  // 1) Resolver asesorId
  let asesorId: number | null = null;
  const asesorNombre = (sol.asesor || '').trim();
  if (asesorNombre) {
    const u = await prisma.usuario.findFirst({
      where: {
        deleted_at: null,
        nombre: { equals: asesorNombre },
      },
      select: { id: true },
    });
    if (u) asesorId = u.id;
  }
  if (!asesorId && sol.usuario_id) {
    asesorId = sol.usuario_id;
  }
  if (!asesorId) return null;

  // 2) Equipos del asesor con proposito filtro_autorizacion.
  // Feedback 2026-08-14: solo estos equipos determinan quien es el GC lider
  // del asesor. Los equipos "red_trabajo" pueden tener un GC como miembro por
  // otras razones (mapeo geografico, colaboracion) y no deben confundirse.
  const equiposDelAsesor = await prisma.usuario_equipo.findMany({
    where: {
      usuario_id: asesorId,
      equipo: { deleted_at: null, proposito: 'filtro_autorizacion' },
    },
    select: { equipo_id: true },
  });
  if (equiposDelAsesor.length === 0) return null;

  // 3) Buscar miembro del mismo equipo con user_role de Gerente Comercial
  for (const eq of equiposDelAsesor) {
    const gerenteMembership = await prisma.usuario_equipo.findFirst({
      where: {
        equipo_id: eq.equipo_id,
        usuario: {
          deleted_at: null,
          user_role: { in: GERENTE_COMERCIAL_ROLES },
        },
      },
      include: {
        usuario: { select: { id: true, nombre: true, user_role: true } },
      },
    });
    if (gerenteMembership?.usuario) {
      return { id: gerenteMembership.usuario.id, nombre: gerenteMembership.usuario.nombre };
    }
  }
  return null;
}

/**
 * Normaliza el nombre de la plaza para buscar en criterios
 * Para Ciudad de México usa el estado (porque las ciudades son alcaldías)
 * Para las demás plazas usa la ciudad directamente
 */
function normalizarPlaza(ciudad: string | null | undefined, estado: string | null | undefined): string {
  // Caso especial: Ciudad de México - verificar por estado
  // porque las ciudades son alcaldías (Álvaro Obregón, Azcapotzalco, etc.)
  if (estado) {
    const estadoNorm = quitarAcentos(estado.toUpperCase().trim());
    console.log('[normalizarPlaza] Estado normalizado:', estadoNorm);
    if (estadoNorm.includes('CIUDAD DE MEXICO') || estadoNorm.includes('CDMX') ||
        estadoNorm === 'DISTRITO FEDERAL' || estadoNorm === 'DF') {
      return 'CIUDAD DE MEXICO';
    }
  }

  // Para las demás plazas, usar ciudad
  if (!ciudad) return 'OTRAS';
  const ciudadNorm = quitarAcentos(ciudad.toUpperCase().trim());

  // Verificar si es una plaza principal
  for (const plaza of PLAZAS_PRINCIPALES) {
    if (ciudadNorm.includes(plaza) || plaza.includes(ciudadNorm)) {
      return plaza;
    }
  }

  // Casos especiales por ciudad
  if (ciudadNorm.includes('CDMX') || ciudadNorm.includes('MEXICO')) {
    return 'CIUDAD DE MEXICO';
  }
  if (ciudadNorm.includes('GDL')) {
    return 'GUADALAJARA';
  }
  if (ciudadNorm.includes('MTY')) {
    return 'MONTERREY';
  }

  return 'OTRAS';
}

/**
 * Normaliza el formato para buscar en criterios_autorizacion.
 * Los formatos compuestos (Bajo Puente X, MI MACRO X) se pasan tal cual
 * para buscar el criterio específico primero.
 */
function normalizarFormato(formato: string | null | undefined): string | null {
  if (!formato) return null;
  const f = formato.trim();
  const fUpper = f.toUpperCase();

  // Bajo Puente - pasar tal cual (puede ser "Bajo Puente Gran Terraza", "Bajo Puente Colorines Bloque 1", etc.)
  if (fUpper.startsWith('BAJO PUENTE')) return f;

  // MI MACRO - pasar tal cual (puede ser "MI MACRO Vidrio Int", "MI MACRO Parabus", etc.)
  if (fUpper.startsWith('MI MACRO')) return f;

  // Puente Peatonal
  if (fUpper.includes('PUENTE PEATONAL')) return 'Puente Peatonal';

  // TOTEM
  if (fUpper === 'TOTEM' || fUpper.includes('TOTEM')) return 'TOTEM';

  // Kiosco (sub-tipos como DANUBIO, Sena resuelven a Kiosco via mueble lookup)
  if (fUpper === 'KIOSCO' || fUpper.includes('KIOSCO')) return 'Kiosco';

  // Carteleras Digitales
  if (fUpper.includes('CARTELERA')) return 'CARTELERAS DIGITALES';

  // Formatos estándar PB y Columna
  if (fUpper.includes('PARABUS')) return 'PARABUS';
  if (fUpper.includes('COLUMNA')) return 'COLUMNA';
  if (fUpper.includes('BOLERO')) return 'Bolero';

  return null; // Se intentará lookup por mueble en calcularEstadoAutorizacion
}

/**
 * Para formatos compuestos, retorna la versión genérica para fallback.
 * Ej: "Bajo Puente Gran Terraza" → "Bajo Puente"
 *     "MI MACRO Vidrio Int" → "MI MACRO"
 */
function getFormatoGenerico(formato: string): string | null {
  const fUpper = formato.toUpperCase();
  if (fUpper.startsWith('BAJO PUENTE') && formato !== 'Bajo Puente') return 'Bajo Puente';
  if (fUpper.startsWith('MI MACRO') && formato !== 'MI MACRO') return 'MI MACRO';
  return null;
}

/**
 * Normaliza el tipo (Tradicional/Digital)
 */
function normalizarTipo(tipo: string | null | undefined): string {
  if (!tipo) return 'Tradicional';
  const tipoUpper = tipo.toUpperCase().trim();

  if (tipoUpper.includes('DIGITAL') || tipoUpper.includes('DIG')) {
    return 'Digital';
  }

  return 'Tradicional';
}

// ── Tabulador Dirección UDC (oct-2026) ──────────────────────────────────────
// Las ventas de la compañía UDC (solicitud.sap_database='UDC') tienen su PROPIO
// tabulador: filas de criterios_autorizacion con sap_database='UDC' (y
// tipo/plaza='TODAS', solo bandas de TARIFA — por eso son invisibles para el
// lookup normal, que filtra tipo exacto). Regla:
//   - formato CON fila UDC  → tarifa <= tarifa_max_dg → Pend. DG;
//                             en [tarifa_min_dcm, tarifa_max_dcm] → Pend. DCM (DAE).
//   - formato SIN fila UDC  → auto-aprobado (regla junta 2026-09-04: el resto
//                             de UDC —pantallas del aeropuerto— no se autoriza).
// El tabulador CIMU/TRADE (filas con sap_database NULL) NO aplica a UDC y viceversa.

// La columna sap_database puede no existir aún en la BD del entorno (se agrega
// por script). Sin columna → comportamiento previo (UDC todo auto-aprobado).
let _criteriosUdcDisponible: boolean | null = null;
async function criteriosUdcDisponible(): Promise<boolean> {
  if (_criteriosUdcDisponible !== null) return _criteriosUdcDisponible;
  try {
    const cols = await prisma.$queryRawUnsafe<unknown[]>(
      `SHOW COLUMNS FROM criterios_autorizacion LIKE 'sap_database'`
    );
    _criteriosUdcDisponible = cols.length > 0;
  } catch {
    _criteriosUdcDisponible = false;
  }
  return _criteriosUdcDisponible;
}

interface CriterioUdcRow {
  tarifa_max_dg: unknown;
  tarifa_min_dcm: unknown;
  tarifa_max_dcm: unknown;
}

async function buscarCriterioUDC(formatoNorm: string): Promise<CriterioUdcRow | null> {
  const buscar = async (f: string): Promise<CriterioUdcRow | null> => {
    const rows = await prisma.$queryRawUnsafe<CriterioUdcRow[]>(
      `SELECT tarifa_max_dg, tarifa_min_dcm, tarifa_max_dcm
       FROM criterios_autorizacion
       WHERE sap_database = 'UDC' AND activo = 1 AND formato = ?
       LIMIT 1`,
      f
    );
    return rows[0] || null;
  };
  let criterio = await buscar(formatoNorm);
  if (!criterio) {
    const generico = getFormatoGenerico(formatoNorm);
    if (generico) criterio = await buscar(generico);
  }
  return criterio;
}

async function evaluarTabuladorUDC(cara: CaraData): Promise<EstadoAutorizacionResult> {
  const totalCaras = cara.caras + (Number(cara.bonificacion) || 0);
  const tarifaEfectiva = totalCaras > 0 ? cara.costo / totalCaras : 0;
  const aprobado: EstadoAutorizacionResult = {
    autorizacion_dg: 'aprobado',
    autorizacion_dcm: 'aprobado',
    tarifa_efectiva: tarifaEfectiva,
    total_caras: totalCaras,
  };
  if (!(await criteriosUdcDisponible())) return aprobado;

  // Normalizar como el motor normal; si no resuelve, usar el formato tal cual
  // (las filas UDC usan los mismos nombres por-sitio y el collation es ci).
  const formatoNorm = normalizarFormato(cara.formato) || (cara.formato || '').trim();
  if (!formatoNorm) return aprobado;
  const criterio = await buscarCriterioUDC(formatoNorm);
  if (!criterio) {
    console.log(`[evaluarTabuladorUDC] "${formatoNorm}" sin fila UDC → auto-aprobado (regla UDC)`);
    return aprobado;
  }

  const maxDg = criterio.tarifa_max_dg != null ? Number(criterio.tarifa_max_dg) : null;
  const minDcm = criterio.tarifa_min_dcm != null ? Number(criterio.tarifa_min_dcm) : null;
  const maxDcm = criterio.tarifa_max_dcm != null ? Number(criterio.tarifa_max_dcm) : null;
  console.log('[evaluarTabuladorUDC]', { formatoNorm, tarifaEfectiva, totalCaras, maxDg, minDcm, maxDcm });

  if (maxDg !== null && tarifaEfectiva <= maxDg) {
    return {
      autorizacion_dg: 'pendiente',
      autorizacion_dcm: 'aprobado',
      motivo_dg: `UDC: tarifa $${tarifaEfectiva.toFixed(2)} <= $${maxDg} (tabulador Dirección UDC)`,
      tarifa_efectiva: tarifaEfectiva,
      total_caras: totalCaras,
    };
  }
  // Banda DAE contigua a la DG: piso EXCLUSIVO en tarifa_max_dg, no >= tarifa_min_dcm.
  // La tarifa efectiva (costo/caras) puede ser fraccionaria y caía en el hueco
  // entre max_dg y min_dcm (QA: 2 caras × $30,001 = $15,000.50 → salía aprobado).
  // Si la fila no trae banda DG, se usa min_dcm inclusivo como antes.
  if (maxDcm !== null && tarifaEfectiva <= maxDcm) {
    const enBandaDae = maxDg !== null
      ? tarifaEfectiva > maxDg
      : (minDcm !== null && tarifaEfectiva >= minDcm);
    if (enBandaDae) {
      return {
        autorizacion_dg: 'aprobado',
        autorizacion_dcm: 'pendiente',
        motivo_dcm: `UDC: tarifa $${tarifaEfectiva.toFixed(2)} en banda DAE (>$${maxDg ?? minDcm} a $${maxDcm}) (tabulador Dirección UDC)`,
        tarifa_efectiva: tarifaEfectiva,
        total_caras: totalCaras,
      };
    }
  }
  return aprobado;
}

// sap_database del ORIGEN de una propuesta (solicitud.sap_database). Para que
// los controllers de propuestas/campañas se lo pasen a calcularEstadoAutorizacion
// sin cargar la solicitud completa.
export async function getSapDatabaseDePropuesta(propuestaId: number): Promise<string | null> {
  if (!Number.isFinite(propuestaId) || propuestaId <= 0) return null;
  try {
    const rows = await prisma.$queryRawUnsafe<{ sap_database: string | null }[]>(
      `SELECT s.sap_database FROM propuesta p INNER JOIN solicitud s ON s.id = p.solicitud_id WHERE p.id = ? LIMIT 1`,
      propuestaId
    );
    return rows[0]?.sap_database ?? null;
  } catch {
    return null;
  }
}

/**
 * Calcula el estado de autorización de una cara
 * Ahora retorna dos estados independientes: autorizacion_dg y autorizacion_dcm
 */
export async function calcularEstadoAutorizacion(cara: CaraData, userId?: number): Promise<EstadoAutorizacionResult> {
  // Demo: sin autorizaciones de Dirección, todo circuito queda aprobado.
  if (!AUTORIZACIONES_DIRECCION_HABILITADAS) {
    const totalCarasDemo = cara.caras + (Number(cara.bonificacion) || 0);
    return {
      autorizacion_dg: 'aprobado',
      autorizacion_dcm: 'aprobado',
      tarifa_efectiva: totalCarasDemo > 0 ? cara.costo / totalCarasDemo : 0,
      total_caras: totalCarasDemo,
    };
  }

  console.log('[calcularEstadoAutorizacion] Datos recibidos:', {
    ciudad: cara.ciudad,
    estado: cara.estado,
    formato: cara.formato,
    tipo: cara.tipo,
    caras: cara.caras,
    bonificacion: cara.bonificacion,
    costo: cara.costo,
    tarifa_publica: cara.tarifa_publica
  });

  // Artículos de bonificación (BF/CF): siempre auto-aprobados, son la fila par de RT/CF
  if (cara.articulo) {
    const artUpperBf = cara.articulo.toUpperCase();
    if (artUpperBf.startsWith('BF') || artUpperBf.startsWith('CF')) {
      return { autorizacion_dg: 'aprobado', autorizacion_dcm: 'aprobado' };
    }
  }

  // UDC: el inventario de UDC (pantallas del aeropuerto) NO va a autorización
  // (petición Jos 2026-10: "quitar autorizaciones de inventario de UDC; los
  // tabuladores solo aplican a gran formato"). Como el gran formato ya NO se
  // vende dentro de UDC (se vende por CIMU/TRADE, donde su tabulador normal sí
  // aplica), toda venta UDC = solo pantallas → auto-aprobada. Esto revierte al
  // comportamiento de la junta 2026-09-04. La infra del tabulador UDC
  // (evaluarTabuladorUDC / filas criterios_autorizacion sap_database='UDC' /
  // ruteo DCA) queda INERTE por si Dirección lo reactiva, pero ya no se invoca.
  if ((cara.sap_database || '').toUpperCase() === 'UDC') {
    const totalCarasUdc = cara.caras + (Number(cara.bonificacion) || 0);
    return {
      autorizacion_dg: 'aprobado',
      autorizacion_dcm: 'aprobado',
      tarifa_efectiva: totalCarasUdc > 0 ? cara.costo / totalCarasUdc : 0,
      total_caras: totalCarasUdc,
    };
  }

  // Artículos de impresión (IM): NUNCA van a autorización (siempre auto-aprobados,
  // incluso con tarifa $0). Petición de Mario: las impresiones no se mandan a autorización.
  if (cara.articulo && cara.articulo.toUpperCase().startsWith('IM')) {
    return {
      autorizacion_dg: 'aprobado',
      autorizacion_dcm: 'aprobado',
    };
  }

  // Artículos de ejecución especial (ESP/ES-): misma lógica que impresión
  if (cara.articulo) {
    const artUpper2 = cara.articulo.toUpperCase();
    if (artUpper2.startsWith('ESP') || artUpper2.startsWith('ES-')) {
      if ((cara.tarifa_publica || 0) <= 0) {
        return {
          autorizacion_dg: 'aprobado',
          autorizacion_dcm: 'pendiente',
          motivo_dcm: 'Artículo de Ejecución Especial con tarifa $0 requiere autorización DCM',
        };
      }
      return {
        autorizacion_dg: 'aprobado',
        autorizacion_dcm: 'aprobado',
      };
    }
  }

  // Cortesías (CT) e Intercambio (IN) siempre requieren autorización DCM
  console.log('[calcularEstadoAutorizacion] articulo recibido:', JSON.stringify(cara.articulo), 'userId:', userId);
  if (cara.articulo) {
    const artUpper = cara.articulo.toUpperCase();
    if (artUpper.startsWith('CT') || artUpper.startsWith('IN')) {
      return {
        autorizacion_dg: 'aprobado',
        autorizacion_dcm: 'pendiente',
        motivo_dcm: `Artículo ${artUpper.startsWith('CT') ? 'Cortesía' : 'Intercambio'} requiere autorización DCM`,
      };
    }
  }

  // Calcular tarifa efectiva y total caras
  const totalCaras = cara.caras + (Number(cara.bonificacion) || 0);
  const tarifaEfectiva = totalCaras > 0 ? cara.costo / totalCaras : 0;

  // Caras impares requieren autorización DCM (excepto Kiosco y Digital/Circuitos)
  const isKiosco = (cara.formato || '').toUpperCase().includes('KIOSK') || (cara.formato || '').toUpperCase().includes('KIOSCO');
  const isDigital = (cara.tipo || '').toLowerCase() === 'digital'
    || (cara.formato || '').toUpperCase() === 'MIXTO'
    || /^(RT|BF|CT|CF)-DIG-\d+-[A-Z]+$/i.test(cara.articulo || '');
  const oddCarasNeedsDcm = !isKiosco && !isDigital && totalCaras > 0 && totalCaras % 2 !== 0;

  console.log('[calcularEstadoAutorizacion] Valores calculados:', {
    totalCaras,
    tarifaEfectiva
  });

  // Normalizar datos para búsqueda
  let formatoNormalizado = normalizarFormato(cara.formato);

  // Si no hay match directo por tipo_de_mueble, buscar la categoría (mueble) en inventarios
  if (!formatoNormalizado && cara.formato) {
    try {
      const inv = await prisma.inventarios.findFirst({
        where: { tipo_de_mueble: cara.formato },
        select: { mueble: true }
      });
      if (inv?.mueble) {
        formatoNormalizado = inv.mueble;
        console.log('[calcularEstadoAutorizacion] Formato resuelto via mueble:', formatoNormalizado);
      }
    } catch (err) {
      console.error('[calcularEstadoAutorizacion] Error lookup mueble:', err);
    }
  }

  // Para "Bolero", verificar si en esa ciudad es realmente un Bajo Puente o Puente Peatonal
  if (formatoNormalizado === 'Bolero' && cara.ciudad) {
    try {
      const invEspecifico = await prisma.inventarios.findFirst({
        where: {
          tipo_de_mueble: cara.formato,
          municipio: cara.ciudad,
          mueble: { notIn: ['Bolero'] }
        },
        select: { mueble: true }
      });
      if (invEspecifico?.mueble) {
        console.log('[calcularEstadoAutorizacion] Bolero reclasificado a:', invEspecifico.mueble);
        formatoNormalizado = invEspecifico.mueble;
      }
    } catch (err) {
      console.error('[calcularEstadoAutorizacion] Error reclasificacion Bolero:', err);
    }
  }

  // Si no se pudo resolver el formato, aprobar automáticamente
  if (!formatoNormalizado) {
    return {
      autorizacion_dg: 'aprobado',
      autorizacion_dcm: 'aprobado',
      tarifa_efectiva: tarifaEfectiva,
      total_caras: totalCaras
    };
  }

  const plazaNormalizada = normalizarPlaza(cara.ciudad, cara.estado);
  const tipoNormalizado = normalizarTipo(cara.tipo);

  console.log('[calcularEstadoAutorizacion] Buscando criterio con:', {
    formatoNormalizado,
    tipoNormalizado,
    plazaNormalizada
  });

  // Buscar criterio: primero plaza específica, luego fallback a "TODAS"
  let criterio = await prisma.criterios_autorizacion.findFirst({
    where: {
      formato: formatoNormalizado,
      tipo: tipoNormalizado,
      plaza: plazaNormalizada,
      activo: true
    }
  });

  if (!criterio) {
    criterio = await prisma.criterios_autorizacion.findFirst({
      where: {
        formato: formatoNormalizado,
        tipo: tipoNormalizado,
        plaza: 'TODAS',
        activo: true
      }
    });
  }

  // Fallback: si no encontró criterio específico, intentar con formato genérico y misma plaza
  if (!criterio && formatoNormalizado) {
    const formatoGenerico = getFormatoGenerico(formatoNormalizado);
    if (formatoGenerico) {
      console.log('[calcularEstadoAutorizacion] Fallback a formato genérico:', formatoGenerico);
      criterio = await prisma.criterios_autorizacion.findFirst({
        where: {
          formato: formatoGenerico,
          tipo: tipoNormalizado,
          plaza: plazaNormalizada,
          activo: true
        }
      });
    }
  }

  console.log('[calcularEstadoAutorizacion] Criterio encontrado:', criterio);

  // Si no hay criterio definido, aprobar automáticamente (salvo caras impares)
  if (!criterio) {
    console.log('[calcularEstadoAutorizacion] No hay criterio, aprobando automáticamente');
    return {
      autorizacion_dg: 'aprobado',
      autorizacion_dcm: oddCarasNeedsDcm ? 'pendiente' : 'aprobado',
      motivo_dcm: oddCarasNeedsDcm ? 'Número impar de caras requiere autorización DCM' : undefined,
      tarifa_efectiva: tarifaEfectiva,
      total_caras: totalCaras
    };
  }

  // Evaluar tarifa y caras POR SEPARADO contra rangos DG/DCM
  const tarifaMaxDg = criterio.tarifa_max_dg ? Number(criterio.tarifa_max_dg) : null;
  const carasMaxDg = criterio.caras_max_dg;
  const tarifaMinDcm = criterio.tarifa_min_dcm ? Number(criterio.tarifa_min_dcm) : null;
  const tarifaMaxDcm = criterio.tarifa_max_dcm ? Number(criterio.tarifa_max_dcm) : null;
  const carasMinDcm = criterio.caras_min_dcm;
  const carasMaxDcm = criterio.caras_max_dcm;

  // Resultado por campo: 'dg', 'dcm', o null (no matchea ningún rango)
  let tarifaResult: 'dg' | 'dcm' | null = null;
  if (tarifaMaxDg !== null && tarifaEfectiva <= tarifaMaxDg) {
    tarifaResult = 'dg';
  } else if (tarifaMinDcm !== null && tarifaMaxDcm !== null &&
      tarifaEfectiva >= tarifaMinDcm && tarifaEfectiva <= tarifaMaxDcm) {
    tarifaResult = 'dcm';
  }

  let carasResult: 'dg' | 'dcm' | null = null;
  if (carasMaxDg !== null && totalCaras <= carasMaxDg) {
    carasResult = 'dg';
  } else if (carasMinDcm !== null && carasMaxDcm !== null &&
      totalCaras >= carasMinDcm && totalCaras <= carasMaxDcm) {
    carasResult = 'dcm';
  }

  console.log('[calcularEstadoAutorizacion] Evaluación independiente:', {
    tarifaEfectiva, totalCaras,
    tarifaMaxDg, tarifaMinDcm, tarifaMaxDcm,
    carasMaxDg, carasMinDcm, carasMaxDcm,
    tarifaResult, carasResult
  });

  // Combinar resultados:
  // - Ambos coinciden → ese resultado
  // - No coinciden (uno DG, otro DCM) → DG
  // - Solo uno matchea → ese resultado
  // - Ninguno matchea → Filtro 2 (par/impar)
  let requiereDg = false;
  let requiereDcm = false;
  let motivoDg = '';
  let motivoDcm = '';

  if (tarifaResult || carasResult) {
    if (tarifaResult === 'dg' && carasResult === 'dg') {
      requiereDg = true;
      motivoDg = `Tarifa $${tarifaEfectiva.toFixed(2)} <= $${tarifaMaxDg}; Caras ${totalCaras} <= ${carasMaxDg}`;
    } else if (tarifaResult === 'dcm' && carasResult === 'dcm') {
      requiereDcm = true;
      motivoDcm = `Tarifa $${tarifaEfectiva.toFixed(2)} en rango DCM; Caras ${totalCaras} en rango DCM`;
    } else if ((tarifaResult === 'dg' && carasResult === 'dcm') || (tarifaResult === 'dcm' && carasResult === 'dg')) {
      // No coinciden → DG por default
      requiereDg = true;
      motivoDg = `Tarifa→${tarifaResult}, Caras→${carasResult} (no coinciden → DG)`;
    } else if (tarifaResult && !carasResult) {
      if (tarifaResult === 'dg') { requiereDg = true; motivoDg = `Tarifa $${tarifaEfectiva.toFixed(2)} <= $${tarifaMaxDg}`; }
      else { requiereDcm = true; motivoDcm = `Tarifa $${tarifaEfectiva.toFixed(2)} en rango DCM ($${tarifaMinDcm}-$${tarifaMaxDcm})`; }
    } else if (carasResult && !tarifaResult) {
      if (carasResult === 'dg') { requiereDg = true; motivoDg = `Caras ${totalCaras} <= ${carasMaxDg}`; }
      else { requiereDcm = true; motivoDcm = `Caras ${totalCaras} en rango DCM (${carasMinDcm}-${carasMaxDcm})`; }
    }

    const resultado = {
      autorizacion_dg: requiereDg ? 'pendiente' : 'aprobado',
      autorizacion_dcm: requiereDcm ? 'pendiente' : 'aprobado',
      motivo_dg: motivoDg || undefined,
      motivo_dcm: motivoDcm || undefined,
      tarifa_efectiva: tarifaEfectiva,
      total_caras: totalCaras
    };
    console.log('[calcularEstadoAutorizacion] Resultado final (Filtro 1):', resultado);
    return resultado as EstadoAutorizacionResult;
  }

  // Filtro 2: criterio existe pero no matcheó rangos → revisar par/impar
  const resultado = {
    autorizacion_dg: 'aprobado',
    autorizacion_dcm: oddCarasNeedsDcm ? 'pendiente' : 'aprobado',
    motivo_dcm: oddCarasNeedsDcm ? 'Número impar de caras requiere autorización DCM' : undefined,
    tarifa_efectiva: tarifaEfectiva,
    total_caras: totalCaras
  };

  console.log('[calcularEstadoAutorizacion] Resultado final (Filtro 2 - par/impar):', resultado);

  return resultado as EstadoAutorizacionResult;
}

/**
 * Regla "Direcciones Aprobadas": si una cara YA estaba aprobada por DG y DCM y
 * la edición INCREMENTA (o deja igual) el costo —o lo BAJA hasta un máximo del
 * 3% de la TARIFA PÚBLICA— se conserva la aprobación, sin nueva autorización.
 *
 * Regla del jefe (jun 2026): una baja de tarifa de hasta 3% NO se manda; a partir
 * de 3.1% (> 3%) sí. El 3% es sobre la tarifa pública. La tolerancia aplica SOLO
 * a la tarifa; si bajan las CARAS, sí re-autoriza (sin cambio).
 *
 * Se aplica en los 3 niveles (solicitud / propuesta / campaña) DESPUÉS de
 * `calcularEstadoAutorizacion`, usando los valores efectivos nuevos vs los que
 * tenía la cara antes de editar.
 */
export function conservarAprobacionSiIncrementa(
  estado: EstadoAutorizacionResult,
  prev: { autorizacion_dg?: string | null; autorizacion_dcm?: string | null; costo?: number | null; caras?: number | null },
  nuevo: { costo: number; caras: number; tarifa_publica?: number | null }
): EstadoAutorizacionResult {
  const yaAprobada = prev.autorizacion_dg === 'aprobado' && prev.autorizacion_dcm === 'aprobado';
  if (!yaAprobada) return estado;
  // Tolerancia: baja de costo de hasta 3% de la tarifa pública se conserva
  // (incrementos también: baja <= 0). Sin tarifa_publica → umbral 0 = cualquier
  // baja re-autoriza (comportamiento previo).
  const umbral = 0.03 * Number(nuevo.tarifa_publica ?? 0);
  const bajaCosto = Number(prev.costo ?? 0) - Number(nuevo.costo);
  const noBajaCosto = bajaCosto <= umbral + 0.005; // epsilon de centavos
  const noBajaCaras = Number(nuevo.caras) >= Number(prev.caras ?? 0);
  if (noBajaCosto && noBajaCaras) {
    console.log(`[conservarAprobacionSiIncrementa] Ya aprobada; baja costo ${bajaCosto.toFixed(2)} <= 3% tarifa (${umbral.toFixed(2)}) y caras no bajan → se conserva aprobación`);
    return { ...estado, autorizacion_dg: 'aprobado', autorizacion_dcm: 'aprobado', motivo_dg: undefined, motivo_dcm: undefined };
  }
  return estado;
}

/**
 * Verifica si una solicitud tiene caras pendientes de autorización
 * Ahora verifica ambas columnas: autorizacion_dg y autorizacion_dcm
 */
export async function verificarCarasPendientes(idquote: string): Promise<{
  tienePendientes: boolean;
  pendientesDg: number[];
  pendientesDcm: number[];
}> {
  // Demo: sin autorizaciones, nada queda pendiente (aunque haya datos heredados).
  if (!AUTORIZACIONES_DIRECCION_HABILITADAS) {
    return { tienePendientes: false, pendientesDg: [], pendientesDcm: [] };
  }

  console.log('[verificarCarasPendientes] Buscando caras con idquote:', idquote);

  const caras = await prisma.solicitudCaras.findMany({
    where: { idquote },
    select: { id: true, autorizacion_dg: true, autorizacion_dcm: true }
  });

  console.log('[verificarCarasPendientes] Caras encontradas:', caras);

  // [2026-08-11] IMPORTANTE: esta función es de SOLO LECTURA y se invoca en MUCHOS
  // flujos (abrir la solicitud, cambiar estatus, guardar, sockets, etc.). Antes tenía
  // aquí un side-effect que transicionaba las caras 'correccion' → 'pendiente' con un
  // updateMany (commit 4cdd7ac, feedback Jos 2026-07-20, para que el reenvío creara la
  // nueva Filtro DG). Pero al correr en cualquier consulta, revertía el estado
  // "corrección" ANTES de que el asesor reenviara → el circuito quedaba "Pend. DG"
  // bloqueado y no se podía corregir (caso Campaña 81406). La transición se movió al
  // MOMENTO CORRECTO: cuando el asesor REENVÍA (guarda la cara), en el recálculo de
  // updateCara/bulkUpdateCaras (que ya trata 'correccion' como disparador de recálculo,
  // igual que 'rechazado'). Aquí NO se escribe nada. Las caras 'correccion' no cuentan
  // como pendientes DG (están esperando al asesor), que es justo lo correcto.

  // Caras que tienen DG pendiente
  const pendientesDg = caras
    .filter(c => c.autorizacion_dg === 'pendiente')
    .map(c => c.id);

  // Caras que tienen DCM pendiente
  const pendientesDcm = caras
    .filter(c => c.autorizacion_dcm === 'pendiente')
    .map(c => c.id);

  return {
    tienePendientes: pendientesDg.length > 0 || pendientesDcm.length > 0,
    pendientesDg,
    pendientesDcm
  };
}

/**
 * Igual que verificarCarasPendientes pero buscando autorizaciones que
 * BLOQUEAN el avance del flujo (atender solicitud / aprobar propuesta).
 *
 * Bloquean:
 *  - autorizacion_dg / autorizacion_dcm en 'rechazado'.
 *  - autorizacion_dg / autorizacion_dcm en 'correccion' (feedback 2026-08-13:
 *    cuando el filtro DG/DCM manda circuitos a corrección, el proceso no
 *    debe avanzar hasta que todos vuelvan a 'aprobado', igual que con un
 *    rechazo).
 *
 * `tieneRechazadas` refleja el bloqueo total (rechazadas + correccion) para
 * mantener retrocompatibilidad con los llamadores existentes.
 */
export async function verificarCarasRechazadas(idquote: string): Promise<{
  tieneRechazadas: boolean;
  rechazadasDg: number[];
  rechazadasDcm: number[];
  correccionDg: number[];
  correccionDcm: number[];
}> {
  // Demo: sin autorizaciones, nada bloquea (aunque haya datos heredados).
  if (!AUTORIZACIONES_DIRECCION_HABILITADAS) {
    return { tieneRechazadas: false, rechazadasDg: [], rechazadasDcm: [], correccionDg: [], correccionDcm: [] };
  }

  const caras = await prisma.solicitudCaras.findMany({
    where: { idquote },
    select: { id: true, autorizacion_dg: true, autorizacion_dcm: true }
  });

  const rechazadasDg = caras
    .filter(c => c.autorizacion_dg === 'rechazado')
    .map(c => c.id);

  const rechazadasDcm = caras
    .filter(c => c.autorizacion_dcm === 'rechazado')
    .map(c => c.id);

  const correccionDg = caras
    .filter(c => c.autorizacion_dg === 'correccion')
    .map(c => c.id);

  const correccionDcm = caras
    .filter(c => c.autorizacion_dcm === 'correccion')
    .map(c => c.id);

  const tieneRechazadas =
    rechazadasDg.length > 0 ||
    rechazadasDcm.length > 0 ||
    correccionDg.length > 0 ||
    correccionDcm.length > 0;

  return {
    tieneRechazadas,
    rechazadasDg,
    rechazadasDcm,
    correccionDg,
    correccionDcm
  };
}

/**
 * Reconciliación / cierre de tareas de autorización huérfanas ("fantasmas").
 *
 * Simétrico al guard de creación: si una dimensión (DG/DCM) ya NO tiene caras
 * pendientes, cerramos (marca 'Atendido') sus tareas de autorización abiertas.
 * El bug que resuelve: al editar/reprocesar una campaña/propuesta se creaba la
 * tarea de autorización, y luego el flujo "conservar aprobación al editar"
 * dejaba las caras en 'aprobado' SIN cerrar la tarea → quedaba una tarea
 * Pendiente sobre caras ya aprobadas que Dirección no podía aprobar (caso 80931).
 *
 * IMPORTANTE: `pendientesDg`/`pendientesDcm` deben venir de
 * `verificarCarasPendientes` (estado COMPLETO del origen), no de una sola cara.
 * Por eso se llama solo desde los flujos de EDICIÓN, no de alta de cara nueva.
 */
export async function reconciliarCierreTareasAutorizacion(
  idquote: string | number,
  campaniaId: number | undefined,
  pendientesDg: number[],
  pendientesDcm: number[]
): Promise<void> {
  const sinDg = pendientesDg.length === 0;
  const sinDcm = pendientesDcm.length === 0;
  if (!sinDg && !sinDcm) return; // ambas tienen pendientes: nada que cerrar

  const tiposCerrar: string[] = [];
  if (sinDg) tiposCerrar.push('Autorización DG', 'Filtro Autorización DG');
  if (sinDcm) tiposCerrar.push('Autorización DCM');

  const cerradas = await prisma.tareas.updateMany({
    where: {
      OR: [
        { id_propuesta: idquote.toString() },
        ...(campaniaId ? [{ campania_id: campaniaId }] : []),
      ],
      tipo: { in: tiposCerrar },
      estatus: { notIn: ['Atendido', 'Cancelado', 'Rechazado'] },
    },
    data: { estatus: 'Atendido' },
  });
  if (cerradas.count > 0) {
    console.log(`[reconciliarCierreTareasAutorizacion] idquote=${idquote} cam=${campaniaId ?? '-'} → cerradas ${cerradas.count} tarea(s) sin pendientes (${tiposCerrar.join(', ')})`);
  }
}

/**
 * Crea tareas de autorización para DG y/o DCM
 */
export async function crearTareasAutorizacion(
  solicitudId: number,
  propuestaId: number | null,
  responsableId: number,
  responsableNombre: string,
  pendientesDg: number[],
  pendientesDcm: number[],
  origen: 'solicitud' | 'propuesta' | 'campana' = 'solicitud',
  campaniaId?: number
): Promise<void> {
  // Demo: sin autorizaciones de Dirección no se crean tareas.
  if (!AUTORIZACIONES_DIRECCION_HABILITADAS) return;

  // UDC: desde oct-2026 Dirección UDC SÍ tiene tabulador (filas sap_database='UDC'
  // en criterios_autorizacion). Las caras pendientes cuyo formato está en ese
  // tabulador siguen el flujo normal de tareas; el RESTO de UDC (pantallas del
  // aeropuerto, formatos sin fila) conserva la regla de la junta 2026-09-04:
  // se auto-aprueba y no genera tarea.
  const solUDC = await prisma.solicitud.findUnique({
    where: { id: solicitudId },
    select: { sap_database: true },
  });
  const esVentaUDC = (solUDC?.sap_database || '').toUpperCase() === 'UDC';
  if (esVentaUDC) {
    const idsPendUDC = [...new Set([...pendientesDg, ...pendientesDcm])]
      .filter((n) => Number.isFinite(n));
    const conTabulador = new Set<number>();
    if (idsPendUDC.length > 0 && (await criteriosUdcDisponible())) {
      const carasPendUDC = await prisma.solicitudCaras.findMany({
        where: { id: { in: idsPendUDC } },
        select: { id: true, formato: true },
      });
      for (const cp of carasPendUDC) {
        const fnorm = normalizarFormato(cp.formato) || (cp.formato || '').trim();
        if (fnorm && (await buscarCriterioUDC(fnorm))) conTabulador.add(cp.id);
      }
    }
    const idsAAprobar = idsPendUDC.filter((i) => !conTabulador.has(i));
    if (idsAAprobar.length > 0) {
      await prisma.solicitudCaras.updateMany({
        where: { id: { in: idsAAprobar } },
        data: { autorizacion_dg: 'aprobado', autorizacion_dcm: 'aprobado' },
      });
    }
    if (conTabulador.size === 0) {
      console.log(`[crearTareasAutorizacion] UDC → sin tabulador aplicable; ${idsAAprobar.length} cara(s) auto-aprobadas`);
      return;
    }
    // Continuar el flujo normal SOLO con las caras del tabulador UDC.
    pendientesDg = pendientesDg.filter((i) => conTabulador.has(i));
    pendientesDcm = pendientesDcm.filter((i) => conTabulador.has(i));
    console.log(`[crearTareasAutorizacion] UDC → tabulador Dirección: ${conTabulador.size} cara(s) a tareas (DG=${pendientesDg.length}, DCM=${pendientesDcm.length}); ${idsAAprobar.length} auto-aprobadas`);
  }

  console.log('[crearTareasAutorizacion] Iniciando con:', {
    solicitudId,
    propuestaId,
    pendientesDg,
    pendientesDcm,
    origen,
    campaniaId
  });

  // Determinar etiqueta e ID para título/descripción.
  // Mario pidió que SIEMPRE se use el id de la campaña asociada (no el id
  // de la propuesta/solicitud), porque hay 74 propuestas desalineadas donde
  // propuesta.id != campania.id (offset +10) — el usuario ve un id que no
  // coincide con la campaña. Si no hay campaña aún (solicitud sin atender),
  // fallback al comportamiento anterior.
  let campaniaIdResuelto: number | null = campaniaId ?? null;
  if (!campaniaIdResuelto && propuestaId) {
    const cot = await prisma.cotizacion.findFirst({
      where: { id_propuesta: propuestaId },
      select: { id: true },
    });
    if (cot) {
      const cm = await prisma.campania.findFirst({
        where: { cotizacion_id: cot.id },
        select: { id: true },
        orderBy: { id: 'desc' },
      });
      if (cm) campaniaIdResuelto = cm.id;
    }
  }
  const etiquetaOrigen = campaniaIdResuelto != null
    ? 'Campaña'
    : (origen === 'propuesta' ? 'Propuesta' : 'Solicitud');
  const idOrigen = campaniaIdResuelto != null
    ? campaniaIdResuelto
    : (origen === 'campana' ? campaniaId : origen === 'propuesta' ? propuestaId : solicitudId);

  // Obtener usuarios DG: solo por puesto/user_role exactos. Antes existian
  // matches por area ('Dirección General') que arrastraban a 'Director General
  // Adjunto' y 'Director Desarrollo de Nuevos Negocios' (mismo area pero
  // puesto distinto). Esos roles NO deben recibir tareas DG porque tampoco
  // pueden aprobarlas/rechazarlas (el aprobador en notificaciones.controller
  // exige puesto === 'Director General').
  const usuariosDg = await prisma.usuario.findMany({
    where: {
      deleted_at: null,
      OR: [
        { puesto: 'DG' },
        { puesto: 'Director General' },
        { puesto: 'Dirección General' },
        { puesto: 'Direccion General' },
        { user_role: 'Director General' },
      ],
    },
    select: { id: true, nombre: true, correo_electronico: true }
  });

  const usuariosDcm = await prisma.usuario.findMany({
    where: {
      deleted_at: null,
      // El rol 'Gerente Comercial' tiene los mismos permisos de visualización
      // que 'Director Comercial' pero NO debe recibir tareas de autorización
      // DCM. Lo excluimos aquí explícitamente para que el match por área no
      // lo barra (si su area está como 'Dirección Comercial').
      NOT: { user_role: 'Gerente Comercial' },
      OR: [
        { puesto: 'DCM' },
        { puesto: 'Director Comercial' },
        { puesto: 'Dirección Comercial' },
        { puesto: 'Direccion Comercial' },
        { user_role: 'Director Comercial' },
        { user_role: 'Dirección Comercial' },
      ],
    },
    select: { id: true, nombre: true, correo_electronico: true }
  });

  // DCM de UDC (aeropuerto): la "Dirección Comercial de Aeropuerto" (Marcos
  // Barba, puesto/user_role 'Director Comercial Aeropuerto') ocupa el slot DCM
  // SOLO para ventas UDC. El 'Director Comercial' normal (Rodrigo Margain) NO
  // matchea ese puesto, así que se busca aparte y se usa solo si esVentaUDC.
  const usuariosDcmUDC = esVentaUDC
    ? await prisma.usuario.findMany({
        where: {
          deleted_at: null,
          OR: [
            { puesto: 'Director Comercial Aeropuerto' },
            { user_role: 'Director Comercial Aeropuerto' },
          ],
        },
        select: { id: true, nombre: true, correo_electronico: true },
      })
    : [];

  // Gerente Comercial del asesor de la solicitud — filtro previo a DG.
  // Feedback 2026-07-17: cada asesor está en un equipo cuyo líder es su
  // Gerente Comercial (Vía Pública o Plazas). El Filtro Autorización DG va
  // a ESE Gerente específico según quién es el asesor.
  const gerenteComercial = await getGerenteComercialParaSolicitud(solicitudId);

  console.log('[crearTareasAutorizacion] Usuarios encontrados:', {
    usuariosDg,
    usuariosDcm,
    gerenteComercial,
  });

  const fechaFin = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  fechaFin.setDate(fechaFin.getDate() + 7); // 7 días para aprobar

  // Guard de duplicados: mira id_solicitud, id_propuesta Y campania_id (OR).
  // Cubre tareas creadas con cualquier origen para evitar duplicar si el
  // mismo registro ya tiene una tarea Autorización abierta en otro nivel.
  const tareasExistentes = await prisma.tareas.findMany({
    where: {
      OR: [
        { id_solicitud: solicitudId.toString() },
        ...(propuestaId ? [{ id_propuesta: propuestaId.toString() }] : []),
        ...(campaniaId ? [{ campania_id: campaniaId }] : []),
      ],
      tipo: { contains: 'Autorización' },
      estatus: { notIn: ['Atendido', 'Cancelado', 'Rechazado'] },
    },
    select: { tipo: true }
  });

  // Consideramos "existe tarea DG" si ya hay Filtro Autorización DG (paso previo)
  // O Autorización DG (Director General final). Ambas son el flujo DG.
  // DCM ya no tiene filtro intermedio (feedback Jos 2026-11-05): solo
  // 'Autorización DCM' directa.
  const existeTareaDg = tareasExistentes.some(t => t.tipo === 'Autorización DG' || t.tipo === 'Filtro Autorización DG');
  const existeTareaDcm = tareasExistentes.some(t => t.tipo === 'Autorización DCM');

  // Pre-calcular escalación DG+DCM → DG ANTES de la transacción
  const carasEscaladasDcmADg: number[] = [];
  if (pendientesDg.length > 0 && pendientesDcm.length > 0) {
    console.log('[crearTareasAutorizacion] Mixta DG+DCM → todo va a DG');
    carasEscaladasDcmADg.push(...pendientesDcm);
    pendientesDg.push(...pendientesDcm.filter(id => !pendientesDg.includes(id)));
    pendientesDcm.length = 0;
  }

  // === TRANSACCIÓN ATÓMICA ===
  // Todo el side-effect (updateMany de escalación, historial, snapshot, tareas)
  // va dentro de una sola transacción para evitar estados parciales como el caso
  // de la solicitud 80737: historial escrito pero tarea no creada por un parpadeo
  // de red intermedio. Si algo falla, NADA se persiste.
  const result = await prisma.$transaction(async (tx) => {
    // 1. Si hubo escalación DG+DCM, aplicar UPDATE de caras
    if (carasEscaladasDcmADg.length > 0) {
      if (propuestaId) {
        await tx.solicitudCaras.updateMany({
          where: { idquote: propuestaId.toString(), autorizacion_dcm: 'pendiente' },
          data: { autorizacion_dg: 'pendiente', autorizacion_dcm: 'aprobado' },
        });
      } else {
        await tx.solicitudCaras.updateMany({
          where: { id: { in: carasEscaladasDcmADg.map(Number).filter(n => !isNaN(n)) }, autorizacion_dcm: 'pendiente' },
          data: { autorizacion_dg: 'pendiente', autorizacion_dcm: 'aprobado' },
        });
      }

      // Historial de escalación
      const refIdEscalacion = origen === 'campana' ? (campaniaId || solicitudId) : (propuestaId || solicitudId);
      await tx.historial.create({
        data: {
          tipo: `autorizacion_solicitud_${origen}`,
          ref_id: refIdEscalacion,
          accion: `${carasEscaladasDcmADg.length} circuito(s) DCM escalado(s) a DG por mezcla DG+DCM`,
          detalles: JSON.stringify({
            usuario: responsableNombre,
            origen,
            solicitudId,
            propuestaId,
            campaniaId: campaniaId || null,
            motivo: 'mezcla_dg_dcm',
            carasEscaladasIds: carasEscaladasDcmADg,
          }),
        },
      });
    }

    // 2. Snapshot de caras + historial de solicitud de autorización
    const allCaraIds = [...new Set([...pendientesDg, ...pendientesDcm])];
    if (allCaraIds.length > 0) {
      const carasSnapshot = await tx.solicitudCaras.findMany({
        where: { id: { in: allCaraIds.map(Number).filter(n => !isNaN(n)) } },
        select: {
          id: true, articulo: true, ciudad: true, formato: true, tipo: true,
          caras: true, bonificacion: true, costo: true, tarifa_publica: true,
          caras_flujo: true, caras_contraflujo: true,
          autorizacion_dg: true, autorizacion_dcm: true,
        },
      });
      const refId = origen === 'campana' ? (campaniaId || solicitudId) : (propuestaId || solicitudId);
      const dirLabel = pendientesDg.length > 0 ? 'DG' : 'DCM';
      const totalCircuitos = pendientesDg.length + pendientesDcm.length;
      await tx.historial.create({
        data: {
          tipo: `autorizacion_solicitud_${origen}`,
          ref_id: refId,
          accion: `${responsableNombre} solicitó autorización ${dirLabel} — ${totalCircuitos} circuito(s)`,
          detalles: JSON.stringify({
            usuario: responsableNombre,
            origen,
            solicitudId,
            propuestaId,
            campaniaId: campaniaId || null,
            direccion: dirLabel,
            pendientesDg: pendientesDg.length,
            pendientesDcm: pendientesDcm.length,
            caras: carasSnapshot,
          }),
        },
      });
    }

    // 3. Tarea Filtro DG — va al Gerente Comercial del asesor (paso previo a DG).
    // Feedback 2026-07-17: el flujo DG ahora tiene 2 pasos. Primero el Gerente
    // Comercial revisa y decide "Enviar a DG" (crea Autorización DG real) o
    // "Rechazar como Corrección" (crea tarea Corrección al asesor).
    // Fallback: si el asesor no tiene Gerente Comercial asignado (matriz de
    // equipos incompleta), va directo al DG (mantiene compatibilidad).
    //
    // Feedback 2026-11-10 (Jos): desactivamos el Filtro DG también —
    // temporalmente las caras dg=pendiente van directo a Autorización DG
    // (comportamiento pre-filtro). Mismo patrón que FILTRO_DCM_HABILITADO:
    // todo el código del filtro (crearAutorizacionFiltroDg, aprobar/rechazar
    // filtro, resolverFiltroDg, etc.) queda intacto para reactivar sin
    // re-hacer nada. Al poner esto en true, el flujo vuelve a 2 pasos.
    const FILTRO_DG_HABILITADO = false;
    let tareaDgId: number | null = null;
    let tareaDgTipo: 'Filtro Autorización DG' | 'Autorización DG' = 'Autorización DG';
    if (pendientesDg.length > 0 && !existeTareaDg) {
      const usarFiltro = FILTRO_DG_HABILITADO && gerenteComercial !== null;
      const asignados = usarFiltro ? [gerenteComercial!] : usuariosDg;
      if (asignados.length > 0) {
        tareaDgTipo = usarFiltro ? 'Filtro Autorización DG' : 'Autorización DG';
        const desc = usarFiltro
          ? `Revisar ${pendientesDg.length} circuito(s) de la ${etiquetaOrigen} #${idOrigen} antes de enviar a Dirección General.`
          : `Se requiere autorización de Dirección General para ${pendientesDg.length} circuito(s) de la ${etiquetaOrigen} #${idOrigen}`;
        const titulo = usarFiltro
          ? `Filtro autorización DG - ${etiquetaOrigen} #${idOrigen}`
          : `Autorización requerida - ${etiquetaOrigen} #${idOrigen}`;
        const tareaDg = await tx.tareas.create({
          data: {
            tipo: tareaDgTipo,
            titulo,
            descripcion: desc,
            estatus: 'Pendiente',
            id_responsable: responsableId,
            responsable: responsableNombre,
            id_solicitud: solicitudId.toString(),
            id_propuesta: propuestaId?.toString() || null,
            campania_id: campaniaId || null,
            contenido: origen,
            id_asignado: asignados.map(u => u.id).join(','),
            asignado: asignados.map(u => u.nombre).join(', '),
            fecha_fin: fechaFin
          }
        });
        tareaDgId = tareaDg.id;
      }
    }

    // 4. Tarea DCM — feedback Jos 2026-11-05: el "Filtro DCM con gerentes"
    // ya no se contempla. Todas las caras dcm=pendiente van directo a
    // 'Autorización DCM' (Rodrigo Margain, o Marcos en UDC). El flujo
    // intermedio por GC fue eliminado (antes estaba bajo flag false).
    let tareaDcmId: number | null = null;
    const tareaDcmTipo: 'Autorización DCM' = 'Autorización DCM';
    if (pendientesDcm.length > 0 && !existeTareaDcm) {
      // UDC: la autorización DCM va a la Dirección Comercial de Aeropuerto (Marcos).
      // Si no hay ese usuario en el entorno, fallback al DCM normal (Rodrigo) para
      // no perder la tarea.
      const asignadosDcm = esVentaUDC && usuariosDcmUDC.length > 0 ? usuariosDcmUDC : usuariosDcm;
      if (asignadosDcm.length > 0) {
        const descDcm = `Se requiere autorización de Dirección Comercial para ${pendientesDcm.length} circuito(s) de la ${etiquetaOrigen} #${idOrigen}`;
        const tituloDcm = `Autorización requerida - ${etiquetaOrigen} #${idOrigen}`;
        const tareaDcm = await tx.tareas.create({
          data: {
            tipo: tareaDcmTipo,
            titulo: tituloDcm,
            descripcion: descDcm,
            estatus: 'Pendiente',
            id_responsable: responsableId,
            responsable: responsableNombre,
            id_solicitud: solicitudId.toString(),
            id_propuesta: propuestaId?.toString() || null,
            campania_id: campaniaId || null,
            contenido: origen,
            id_asignado: asignadosDcm.map(u => u.id).join(','),
            asignado: asignadosDcm.map(u => u.nombre).join(', '),
            fecha_fin: fechaFin
          }
        });
        tareaDcmId = tareaDcm.id;
      }
    }

    return { tareaDgId, tareaDcmId, tareaDgTipo, tareaDcmTipo };
  }, { timeout: 30000 });

  // === EMITIR SOCKETS DESPUÉS DEL COMMIT ===
  // Solo notificamos si el INSERT realmente persistió (tx exitosa).
  if (result.tareaDgId) {
    emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
      tareaId: result.tareaDgId,
      tipo: result.tareaDgTipo,
      origen,
      solicitudId,
      propuestaId,
      campaniaId: campaniaId || null
    });
    emitToAll(SOCKET_EVENTS.TAREA_CREADA, {
      tareaId: result.tareaDgId,
      tipo: result.tareaDgTipo,
      origen,
      solicitudId,
      propuestaId,
      campaniaId: campaniaId || null
    });
  }
  if (result.tareaDcmId) {
    emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
      tareaId: result.tareaDcmId,
      tipo: result.tareaDcmTipo,
      origen,
      solicitudId,
      propuestaId,
      campaniaId: campaniaId || null
    });
    emitToAll(SOCKET_EVENTS.TAREA_CREADA, {
      tareaId: result.tareaDcmId,
      tipo: result.tareaDcmTipo,
      origen,
      solicitudId,
      propuestaId,
      campaniaId: campaniaId || null
    });
  }
}

/**
 * Aprueba las caras pendientes de un tipo específico
 * Ahora actualiza la columna correspondiente: autorizacion_dg o autorizacion_dcm
 */
export async function aprobarCaras(
  idquote: string,
  tipoAutorizacion: 'dg' | 'dcm',
  aprobadorId: number,
  aprobadorNombre: string
): Promise<{ carasAprobadas: number }> {
  const columna = tipoAutorizacion === 'dg' ? 'autorizacion_dg' : 'autorizacion_dcm';

  // Actualizar caras pendientes a aprobado en la columna correspondiente
  const result = await prisma.solicitudCaras.updateMany({
    where: {
      idquote,
      [columna]: 'pendiente'
    },
    data: {
      [columna]: 'aprobado'
    }
  });

  // Verificar si quedan pendientes
  const { tienePendientes, pendientesDg, pendientesDcm } = await verificarCarasPendientes(idquote);

  // El idquote es el ID de propuesta, usarlo para buscar tareas
  const propuestaId = idquote;

  // Buscar solicitud_id para limpiar tareas tanto por propuesta como por solicitud
  const propParaSolicitud = await prisma.propuesta.findFirst({
    where: { id: parseInt(propuestaId) },
    select: { solicitud_id: true }
  });
  const solicitudIdStr = propParaSolicitud?.solicitud_id?.toString();

  // Condición OR: tareas de esta propuesta O tareas de la solicitud origen
  const tareaWhereBase = {
    OR: [
      { id_propuesta: propuestaId },
      ...(solicitudIdStr ? [{ id_solicitud: solicitudIdStr, id_propuesta: null }] : []),
    ],
    estatus: 'Pendiente' as const,
  };

  // Si ya no hay pendientes de ningún tipo, marcar TODAS las tareas de autorización como atendidas
  if (!tienePendientes) {
    await prisma.tareas.updateMany({
      where: { ...tareaWhereBase, tipo: { contains: 'Autorización' } },
      data: { estatus: 'Atendido' }
    });
  } else {
    // Marcar solo la tarea del tipo específico como atendida SI ya no hay pendientes de ese tipo
    const tipoTarea = tipoAutorizacion === 'dg' ? 'Autorización DG' : 'Autorización DCM';
    const pendientesDelTipo = tipoAutorizacion === 'dg' ? pendientesDg : pendientesDcm;

    // Solo marcar como atendida si ya no hay más pendientes de este tipo
    if (pendientesDelTipo.length === 0) {
      await prisma.tareas.updateMany({
        where: { ...tareaWhereBase, tipo: tipoTarea },
        data: { estatus: 'Atendido' }
      });

      // Si DG acaba de aprobar y quedan pendientes DCM, crear tarea DCM
      if (tipoAutorizacion === 'dg' && pendientesDcm.length > 0) {
        console.log('[aprobarCaras] DG aprobó, creando tarea DCM para', pendientesDcm.length, 'circuito(s)');
        const prop = await prisma.propuesta.findFirst({
          where: { id: parseInt(propuestaId) },
          select: { solicitud_id: true }
        });
        if (prop) {
          await crearTareasAutorizacion(
            prop.solicitud_id,
            parseInt(propuestaId),
            aprobadorId,
            aprobadorNombre,
            [],
            pendientesDcm,
            'propuesta'
          );
        }
      }
    }
  }

  // Crear notificación de aprobación solo si se aprobaron caras
  if (result.count === 0) {
    return { carasAprobadas: 0 };
  }

  const propuesta = await prisma.propuesta.findFirst({
    where: { id: parseInt(propuestaId) },
    select: { solicitud_id: true }
  });

  if (propuesta) {
    // Buscar la tarea de autorización original para saber quién la solicitó y el origen
    const tipoTareaAuth = tipoAutorizacion === 'dg' ? 'Autorización DG' : 'Autorización DCM';
    const tareaOriginal = await prisma.tareas.findFirst({
      where: {
        id_propuesta: propuestaId,
        tipo: tipoTareaAuth,
      },
      orderBy: { created_at: 'desc' },
      select: { id_responsable: true, responsable: true, contenido: true, campania_id: true }
    });

    // Fallback al creador de la solicitud
    const solicitud = await prisma.solicitud.findUnique({
      where: { id: propuesta.solicitud_id },
      select: { usuario_id: true, nombre_usuario: true }
    });

    const destinatarioId = solicitud?.usuario_id;
    const destinatarioNombre = solicitud?.nombre_usuario || '';
    const origen = tareaOriginal?.contenido || 'solicitud';
    const etiquetaOrigen = origen === 'campana' ? 'Campaña' : origen === 'propuesta' ? 'Propuesta' : 'Solicitud';
    const idOrigen = origen === 'campana' ? (tareaOriginal?.campania_id || propuesta.solicitud_id)
      : origen === 'propuesta' ? propuestaId
      : propuesta.solicitud_id;

    if (destinatarioId) {
      const tipoLabel = tipoAutorizacion === 'dg' ? 'Dirección General' : 'Dirección Comercial';
      const notifAprobacion = await prisma.tareas.create({
        data: {
          tipo: `Aprobación ${tipoAutorizacion.toUpperCase()}`,
          titulo: `${etiquetaOrigen} #${idOrigen} - Aprobación ${tipoAutorizacion.toUpperCase()}`,
          descripcion: `${result.count} circuito(s) de tu ${etiquetaOrigen.toLowerCase()} han sido aprobados por ${tipoLabel} (${aprobadorNombre}).`,
          estatus: 'Pendiente',
          id_responsable: destinatarioId,
          responsable: destinatarioNombre,
          id_solicitud: propuesta.solicitud_id.toString(),
          id_propuesta: propuestaId,
          campania_id: tareaOriginal?.campania_id || null,
          contenido: origen,
          id_asignado: destinatarioId.toString(),
          asignado: destinatarioNombre,
          fecha_inicio: new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })),
          fecha_fin: (() => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })); d.setDate(d.getDate() + 7); return d; })(),
        }
      });

      // Emitir notificación via WebSocket
      emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
        tareaId: notifAprobacion.id,
        tipo: `Aprobación ${tipoAutorizacion.toUpperCase()}`,
        solicitudId: propuesta.solicitud_id
      });
      emitToAll(SOCKET_EVENTS.TAREA_CREADA, {
        tareaId: notifAprobacion.id,
        tipo: `Aprobación ${tipoAutorizacion.toUpperCase()}`,
        solicitudId: propuesta.solicitud_id
      });

      // Además del asesor/creador, notificar al Gerente Comercial que filtró
      // (solo para DG — DCM ya no tiene filtro intermedio con gerentes,
      // feedback Jos 2026-11-05).
      if (tipoAutorizacion === 'dg') {
        const gerente = await getGerenteComercialParaSolicitud(propuesta.solicitud_id);
        if (gerente && gerente.id !== destinatarioId) {
          const notifGerente = await prisma.tareas.create({
            data: {
              tipo: `Aprobación ${tipoAutorizacion.toUpperCase()}`,
              titulo: `${etiquetaOrigen} #${idOrigen} - Aprobación ${tipoAutorizacion.toUpperCase()}`,
              descripcion: `${result.count} circuito(s) que enviaste a Dirección General fueron aprobados por ${aprobadorNombre}.`,
              estatus: 'Pendiente',
              id_responsable: gerente.id,
              responsable: gerente.nombre,
              id_solicitud: propuesta.solicitud_id.toString(),
              id_propuesta: propuestaId,
              campania_id: tareaOriginal?.campania_id || null,
              contenido: origen,
              id_asignado: gerente.id.toString(),
              asignado: gerente.nombre,
              fecha_inicio: new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })),
              fecha_fin: (() => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })); d.setDate(d.getDate() + 7); return d; })(),
            }
          });
          emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, { tareaId: notifGerente.id, tipo: `Aprobación ${tipoAutorizacion.toUpperCase()}` });
        }
      }
    }
  }

  return { carasAprobadas: result.count };
}

/**
 * Rechaza las caras de una solicitud para un tipo específico de autorización
 * Solo marca la columna correspondiente como rechazada (autorizacion_dg o autorizacion_dcm)
 */
export async function rechazarSolicitud(
  idquote: string,
  solicitudId: number,
  rechazadorId: number,
  rechazadorNombre: string,
  comentario: string,
  tipoAutorizacion: 'dg' | 'dcm'
): Promise<{ carasRechazadas: number }> {
  const columna = tipoAutorizacion === 'dg' ? 'autorizacion_dg' : 'autorizacion_dcm';

  // Marcar solo las caras con autorización pendiente del tipo correspondiente como rechazadas
  // NO cambiamos el status de la solicitud, solo de las caras
  const updateResult = await prisma.solicitudCaras.updateMany({
    where: {
      idquote,
      [columna]: 'pendiente'
    },
    data: {
      [columna]: 'rechazado'
    }
  });

  // Idempotencia: si no habia caras pendientes, este es un retry (doble-click).
  // No cambiar tareas ni crear notificaciones — el primer request ya lo hizo.
  if (updateResult.count === 0) {
    return { carasRechazadas: 0 };
  }

  // Marcar solo la tarea del tipo específico como rechazada
  const tipoTarea = tipoAutorizacion === 'dg' ? 'Autorización DG' : 'Autorización DCM';
  await prisma.tareas.updateMany({
    where: {
      OR: [
        { id_propuesta: idquote },
        { id_solicitud: solicitudId.toString() },
      ],
      tipo: tipoTarea,
      estatus: 'Pendiente'
    },
    data: {
      estatus: 'Rechazado'
    }
  });

  // Crear notificación para quien solicitó la autorización (no necesariamente el creador de la solicitud)
  const tipoLabel = tipoAutorizacion === 'dg' ? 'Dirección General' : 'Dirección Comercial';

  // Buscar la tarea de autorización original para saber quién la solicitó y el origen
  const tareaOriginal = await prisma.tareas.findFirst({
    where: {
      id_solicitud: solicitudId.toString(),
      tipo: tipoTarea,
    },
    orderBy: { created_at: 'desc' },
    select: { id_responsable: true, responsable: true, contenido: true, id_propuesta: true, campania_id: true }
  });

  // Fallback al creador de la solicitud si no se encuentra la tarea original
  const solicitud = await prisma.solicitud.findUnique({
    where: { id: solicitudId },
    select: { usuario_id: true, nombre_usuario: true }
  });

  const destinatarioId = solicitud?.usuario_id;
  const destinatarioNombre = solicitud?.nombre_usuario || '';

  if (destinatarioId) {
    const origen = tareaOriginal?.contenido || 'solicitud';
    const etiquetaOrigen = origen === 'campana' ? 'Campaña' : origen === 'propuesta' ? 'Propuesta' : 'Solicitud';
    const idOrigen = origen === 'campana' ? (tareaOriginal?.campania_id || solicitudId)
      : origen === 'propuesta' ? (tareaOriginal?.id_propuesta || idquote)
      : solicitudId;

    const notifRechazo = await prisma.tareas.create({
      data: {
        tipo: `Rechazo ${tipoAutorizacion.toUpperCase()}`,
        titulo: `${etiquetaOrigen} #${idOrigen} - Rechazo ${tipoAutorizacion.toUpperCase()}`,
        descripcion: `Tu ${etiquetaOrigen.toLowerCase()} ha sido rechazada por ${tipoLabel} (${rechazadorNombre}). Motivo: ${comentario}. Haz clic para editar y corregir las caras.`,
        estatus: 'Pendiente',
        id_responsable: destinatarioId,
        responsable: destinatarioNombre,
        id_solicitud: solicitudId.toString(),
        id_propuesta: idquote,
        campania_id: tareaOriginal?.campania_id || null,
        contenido: origen,
        id_asignado: destinatarioId.toString(),
        asignado: destinatarioNombre,
        fecha_inicio: new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })),
        fecha_fin: (() => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })); d.setDate(d.getDate() + 7); return d; })(),
      }
    });

    // Emitir notificación via WebSocket
    emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
      tareaId: notifRechazo.id,
      tipo: 'Rechazo Autorización',
      solicitudId
    });
    emitToAll(SOCKET_EVENTS.TAREA_CREADA, {
      tareaId: notifRechazo.id,
      tipo: 'Rechazo Autorización',
      solicitudId
    });

    // Además del asesor/creador, notificar al Gerente Comercial que filtró
    // (solo para DG — DCM ya no tiene filtro intermedio con gerentes,
    // feedback Jos 2026-11-05).
    if (tipoAutorizacion === 'dg') {
      const gerenteR = await getGerenteComercialParaSolicitud(solicitudId);
      if (gerenteR && gerenteR.id !== destinatarioId) {
        const notifGerente = await prisma.tareas.create({
          data: {
            tipo: `Rechazo ${tipoAutorizacion.toUpperCase()}`,
            titulo: `${etiquetaOrigen} #${idOrigen} - Rechazo ${tipoAutorizacion.toUpperCase()}`,
            descripcion: `La ${etiquetaOrigen.toLowerCase()} que enviaste a Dirección General fue rechazada por ${rechazadorNombre}. Motivo: ${comentario}`,
            estatus: 'Pendiente',
            id_responsable: gerenteR.id,
            responsable: gerenteR.nombre,
            id_solicitud: solicitudId.toString(),
            id_propuesta: idquote,
            campania_id: tareaOriginal?.campania_id || null,
            contenido: origen,
            id_asignado: gerenteR.id.toString(),
            asignado: gerenteR.nombre,
            fecha_inicio: new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })),
            fecha_fin: (() => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })); d.setDate(d.getDate() + 7); return d; })(),
          }
        });
        emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, { tareaId: notifGerente.id, tipo: `Rechazo ${tipoAutorizacion.toUpperCase()}` });
      }
    }
  }

  return { carasRechazadas: updateResult.count };
}

/**
 * Filtro DG — el Gerente Comercial aprueba y pasa a DG.
 * Cierra la tarea Filtro Autorización DG y crea la Autorización DG real
 * asignada al Director General. Feedback 2026-07-15.
 * Feedback 2026-08-15: acepta `comentario` opcional. Si viene con texto, se
 * crea una tarea 'Notificación' al asesor (creador) con el comentario, para
 * que sepa que su filtro fue aprobado con nota del gerente.
 */
export async function aprobarFiltroDg(
  tareaFiltroId: number,
  aprobadorNombre: string,
  comentario?: string
): Promise<{ tareaDgId: number; tareaNotifAsesorId: number | null }> {
  const filtro = await prisma.tareas.findUnique({ where: { id: tareaFiltroId } });
  if (!filtro || filtro.tipo !== 'Filtro Autorización DG') {
    throw new Error('Tarea de filtro no encontrada');
  }
  if (filtro.estatus === 'Atendido' || filtro.estatus === 'Cancelado' || filtro.estatus === 'Rechazado') {
    throw new Error('La tarea de filtro ya fue procesada');
  }

  const usuariosDg = await prisma.usuario.findMany({
    where: {
      deleted_at: null,
      OR: [
        { puesto: 'DG' },
        { puesto: 'Director General' },
        { puesto: 'Dirección General' },
        { puesto: 'Direccion General' },
        { user_role: 'Director General' },
      ],
    },
    select: { id: true, nombre: true }
  });
  if (usuariosDg.length === 0) {
    throw new Error('No hay usuarios Director General configurados');
  }

  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const fechaFin = new Date(now.getTime());
  fechaFin.setDate(fechaFin.getDate() + 7);

  const comentarioLimpio = (comentario || '').trim();

  // La descripción del filtro dice "Revisar N circuito(s) ... antes de
  // enviar a Dirección General" y aquí ya está CON Dirección General.
  // Feedback 2026-09-17 (Jos).
  const origenFiltro = filtro.contenido || 'solicitud';
  const etiquetaFiltro = origenFiltro === 'campana' ? 'Campaña' : origenFiltro === 'propuesta' ? 'Propuesta' : 'Solicitud';
  const idOrigenFiltro = filtro.campania_id
    || (filtro.id_propuesta ? parseInt(filtro.id_propuesta) : 0)
    || (filtro.id_solicitud ? parseInt(filtro.id_solicitud) : 0);
  const circuitosFiltro = Number(/(\d+)\s*circuito/i.exec(filtro.descripcion || '')?.[1]) || 0;
  const descripcionDg = circuitosFiltro > 0 && idOrigenFiltro
    ? `Se requiere autorización de Dirección General para ${circuitosFiltro} circuito(s) de la ${etiquetaFiltro} #${idOrigenFiltro}`
    : 'Se requiere autorización de Dirección General';

  const result = await prisma.$transaction(async (tx) => {
    await tx.tareas.update({
      where: { id: tareaFiltroId },
      data: { estatus: 'Atendido' },
    });
    const tareaDg = await tx.tareas.create({
      data: {
        tipo: 'Autorización DG',
        titulo: filtro.titulo?.replace('Filtro autorización DG', 'Autorización requerida') || 'Autorización requerida',
        descripcion: descripcionDg,
        estatus: 'Pendiente',
        id_responsable: filtro.id_responsable,
        responsable: filtro.responsable,
        id_solicitud: filtro.id_solicitud,
        id_propuesta: filtro.id_propuesta,
        campania_id: filtro.campania_id,
        contenido: filtro.contenido,
        id_asignado: usuariosDg.map(u => u.id).join(','),
        asignado: usuariosDg.map(u => u.nombre).join(', '),
        fecha_fin: fechaFin,
      },
    });

    let tareaNotifAsesorId: number | null = null;
    if (comentarioLimpio && filtro.id_responsable) {
      const origen = filtro.contenido || 'solicitud';
      const etiquetaOrigen = origen === 'campana' ? 'Campaña' : origen === 'propuesta' ? 'Propuesta' : 'Solicitud';
      const idOrigenNotif = filtro.campania_id || (filtro.id_propuesta ? parseInt(filtro.id_propuesta) : 0) || (filtro.id_solicitud ? parseInt(filtro.id_solicitud) : 0);
      const tareaNotif = await tx.tareas.create({
        data: {
          tipo: 'Notificación',
          titulo: `Filtro DG aprobado con comentario - ${etiquetaOrigen} #${idOrigenNotif}`,
          descripcion: `${aprobadorNombre} (Gerente Comercial) aprobó el filtro y envió a Dirección General.\n\nComentario: ${comentarioLimpio}`,
          estatus: 'Pendiente',
          id_responsable: filtro.id_responsable,
          responsable: filtro.responsable,
          id_solicitud: filtro.id_solicitud,
          id_propuesta: filtro.id_propuesta,
          campania_id: filtro.campania_id,
          contenido: origen,
          id_asignado: String(filtro.id_responsable),
          asignado: filtro.responsable,
          fecha_fin: fechaFin,
        },
      });
      tareaNotifAsesorId = tareaNotif.id;
    }

    await tx.historial.create({
      data: {
        tipo: `autorizacion_solicitud_${filtro.contenido || 'solicitud'}`,
        ref_id: filtro.campania_id || (filtro.id_propuesta ? parseInt(filtro.id_propuesta) : 0) || (filtro.id_solicitud ? parseInt(filtro.id_solicitud) : 0),
        accion: `${aprobadorNombre} (Gerente Comercial) aprobó filtro y envió a Dirección General${comentarioLimpio ? ' (con comentario)' : ''}`,
        detalles: JSON.stringify({ tareaFiltroId, tareaDgId: tareaDg.id, aprobadorNombre, comentario: comentarioLimpio || null, tareaNotifAsesorId }),
      },
    });
    return { tareaDgId: tareaDg.id, tareaNotifAsesorId };
  });

  emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
    tareaId: result.tareaDgId,
    tipo: 'Autorización DG',
  });
  emitToAll(SOCKET_EVENTS.TAREA_CREADA, {
    tareaId: result.tareaDgId,
    tipo: 'Autorización DG',
  });
  if (result.tareaNotifAsesorId) {
    emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
      tareaId: result.tareaNotifAsesorId,
      tipo: 'Notificación',
    });
    emitToAll(SOCKET_EVENTS.TAREA_CREADA, {
      tareaId: result.tareaNotifAsesorId,
      tipo: 'Notificación',
    });
  }

  return result;
}


/**
 * Filtro DG — el Gerente Comercial rechaza como Corrección.
 * Cierra la tarea Filtro Autorización DG y crea una tarea Corrección al
 * creador de la solicitud/propuesta/campaña para que ajuste antes de
 * volver a enviarla. Feedback 2026-07-15.
 */
export async function rechazarFiltroDgComoCorreccion(
  tareaFiltroId: number,
  rechazadorNombre: string,
  motivo: string
): Promise<{ tareaCorreccionId: number }> {
  const filtro = await prisma.tareas.findUnique({ where: { id: tareaFiltroId } });
  if (!filtro || filtro.tipo !== 'Filtro Autorización DG') {
    throw new Error('Tarea de filtro no encontrada');
  }
  if (filtro.estatus === 'Atendido' || filtro.estatus === 'Cancelado' || filtro.estatus === 'Rechazado') {
    throw new Error('La tarea de filtro ya fue procesada');
  }
  if (!motivo || !motivo.trim()) {
    throw new Error('Motivo de la corrección requerido');
  }

  // Localizar creador de la solicitud/propuesta/campaña
  const solId = filtro.id_solicitud ? parseInt(filtro.id_solicitud) : NaN;
  let creadorId: number | null = null;
  let creadorNombre: string | null = null;
  if (!isNaN(solId)) {
    const sol = await prisma.solicitud.findFirst({
      where: { id: solId, deleted_at: null },
      select: { usuario_id: true, nombre_usuario: true, asesor: true },
    });
    if (sol) {
      creadorId = sol.usuario_id ?? null;
      creadorNombre = sol.nombre_usuario || sol.asesor || null;
    }
  }
  if (!creadorId) {
    throw new Error('No se pudo determinar el creador de la solicitud para crear la Corrección');
  }

  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const fechaFin = new Date(now.getTime());
  fechaFin.setDate(fechaFin.getDate() + 7);

  const origen = filtro.contenido || 'solicitud';
  const etiquetaOrigen = origen === 'campana' ? 'Campaña' : origen === 'propuesta' ? 'Propuesta' : 'Solicitud';
  const idOrigen = filtro.campania_id || (filtro.id_propuesta ? parseInt(filtro.id_propuesta) : 0) || solId;

  const result = await prisma.$transaction(async (tx) => {
    // Se marca 'Rechazado' (no 'Atendido') para distinguir en la UI que el Gerente
    // DEVOLVIÓ el filtro a corrección, no que lo aprobó. El front muestra
    // "Devuelta a corrección" para tareas 'Filtro Autorización DG' en este estado
    // (en vez de "Aprobada"). 'Rechazado' ya cuenta como tarea cerrada en
    // filtros/conteos y el guard de "ya procesada", así que no altera esos flujos.
    await tx.tareas.update({
      where: { id: tareaFiltroId },
      data: { estatus: 'Rechazado' },
    });

    // Marcar las caras que estaban pendientes DG como 'correccion' para que
    // en la UI aparezcan con badge naranja "Corrección", plumita habilitada
    // y boton de reenviar. Feedback Jos 2026-07-17.
    let carasCorregidas = 0;
    if (filtro.id_propuesta) {
      const upd = await tx.solicitudCaras.updateMany({
        where: { idquote: filtro.id_propuesta, autorizacion_dg: 'pendiente' },
        data: { autorizacion_dg: 'correccion' },
      });
      carasCorregidas = upd.count;
    } else if (solId && !isNaN(solId)) {
      // Solicitud sin propuesta aun: buscar caras via solicitudCaras.
      // (Caso raro; solicitudes tienen sus caras vinculadas por idquote.)
      const propuestas = await tx.propuesta.findMany({
        where: { solicitud_id: solId },
        select: { id: true },
      });
      for (const p of propuestas) {
        const upd = await tx.solicitudCaras.updateMany({
          where: { idquote: String(p.id), autorizacion_dg: 'pendiente' },
          data: { autorizacion_dg: 'correccion' },
        });
        carasCorregidas += upd.count;
      }
    }

    const tareaCorreccion = await tx.tareas.create({
      data: {
        tipo: 'Corrección Autorización',
        titulo: `Corrección Autorización DG - ${etiquetaOrigen} #${idOrigen}`,
        descripcion: `El Gerente Comercial (${rechazadorNombre}) devolvió esta ${etiquetaOrigen.toLowerCase()} para corrección antes de enviarla a Dirección General.\n\nMotivo: ${motivo}\n\n${carasCorregidas} circuito(s) en estado de corrección — edita y reenvía a autorización.`,
        estatus: 'Pendiente',
        id_responsable: creadorId,
        responsable: creadorNombre,
        id_solicitud: filtro.id_solicitud,
        id_propuesta: filtro.id_propuesta,
        campania_id: filtro.campania_id,
        contenido: origen,
        id_asignado: String(creadorId),
        asignado: creadorNombre,
        fecha_fin: fechaFin,
      },
    });
    await tx.historial.create({
      data: {
        tipo: `autorizacion_solicitud_${origen}`,
        ref_id: idOrigen,
        accion: `${rechazadorNombre} (Gerente Comercial) devolvió para corrección — ${carasCorregidas} circuito(s) marcados`,
        detalles: JSON.stringify({ tareaFiltroId, tareaCorreccionId: tareaCorreccion.id, motivo, creadorId, creadorNombre, carasCorregidas }),
      },
    });
    return { tareaCorreccionId: tareaCorreccion.id, carasCorregidas };
  });

  emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
    tareaId: result.tareaCorreccionId,
    tipo: 'Corrección Autorización',
  });
  emitToAll(SOCKET_EVENTS.TAREA_CREADA, {
    tareaId: result.tareaCorreccionId,
    tipo: 'Corrección Autorización',
  });

  return result;
}

/**
 * Obtiene el resumen de autorización de una solicitud
 * Ahora verifica ambas columnas: autorizacion_dg y autorizacion_dcm
 */
export async function obtenerResumenAutorizacion(idquote: string): Promise<{
  totalCaras: number;
  aprobadas: number;
  pendientesDg: number;
  pendientesDcm: number;
  rechazadas: number;
  puedeContinuar: boolean;
}> {
  // Demo: sin autorizaciones, todas las caras cuentan como aprobadas.
  if (!AUTORIZACIONES_DIRECCION_HABILITADAS) {
    const totalCaras = await prisma.solicitudCaras.count({ where: { idquote } });
    return { totalCaras, aprobadas: totalCaras, pendientesDg: 0, pendientesDcm: 0, rechazadas: 0, puedeContinuar: true };
  }

  const caras = await prisma.solicitudCaras.findMany({
    where: { idquote },
    select: { autorizacion_dg: true, autorizacion_dcm: true }
  });

  // Una cara está completamente aprobada si ambas autorizaciones están aprobadas
  const aprobadas = caras.filter(c =>
    c.autorizacion_dg === 'aprobado' && c.autorizacion_dcm === 'aprobado'
  ).length;

  // Caras con DG pendiente
  const pendientesDg = caras.filter(c => c.autorizacion_dg === 'pendiente').length;

  // Caras con DCM pendiente
  const pendientesDcm = caras.filter(c => c.autorizacion_dcm === 'pendiente').length;

  // Una cara está rechazada si cualquiera de las dos está rechazada
  const rechazadas = caras.filter(c =>
    c.autorizacion_dg === 'rechazado' || c.autorizacion_dcm === 'rechazado'
  ).length;

  const conteo = {
    totalCaras: caras.length,
    aprobadas,
    pendientesDg,
    pendientesDcm,
    rechazadas,
    puedeContinuar: pendientesDg === 0 && pendientesDcm === 0 && rechazadas === 0
  };

  return conteo;
}

/**
 * Envía un resumen diario a los directores (DG y DCM) con las tareas de autorización pendientes.
 * Se invoca desde un scheduler (9am y 4pm hora CDMX). Si no hay pendientes no envía nada.
 * Cada director recibe únicamente el conteo correspondiente a su rol.
 */
export async function enviarResumenAutorizacionesPendientes(): Promise<void> {
  const [pendientesDg, pendientesDcm] = await Promise.all([
    prisma.tareas.count({
      where: { tipo: 'Autorización DG', estatus: 'Pendiente' }
    }),
    prisma.tareas.count({
      where: { tipo: 'Autorización DCM', estatus: 'Pendiente' }
    })
  ]);

  if (pendientesDg === 0 && pendientesDcm === 0) {
    console.log('[ResumenAutorizaciones] Sin tareas pendientes, no se envía correo');
    return;
  }

  const [usuariosDg, usuariosDcm] = await Promise.all([
    prisma.usuario.findMany({
      where: {
        deleted_at: null,
        // Solo puesto/user_role exactos. Quitamos area para no arrastrar
        // a Director General Adjunto / Desarrollo Nuevos Negocios que
        // comparten el area pero no el puesto.
        OR: [
          { puesto: 'DG' },
          { puesto: 'Director General' },
          { puesto: 'Dirección General' },
          { puesto: 'Direccion General' },
          { user_role: 'Director General' },
        ],
      },
      select: { id: true, nombre: true, correo_electronico: true }
    }),
    prisma.usuario.findMany({
      where: {
        deleted_at: null,
        OR: [
          { puesto: 'DCM' },
          { puesto: 'Director Comercial' },
          { puesto: 'Dirección Comercial' },
          { puesto: 'Direccion Comercial' },
          { user_role: 'Director Comercial' },
          { user_role: 'Dirección Comercial' },
        ],
      },
      select: { id: true, nombre: true, correo_electronico: true }
    })
  ]);

  const envios: Promise<void>[] = [];

  if (pendientesDg > 0) {
    for (const u of usuariosDg) {
      if (!u.correo_electronico) continue;
      if (!(await correoPermitido(u.id, 'tarea', 'Autorización DG'))) continue;
      envios.push(
        enviarCorreoResumenAutorizacion(u.correo_electronico, u.nombre, 'DG', pendientesDg)
          .catch(err => console.error(`[ResumenAutorizaciones] Error enviando a ${u.correo_electronico}:`, err))
      );
    }
  }

  if (pendientesDcm > 0) {
    for (const u of usuariosDcm) {
      if (!u.correo_electronico) continue;
      if (!(await correoPermitido(u.id, 'tarea', 'Autorización DCM'))) continue;
      envios.push(
        enviarCorreoResumenAutorizacion(u.correo_electronico, u.nombre, 'DCM', pendientesDcm)
          .catch(err => console.error(`[ResumenAutorizaciones] Error enviando a ${u.correo_electronico}:`, err))
      );
    }
  }

  await Promise.all(envios);
  console.log(`[ResumenAutorizaciones] Enviados ${envios.length} correos (DG=${pendientesDg}, DCM=${pendientesDcm})`);
}

async function enviarCorreoResumenAutorizacion(
  destinatarioEmail: string,
  destinatarioNombre: string,
  rol: 'DG' | 'DCM',
  cantidad: number
): Promise<void> {
  const rolLabel = rol === 'DG' ? 'Dirección General' : 'Dirección Comercial';
  const plural = cantidad === 1 ? 'tarea pendiente' : 'tareas pendientes';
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
            <tr>
              <td style="background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); padding: 32px 40px; text-align: center;">
                <h1 style="color: #ffffff; margin: 0; font-size: 32px; font-weight: 700;">QEB</h1>
                <p style="color: rgba(255,255,255,0.85); margin: 6px 0 0 0; font-size: 13px; font-weight: 500;">OOH Management</p>
              </td>
            </tr>
            <tr>
              <td style="padding: 40px;">
                <h2 style="color: #1f2937; margin: 0 0 8px 0; font-size: 22px; font-weight: 600;">Resumen de autorizaciones pendientes</h2>
                <p style="color: #6b7280; margin: 0 0 20px 0; font-size: 15px; line-height: 1.5;">
                  Hola <strong style="color: #374151;">${destinatarioNombre}</strong>, tienes autorizaciones pendientes de revisión.
                </p>
                <div style="background-color: #f5f3ff; border-left: 4px solid #8b5cf6; padding: 18px 20px; border-radius: 0 8px 8px 0; margin: 0 0 24px 0;">
                  <p style="color: #6b7280; margin: 0 0 6px 0; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">${rolLabel}</p>
                  <p style="color: #1f2937; margin: 0; font-size: 28px; font-weight: 700;">${cantidad} <span style="font-size:15px; font-weight:500; color:#6b7280;">${plural}</span></p>
                </div>
                <table width="100%" cellpadding="0" cellspacing="0">
                  <tr>
                    <td align="center">
                      <a href="${APP_URL}/tareas" style="display: inline-block; background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); color: #ffffff; padding: 14px 40px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 15px; box-shadow: 0 4px 14px rgba(139, 92, 246, 0.4);">Ver Tareas</a>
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

  await transporter.sendMail({
    from: `"QEB Sistema" <${process.env.SMTP_USER}>`,
    to: destinatarioEmail,
    subject: `🔔 Resumen ${rol}: ${cantidad} ${plural} de autorización`,
    html: htmlBody,
  });
}

export default {
  calcularEstadoAutorizacion,
  verificarCarasPendientes,
  verificarCarasRechazadas,
  crearTareasAutorizacion,
  aprobarCaras,
  rechazarSolicitud,
  obtenerResumenAutorizacion,
  enviarResumenAutorizacionesPendientes,
  depurarTareasAutorizacionResueltas
};

/**
 * Depura tareas de autorización que siguen como Pendiente/Activo
 * pero cuyas caras ya fueron todas resueltas (aprobadas o rechazadas).
 */
export async function depurarTareasAutorizacionResueltas(): Promise<number> {
  // BUG ticket #81359 (Aylin 29-sep-2026): las tareas de tipo
  // 'Filtro Autorización Eliminación' y 'Autorización Eliminación'
  // caían en este cron por el LIKE '%Autorización%' y se marcaban
  // como Atendido sin ejecutar la eliminación real (7 tareas cerradas
  // → 0 circuitos eliminados). El cron las dedupaba por
  // (id_propuesta + tipo) y a la última la marcaba Atendido porque las
  // caras ya estaban DG-aprobadas. Estos tipos tienen su propio flujo
  // (aprobarEliminacionCampana / rechazarEliminacionCampana) que hace
  // el soft-delete y no deben ser tocados por el cron.
  const tareasAbiertas = await prisma.tareas.findMany({
    where: {
      tipo: { contains: 'Autorización' },
      NOT: {
        tipo: { in: [TIPO_FILTRO_ELIMINACION, TIPO_AUTORIZACION_ELIMINACION] },
      },
      estatus: { notIn: ['Atendido', 'Cancelado', 'Rechazado'] },
    },
    select: { id: true, tipo: true, id_propuesta: true, id_solicitud: true },
  });

  let finalizadas = 0;

  // Deduplicar: agrupar por (id_propuesta + tipo) y quedarse solo con la más reciente
  const gruposPorPropuesta = new Map<string, typeof tareasAbiertas>();
  for (const tarea of tareasAbiertas) {
    const key = `${tarea.id_propuesta || tarea.id_solicitud}::${tarea.tipo}`;
    if (!gruposPorPropuesta.has(key)) gruposPorPropuesta.set(key, []);
    gruposPorPropuesta.get(key)!.push(tarea);
  }
  const duplicadasIds: number[] = [];
  for (const grupo of gruposPorPropuesta.values()) {
    if (grupo.length <= 1) continue;
    grupo.sort((a, b) => b.id - a.id);
    for (let i = 1; i < grupo.length; i++) duplicadasIds.push(grupo[i].id);
  }
  if (duplicadasIds.length > 0) {
    await prisma.tareas.updateMany({
      where: { id: { in: duplicadasIds } },
      data: { estatus: 'Atendido' },
    });
    finalizadas += duplicadasIds.length;
    console.log(`[DepurarAutorizaciones] ${duplicadasIds.length} tareas duplicadas finalizadas`);
  }

  // Ahora revisar las restantes (no duplicadas) por caras resueltas
  const tareasRestantes = tareasAbiertas.filter(t => !duplicadasIds.includes(t.id));

  for (const tarea of tareasRestantes) {
    let idquote = tarea.id_propuesta;

    if (!idquote && tarea.id_solicitud) {
      const prop = await prisma.propuesta.findFirst({
        where: { solicitud_id: parseInt(tarea.id_solicitud) },
        select: { id: true },
        orderBy: { id: 'desc' },
      });
      if (prop) idquote = String(prop.id);
    }

    if (!idquote) {
      await prisma.tareas.update({ where: { id: tarea.id }, data: { estatus: 'Atendido' } });
      finalizadas++;
      continue;
    }

    const caras = await prisma.solicitudCaras.findMany({
      where: { idquote },
      select: { autorizacion_dg: true, autorizacion_dcm: true },
    });

    if (caras.length === 0) {
      await prisma.tareas.update({ where: { id: tarea.id }, data: { estatus: 'Atendido' } });
      finalizadas++;
      continue;
    }

    const esDG = tarea.tipo?.includes('DG');
    const campo = esDG ? 'autorizacion_dg' : 'autorizacion_dcm';
    const tienePendientes = caras.some(c => (c as any)[campo] === 'pendiente');

    if (!tienePendientes) {
      await prisma.tareas.update({ where: { id: tarea.id }, data: { estatus: 'Atendido' } });
      finalizadas++;
    }
  }

  // === REPARAR HUÉRFANOS ===
  // Caras pendientes DG/DCM cuyo dueño (solicitud/propuesta/campaña) no tiene
  // tarea Autorización abierta. Cubre el caso del 80737: la creación original
  // de la tarea reventó a mitad y nadie se enteró. Esto la genera por nosotros.
  let huerfanosReparados = 0;
  try {
    const groups: Array<{ idquote: string; pdg: any; pdcm: any }> = await prisma.$queryRawUnsafe(`
      SELECT idquote,
             SUM(CASE WHEN autorizacion_dg = 'pendiente' THEN 1 ELSE 0 END) AS pdg,
             SUM(CASE WHEN autorizacion_dcm = 'pendiente' THEN 1 ELSE 0 END) AS pdcm
      FROM solicitudCaras
      WHERE idquote IS NOT NULL
        AND (autorizacion_dg = 'pendiente' OR autorizacion_dcm = 'pendiente')
      GROUP BY idquote
    `);

    for (const g of groups) {
      const idNum = parseInt(g.idquote);
      if (isNaN(idNum)) continue;
      const pdg = Number(g.pdg);
      const pdcm = Number(g.pdcm);
      if (pdg === 0 && pdcm === 0) continue;

      // Resolver nivel: ¿propuesta activa? ¿solicitud directa?
      let solicitudIdH: number | null = null;
      let propuestaIdH: number | null = null;
      let campaniaIdH: number | null = null;

      const prop = await prisma.propuesta.findFirst({
        where: { id: idNum, deleted_at: null },
        select: { id: true, solicitud_id: true },
      });

      if (prop) {
        propuestaIdH = prop.id;
        solicitudIdH = prop.solicitud_id;
        const camp: any[] = await prisma.$queryRawUnsafe(`
          SELECT cm.id FROM cotizacion ct
          JOIN campania cm ON cm.cotizacion_id = ct.id
          WHERE ct.id_propuesta = ${idNum}
          LIMIT 1
        `);
        if (camp[0]) campaniaIdH = Number(camp[0].id);
      } else {
        const sol = await prisma.solicitud.findFirst({
          where: { id: idNum, deleted_at: null },
          select: { id: true },
        });
        if (sol) solicitudIdH = sol.id;
      }

      if (!solicitudIdH && !propuestaIdH && !campaniaIdH) continue;

      // ¿Ya existe tarea Autorización abierta apuntando a este registro?
      const existeTarea = await prisma.tareas.findFirst({
        where: {
          tipo: { contains: 'Autorización' },
          estatus: { notIn: ['Atendido', 'Cancelado', 'Rechazado'] },
          OR: [
            ...(solicitudIdH ? [{ id_solicitud: solicitudIdH.toString() }] : []),
            ...(propuestaIdH ? [{ id_propuesta: propuestaIdH.toString() }] : []),
            ...(campaniaIdH ? [{ campania_id: campaniaIdH }] : []),
          ],
        },
        select: { id: true },
      });
      if (existeTarea) continue;

      // Huérfano confirmado: reparar
      const pendientes: any[] = await prisma.$queryRawUnsafe(`
        SELECT id, autorizacion_dg, autorizacion_dcm FROM solicitudCaras
        WHERE idquote = '${idNum}'
          AND (autorizacion_dg = 'pendiente' OR autorizacion_dcm = 'pendiente')
      `);
      const pendDg = pendientes.filter(c => c.autorizacion_dg === 'pendiente').map(c => Number(c.id));
      const pendDcm = pendientes.filter(c => c.autorizacion_dcm === 'pendiente').map(c => Number(c.id));

      const origenH: 'solicitud' | 'propuesta' | 'campana' = campaniaIdH ? 'campana' : propuestaIdH ? 'propuesta' : 'solicitud';

      // Resolver creador real desde la solicitud (fallback Sistema=1)
      let responsableIdH = 1;
      let responsableNombreH = 'Sistema (reparación automática)';
      if (solicitudIdH) {
        const sol = await prisma.solicitud.findUnique({
          where: { id: solicitudIdH },
          select: { usuario_id: true, nombre_usuario: true },
        });
        if (sol?.usuario_id) {
          responsableIdH = sol.usuario_id;
          responsableNombreH = sol.nombre_usuario || responsableNombreH;
        }
      }

      try {
        console.warn(`[DepurarAutorizaciones] Huérfano detectado idquote=${idNum} pdg=${pdg} pdcm=${pdcm} origen=${origenH}; reparando...`);
        await crearTareasAutorizacion(
          solicitudIdH!,
          propuestaIdH,
          responsableIdH,
          responsableNombreH,
          pendDg,
          pendDcm,
          origenH,
          campaniaIdH || undefined,
        );
        huerfanosReparados++;
      } catch (err) {
        console.error(`[DepurarAutorizaciones] Error reparando huérfano idquote=${idNum}:`, err);
      }
    }
  } catch (err) {
    console.error('[DepurarAutorizaciones] Error en deteccion de huérfanos:', err);
  }

  console.log(`[DepurarAutorizaciones] ${finalizadas} de ${tareasAbiertas.length} tareas finalizadas; ${huerfanosReparados} huérfanos reparados`);
  return finalizadas;
}

// ════════════════════════════════════════════════════════════════════════════
// AUTORIZACIÓN DE ELIMINACIÓN DE CIRCUITOS — SOLO CAMPAÑAS
// ════════════════════════════════════════════════════════════════════════════
// Al eliminar caras de una CAMPAÑA, en vez de borrar al instante se crea una
// tarea de autorización que pasa por Filtro (Gerente Comercial) → DG, igual que
// las autorizaciones normales de DG. La cara y sus reservas quedan INTACTAS
// (inventario sigue ocupado) hasta que:
//   • DG APRUEBA  → se ejecuta el borrado real (reservas soft-delete + caras hard-delete).
//   • Se RECHAZA  → NO se borra; queda el motivo visible (igual que otras ediciones).
// Las cara-ids a eliminar viajan en `tareas.ids_reservas` (CSV). Solo campañas
// (propuestas conservan su borrado directo).
export const TIPO_FILTRO_ELIMINACION = 'Filtro Autorización Eliminación';
export const TIPO_AUTORIZACION_ELIMINACION = 'Autorización Eliminación';
// Tarea de aviso al asesor de que su circuito YA fue eliminado (tras aprobar).
export const TIPO_AVISO_ELIMINACION = 'Aviso Eliminación';

// Arma el detalle de los circuitos (catorcena, artículo, formato, caras, tarifa,
// inversión) para tareas e historial. Debe llamarse ANTES de borrar las caras.
export interface CircuitoDetalle {
  articulo: string; formato: string; catorcena: string;
  caras: number; tarifa: number; inversion: number;
}
export async function construirDetalleCircuitos(caraIds: number[]): Promise<{ items: CircuitoDetalle[]; resumen: string }> {
  if (!caraIds || caraIds.length === 0) return { items: [], resumen: '' };
  const caras = await prisma.solicitudCaras.findMany({
    where: { id: { in: caraIds } },
    select: {
      articulo: true, formato: true, caras: true, caras_flujo: true,
      caras_contraflujo: true, bonificacion: true, tarifa_publica: true,
      costo: true, inicio_periodo: true,
    },
  });
  const catorcenas = await prisma.catorcenas.findMany({
    select: { numero_catorcena: true, a_o: true, fecha_inicio: true, fecha_fin: true },
  });
  const fmtCat = (d: unknown): string => {
    if (!d) return '';
    const t = d instanceof Date ? d : new Date(d as string);
    if (isNaN(t.getTime())) return '';
    const cat = catorcenas.find(c => {
      const fi = c.fecha_inicio instanceof Date ? c.fecha_inicio : new Date(c.fecha_inicio as unknown as string);
      const ff = c.fecha_fin instanceof Date ? c.fecha_fin : new Date(c.fecha_fin as unknown as string);
      return t >= fi && t <= ff;
    });
    if (cat) return `Cat ${cat.numero_catorcena}/${cat.a_o}`;
    return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
  };
  const items: CircuitoDetalle[] = caras.map(c => {
    const numCaras = ((Number(c.caras_flujo) || 0) + (Number(c.caras_contraflujo) || 0)) || Number(c.caras) || Number(c.bonificacion) || 0;
    return {
      articulo: c.articulo || '',
      formato: c.formato || '',
      catorcena: fmtCat(c.inicio_periodo),
      caras: numCaras,
      tarifa: Number(c.tarifa_publica) || 0,
      inversion: Number(c.costo) || 0,
    };
  });
  const money = (n: number) => `$${(n || 0).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const resumen = items.map(i =>
    `• ${i.catorcena} — ${i.articulo}${i.formato ? ` (${i.formato})` : ''} — ${i.caras} cara(s) — tarifa ${money(i.tarifa)} — inversión ${money(i.inversion)}`
  ).join('\n');
  return { items, resumen };
}

/** Ejecuta el borrado REAL de caras de campaña (mismo efecto que el deleteCara
 *  original): soft-delete de reservas + hard-delete de caras + historial. Re-chequea
 *  el candado de APS por si se asignó entre la solicitud y la aprobación. */
export async function ejecutarEliminacionCarasCampana(
  caraIds: number[],
  solicitanteNombre: string,
  autorizadoPor?: string
): Promise<{ eliminadas: number; reservas: number; circuitos: CircuitoDetalle[]; resumen: string }> {
  if (!caraIds || caraIds.length === 0) return { eliminadas: 0, reservas: 0, circuitos: [], resumen: '' };

  const carasParaHistorial = await prisma.solicitudCaras.findMany({
    where: { id: { in: caraIds } },
    select: { id: true, idquote: true, articulo: true, formato: true },
  });
  if (carasParaHistorial.length === 0) return { eliminadas: 0, reservas: 0, circuitos: [], resumen: '' };

  // Candado APS (defensivo): si alguna reserva ya tiene APS, no se borra.
  const apsAsignados = await prisma.reservas.findMany({
    where: { solicitudCaras_id: { in: caraIds }, deleted_at: null, APS: { not: null } },
    select: { APS: true },
  });
  if (apsAsignados.length > 0) {
    const apsList = Array.from(new Set(apsAsignados.map((r) => r.APS).filter(Boolean)));
    throw new Error(`No se puede eliminar: el circuito tiene reserva(s) con APS asignado (${apsList.join(', ')}). Cancela el APS antes.`);
  }

  const reservasCount = await prisma.reservas.count({
    where: { solicitudCaras_id: { in: caraIds }, deleted_at: null },
  });

  // Detalle de los circuitos ANTES de borrarlos (para el historial completo).
  const detalle = await construirDetalleCircuitos(caraIds);

  await prisma.$transaction([
    prisma.reservas.updateMany({
      where: { solicitudCaras_id: { in: caraIds }, deleted_at: null },
      data: { deleted_at: new Date() },
    }),
    prisma.solicitudCaras.deleteMany({ where: { id: { in: caraIds } } }),
  ]);

  const idquote = carasParaHistorial[0]?.idquote;
  if (idquote) {
    await prisma.historial.create({
      data: {
        tipo: 'Campaña',
        ref_id: parseInt(idquote) || 0,
        accion: 'Eliminación de circuito',
        fecha_hora: new Date(),
        detalles: JSON.stringify({
          // usuario = quien la SOLICITÓ (asesor) → el BI atribuye por este campo.
          usuario: solicitanteNombre,
          // autorizadoPor = quien la aprobó (gerente/DG); vacío en el flujo directo.
          ...(autorizadoPor ? { autorizadoPor } : {}),
          origen: 'campaña',
          via: 'autorización',
          reservas_eliminadas: reservasCount,
          // Detalle completo para que el historial se lea claro: cada circuito
          // con catorcena, artículo, formato, caras, tarifa e inversión, más un
          // resumen textual listo para mostrar.
          circuitos: detalle.items,
          resumen: detalle.resumen,
        }),
      },
    });
  }

  // Jos 2026-11-10 (ticket #516): mantener solicitud.presupuesto sincronizado
  // tras eliminar circuitos — cubre el bypass sinAutorizacion, la excepción
  // de Luis y el camino normal cuando DG aprueba la autorización. Lazy import
  // para evitar ciclos con los controllers.
  try {
    const idquotes = Array.from(new Set(carasParaHistorial.map(c => c.idquote).filter(Boolean)));
    if (idquotes.length > 0) {
      const { recalcularPresupuestoMultiple } = await import('./solicitud-presupuesto.service');
      void recalcularPresupuestoMultiple(idquotes as string[]);
    }
  } catch (e) {
    console.error('[ejecutarEliminacionCarasCampana] no se pudo recalcular presupuesto:', e);
  }

  return { eliminadas: caraIds.length, reservas: reservasCount, circuitos: detalle.items, resumen: detalle.resumen };
}

/** Crea la tarea de autorización de eliminación (Filtro GC si el asesor tiene
 *  Gerente Comercial; si no, directo a DG). NO borra nada. Dedup: ignora caras
 *  que ya tengan una tarea de eliminación abierta. */
export async function crearAutorizacionEliminacionCampana(params: {
  campaniaId: number;
  propuestaId: number;
  solicitudId: number;
  caraIds: number[];
  solicitanteNombre: string;
  resumen?: string;
  motivo?: string; // Nota de ELIMINACIÓN (por qué se borra) — viaja en la tarea → la ve el gerente y DG.
}): Promise<{ tareaId: number; tipo: string; conFiltro: boolean; caras: number }> {
  const { campaniaId, propuestaId, solicitudId, caraIds, solicitanteNombre, resumen, motivo } = params;

  // Dedup vs tareas de eliminación abiertas de esta campaña.
  const abiertas = await prisma.tareas.findMany({
    where: {
      campania_id: campaniaId,
      tipo: { in: [TIPO_FILTRO_ELIMINACION, TIPO_AUTORIZACION_ELIMINACION] },
      estatus: { notIn: ['Atendido', 'Cancelado', 'Rechazado'] },
    },
    select: { id: true, ids_reservas: true },
  });
  const yaPedidas = new Set<number>();
  for (const t of abiertas) {
    (t.ids_reservas || '').split(',').map((s) => parseInt(s.trim())).filter((n) => !isNaN(n)).forEach((n) => yaPedidas.add(n));
  }
  const caraIdsNuevas = caraIds.filter((c) => !yaPedidas.has(c));
  if (caraIdsNuevas.length === 0) {
    return { tareaId: abiertas[0]?.id ?? 0, tipo: 'existente', conFiltro: false, caras: 0 };
  }

  const gc = await getGerenteComercialParaSolicitud(solicitudId);
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const fechaFin = new Date(now.getTime());
  fechaFin.setDate(fechaFin.getDate() + 7);

  const tituloBase = `Eliminación de ${caraIdsNuevas.length} circuito(s) — Campaña #${campaniaId}`;
  const motivoTxt = (motivo || '').trim();
  // Detalle claro de qué se va a eliminar (cat, artículo, caras, tarifa, inversión).
  const { resumen: detalleCircuitos } = await construirDetalleCircuitos(caraIdsNuevas);
  const desc = `🗑️ ELIMINACIÓN DE CIRCUITOS — ${solicitanteNombre} solicita eliminar ${caraIdsNuevas.length} circuito(s) de la Campaña #${campaniaId}.`
    + (motivoTxt ? `\n\nMotivo de eliminación: ${motivoTxt}` : '')
    + (detalleCircuitos ? `\n\nCircuitos a eliminar:\n${detalleCircuitos}` : (resumen ? `\n${resumen}` : ''));

  // [Normal: solo Gerencia] La eliminación va al GERENTE de autorización del asesor
  // (miembro del equipo con proposito 'filtro_autorizacion'). Si no tiene gerente,
  // se BLOQUEA (no se escala a Dirección) — comportamiento CIMU/TRADE intacto.
  // [UDC] El asesor de aeropuerto NO está en un equipo de filtro → no hay gerente.
  // Decisión de Mario (2026-10-28): en ventas UDC la autorización de eliminación va
  // DIRECTO a Dirección General (tarea 'Autorización Eliminación', el fallback que
  // aprueba DG y borra). Así no truena con 500.
  const solElim = await prisma.solicitud.findUnique({ where: { id: solicitudId }, select: { sap_database: true } });
  const esVentaUDCElim = (solElim?.sap_database || '').toUpperCase() === 'UDC';
  let responsables: { id: number; nombre: string }[];
  let tipoTarea: string;
  if (esVentaUDCElim) {
    const dgUsers = await prisma.usuario.findMany({
      where: {
        deleted_at: null,
        OR: [
          { puesto: 'DG' }, { puesto: 'Director General' }, { puesto: 'Dirección General' },
          { puesto: 'Direccion General' }, { user_role: 'Director General' },
        ],
      },
      select: { id: true, nombre: true },
    });
    if (dgUsers.length === 0) {
      throw new Error('No hay usuarios Director General para autorizar la eliminación de la venta UDC.');
    }
    responsables = dgUsers.map((u) => ({ id: u.id, nombre: u.nombre }));
    tipoTarea = TIPO_AUTORIZACION_ELIMINACION;
  } else {
    if (!gc) {
      throw new Error('No se encontró Gerente de autorización para el asesor de esta campaña. Revisa su equipo de filtro de autorización.');
    }
    responsables = [{ id: gc.id, nombre: gc.nombre }];
    tipoTarea = TIPO_FILTRO_ELIMINACION;
  }

  const tarea = await prisma.tareas.create({
    data: {
      tipo: tipoTarea,
      titulo: tituloBase, // el gerente DECIDE (ya no es "filtro"), sin prefijo confuso
      descripcion: desc,
      estatus: 'Pendiente',
      id_responsable: responsables[0].id,
      responsable: responsables[0].nombre,
      id_solicitud: String(solicitudId),
      id_propuesta: String(propuestaId),
      campania_id: campaniaId,
      contenido: 'campana',
      ids_reservas: caraIdsNuevas.join(','), // cara-ids a eliminar
      id_asignado: responsables.map((u) => u.id).join(','),
      asignado: responsables.map((u) => u.nombre).join(', '),
      fecha_fin: fechaFin,
    },
  });

  await prisma.historial.create({
    data: {
      tipo: 'autorizacion_solicitud_campana',
      ref_id: campaniaId,
      accion: `${solicitanteNombre} solicitó autorización para eliminar ${caraIdsNuevas.length} circuito(s)`,
      detalles: JSON.stringify({ tareaId: tarea.id, solicitanteNombre, caraIds: caraIdsNuevas, conFiltro: !!gc }),
    },
  });

  emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, { tareaId: tarea.id, tipo: tipoTarea });
  emitToAll(SOCKET_EVENTS.TAREA_CREADA, { tareaId: tarea.id, tipo: tipoTarea });

  return { tareaId: tarea.id, tipo: tipoTarea, conFiltro: !!gc, caras: caraIdsNuevas.length };
}

/** Aprueba una tarea de eliminación → EJECUTA el borrado directo. El GERENTE decide
 *  (aprueba y se borra, ya NO escala a DG). El caso 'Autorización Eliminación' es el
 *  fallback cuando el asesor no tiene gerente: lo aprueba DG y también borra. */
export async function aprobarEliminacionCampana(
  tareaId: number,
  aprobadorNombre: string,
  comentario?: string
): Promise<{ accion: 'eliminado'; eliminadas: number }> {
  const tarea = await prisma.tareas.findUnique({ where: { id: tareaId } });
  if (!tarea) throw new Error('Tarea no encontrada');
  if (['Atendido', 'Cancelado', 'Rechazado'].includes(tarea.estatus || '')) {
    throw new Error('La tarea ya fue procesada');
  }
  if (!esTareaEliminacion(tarea.tipo)) throw new Error('La tarea no es de autorización de eliminación');

  const caraIds = (tarea.ids_reservas || '').split(',').map((s) => parseInt(s.trim())).filter((n) => !isNaN(n));

  // Atribución: la eliminación es de quien la SOLICITÓ (asesor), no del aprobador.
  // Recuperamos al solicitante del evento de solicitud ligado a esta tarea. Los
  // eventos nuevos lo traen en detalles.solicitanteNombre; los viejos se parsean
  // del texto de la acción. Último recurso: el aprobador (comportamiento previo).
  let solicitanteNombre = '';
  const evtSolicitud = await prisma.historial.findFirst({
    where: { tipo: 'autorizacion_solicitud_campana', detalles: { contains: `"tareaId":${tareaId},` } },
    orderBy: { id: 'desc' },
  });
  if (evtSolicitud) {
    try {
      const d = JSON.parse(evtSolicitud.detalles || '{}');
      if (Number(d?.tareaId) === tareaId && d?.solicitanteNombre) solicitanteNombre = String(d.solicitanteNombre);
    } catch { /* detalles no parseable — se ignora */ }
    if (!solicitanteNombre && evtSolicitud.accion) {
      const m = evtSolicitud.accion.match(/^(.*?)\s+solicit[óo]\s+autorizaci[óo]n/i);
      if (m) solicitanteNombre = m[1].trim();
    }
  }
  if (!solicitanteNombre) solicitanteNombre = aprobadorNombre;

  const res = await ejecutarEliminacionCarasCampana(caraIds, solicitanteNombre, aprobadorNombre);
  await prisma.tareas.update({ where: { id: tareaId }, data: { estatus: 'Atendido' } });
  await prisma.historial.create({
    data: {
      tipo: 'autorizacion_solicitud_campana',
      ref_id: tarea.campania_id || 0,
      accion: `${aprobadorNombre} (Gerencia) aprobó la eliminación de ${res.eliminadas} circuito(s)`,
      detalles: JSON.stringify({
        tareaId,
        eliminadas: res.eliminadas,
        reservas: res.reservas,
        comentario: (comentario || '').trim() || null,
        // Qué se eliminó, a detalle: cat / artículo / caras / tarifa / inversión.
        circuitos: res.circuitos,
        resumen: res.resumen,
      }),
    },
  });

  // Aviso al ASESOR que lo solicitó: su circuito ya fue eliminado (tras la
  // autorización). Mismo patrón de destinatario que el rechazo (solicitud
  // .usuario_id). Se le detalla exactamente qué se eliminó.
  try {
    const solicitudId = parseInt(tarea.id_solicitud);
    const solicitud = !isNaN(solicitudId)
      ? await prisma.solicitud.findUnique({ where: { id: solicitudId }, select: { usuario_id: true, nombre_usuario: true } })
      : null;
    const destinatarioId = solicitud?.usuario_id ?? null;
    const destinatarioNombre = solicitud?.nombre_usuario || solicitanteNombre;
    if (destinatarioId) {
      await prisma.tareas.create({
        data: {
          tipo: TIPO_AVISO_ELIMINACION,
          titulo: `Circuito(s) eliminado(s) — Campaña #${tarea.campania_id}`,
          descripcion:
            `✅ Se autorizó y eliminó ${res.eliminadas} circuito(s) que solicitaste de la Campaña #${tarea.campania_id}`
            + ` (autorizó ${aprobadorNombre}, Gerencia).`
            + (res.resumen ? `\n\nCircuitos eliminados:\n${res.resumen}` : '')
            + ((comentario || '').trim() ? `\n\nComentario: ${(comentario || '').trim()}` : ''),
          estatus: 'Pendiente',
          id_responsable: destinatarioId,
          responsable: destinatarioNombre,
          id_solicitud: tarea.id_solicitud,
          id_propuesta: tarea.id_propuesta,
          campania_id: tarea.campania_id,
          contenido: 'campana',
          id_asignado: String(destinatarioId),
          asignado: destinatarioNombre,
          fecha_fin: new Date(),
        },
      });
      emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, { tareaId, tipo: TIPO_AVISO_ELIMINACION });
    }
  } catch (e) {
    // El aviso es best-effort: si falla no debe tumbar la aprobación ya hecha.
    console.error('[aprobarEliminacionCampana] no se pudo crear el aviso al asesor:', e);
  }

  emitToAll(SOCKET_EVENTS.TAREA_CREADA, { tareaId, tipo: tarea.tipo || TIPO_AUTORIZACION_ELIMINACION });
  return { accion: 'eliminado', eliminadas: res.eliminadas };
}

/** Rechaza una tarea de eliminación: NO borra, marca Rechazado y guarda el
 *  motivo (visible como en otras ediciones vía historial detalles.motivo). */
export async function rechazarEliminacionCampana(
  tareaId: number,
  rechazadorNombre: string,
  motivo: string
): Promise<void> {
  const tarea = await prisma.tareas.findUnique({ where: { id: tareaId } });
  if (!tarea) throw new Error('Tarea no encontrada');
  if (['Atendido', 'Cancelado', 'Rechazado'].includes(tarea.estatus || '')) {
    throw new Error('La tarea ya fue procesada');
  }
  const motivoLimpio = (motivo || '').trim();
  if (!motivoLimpio) throw new Error('El motivo del rechazo es obligatorio');

  // Destinatario del rechazo = el ASESOR que solicitó (no el gerente que rechazó).
  // Mismo patrón que el rechazo normal (rechazarSolicitud): se resuelve por el
  // creador de la solicitud (solicitud.usuario_id). Feedback Jos 2026-09-02: al
  // rechazar no le llegaba nada al asesor y no veía el motivo para reintentar.
  const solicitudId = parseInt(tarea.id_solicitud);
  const solicitud = !isNaN(solicitudId)
    ? await prisma.solicitud.findUnique({ where: { id: solicitudId }, select: { usuario_id: true, nombre_usuario: true } })
    : null;
  const destinatarioId = solicitud?.usuario_id ?? null;
  const destinatarioNombre = solicitud?.nombre_usuario || '';
  const nCircuitos = (tarea.ids_reservas || '').split(',').map(s => s.trim()).filter(Boolean).length;

  await prisma.$transaction(async (tx) => {
    await tx.tareas.update({ where: { id: tareaId }, data: { estatus: 'Rechazado' } });
    if (destinatarioId) {
      await tx.tareas.create({
        data: {
          tipo: 'Rechazo Eliminación',
          titulo: `Eliminación rechazada — Campaña #${tarea.campania_id}`,
          descripcion: `Tu solicitud para eliminar ${nCircuitos} circuito(s) de la Campaña #${tarea.campania_id} fue RECHAZADA por ${rechazadorNombre} (Gerencia). Motivo: ${motivoLimpio}.`,
          estatus: 'Pendiente',
          id_responsable: destinatarioId,
          responsable: destinatarioNombre,
          id_solicitud: tarea.id_solicitud,
          id_propuesta: tarea.id_propuesta,
          campania_id: tarea.campania_id,
          contenido: 'campana',
          id_asignado: String(destinatarioId),
          asignado: destinatarioNombre,
          fecha_fin: new Date(),
        },
      });
    }
    await tx.historial.create({
      data: {
        tipo: 'autorizacion_rechazo_campana',
        ref_id: tarea.campania_id || 0,
        accion: `${rechazadorNombre} rechazó la eliminación de circuito(s)`,
        detalles: JSON.stringify({ tareaId, motivo: motivoLimpio, rechazadorNombre, destinatarioId }),
      },
    });
  });
  emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, { tareaId, tipo: 'Rechazo Eliminación' });
  emitToAll(SOCKET_EVENTS.TAREA_CREADA, { tareaId, tipo: 'Rechazo Eliminación' });
}

/** ¿La tarea es de autorización de eliminación (filtro o DG)? Para ramificar
 *  en los endpoints de aprobar/rechazar sin tocar el resto del flujo. */
export function esTareaEliminacion(tipo: string | null | undefined): boolean {
  return tipo === TIPO_FILTRO_ELIMINACION || tipo === TIPO_AUTORIZACION_ELIMINACION;
}
