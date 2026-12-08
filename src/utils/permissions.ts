import { PrismaClient } from '@prisma/client';
import { cache } from './cache';

/**
 * Roles con visibilidad total: ven TODOS los registros en Solicitudes, Propuestas y Campañas.
 * Los demás roles solo ven registros donde participan (creador o asignado).
 */
const FULL_VISIBILITY_ROLES = [
  'Administrador',
  'Director General',
  'Director Comercial',
  'Director de Desarrollo Digital',
  'Director Comercial Aeropuerto',
  'Director de Operaciones',
  'Gerente de Trafico',
  'Coordinador de trafico',
  'Especialista de trafico',
  'Auxiliar de trafico',
  'Especialista de BI',
  // Nuevos roles transversales (Matriz QEB 2026-01-28) — ven todo sin estar
  // en ningun equipo. NO aprueban autorizaciones (eso queda solo a DG/DCM).
  'Director General Adjunto',
  'Director Desarrollo de Nuevos Negocios',
  'Gerente Comercial Vía Pública',
  'Gerente Comercial Plazas',
  'Jefe de BI',
  // Nuevo rol (2026-10-14): mismos permisos que Director General Adjunto —
  // visibilidad total, sin aprobar autorizaciones. Area admin: Comercial.
  'Director Comercial General',
  // Nuevo rol (2026-10-23, Matriz Roles QEB): Director de Mercadotecnia.
  // Perfil mixto — visibilidad total (como un director) + actividades de
  // trafico (asignacion de inventario, descargas ODM/versionario). Area
  // admin: Direccion de Mercadotecnia.
  'Director de Mercadotecnia',
  // TI y Mejora Continua: admin completo
  'Gerente de TI',
  'Especialista de TI',
  'Analista de TI',
  'Jefe de Mejora Continua',
  'Analista de Mejora Continua',
  // Coordinador de Diseno: ve todas las tareas/campanas sin importar equipos.
  // (Ajuste por CSV: "debe estar en todos los equipos" — implementado a
  // nivel de codigo en vez de tener que añadirlo a cada equipo en DB.)
  'Coordinador de Diseño',
  // Rol mixto BI + Tráfico (2026-07-23): unión de Coordinador de trafico +
  // Especialista de BI. Comparte visibilidad total.
  'Bi Trafico',
  'DEV',
];

export function hasFullVisibility(rol: string): boolean {
  return FULL_VISIBILITY_ROLES.includes(rol);
}

/**
 * Roles que ven el Historial de Acciones COMPLETO (todas las entradas de
 * todos los usuarios). El resto de los roles entra al modulo pero solo ve lo
 * que hizo o aquello en lo que participa.
 *
 * Es una lista propia y NO FULL_VISIBILITY_ROLES, aunque se parezcan: aquella
 * gobierna Solicitudes/Propuestas/Campañas en todo el sistema y meter ahi a
 * los Gerentes Comerciales les cambiaria la visibilidad de esos tres modulos,
 * que no es lo que se pidio. Definicion (2026-10-21): direcciones, gerencias
 * comerciales, administracion y TI.
 */
const HISTORIAL_FULL_ROLES = [
  // Direcciones
  'Director General',
  'Director General Adjunto',
  'Director Comercial',
  'Director Comercial General',
  'Director Comercial Aeropuerto',
  'Director Desarrollo de Nuevos Negocios',
  'Director de Operaciones',
  'Director de Desarrollo Digital',
  // Gerencias comerciales
  'Gerente Comercial',
  'Gerente Comercial Aeropuerto',
  'Gerente Comercial Vía Pública',
  'Gerente Comercial Plazas',
  // Administracion y TI
  'Administrador',
  'DEV',
  'Gerente de TI',
  'Especialista de TI',
  'Analista de TI',
];

export function tieneHistorialCompleto(rol?: string | null): boolean {
  // rolEnLista normaliza acentos/espacios/mayusculas: 'Gerente Comercial Vía
  // Pública' debe coincidir aunque el token lo traiga sin acentos.
  return rolEnLista(rol, HISTORIAL_FULL_ROLES);
}

/** Para exponer la lista al front sin duplicarla. */
export const rolesHistorialCompleto = (): string[] => [...HISTORIAL_FULL_ROLES];

/**
 * Roles con visibilidad expandida por equipo: ven sus registros + los de miembros de su red de trabajo.
 */
const TEAM_VISIBILITY_ROLES = [
  'Asesor Analista',
  'Analista de Servicio al Cliente',
  // [#265] Nuevos roles con mismo perfil que Analista de Servicio al Cliente.
  // Matriz Roles QEB 2026-10-09.
  'Supervisor de Call Center',
  'Tecnico en Programacion Digital y WIFI',
];

export function hasTeamVisibility(rol: string): boolean {
  return TEAM_VISIBILITY_ROLES.includes(rol);
}

/**
 * Roles "asesor comercial" (incluye variantes de Aeropuerto y Asesor Analista).
 * Se usa para reglas de negocio que aplican a la familia de asesores, p. ej. el
 * bloqueo de edición de circuitos cuando la propuesta/campaña está en "Ajuste CTO".
 */
export const ROLES_ASESOR_COMERCIAL = [
  'Asesor Comercial',
  'Asesor Comercial Aeropuerto',
  'Gerente Comercial Aeropuerto',
  'Director Comercial Aeropuerto',
  'Asesor Analista',
];

export function esAsesorComercial(rol?: string | null): boolean {
  return !!rol && ROLES_ASESOR_COMERCIAL.includes(rol);
}

/**
 * Tráfico (cualquier variante del rol) NO puede editar tarifa ni costo de las
 * caras. Espejo EXACTO de la regla del front
 * (front/src/lib/permissions.ts: `esTrafico = /trafico/i.test(role)`,
 * `canEditTarifaCaras = ... && !esTrafico`). El front ya lo bloquea en la UI;
 * estos helpers cierran el bypass por API directa / sesión o caché vieja.
 * Caso real: propuesta 70508, Mónica (Tráfico) bajó la tarifa 33%.
 */
export const esTrafico = (rol?: string | null): boolean => /trafico/i.test(String(rol || ''));

// toFixed(2) para comparar decimales sin falsos positivos por precisión float
// (mismo criterio que decimalEq/decimalEqC en los controllers).
const dec2Tarifa = (v: unknown): string => {
  const n = Number.parseFloat(String(v ?? ''));
  return Number.isNaN(n) ? '' : n.toFixed(2);
};

// Comparación entera para `caras` (entero puro; NaN==NaN se trata como igual
// para no falsear un cambio cuando el payload no trae el campo).
const intEqCaras = (a: unknown, b: unknown): boolean => {
  const na = Number.parseInt(String(a ?? ''), 10);
  const nb = Number.parseInt(String(b ?? ''), 10);
  if (Number.isNaN(na) && Number.isNaN(nb)) return true;
  return na === nb;
};

/**
 * Devuelve los campos (`tarifa_publica`/`costo`/`caras`) que el request intenta
 * CAMBIAR respecto al valor actual de la cara en BD. Vacío = permitido (no es
 * Tráfico, o el valor no cambia). Solo evalúa campos presentes en el payload.
 *
 * `caras` se agregó (2026-10-13, caso 81891/sc 20791): Mónica (Tráfico) guardó
 * un cambio de NSE y el front recalculó caras 150→50 (dato chueco) disparando
 * una re-autorización DCM indebida. Tráfico tampoco puede mover el número de
 * caras de un circuito.
 */
export function cambiosTarifaCostoProhibidos(
  rol: string | null | undefined,
  data: { tarifa_publica?: unknown; costo?: unknown; caras?: unknown } | null | undefined,
  actual: { tarifa_publica?: unknown; costo?: unknown; caras?: unknown } | null | undefined
): string[] {
  if (!esTrafico(rol) || !data || !actual) return [];
  const changed: string[] = [];
  if (data.tarifa_publica !== undefined && dec2Tarifa(data.tarifa_publica) !== dec2Tarifa(actual.tarifa_publica)) {
    changed.push('tarifa_publica');
  }
  if (data.costo !== undefined && dec2Tarifa(data.costo) !== dec2Tarifa(actual.costo)) {
    changed.push('costo');
  }
  if (data.caras !== undefined && !intEqCaras(data.caras, actual.caras)) {
    changed.push('caras');
  }
  return changed;
}

/** Mensaje 403 legible a partir de los campos bloqueados. */
export function mensajeBloqueoTrafico(campos: string[]): string {
  const label = (c: string) => (c === 'tarifa_publica' ? 'tarifa' : c === 'costo' ? 'costo' : c === 'caras' ? 'número de caras' : c);
  return `Tráfico no puede modificar ${campos.map(label).join(' ni ')} de los circuitos.`;
}

/** Log de auditoría del intento bloqueado (usuario + cara + valores). */
export function logIntentoTrafico(
  ctx: { userId?: number | string | null; userName?: string | null },
  caraId: number | string,
  campos: string[],
  data: { tarifa_publica?: unknown; costo?: unknown; caras?: unknown },
  actual: { tarifa_publica?: unknown; costo?: unknown; caras?: unknown } | null | undefined
): void {
  console.warn(
    `[traficoGuard] BLOQUEADO: ${ctx.userName || '?'} (id ${ctx.userId ?? '?'}, Tráfico) intentó cambiar ` +
    `${campos.join('/')} de la cara ${caraId} | ` +
    `tarifa_publica ${String(actual?.tarifa_publica)}→${String(data.tarifa_publica)} · ` +
    `costo ${String(actual?.costo)}→${String(data.costo)} · ` +
    `caras ${String(actual?.caras)}→${String(data.caras)}`
  );
}

/**
 * Compara roles sin depender de acentos ni de mayúsculas.
 *
 * Por qué hace falta: los `user_role` de la BD no están normalizados y las dos
 * bases difieren entre sí. Ejemplo real (2026-09-17): el coordinador de
 * facturación está guardado como 'Coordinador de Facturacion y Cobranza' en
 * PROD y 'Coordinador de Facturación y Cobranza' en PRUEBAS.
 *
 * Y el efecto era difícil de diagnosticar: MySQL compara con colación
 * accent-insensitive, así que un `user_role: { in: [...] }` SÍ encontraba al
 * usuario y le creaba la tarea, pero el chequeo en JS (`includes`/`Set.has`)
 * es byte-exacto y le devolvía 403 al intentar actuar. Recibía la tarea y no
 * podía atenderla.
 *
 * Usa `rolEnLista()` para cualquier guard de rol nuevo en vez de comparar
 * strings directo.
 */
export function normalizarRol(rol?: string | null): string {
  return (rol || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // quita diacríticos
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function rolEnLista(rol: string | null | undefined, lista: readonly string[]): boolean {
  if (!rol) return false;
  const objetivo = normalizarRol(rol);
  if (!objetivo) return false;
  return lista.some(r => normalizarRol(r) === objetivo);
}

/**
 * Bloqueo "Ajuste Comercial" — espejo del bloqueo de Ajuste CTO.
 *
 * Cuando una propuesta/campaña está en "Ajuste Comercial" el balón está del
 * lado del asesor comercial: Tráfico y los demás roles NO pueden reservar ni
 * eliminar inventario hasta que el asesor la regrese a "Ajuste Cto-Cliente" o
 * "Ajuste Inventario".
 *
 * Por qué vive en el servidor y no solo en la UI (feedback 2026-09-17, Jos):
 * el front congela el estatus al abrir el modal, así que si Tráfico ya está
 * dentro del buscador de formatos y el asesor cambia el estatus en ese momento,
 * la pantalla sigue creyendo el estatus viejo y dejaba reservar. El guard de
 * servidor es el único que corta ese caso — y devuelve el mensaje que la UI
 * le muestra a Tráfico.
 */
export const ESTATUS_AJUSTE_COMERCIAL = 'Ajuste Comercial';

/**
 * Roles que pueden crear solicitudes. Whitelist estricta (Feedback 2026-09-10,
 * Jos, caso Andrea 81315/81188: el back no validaba rol al crear y cualquier
 * token podía crear). Debe estar sincronizado con canCreateSolicitudes=true de
 * front/src/lib/permissions.ts y con la lista de solicitudes.controller.create.
 * La usa el prellenado de solicitudes de QEBooh (src/mcp/chat.ts).
 */
export const ROLES_CREAR_SOLICITUD: ReadonlySet<string> = new Set([
  'Asesor Comercial',
  'Asesor Comercial Aeropuerto',
  'Asesor Analista',
  'Gerente Comercial',
  'Gerente Comercial Vía Pública',
  'Gerente Comercial Via Publica',
  'Gerente Comercial Plazas',
  'Gerente Comercial (Plazas)',
  'Gerente Comercial Aeropuerto',
  'Administrador',
  'DEV',
]);

// Ojo con los strings: el estatus de CTO se escribe distinto en cada módulo —
// 'Ajuste Cto-Cliente' en propuestas y 'Ajuste CTO Cliente' en campañas. Y
// 'Ajuste Inventario' solo existe en propuestas.
export function mensajeBloqueoAjusteComercial(entidad: 'propuesta' | 'campaña'): string {
  const regreso = entidad === 'propuesta'
    ? '"Ajuste Cto-Cliente" o "Ajuste Inventario"'
    : '"Ajuste CTO Cliente"';
  const sujeto = entidad === 'propuesta' ? 'La propuesta' : 'La campaña';
  return `${sujeto} se cambió a "Ajuste Comercial": la tiene el asesor comercial para revisión. `
    + `No puedes reservar ni eliminar inventario hasta que te la regresen a ${regreso}.`;
}

/**
 * Devuelve el mensaje de bloqueo si el usuario NO puede tocar el inventario de
 * la propuesta por estar en Ajuste Comercial, o `null` si puede continuar.
 */
export async function bloqueoAjusteComercialPropuesta(
  prisma: PrismaClient,
  propuestaId: number,
  rol?: string | null
): Promise<string | null> {
  if (!Number.isFinite(propuestaId)) return null;
  if (esAsesorComercial(rol)) return null;
  const propuesta = await prisma.propuesta.findUnique({
    where: { id: propuestaId },
    select: { status: true },
  });
  if (propuesta?.status !== ESTATUS_AJUSTE_COMERCIAL) return null;
  return mensajeBloqueoAjusteComercial('propuesta');
}

/**
 * Igual que el anterior pero para campañas. En campañas el estatus vive en
 * `campania.status` y el de CTO se escribe 'Ajuste CTO Cliente'.
 */
export async function bloqueoAjusteComercialCampana(
  prisma: PrismaClient,
  campanaId: number,
  rol?: string | null
): Promise<string | null> {
  if (!Number.isFinite(campanaId)) return null;
  if (esAsesorComercial(rol)) return null;
  const campana = await prisma.campania.findUnique({
    where: { id: campanaId },
    select: { status: true },
  });
  if (campana?.status !== ESTATUS_AJUSTE_COMERCIAL) return null;
  return mensajeBloqueoAjusteComercial('campaña');
}

/**
 * Obtiene los IDs de todos los miembros de los equipos a los que pertenece el usuario.
 * Incluye al propio usuario.
 *
 * Feedback 2026-08-14: excluye equipos con proposito='filtro_autorizacion'
 * (equipos 40/41 y similares) — esos existen solo para el filtro DG y no
 * deben expandir la visibilidad "red de trabajo" del asesor.
 */
export async function getTeamMemberIds(prisma: PrismaClient, userId: number): Promise<number[]> {
  const rows = await prisma.$queryRawUnsafe<{ usuario_id: number }[]>(
    `SELECT DISTINCT ue2.usuario_id
     FROM usuario_equipo ue1
     INNER JOIN usuario_equipo ue2 ON ue2.equipo_id = ue1.equipo_id
     INNER JOIN equipo e ON e.id = ue1.equipo_id
       AND e.deleted_at IS NULL
       AND e.proposito = 'red_trabajo'
     WHERE ue1.usuario_id = ?`,
    userId
  );
  const ids = rows.map(r => r.usuario_id);
  // Asegurar que el propio usuario esté incluido
  if (!ids.includes(userId)) {
    ids.push(userId);
  }
  return ids;
}

// Estatus de tareas que YA NO deben otorgar visibilidad de campana. Una vez
// que la tarea esta cerrada, su rol fue "avisar en su momento" — no debe
// arrastrar la campana en la vista del usuario para siempre.
const TAREA_ESTATUS_TERMINALES = ['Atendido', 'Cerrado', 'Cancelada', 'Cancelado'];

// Tipos de tarea que son puramente informativos o de flujo (autorizacion /
// notificacion). Aunque tu id este en id_asignado (broadcast historico a
// todos los asesores), no significa que participes en la campana — solo te
// avisaron. No deben expandir la visibilidad de campanas.
//
// Feedback 2026-09-02 (ticket #517 Elvia): asesores veian campanas ajenas
// por tareas viejas de "Autorizacion DCM" con id_asignado masivo creadas
// antes del refactor de equipos.
const TAREA_TIPOS_INFORMATIVOS = [
  'Autorización DG',
  'Autorización DCM',
  'Filtro Autorización DG',
  'Notificación',
];

/**
 * Pre-computa los IDs de campañas visibles para un usuario (cacheado 2 min).
 * Reemplaza FIND_IN_SET en WHERE con IN(ids) que sí usa índices.
 *
 * Reglas de visibilidad por participacion:
 *   1. Tarea ACTIVA (no terminal, tipo no informativo) donde el usuario es
 *      responsable o esta en el CSV id_asignado.
 *   2. Asignado en la propuesta (pr.id_asignado CSV).
 *   3. Creador de la solicitud original.
 */
export async function getVisibleCampanaIds(
  prisma: PrismaClient,
  userId: number,
  teamIds?: number[]
): Promise<number[]> {
  const cacheKey = `visible_campanas:${userId}`;
  const cached = cache.get<number[]>(cacheKey);
  if (cached) return cached;

  const userIdStr = String(userId);
  const allUserIds = teamIds || [userId];
  const placeholders = allUserIds.map(() => '?').join(',');
  const estatusPlaceholders = TAREA_ESTATUS_TERMINALES.map(() => '?').join(',');
  const tiposPlaceholders = TAREA_TIPOS_INFORMATIVOS.map(() => '?').join(',');

  const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(`
    SELECT DISTINCT cm.id FROM campania cm
    LEFT JOIN cotizacion ct ON ct.id = cm.cotizacion_id
    LEFT JOIN propuesta pr ON pr.id = ct.id_propuesta
    LEFT JOIN solicitud s ON s.id = pr.solicitud_id
    WHERE cm.id IS NOT NULL AND (
      EXISTS (
        SELECT 1 FROM tareas t
        WHERE t.campania_id = cm.id
          AND (t.id_responsable IN (${placeholders}) OR FIND_IN_SET(?, REPLACE(IFNULL(t.id_asignado, ''), ' ', '')) > 0)
          AND (t.estatus IS NULL OR t.estatus NOT IN (${estatusPlaceholders}))
          AND (t.tipo IS NULL OR t.tipo NOT IN (${tiposPlaceholders}))
      )
      OR FIND_IN_SET(?, REPLACE(IFNULL(pr.id_asignado, ''), ' ', '')) > 0
      OR s.usuario_id IN (${placeholders})
    )
  `,
    ...allUserIds,
    userIdStr,
    ...TAREA_ESTATUS_TERMINALES,
    ...TAREA_TIPOS_INFORMATIVOS,
    userIdStr,
    ...allUserIds,
  );

  const ids = rows.map(r => Number(r.id));
  cache.set(cacheKey, ids, 2 * 60 * 1000); // 2 min
  return ids;
}

/**
 * Pre-computa los IDs de SOLICITUDES visibles para un usuario (cacheado 2 min).
 * Mismo criterio que las otras dos: creador o asignado. Hacia falta para que
 * el Historial pueda acotar la etapa Solicitud por participacion — las otras
 * dos funciones devuelven ids de campaña y de propuesta, que viven en otro
 * espacio de numeracion.
 */
export async function getVisibleSolicitudIds(
  prisma: PrismaClient,
  userId: number,
  teamIds?: number[]
): Promise<number[]> {
  const cacheKey = `visible_solicitudes:${userId}`;
  const cached = cache.get<number[]>(cacheKey);
  if (cached) return cached;

  const allUserIds = teamIds || [userId];
  const placeholders = allUserIds.map(() => '?').join(',');

  const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(`
    SELECT id FROM solicitud
    WHERE usuario_id IN (${placeholders})
       OR FIND_IN_SET(?, REPLACE(IFNULL(id_asignado, ''), ' ', '')) > 0
  `, ...allUserIds, String(userId));

  const ids = rows.map(r => Number(r.id));
  cache.set(cacheKey, ids, 2 * 60 * 1000);
  return ids;
}

/**
 * Pre-computa los IDs de propuestas visibles para un usuario (cacheado 2 min).
 */
export async function getVisiblePropuestaIds(
  prisma: PrismaClient,
  userId: number,
  teamIds?: number[]
): Promise<number[]> {
  const cacheKey = `visible_propuestas:${userId}`;
  const cached = cache.get<number[]>(cacheKey);
  if (cached) return cached;

  const userIdStr = String(userId);
  const allUserIds = teamIds || [userId];
  const placeholders = allUserIds.map(() => '?').join(',');

  const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(`
    SELECT DISTINCT pr.id FROM propuesta pr
    LEFT JOIN solicitud sl ON sl.id = pr.solicitud_id
    WHERE pr.deleted_at IS NULL AND (
      FIND_IN_SET(?, REPLACE(IFNULL(pr.id_asignado, ''), ' ', '')) > 0
      OR sl.usuario_id IN (${placeholders})
      OR FIND_IN_SET(?, REPLACE(IFNULL(sl.id_asignado, ''), ' ', '')) > 0
    )
  `, userIdStr, ...allUserIds, userIdStr);

  const ids = rows.map(r => Number(r.id));
  cache.set(cacheKey, ids, 2 * 60 * 1000);
  return ids;
}
