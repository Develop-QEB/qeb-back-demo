import { APP_URL } from '../config/appUrl';
import { PERIODOS_LIBRES } from '../config/demo';
import { Response } from 'express';
import prisma from '../utils/prisma';
import { cache } from '../utils/cache';
import { Prisma } from '@prisma/client';
import { AuthRequest } from '../types';
import {
  aprobarCaras,
  rechazarSolicitud,
  obtenerResumenAutorizacion,
  depurarTareasAutorizacionResueltas,
  aprobarEliminacionCampana,
  rechazarEliminacionCampana,
  esTareaEliminacion,
} from '../services/autorizacion.service';
import { emitToAll, SOCKET_EVENTS } from '../config/socket';
import { correoPermitido } from '../utils/correoPrefs';
import nodemailer from 'nodemailer';
import { logHistorial } from '../utils/historial';
import { TIPO_TAREA_ODC, TIPOS_TAREA_ODC, esTareaOdc } from '../constants/notificaciones';
import { cambiarEstatusTareaOdc, hiloComentariosOdc, participantesOdc, OdcError } from '../services/odc-tareas.service';
import { hasFullVisibility, hasTeamVisibility, getTeamMemberIds, getVisibleCampanaIds, getVisiblePropuestaIds } from '../utils/permissions';

// Estatus que cuentan como "resueltos": no entran al badge de la campanita ni
// al filtro "sin finalizar" / "no leídas" de la lista. Fuente única de verdad
// para que el conteo del header y el de la página no se descuadren.
const ESTATUS_RESUELTOS = ['Atendido', 'Finalizada', 'Aprobada', 'Completado', 'Rechazado', 'Cancelado'];

// Tipos cuya referencia (solicitud / propuesta / campaña) viaja en `contenido` y no
// se infiere por prioridad de ids. Antes solo Autorización/Rechazo/Aprobación:
// "Aviso Eliminación" (contenido=campana) caía al fallback por id_solicitud y el
// front pintaba "Ver Propuesta" y abría la propuesta editable aunque ya era campaña.
function usaContenidoComoReferencia(tipo: string | null | undefined): boolean {
  if (!tipo) return false;
  return tipo.includes('Autorización') || tipo.includes('Rechazo') || tipo.includes('Aprobación') || tipo === 'Aviso Eliminación';
}

// Exact token match for comma-separated id_asignado field (avoids substring false positives)
function idAsignadoMatch(userId: number | string): Record<string, unknown>[] {
  const id = String(userId);
  return [
    { id_asignado: id },                        // exact: "123"
    { id_asignado: { startsWith: `${id},` } },  // start: "123,..."
    { id_asignado: { endsWith: `,${id}` } },    // end: "...,123"
    { id_asignado: { contains: `,${id},` } },   // middle: "...,123,..."
  ];
}

// Tareas de autorización: solo las ve quien debe aprobarlas.
//
// En estas filas `id_responsable` es el asesor que SOLICITÓ la autorización y
// `id_asignado` es quien debe aprobarla (ver services/autorizacion.service.ts).
// Al traer la bandeja por "responsable O asignado", al asesor le aparecían como
// tarea pendiente propia autorizaciones que no le toca resolver.
//
// Feedback 2026-09-17 (Jos): deben salirle únicamente al aprobador. Se filtra
// por prefijo para cubrir DG, DCM y sus filtros — y cualquier tipo nuevo.
// Verificado en PROD y PRUEBAS antes del cambio:
//  - Ninguna tarea de autorización tiene `id_asignado` vacío, así que ninguna
//    queda sin destinatario al quitar la rama de `id_responsable`.
//  - Solo cambia para 'Autorización DG', 'Autorización DCM' y sus filtros. En
//    Eliminación y Desposteo el responsable YA es el aprobador (va también en
//    `id_asignado`), así que ahí no cambia nada.
// 'Facturación ODC': quien la creó le da seguimiento en su propia tarea.
const PREFIJOS_TAREA_SOLO_APROBADOR = ['Autorización', 'Filtro Autorización', TIPO_TAREA_ODC];

const NO_ES_TAREA_DE_AUTORIZACION = {
  NOT: {
    OR: PREFIJOS_TAREA_SOLO_APROBADOR.map(prefijo => ({ tipo: { startsWith: prefijo } })),
  },
};

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT || '587'),
  secure: process.env.SMTP_PORT === '465',
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  tls: { rejectUnauthorized: false },
});

// Roles autorizados a crear "Actividad Comercial" (tarea manual comercial).
// Admin/DEV siempre pueden.
const ROLES_ACTIVIDAD_COMERCIAL = new Set([
  'Asesor Comercial',
  'Asesor Comercial Aeropuerto',
  'Gerente Comercial',
  'Director Comercial',
  'Administrador',
  'DEV',
]);

function puedeCrearActividadComercial(rol?: string | null): boolean {
  return !!rol && ROLES_ACTIVIDAD_COMERCIAL.has(rol);
}

function actorDe(req: AuthRequest) {
  return { id: req.user?.userId || 0, nombre: req.user?.nombre || 'Usuario', rol: req.user?.rol };
}

export class NotificacionesController {
  async getAll(req: AuthRequest, res: Response): Promise<void> {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 50;
      const tipo = req.query.tipo as string;
      const estatus = req.query.estatus as string;
      const leida = req.query.leida as string;
      const search = req.query.search as string;
      const groupBy = req.query.groupBy as string;
      const orderBy = req.query.orderBy as string || 'fecha_inicio';
      const orderDir = req.query.orderDir as string || 'desc';
      const userId = req.user?.userId;
      const quick = req.query.quick as string;
      const vista = req.query.vista as string;

      const where: Record<string, unknown> = {};
      const userRole = req.user?.rol;

      // `vista` alinea esta lista con el criterio EXACTO del badge (getStats).
      // Antes el front bajaba 200 filas "de todo" y filtraba por destinatario en
      // el cliente: las filas que caían fuera de esas 200 se volvían invisibles
      // aunque el badge sí las contara (ej. Autorización DG #97479, posición 276
      // de 912 para el Director General). Con `vista` el filtro vive en la BD:
      //  - 'notificaciones': tipo = 'Notificación' y el destinatario es
      //    id_responsable (en estas filas id_asignado es el AUTOR, no el destino).
      //  - 'tareas': tipo != 'Notificación', destinatario = responsable o asignado.
      // Sin `vista` se conserva el comportamiento anterior (retrocompatibilidad).
      const vistaNotificaciones = vista === 'notificaciones';
      const vistaTareas = vista === 'tareas';

      // Filtrar por usuario responsable o asignado
      if (userId) {
        const ids: number[] = [userId];

        // Coordinador de Diseño también ve tareas de todos los Diseñadores
        if (userRole === 'Coordinador de Diseño') {
          const disenadores = await prisma.usuario.findMany({
            where: { user_role: 'Diseñadores', deleted_at: null },
            select: { id: true },
          });
          ids.push(...disenadores.map(d => d.id));
        }

        // Gerente Digital (Operaciones) también ve tareas de todos los Jefe de Operaciones Digital
        if (userRole === 'Gerente Digital (Operaciones)') {
          const jefesDigital = await prisma.usuario.findMany({
            where: { user_role: 'Jefe de Operaciones Digital', deleted_at: null },
            select: { id: true },
          });
          ids.push(...jefesDigital.map(j => j.id));
        }

        const porResponsable = ids.map(id => ({ id_responsable: id }));
        // En la lista de TAREAS, la rama de `id_responsable` excluye las
        // autorizaciones: esas solo entran por `id_asignado` (el aprobador).
        // Ver NO_ES_TAREA_DE_AUTORIZACION. La vista de notificaciones no se
        // toca: ahí el destinatario siempre es `id_responsable`.
        const porResponsableTareas = porResponsable.map(cond => ({
          ...cond,
          ...NO_ES_TAREA_DE_AUTORIZACION,
        }));
        where.OR = vistaNotificaciones
          ? porResponsable
          : [...porResponsableTareas, ...ids.flatMap(id => idAsignadoMatch(id))];
      }

      if (vistaNotificaciones || vistaTareas) {
        where.AND = [
          ...(Array.isArray(where.AND) ? where.AND : []),
          vistaNotificaciones ? { tipo: 'Notificación' } : { tipo: { not: 'Notificación' } },
        ];
      }

      // Diseñadores y Coordinador de Diseño solo deben ver tareas/notificaciones
      // relacionadas a Diseño: tareas de Revisión/Corrección y notificaciones de
      // artes (aprobados, rechazados, pendientes, reasignacion, comentarios).
      // Filtra el ruido de "Campaña nueva", "APS asignado", "Seguimiento Campaña",
      // etc. — relevante para Estefania (Coord) que aparece como id_asignado en
      // 325 propuestas históricas de cuando tenía otro rol.
      // Se usa `contains` con palabras clave para tolerar variantes de titulo
      // (singular/plural, con/sin acentos, "Arte" vs "Artes", etc.).
      if (userRole === 'Diseñadores' || userRole === 'Coordinador de Diseño') {
        const disenoWhitelist = {
          OR: [
            { tipo: { in: ['Revision de artes', 'Revisión de artes', 'Correccion', 'Corrección'] } },
            {
              AND: [
                { tipo: 'Notificación' },
                {
                  OR: [
                    { titulo: { contains: 'arte' } },
                    { titulo: { contains: 'Arte' } },
                    { titulo: { contains: 'revisi' } },     // revision / revisión
                    { titulo: { contains: 'Revisi' } },
                    { titulo: { contains: 'rechaz' } },     // rechazo / rechazado / rechazados
                    { titulo: { contains: 'Rechaz' } },
                    { titulo: { contains: 'aprob' } },      // aprobado / aprobación / aprobada
                    { titulo: { contains: 'Aprob' } },
                    { titulo: { contains: 'correcc' } },    // corrección / corrigió
                    { titulo: { contains: 'Correcc' } },
                    { titulo: { contains: 'pendiente' } },
                    { titulo: { contains: 'Pendiente' } },
                    { titulo: { contains: 'Diseño' } },
                    { titulo: { contains: 'Diseno' } },
                  ],
                },
              ],
            },
          ],
        };
        where.AND = [
          ...(Array.isArray(where.AND) ? where.AND : []),
          disenoWhitelist,
        ];
      }

      if (tipo) {
        where.tipo = tipo;
      }

      if (!quick) {
        if (estatus) {
          where.estatus = estatus;
        }

      if (leida !== undefined && leida !== '') {
        // 'leida' = estatus 'Atendido'
        where.estatus =
      leida === 'true'
        ? 'Atendido'
        : { not: 'Atendido' };
  }
}

      if (search) {
        // IDs de tareas cuyos formatos (vía solicitud/propuesta/campaña) matchean el search
        // Query con MAX_EXECUTION_TIME=5s + LIMIT 1000 para evitar zombies; si falla, búsqueda continúa sin estos IDs
        const formatoLike = `%${search}%`;
        let formatoMatchIds: number[] = [];
        try {
          const formatoMatchRows = await prisma.$queryRaw<{ id: number }[]>`
            SELECT /*+ MAX_EXECUTION_TIME(5000) */ DISTINCT t.id FROM tareas t
            LEFT JOIN solicitudCaras sc_p ON sc_p.idquote = NULLIF(t.id_propuesta, '') COLLATE utf8mb4_unicode_ci
            LEFT JOIN propuesta pr_s ON pr_s.solicitud_id = CAST(NULLIF(t.id_solicitud, '') AS UNSIGNED)
            LEFT JOIN solicitudCaras sc_s ON sc_s.idquote = CAST(pr_s.id AS CHAR) COLLATE utf8mb4_unicode_ci
            LEFT JOIN campania cm ON cm.id = t.campania_id
            LEFT JOIN cotizacion ct ON ct.id = cm.cotizacion_id
            LEFT JOIN solicitudCaras sc_c ON sc_c.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
            WHERE sc_p.formato LIKE ${formatoLike}
               OR sc_s.formato LIKE ${formatoLike}
               OR sc_c.formato LIKE ${formatoLike}
            LIMIT 1000
          `;
          formatoMatchIds = formatoMatchRows.map(r => Number(r.id));
        } catch (err) {
          console.warn('[notificaciones] formato search timeout/error, continuando sin esos IDs:', err instanceof Error ? err.message : err);
        }

        // IDs de tareas que matchean por cliente o asesor (via solicitud + cliente)
        const clienteLike = `%${search}%`;
        let clienteMatchIds: number[] = [];
        try {
          const clienteMatchRows = await prisma.$queryRaw<{ id: number }[]>`
            SELECT /*+ MAX_EXECUTION_TIME(5000) */ DISTINCT t.id FROM tareas t
            LEFT JOIN solicitud sol ON sol.id = CAST(NULLIF(t.id_solicitud, '') AS UNSIGNED)
            LEFT JOIN cliente cl ON cl.CUIC = CAST(NULLIF(sol.cuic, '') AS UNSIGNED)
            WHERE COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), sol.razon_social) LIKE ${clienteLike}
               OR sol.asesor LIKE ${clienteLike}
            LIMIT 1000
          `;
          clienteMatchIds = clienteMatchRows.map(r => Number(r.id));
        } catch (err) {
          console.warn('[notificaciones] cliente search timeout/error, continuando sin esos IDs:', err instanceof Error ? err.message : err);
        }

        const orConditions: Record<string, unknown>[] = [
          { titulo: { contains: search } },
          { descripcion: { contains: search } },
          { contenido: { contains: search } },
          { responsable: { contains: search } },
          { asignado: { contains: search } },
        ];
        // Búsqueda por ID de tarea (cuando el término es numérico)
        const searchTrimmed = search.trim();
        if (/^\d+$/.test(searchTrimmed)) {
          const idNum = Number(searchTrimmed);
          if (Number.isFinite(idNum) && idNum > 0) {
            orConditions.push({ id: idNum });
          }
        }
        if (formatoMatchIds.length > 0) {
          orConditions.push({ id: { in: formatoMatchIds } });
        }
        if (clienteMatchIds.length > 0) {
          orConditions.push({ id: { in: clienteMatchIds } });
        }
        where.AND = [
          ...(Array.isArray(where.AND) ? where.AND : []),
          { OR: orConditions },
        ];
      }

      // filtros rapidos
      if (quick) {
        switch (quick) {
          // Mismo criterio que badge_count del header: "sin finalizar" / "no
          // leídas" = estatus NO resuelto. Antes 'no_leidas' era `!= Atendido`
          // (incluía Rechazado/Cancelado, que el badge no cuenta) y 'leidas' era
          // solo `= Atendido`, así que ninguno de los dos cuadraba con la campanita.
          case 'no_leidas':
          case 'pendientes':
            where.estatus = { notIn: ESTATUS_RESUELTOS };
            break;

          case 'leidas':
          case 'finalizadas':
            where.estatus = { in: ESTATUS_RESUELTOS };
            break;

          case 'hoy': {
            const start = new Date();
            start.setHours(0, 0, 0, 0);

            const end = new Date();
            end.setHours(23, 59, 59, 999);

            where.fecha_inicio = {
              gte: start,
              lte: end,
            };
            break;
          }

          case 'vencidas':
            where.fecha_fin = { lt: new Date() };
            where.estatus = { not: 'Atendido' };
            break;

          case 'asignadas_a_mi':
            where.OR = idAsignadoMatch(userId!);
            break;

          case 'creadas_por_mi':
            where.OR = [{ id_responsable: userId }];
            break;
        }
      }


      // Determinar ordenamiento
      const orderByClause: Record<string, string> = {};
      if (orderBy === 'fecha_fin') {
        orderByClause.fecha_fin = orderDir;
      } else if (orderBy === 'fecha_inicio') {
        orderByClause.fecha_inicio = orderDir;
      } else if (orderBy === 'created_at') {
        orderByClause.created_at = orderDir;
      } else if (orderBy === 'titulo') {
        orderByClause.titulo = orderDir;
      } else if (orderBy === 'estatus') {
        orderByClause.estatus = orderDir;
      } else {
        // Por defecto ordenar por created_at (más nuevo primero)
        orderByClause.created_at = 'desc';
      }

      const [tareas, total] = await Promise.all([
        prisma.tareas.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: orderByClause,
        }),
        prisma.tareas.count({ where }),
      ]);

      // Auto-cleanup desactivado en getAll — se maneja solo desde el ApprovalModal del frontend

      // Obtener asesor y creador de las solicitudes relacionadas
      const solicitudIds = [...new Set(tareas
        .map(t => t.id_solicitud ? parseInt(t.id_solicitud) : null)
        .filter((id): id is number => id !== null && !isNaN(id))
      )];

      const solicitudMap: Record<number, { asesor: string | null; nombre_usuario: string | null; cliente_nombre: string | null; notas_direccion: string | null; notas_direccion_bitacora_count: number; descripcion_trafico: string | null }> = {};
      if (solicitudIds.length > 0) {
        // notas_direccion = ultima nota de la bitacora si existe, si no la nota
        // inicial de solicitud.notas. bitacora_count = cuantas notas hay en la
        // tabla nueva (permite al front mostrar "Ver historial (N)").
        const solicitudes = await prisma.$queryRaw<{ id: number; asesor: string | null; nombre_usuario: string | null; cliente_nombre: string | null; notas_direccion: string | null; notas_direccion_bitacora_count: bigint | number; descripcion_trafico: string | null }[]>`
          SELECT s.id, s.asesor, s.nombre_usuario,
                 COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), s.razon_social) AS cliente_nombre,
                 COALESCE(
                   (SELECT snd.texto FROM solicitud_nota_direccion snd
                     WHERE snd.id_solicitud = s.id
                     ORDER BY snd.created_at DESC, snd.id DESC
                     LIMIT 1),
                   s.notas
                 ) AS notas_direccion,
                 (SELECT COUNT(*) FROM solicitud_nota_direccion snd
                   WHERE snd.id_solicitud = s.id) AS notas_direccion_bitacora_count,
                 s.descripcion AS descripcion_trafico
          FROM solicitud s
          LEFT JOIN cliente cl ON cl.CUIC = CAST(s.cuic AS UNSIGNED)
          WHERE s.id IN (${Prisma.join(solicitudIds)})
        `;
        for (const s of solicitudes) {
          solicitudMap[s.id] = {
            asesor: s.asesor,
            nombre_usuario: s.nombre_usuario,
            cliente_nombre: s.cliente_nombre,
            notas_direccion: s.notas_direccion,
            notas_direccion_bitacora_count: Number(s.notas_direccion_bitacora_count) || 0,
            descripcion_trafico: s.descripcion_trafico,
          };
        }
      }

      // Formatos por tarea: resolver a través de id_solicitud, id_propuesta o campania_id
      const formatosByTareaId: Record<number, string> = {};
      const propuestaIds = [...new Set(tareas
        .map(t => t.id_propuesta ? parseInt(t.id_propuesta) : null)
        .filter((id): id is number => id !== null && !isNaN(id))
      )];
      const campaniaIds = [...new Set(tareas
        .map(t => t.campania_id)
        .filter((id): id is number => id !== null && id !== undefined)
      )];

      const formatosBySolicitud: Record<number, string> = {};
      const formatosByPropuesta: Record<number, string> = {};
      const formatosByCampania: Record<number, string> = {};

      if (solicitudIds.length > 0) {
        const rows = await prisma.$queryRaw<{ solicitud_id: number; formatos: string | null }[]>`
          SELECT pr.solicitud_id, GROUP_CONCAT(DISTINCT NULLIF(sc.formato, '') ORDER BY sc.formato SEPARATOR ', ') AS formatos
          FROM propuesta pr
          LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
          WHERE pr.solicitud_id IN (${Prisma.join(solicitudIds)})
          GROUP BY pr.solicitud_id
        `;
        for (const r of rows) if (r.formatos) formatosBySolicitud[Number(r.solicitud_id)] = r.formatos;
      }

      if (propuestaIds.length > 0) {
        const rows = await prisma.$queryRaw<{ propuesta_id: number; formatos: string | null }[]>`
          SELECT CAST(sc.idquote AS UNSIGNED) AS propuesta_id, GROUP_CONCAT(DISTINCT NULLIF(sc.formato, '') ORDER BY sc.formato SEPARATOR ', ') AS formatos
          FROM solicitudCaras sc
          WHERE sc.idquote IN (${Prisma.join(propuestaIds.map(String))})
          GROUP BY sc.idquote
        `;
        for (const r of rows) if (r.formatos) formatosByPropuesta[Number(r.propuesta_id)] = r.formatos;
      }

      if (campaniaIds.length > 0) {
        const rows = await prisma.$queryRaw<{ campania_id: number; formatos: string | null }[]>`
          SELECT cm.id AS campania_id, GROUP_CONCAT(DISTINCT NULLIF(sc.formato, '') ORDER BY sc.formato SEPARATOR ', ') AS formatos
          FROM campania cm
          LEFT JOIN cotizacion ct ON ct.id = cm.cotizacion_id
          LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          WHERE cm.id IN (${Prisma.join(campaniaIds)})
          GROUP BY cm.id
        `;
        for (const r of rows) if (r.formatos) formatosByCampania[Number(r.campania_id)] = r.formatos;
      }

      for (const tarea of tareas) {
        const propId = tarea.id_propuesta ? parseInt(tarea.id_propuesta) : NaN;
        const solId = tarea.id_solicitud ? parseInt(tarea.id_solicitud) : NaN;
        const fmt = (!isNaN(propId) && formatosByPropuesta[propId])
          || (!isNaN(solId) && formatosBySolicitud[solId])
          || (tarea.campania_id && formatosByCampania[tarea.campania_id])
          || null;
        if (fmt) formatosByTareaId[tarea.id] = fmt as string;
      }

      // Mapear tareas al formato de notificaciones con todos los campos
      const notificaciones = tareas.map(tarea => {
        const solId = tarea.id_solicitud ? parseInt(tarea.id_solicitud) : null;
        const solData = solId ? solicitudMap[solId] : null;
        return {
        id: tarea.id,
        usuario_id: tarea.id_responsable,
        titulo: tarea.titulo || 'Sin título',
        mensaje: tarea.descripcion || tarea.contenido || '',
        tipo: tarea.tipo || 'info',
        leida: tarea.estatus === 'Atendido',
        referencia_tipo: usaContenidoComoReferencia(tarea.tipo) && tarea.contenido && ['solicitud', 'propuesta', 'campana'].includes(tarea.contenido)
          ? tarea.contenido
          : tarea.id_solicitud ? 'solicitud' : tarea.id_propuesta ? 'propuesta' : tarea.campania_id ? 'campana' : null,
        referencia_id: usaContenidoComoReferencia(tarea.tipo) && tarea.contenido === 'campana' ? tarea.campania_id
          : usaContenidoComoReferencia(tarea.tipo) && tarea.contenido === 'propuesta' ? (tarea.id_propuesta ? parseInt(tarea.id_propuesta) : null)
          : tarea.id_solicitud ? parseInt(tarea.id_solicitud) : tarea.id_propuesta ? parseInt(tarea.id_propuesta) : tarea.campania_id,
        fecha_creacion: tarea.created_at || tarea.fecha_inicio,
        created_at: tarea.created_at,
        fecha_inicio: tarea.fecha_inicio,
        fecha_fin: tarea.fecha_fin,
        responsable: tarea.responsable,
        id_responsable: tarea.id_responsable,
        asignado: tarea.asignado,
        estatus: tarea.estatus,
        descripcion: tarea.descripcion,
        contenido: tarea.contenido,
        archivo: tarea.archivo,
        evidencia: tarea.evidencia,
        campania_id: tarea.campania_id,
        id_solicitud: tarea.id_solicitud,
        id_propuesta: tarea.id_propuesta,
        nombre_proveedores: tarea.nombre_proveedores,
        listado_inventario: tarea.listado_inventario,
        id_asignado: tarea.id_asignado,
        ids_reservas: tarea.ids_reservas,
        asesor: solData?.asesor || null,
        creador: (tarea.tipo?.includes('Autorización') || tarea.tipo?.includes('Rechazo'))
          ? (tarea.responsable || solData?.nombre_usuario || null)
          : (solData?.nombre_usuario || null),
        cliente: solData?.cliente_nombre || null,
        notas_direccion: solData?.notas_direccion || null,
        notas_direccion_bitacora_count: solData?.notas_direccion_bitacora_count ?? 0,
        descripcion_trafico: solData?.descripcion_trafico || null,
        formatos: formatosByTareaId[tarea.id] || null,
      };
      });

      res.json({
        success: true,
        data: notificaciones,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener notificaciones';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getById(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      const tarea = await prisma.tareas.findUnique({
        where: { id: parseInt(id) },
      });

      if (!tarea) {
        res.status(404).json({
          success: false,
          error: 'Notificación no encontrada',
        });
        return;
      }

      // Obtener comentarios según el tipo de tarea
      const GESTION_ARTES_TIPOS = ['Revisión de artes', 'Revision de artes', 'Correccion', 'Corrección', 'Instalación', 'Impresión', 'Testigo', 'Programación', 'Recepción', 'Producción'];
      // Las dos tareas de una ODC comparten hilo en la misma tabla.
      const hiloOdc = await hiloComentariosOdc(tarea);
      const hiloId = hiloOdc ?? tarea.id;
      const isArtReviewTask = hiloOdc !== null || GESTION_ARTES_TIPOS.includes(tarea.tipo || '');
      let comentarios: { id: number; autor_id: number; autor_nombre: string; autor_foto: string | null; contenido: string; fecha: Date; solicitud_id?: number; tarea_id?: number }[] = [];

      if (isArtReviewTask) {
        // Para tareas de Revisión de artes / Corrección: usar tabla comentarios_revision_artes con tarea_id
        const rawComentarios = await prisma.$queryRaw<{ id: number; tarea_id: number; autor_id: number; autor_nombre: string; contenido: string; fecha: Date }[]>`
          SELECT id, tarea_id, autor_id, autor_nombre, contenido, fecha
          FROM comentarios_revision_artes
          WHERE tarea_id = ${hiloId}
          ORDER BY fecha DESC
        `;

        // Obtener fotos de los autores
        const autorIds = [...new Set(rawComentarios.map(c => c.autor_id))];
        const usuarios = autorIds.length > 0 ? await prisma.usuario.findMany({
          where: { id: { in: autorIds } },
          select: { id: true, nombre: true, foto_perfil: true },
        }) : [];
        const usuarioMap = new Map(usuarios.map(u => [u.id, { nombre: u.nombre, foto_perfil: u.foto_perfil }]));

        comentarios = rawComentarios.map(c => ({
          id: c.id,
          autor_id: c.autor_id,
          autor_nombre: c.autor_nombre || usuarioMap.get(c.autor_id)?.nombre || 'Usuario',
          autor_foto: usuarioMap.get(c.autor_id)?.foto_perfil || null,
          contenido: c.contenido,
          fecha: c.fecha,
          tarea_id: c.tarea_id,
        }));
      } else if (tarea.id_solicitud) {
        // Para otras tareas: usar tabla comentarios con solicitud_id
        const solicitudId = parseInt(tarea.id_solicitud);
        const rawComentarios = await prisma.comentarios.findMany({
          where: { solicitud_id: solicitudId },
          orderBy: { creado_en: 'desc' },
        });

        // Obtener los nombres y fotos de los autores
        const autorIds = [...new Set(rawComentarios.map(c => c.autor_id))];
        const usuarios = await prisma.usuario.findMany({
          where: { id: { in: autorIds } },
          select: { id: true, nombre: true, foto_perfil: true },
        });
        const usuarioMap = new Map(usuarios.map(u => [u.id, { nombre: u.nombre, foto_perfil: u.foto_perfil }]));

        comentarios = rawComentarios.map(c => ({
          id: c.id,
          autor_id: c.autor_id,
          autor_nombre: usuarioMap.get(c.autor_id)?.nombre || 'Usuario',
          autor_foto: usuarioMap.get(c.autor_id)?.foto_perfil || null,
          contenido: c.comentario,
          fecha: c.creado_en,
          solicitud_id: c.solicitud_id,
        }));
      }

      const notificacion = {
        id: tarea.id,
        usuario_id: tarea.id_responsable,
        titulo: tarea.titulo || 'Sin título',
        mensaje: tarea.descripcion || tarea.contenido || '',
        tipo: tarea.tipo || 'info',
        leida: tarea.estatus === 'Atendido',
        referencia_tipo: usaContenidoComoReferencia(tarea.tipo) && tarea.contenido && ['solicitud', 'propuesta', 'campana'].includes(tarea.contenido)
          ? tarea.contenido
          : tarea.id_solicitud ? 'solicitud' : tarea.id_propuesta ? 'propuesta' : tarea.campania_id ? 'campana' : null,
        referencia_id: usaContenidoComoReferencia(tarea.tipo) && tarea.contenido === 'campana' ? tarea.campania_id
          : usaContenidoComoReferencia(tarea.tipo) && tarea.contenido === 'propuesta' ? (tarea.id_propuesta ? parseInt(tarea.id_propuesta) : null)
          : tarea.id_solicitud ? parseInt(tarea.id_solicitud) : tarea.id_propuesta ? parseInt(tarea.id_propuesta) : tarea.campania_id,
        fecha_creacion: tarea.fecha_inicio,
        fecha_inicio: tarea.fecha_inicio,
        fecha_fin: tarea.fecha_fin,
        responsable: tarea.responsable,
        id_responsable: tarea.id_responsable,
        asignado: tarea.asignado,
        estatus: tarea.estatus,
        descripcion: tarea.descripcion,
        contenido: tarea.contenido,
        archivo: tarea.archivo,
        evidencia: tarea.evidencia,
        campania_id: tarea.campania_id,
        id_solicitud: tarea.id_solicitud,
        id_propuesta: tarea.id_propuesta,
        nombre_proveedores: tarea.nombre_proveedores,
        listado_inventario: tarea.listado_inventario,
        id_asignado: tarea.id_asignado,
        ids_reservas: tarea.ids_reservas,
        comentarios,
        notas_direccion: null as string | null,
        notas_direccion_bitacora_count: 0 as number,
        descripcion_trafico: null as string | null,
        cliente: null as string | null,
        creador: null as string | null,
        asesor: null as string | null,
      };

      // Obtener datos de la solicitud relacionada
      if (tarea.id_solicitud) {
        const solId = parseInt(tarea.id_solicitud);
        if (!isNaN(solId)) {
          const solRows = await prisma.$queryRaw<{ notas_direccion: string | null; notas_direccion_bitacora_count: bigint | number; descripcion: string | null; cliente_nombre: string | null; nombre_usuario: string | null; asesor: string | null }[]>`
            SELECT
              COALESCE(
                (SELECT snd.texto FROM solicitud_nota_direccion snd
                  WHERE snd.id_solicitud = s.id
                  ORDER BY snd.created_at DESC, snd.id DESC
                  LIMIT 1),
                s.notas
              ) AS notas_direccion,
              (SELECT COUNT(*) FROM solicitud_nota_direccion snd
                WHERE snd.id_solicitud = s.id) AS notas_direccion_bitacora_count,
              s.descripcion, s.nombre_usuario, s.asesor,
              COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), s.razon_social) AS cliente_nombre
            FROM solicitud s
            LEFT JOIN cliente cl ON cl.CUIC = CAST(s.cuic AS UNSIGNED)
            WHERE s.id = ${solId}
            LIMIT 1
          `;
          if (solRows.length > 0) {
            notificacion.notas_direccion = solRows[0].notas_direccion || null;
            notificacion.notas_direccion_bitacora_count = Number(solRows[0].notas_direccion_bitacora_count) || 0;
            notificacion.descripcion_trafico = solRows[0].descripcion || null;
            notificacion.cliente = solRows[0].cliente_nombre || null;
            notificacion.creador = (tarea.tipo?.includes('Autorización') || tarea.tipo?.includes('Rechazo'))
              ? (tarea.responsable || solRows[0].nombre_usuario || null)
              : (solRows[0].nombre_usuario || null);
            notificacion.asesor = solRows[0].asesor || null;
          }
        }
      }

      res.json({
        success: true,
        data: notificacion,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener notificación';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async create(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const userName = 'Usuario';
      const {
        titulo,
        descripcion,
        tipo,
        fecha_fin,
        asignado,
        id_asignado,
        id_solicitud,
        id_propuesta,
        campania_id,
      } = req.body;

      const tarea = await prisma.tareas.create({
        data: {
          titulo: titulo || 'Nueva tarea',
          descripcion,
          tipo: tipo || 'Tarea',
          estatus: 'Activo',
          fecha_inicio: new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })),
          fecha_fin: fecha_fin ? new Date(fecha_fin) : (() => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })); d.setDate(d.getDate() + 7); return d; })(),
          id_responsable: userId || 0,
          responsable: userName,
          asignado: asignado || userName,
          id_asignado: id_asignado || String(userId),
          id_solicitud: id_solicitud || '',
          id_propuesta,
          campania_id,
        },
      });

      // Emitir evento WebSocket para actualizar notificaciones en tiempo real
      emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
        tareaId: tarea.id,
        tipo: tarea.tipo,
      });

      res.status(201).json({
        success: true,
        data: {
          id: tarea.id,
          titulo: tarea.titulo,
          descripcion: tarea.descripcion,
          tipo: tarea.tipo,
          estatus: tarea.estatus,
          fecha_creacion: tarea.fecha_inicio,
          fecha_fin: tarea.fecha_fin,
          responsable: tarea.responsable,
          asignado: tarea.asignado,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al crear tarea';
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
        titulo,
        descripcion,
        tipo,
        estatus,
        fecha_fin,
        asignado,
        id_asignado,
        archivo,
        evidencia,
      } = req.body;

      const updateData: Record<string, unknown> = {};
      if (titulo !== undefined) updateData.titulo = titulo;
      if (descripcion !== undefined) updateData.descripcion = descripcion;
      if (tipo !== undefined) updateData.tipo = tipo;
      if (estatus !== undefined) updateData.estatus = estatus;
      if (fecha_fin !== undefined) updateData.fecha_fin = new Date(fecha_fin);
      if (asignado !== undefined) updateData.asignado = asignado;
      if (id_asignado !== undefined) updateData.id_asignado = id_asignado;
      if (archivo !== undefined) updateData.archivo = archivo;
      if (evidencia !== undefined) updateData.evidencia = evidencia;

      // Tareas de ODC: finalizar/reabrir mueve también lo facturado y la tarea
      // vinculada, así que el estatus no se escribe directo.
      if (estatus !== undefined || tipo !== undefined) {
        const previa = await prisma.tareas.findUnique({ where: { id: parseInt(id) }, select: { tipo: true } });
        if (esTareaOdc(previa?.tipo)) {
          delete updateData.tipo;
          delete updateData.estatus;
          if (estatus !== undefined) await cambiarEstatusTareaOdc(parseInt(id), estatus, actorDe(req));
        }
      }

      const tarea = await prisma.tareas.update({
        where: { id: parseInt(id) },
        data: updateData,
      });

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

          // Si count === 0 ya estaba en "Atendida" (cambio manual previo), no duplicar notificación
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

              if (usuarioTrafico.correo_electronico
                  && await correoPermitido(usuarioTrafico.id, 'notificacion', 'cambio_estatus')) {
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

          // Notificar al creador UNA sola vez al cambiar el status (para Ajuste CTO y Ajuste de Caras)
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

              const creador = await prisma.usuario.findUnique({
                where: { id: solicitudCreador.usuario_id },
                select: { nombre: true, correo_electronico: true },
              });
              if (creador?.correo_electronico
                  && await correoPermitido(solicitudCreador.usuario_id, 'notificacion', 'cambio_estatus')) {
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

      // Emitir evento WebSocket para actualizar tareas en tiempo real
      emitToAll(SOCKET_EVENTS.TAREA_ACTUALIZADA, { tareaId: tarea.id });

      res.json({
        success: true,
        data: {
          id: tarea.id,
          titulo: tarea.titulo,
          descripcion: tarea.descripcion,
          tipo: tarea.tipo,
          estatus: tarea.estatus,
          fecha_creacion: tarea.fecha_inicio,
          fecha_fin: tarea.fecha_fin,
          responsable: tarea.responsable,
          asignado: tarea.asignado,
          leida: tarea.estatus === 'Atendido',
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al actualizar tarea';
      res.status(error instanceof OdcError ? error.status : 500).json({
        success: false,
        error: message,
      });
    }
  }

  async marcarLeida(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      // Las tareas de Autorización DG/DCM no se cierran al "marcar como leída":
      // su ciclo de vida lo gobierna aprobarCaras / rechazarSolicitud. Cerrarlas aquí
      // dejaría caras pendientes y al director sin la tarea visible.
      const tareaExistente = await prisma.tareas.findUnique({ where: { id: parseInt(id) } });
      if (!tareaExistente) {
        res.status(404).json({ success: false, error: 'Tarea no encontrada' });
        return;
      }
      const esAutorizacion = !!tareaExistente.tipo && tareaExistente.tipo.includes('Autorización');

      const esOdc = esTareaOdc(tareaExistente.tipo);
      if (esOdc) await cambiarEstatusTareaOdc(tareaExistente.id, 'Atendido', actorDe(req));

      const tarea = esAutorizacion
        ? tareaExistente
        : esOdc
        ? { ...tareaExistente, estatus: 'Atendido' }
        : await prisma.tareas.update({
            where: { id: parseInt(id) },
            data: { estatus: 'Atendido' },
          });

      const notificacion = {
        id: tarea.id,
        usuario_id: tarea.id_responsable,
        titulo: tarea.titulo || 'Sin título',
        mensaje: tarea.descripcion || tarea.contenido || '',
        tipo: tarea.tipo || 'info',
        leida: !esAutorizacion,
        requiere_accion: esAutorizacion,
        referencia_tipo: usaContenidoComoReferencia(tarea.tipo) && tarea.contenido && ['solicitud', 'propuesta', 'campana'].includes(tarea.contenido)
          ? tarea.contenido
          : tarea.id_solicitud ? 'solicitud' : tarea.id_propuesta ? 'propuesta' : tarea.campania_id ? 'campana' : null,
        referencia_id: usaContenidoComoReferencia(tarea.tipo) && tarea.contenido === 'campana' ? tarea.campania_id
          : usaContenidoComoReferencia(tarea.tipo) && tarea.contenido === 'propuesta' ? (tarea.id_propuesta ? parseInt(tarea.id_propuesta) : null)
          : tarea.id_solicitud ? parseInt(tarea.id_solicitud) : tarea.id_propuesta ? parseInt(tarea.id_propuesta) : tarea.campania_id,
        fecha_creacion: tarea.fecha_inicio,
        estatus: tarea.estatus,
      };

      // Para autorizaciones no emitimos NOTIFICACION_LEIDA porque la tarea sigue activa
      if (!esAutorizacion) {
        emitToAll(SOCKET_EVENTS.NOTIFICACION_LEIDA, { tareaId: tarea.id });
      }

      res.json({
        success: true,
        data: notificacion,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al marcar como leída';
      res.status(error instanceof OdcError ? error.status : 500).json({
        success: false,
        error: message,
      });
    }
  }

  // Bulk update de estatus para una lista de IDs. Mucho más rápido que N
  // requests individuales — 1 sola query UPDATE con WHERE id IN (...).
  async bulkUpdateEstatus(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { ids, estatus } = req.body as { ids?: number[]; estatus?: string };
      if (!Array.isArray(ids) || ids.length === 0) {
        res.status(400).json({ success: false, error: 'ids debe ser un array no vacío' });
        return;
      }
      if (!estatus || typeof estatus !== 'string') {
        res.status(400).json({ success: false, error: 'estatus es requerido' });
        return;
      }
      const idsLimpios = ids.map(n => Number(n)).filter(n => !isNaN(n) && n > 0);
      if (idsLimpios.length === 0) {
        res.status(400).json({ success: false, error: 'No hay IDs válidos' });
        return;
      }

      // Las tareas de ODC van una por una (mueven lo facturado). Las que no
      // procedan se reportan sin frenar al resto.
      const tareasOdc = await prisma.tareas.findMany({
        where: { id: { in: idsLimpios }, tipo: { in: TIPOS_TAREA_ODC } },
        select: { id: true },
      });
      const omitidas: Array<{ id: number; error: string }> = [];
      for (const t of tareasOdc) {
        try {
          await cambiarEstatusTareaOdc(t.id, estatus, actorDe(req));
        } catch (e) {
          if (!(e instanceof OdcError)) throw e;
          omitidas.push({ id: t.id, error: e.message });
        }
      }
      const idsOdc = new Set(tareasOdc.map(t => t.id));

      const { count } = await prisma.tareas.updateMany({
        where: { id: { in: idsLimpios.filter(n => !idsOdc.has(n)) } },
        data: { estatus },
      });
      const affected = count + tareasOdc.length - omitidas.length;
      if (affected === 0 && omitidas.length > 0) {
        res.status(409).json({ success: false, error: omitidas[0].error });
        return;
      }

      emitToAll(SOCKET_EVENTS.NOTIFICACION_LEIDA, { ids: idsLimpios, estatus });

      // `data` es obligatorio: el cliente valida `response.data.data` y lanzaba
      // "Error en bulk update" aunque el UPDATE sí se hubiera aplicado.
      res.json({ success: true, data: { affected, omitidas }, affected });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al actualizar bulk';
      res.status(500).json({ success: false, error: message });
    }
  }

  async marcarTodasLeidas(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;

      // Excluye tareas de Autorización: su cierre depende de aprobarCaras / rechazarSolicitud,
      // no de "marcar como leída". Si se incluyen aquí, las caras quedan en pendiente y
      // el director pierde la tarea de su bandeja.
      const where: Record<string, unknown> = {
        // notIn resueltos, no `!= Atendido`: con `!= Atendido` esto reescribía a
        // 'Atendido' filas ya Rechazado/Cancelado, perdiendo ese estatus (y sin
        // efecto en el badge, que ya las consideraba resueltas).
        estatus: { notIn: ESTATUS_RESUELTOS },
        // Las de ODC tampoco: cerrarlas aquí no facturaría la ODC.
        NOT: [{ tipo: { contains: 'Autorización' } }, { tipo: { in: TIPOS_TAREA_ODC } }],
      };

      if (userId) {
        // Mismo criterio de destinatario que el badge (getStats): en las filas
        // 'Notificación' id_asignado es el AUTOR, no el destinatario. Incluirlo
        // sin restricción de tipo hacía que "marcar todas leídas" cerrara
        // notificaciones DE OTROS USUARIOS — las que yo generé — bajando la
        // campanita de esa gente sin que las hubiera visto.
        where.OR = [
          { id_responsable: userId },
          { AND: [{ tipo: { not: 'Notificación' } }, { OR: idAsignadoMatch(userId) }] },
        ];
      }

      await prisma.tareas.updateMany({
        where,
        data: { estatus: 'Atendido' },
      });

      // Emitir evento WebSocket para actualizar contador
      emitToAll(SOCKET_EVENTS.NOTIFICACION_LEIDA, { all: true, userId });

      res.json({
        success: true,
        message: 'Todas las notificaciones marcadas como atendidas',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al marcar todas como atendidas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async delete(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      const previa = await prisma.tareas.findUnique({ where: { id: parseInt(id) }, select: { tipo: true } });
      if (esTareaOdc(previa?.tipo)) {
        res.status(409).json({ success: false, error: 'Las tareas de ODC no se eliminan: cancela la ODC desde la campaña' });
        return;
      }

      await prisma.tareas.delete({
        where: { id: parseInt(id) },
      });

      // Emitir evento WebSocket para actualizar tareas en tiempo real
      emitToAll(SOCKET_EVENTS.TAREA_ELIMINADA, { tareaId: parseInt(id) });

      res.json({
        success: true,
        message: 'Notificación eliminada',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al eliminar notificación';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getStats(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const userRole = req.user?.rol;

      // Cache corto por usuario+rol: colapsa la tormenta de refetch (cada evento
      // global hacía que los ~20 clientes recalcularan 5 agregados full-scan).
      const statsCacheKey = `notificaciones:stats:${userId ?? 'anon'}:${userRole ?? ''}`;
      const statsCached = cache.get(statsCacheKey);
      if (statsCached !== undefined) {
        res.json({ success: true, data: statsCached });
        return;
      }

      const where: Record<string, unknown> = {};
      if (userId) {
        const ids: number[] = [userId];

        // Coordinador de Diseño también ve stats de Diseñadores
        if (userRole === 'Coordinador de Diseño') {
          const disenadores = await prisma.usuario.findMany({
            where: { user_role: 'Diseñadores', deleted_at: null },
            select: { id: true },
          });
          ids.push(...disenadores.map(d => d.id));
        }

        // Gerente Digital (Operaciones) también ve stats de Jefe de Operaciones Digital
        if (userRole === 'Gerente Digital (Operaciones)') {
          const jefesDigital = await prisma.usuario.findMany({
            where: { user_role: 'Jefe de Operaciones Digital', deleted_at: null },
            select: { id: true },
          });
          ids.push(...jefesDigital.map(j => j.id));
        }

        const asignadoConds = ids.flatMap(id => idAsignadoMatch(id));
        where.OR = [
          // Mismo criterio que getAll: las autorizaciones no cuentan por
          // `id_responsable` (ese es el solicitante), solo por `id_asignado`.
          // Si el badge y la lista no aplican la MISMA regla se descuadran —
          // que es justo el bug que corrigió 2a7d3bf (2026-08-12).
          // Las notificaciones no se ven afectadas: su tipo es 'Notificación'.
          ...ids.map(id => ({ id_responsable: id, ...NO_ES_TAREA_DE_AUTORIZACION })),
          // En las NOTIFICACIONES, id_asignado es el AUTOR (no el destinatario),
          // así que el match por asignado solo aplica a TAREAS reales. Si no, el
          // badge se inflaba contando notificaciones que el propio usuario generó.
          { AND: [{ tipo: { not: 'Notificación' } }, { OR: asignadoConds }] },
        ];
      }

      // Diseñadores y Coord de Diseño: solo cuentan tareas de Diseño (mismo
      // whitelist que getAll). Se usa `contains` con palabras clave para tolerar
      // variantes de titulo.
      if (userRole === 'Diseñadores' || userRole === 'Coordinador de Diseño') {
        const disenoWhitelist = {
          OR: [
            { tipo: { in: ['Revision de artes', 'Revisión de artes', 'Correccion', 'Corrección'] } },
            {
              AND: [
                { tipo: 'Notificación' },
                {
                  OR: [
                    { titulo: { contains: 'arte' } },
                    { titulo: { contains: 'Arte' } },
                    { titulo: { contains: 'revisi' } },
                    { titulo: { contains: 'Revisi' } },
                    { titulo: { contains: 'rechaz' } },
                    { titulo: { contains: 'Rechaz' } },
                    { titulo: { contains: 'aprob' } },
                    { titulo: { contains: 'Aprob' } },
                    { titulo: { contains: 'correcc' } },
                    { titulo: { contains: 'Correcc' } },
                    { titulo: { contains: 'pendiente' } },
                    { titulo: { contains: 'Pendiente' } },
                    { titulo: { contains: 'Diseño' } },
                    { titulo: { contains: 'Diseno' } },
                  ],
                },
              ],
            },
          ],
        };
        where.AND = [
          ...(Array.isArray(where.AND) ? where.AND : []),
          disenoWhitelist,
        ];
      }

      const [total, activas, badgeCount, badgeNotif, porTipo, porEstatus] = await Promise.all([
        prisma.tareas.count({ where }),
        prisma.tareas.count({ where: { ...where, estatus: { not: 'Atendido' } } }),
        // badge_count: lo que se muestra en la burbuja roja del header.
        // Coincide con la logica del badge en Header.tsx: tareas/notificaciones
        // del usuario cuyo estatus NO esta resuelto (Atendido/Rechazado/Cancelado).
        // Antes el front pedia getAll con limit=200 y filtraba en cliente — eso
        // daba conteos incorrectos para usuarios con muchas tareas historicas
        // (ej. Rodrigo Margain con 405 registros: el limit se llenaba con
        // Atendidos viejos y el conteo cliente no veia el conjunto completo).
        prisma.tareas.count({
          where: { ...where, estatus: { notIn: ESTATUS_RESUELTOS } },
        }),
        // Parte del badge que corresponde a la pestaña "Notificaciones". Al
        // combinarse con tipo='Notificación', la rama de id_asignado de `where`
        // se vuelve imposible, así que esto cuenta exactamente lo mismo que la
        // vista 'notificaciones' de getAll (destinatario = id_responsable).
        // El resto (badge_tareas) se deriva por resta, para no pagar un COUNT
        // extra sobre `tareas` en un endpoint que ya hace varios agregados.
        prisma.tareas.count({
          where: { ...where, tipo: 'Notificación', estatus: { notIn: ESTATUS_RESUELTOS } },
        }),
        prisma.tareas.groupBy({
          by: ['tipo'],
          where,
          _count: { tipo: true },
        }),
        prisma.tareas.groupBy({
          by: ['estatus'],
          where,
          _count: { estatus: true },
        }),
      ]);

      const por_tipo: Record<string, number> = {};
      porTipo.forEach(t => {
        const tipo = t.tipo || 'Sin tipo';
        por_tipo[tipo] = t._count.tipo;
      });

      const por_estatus: Record<string, number> = {};
      porEstatus.forEach(e => {
        const estatus = e.estatus || 'Sin estatus';
        por_estatus[estatus] = e._count.estatus;
      });

      const data = {
        total,
        no_leidas: activas,
        activas,
        atendidas: total - activas,
        // Para la burbuja roja del header (Notif. sin leer + Tareas activas)
        badge_count: badgeCount,
        // Desglose del badge por pestaña de /notificaciones. Invariante:
        // badge_count === badge_notificaciones + badge_tareas (son disjuntos por
        // tipo). Permite que cada pestaña muestre su propio conteo exacto y que
        // el usuario vea de dónde sale el número de la campanita.
        badge_notificaciones: badgeNotif,
        badge_tareas: badgeCount - badgeNotif,
        por_tipo,
        por_estatus,
      };
      // TTL 30s: colapsa las ráfagas de eventos (ocurren en segundos) sin dejar
      // el badge muy stale (máx ~30s de retraso). Sin invalidación en escritura
      // por ahora — si el retraso molesta, se busta la key del usuario al mutar.
      cache.set(statsCacheKey, data, 30 * 1000);
      res.json({ success: true, data });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener estadísticas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async addComment(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { contenido } = req.body;
      const userId = req.user?.userId || 0;

      // Obtener la tarea para determinar qué tabla de comentarios usar
      const tarea = await prisma.tareas.findUnique({
        where: { id: parseInt(id) },
      });

      if (!tarea) {
        res.status(404).json({
          success: false,
          error: 'Tarea no encontrada',
        });
        return;
      }

      const GESTION_ARTES_TIPOS = ['Revisión de artes', 'Revision de artes', 'Correccion', 'Corrección', 'Instalación', 'Impresión', 'Testigo', 'Programación', 'Recepción', 'Producción'];
      // Las dos tareas de una ODC comparten hilo en la misma tabla.
      const hiloOdc = await hiloComentariosOdc(tarea);
      const hiloId = hiloOdc ?? tarea.id;
      const isArtReviewTask = hiloOdc !== null || GESTION_ARTES_TIPOS.includes(tarea.tipo || '');
      const userName = req.user?.nombre || 'Usuario';

      let responsePayload: any = null;

      if (isArtReviewTask) {
        // Para tareas de Revisión de artes / Corrección: insertar en comentarios_revision_artes
        // Obtener nombre del usuario desde la BD
        const [userData] = await prisma.$queryRaw<{ nombre: string }[]>`
          SELECT nombre FROM usuario WHERE id = ${userId}
        `;
        const autorNombre = userData?.nombre || userName;

        await prisma.$executeRaw`
          INSERT INTO comentarios_revision_artes (tarea_id, autor_id, autor_nombre, contenido, fecha)
          VALUES (${hiloId}, ${userId}, ${autorNombre}, ${contenido.trim()}, NOW())
        `;

        // Obtener el comentario recién insertado
        const [comentario] = await prisma.$queryRaw<{ id: number; tarea_id: number; autor_id: number; autor_nombre: string; contenido: string; fecha: Date }[]>`
          SELECT id, tarea_id, autor_id, autor_nombre, contenido, fecha
          FROM comentarios_revision_artes
          WHERE tarea_id = ${hiloId}
          ORDER BY id DESC
          LIMIT 1
        `;

        responsePayload = {
          id: comentario.id,
          autor_id: comentario.autor_id,
          autor_nombre: comentario.autor_nombre,
          contenido: comentario.contenido,
          fecha: comentario.fecha,
          tarea_id: comentario.tarea_id,
        };
      } else {
        // Para otras tareas: insertar en tabla comentarios con solicitud_id
        const sIdLocal = tarea.id_solicitud ? parseInt(tarea.id_solicitud) : 0;

        const comentario = await prisma.comentarios.create({
          data: {
            autor_id: userId,
            comentario: contenido,
            creado_en: new Date(),
            solicitud_id: sIdLocal,
            campania_id: tarea.campania_id || 0,
            origen: 'tarea',
          },
        });

        responsePayload = {
          id: comentario.id,
          autor_id: comentario.autor_id,
          contenido: comentario.comentario,
          fecha: comentario.creado_en,
          solicitud_id: comentario.solicitud_id,
        };
      }

      // [BUG-FIX] Crear notificaciones ANTES del res.json para que errores se
      // reporten correctamente. Antes el res.json se enviaba primero y los
      // creates de notificaciones podian fallar silentemente al chocar con el
      // catch global (que intentaba reenviar headers ya enviados).
      // Cada notificacion va en su propio try/catch para que un fallo en una
      // no rompa las demas — antes una falla cortaba todo el for.
      const tituloTarea = tarea.titulo || 'Tarea';
      const tituloNotificacion = `Nuevo comentario en tarea: ${tituloTarea}`;
      const descripcionNotificacion = `${userName} comentó: ${contenido.substring(0, 100)}${contenido.length > 100 ? '...' : ''}`;
      const solicitudId = tarea.id_solicitud ? parseInt(tarea.id_solicitud) : 0;

      // Obtener solicitud relacionada para el creador
      let solicitudData: any = null;
      try {
        if (solicitudId > 0) {
          solicitudData = await prisma.solicitud.findUnique({ where: { id: solicitudId } });
        }
      } catch (errSol) {
        console.error('addComment: error fetching solicitud:', errSol);
      }

      // Recopilar todos los involucrados (sin duplicados, excluyendo al autor)
      const involucrados = new Set<number>();

      if (tarea.id_responsable && tarea.id_responsable !== userId) {
        involucrados.add(tarea.id_responsable);
      }

      if (tarea.id_asignado) {
        tarea.id_asignado.split(',').forEach(id => {
          const parsed = parseInt(id.trim());
          if (!isNaN(parsed) && parsed !== userId) {
            involucrados.add(parsed);
          }
        });
      }

      if (solicitudData?.usuario_id && solicitudData.usuario_id !== userId) {
        involucrados.add(solicitudData.usuario_id);
      }

      // ODC: la conversación es entre quien la creó y quienes facturan.
      if (hiloOdc !== null) {
        involucrados.clear();
        for (const pid of await participantesOdc(tarea.id)) if (pid !== userId) involucrados.add(pid);
      }

      // Crear una notificación para cada involucrado — try/catch por cada una
      const now = new Date();
      const fechaFin = new Date(now.getTime() + 24 * 60 * 60 * 1000); // +1 día
      let notifsCreadas = 0;
      let notifsFalladas = 0;

      for (const responsableId of involucrados) {
        try {
          await prisma.tareas.create({
            data: {
              titulo: tituloNotificacion,
              descripcion: descripcionNotificacion,
              tipo: 'Notificación',
              estatus: 'Pendiente',
              id_responsable: responsableId,
              id_solicitud: solicitudId.toString(),
              id_propuesta: tarea.id_propuesta || '',
              campania_id: tarea.campania_id || null,
              fecha_inicio: now,
              fecha_fin: fechaFin,
              responsable: '',
              asignado: userName,
              id_asignado: userId.toString(),
            },
          });
          notifsCreadas++;
        } catch (errNotif) {
          notifsFalladas++;
          console.error(`addComment: falla creando notif para user ${responsableId}:`, errNotif);
        }
      }

      console.log(`addComment tarea=${tarea.id}: notifs ${notifsCreadas} creadas, ${notifsFalladas} falladas, ${involucrados.size} involucrados total`);

      // Emitir evento WebSocket para actualizar tareas en tiempo real
      emitToAll(SOCKET_EVENTS.TAREA_ACTUALIZADA, { tareaId: tarea.id });

      // Finalmente enviar response — ya pasamos todas las operaciones
      res.status(201).json({
        success: true,
        data: responsePayload,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al agregar comentario';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getComments(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      // Obtener la tarea para determinar qué tabla de comentarios usar
      const tarea = await prisma.tareas.findUnique({
        where: { id: parseInt(id) },
      });

      if (!tarea) {
        res.json({ success: true, data: [] });
        return;
      }

      const GESTION_ARTES_TIPOS = ['Revisión de artes', 'Revision de artes', 'Correccion', 'Corrección', 'Instalación', 'Impresión', 'Testigo', 'Programación', 'Recepción', 'Producción'];
      // Las dos tareas de una ODC comparten hilo en la misma tabla.
      const hiloOdc = await hiloComentariosOdc(tarea);
      const hiloId = hiloOdc ?? tarea.id;
      const isArtReviewTask = hiloOdc !== null || GESTION_ARTES_TIPOS.includes(tarea.tipo || '');

      if (isArtReviewTask) {
        // Para tareas de Revisión de artes / Corrección: usar tabla comentarios_revision_artes
        const rawComentarios = await prisma.$queryRaw<{ id: number; tarea_id: number; autor_id: number; autor_nombre: string; contenido: string; fecha: Date }[]>`
          SELECT id, tarea_id, autor_id, autor_nombre, contenido, fecha
          FROM comentarios_revision_artes
          WHERE tarea_id = ${hiloId}
          ORDER BY fecha DESC
        `;

        const autorIds = [...new Set(rawComentarios.map(c => c.autor_id))];
        const usuarios = autorIds.length > 0 ? await prisma.usuario.findMany({
          where: { id: { in: autorIds } },
          select: { id: true, foto_perfil: true },
        }) : [];
        const fotoMap = new Map(usuarios.map(u => [u.id, u.foto_perfil]));

        const mappedComentarios = rawComentarios.map(c => ({
          id: c.id,
          autor_id: c.autor_id,
          autor_nombre: c.autor_nombre || 'Usuario',
          autor_foto: fotoMap.get(c.autor_id) || null,
          contenido: c.contenido,
          fecha: c.fecha,
          tarea_id: c.tarea_id,
        }));

        res.json({ success: true, data: mappedComentarios });
        return;
      }

      // Para otras tareas: usar tabla comentarios con solicitud_id
      if (!tarea.id_solicitud) {
        res.json({ success: true, data: [] });
        return;
      }

      const solicitudId = parseInt(tarea.id_solicitud);

      const comentarios = await prisma.comentarios.findMany({
        where: { solicitud_id: solicitudId },
        orderBy: { creado_en: 'desc' },
      });

      // Obtener los nombres y fotos de los autores
      const autorIds = [...new Set(comentarios.map(c => c.autor_id))];
      const usuarios = await prisma.usuario.findMany({
        where: { id: { in: autorIds } },
        select: { id: true, nombre: true, foto_perfil: true },
      });
      const usuarioMap = new Map(usuarios.map(u => [u.id, { nombre: u.nombre, foto_perfil: u.foto_perfil }]));

      // Mapear a formato esperado con nombre y foto del autor
      const mappedComentarios = comentarios.map(c => ({
        id: c.id,
        autor_id: c.autor_id,
        autor_nombre: usuarioMap.get(c.autor_id)?.nombre || 'Usuario',
        autor_foto: usuarioMap.get(c.autor_id)?.foto_perfil || null,
        contenido: c.comentario,
        fecha: c.creado_en,
        solicitud_id: c.solicitud_id,
      }));

      res.json({
        success: true,
        data: mappedComentarios,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener comentarios';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // ==================== ENDPOINTS DE AUTORIZACIÓN ====================

  /**
   * Obtiene el resumen de autorización de una solicitud
   */
  async getResumenAutorizacion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { idquote } = req.params;

      if (!idquote) {
        res.status(400).json({
          success: false,
          error: 'Se requiere el idquote de la solicitud',
        });
        return;
      }

      const resumen = await obtenerResumenAutorizacion(idquote);

      res.json({
        success: true,
        data: resumen,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener resumen de autorización';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Aprueba las caras pendientes de autorización para DG o DCM
   */
  async aprobarAutorizacion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { idquote, tipo } = req.params;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';

      if (!idquote || !tipo) {
        res.status(400).json({
          success: false,
          error: 'Se requiere idquote y tipo de autorización (dg o dcm)',
        });
        return;
      }

      if (tipo !== 'dg' && tipo !== 'dcm') {
        res.status(400).json({
          success: false,
          error: 'El tipo de autorización debe ser "dg" o "dcm"',
        });
        return;
      }

      // Verificar que el usuario tiene permiso para aprobar
      const usuario = await prisma.usuario.findUnique({
        where: { id: userId },
        select: { puesto: true },
      });

      if (!usuario) {
        res.status(403).json({
          success: false,
          error: 'Usuario no encontrado',
        });
        return;
      }

      const puestoUpper = (usuario.puesto || '').toUpperCase().trim();
      const tipoUpper = tipo.toUpperCase();

      // Validar permiso: DG puede aprobar DG, DCM puede aprobar DCM
      const esDG = puestoUpper === 'DG' || puestoUpper === 'DIRECTOR GENERAL' || puestoUpper === 'DIRECCIÓN GENERAL' || puestoUpper === 'DIRECCION GENERAL';
      // 'Director Comercial Aeropuerto' (Marcos) aprueba el slot DCM de UDC.
      const esDCM = puestoUpper === 'DCM' || puestoUpper === 'DIRECTOR COMERCIAL' || puestoUpper === 'DIRECCIÓN COMERCIAL' || puestoUpper === 'DIRECCION COMERCIAL' || puestoUpper === 'DIRECTOR COMERCIAL AEROPUERTO';
      const tienePermiso = (tipoUpper === 'DG' && esDG) || (tipoUpper === 'DCM' && esDCM);

      if (!tienePermiso) {
        res.status(403).json({
          success: false,
          error: `No tienes permiso para aprobar autorizaciones de ${tipoUpper}`,
        });
        return;
      }

      const result = await aprobarCaras(idquote, tipo, userId || 0, userName);

      // Idempotencia: si carasAprobadas === 0, este request es un retry (doble-click o
      // reenvio despues de que el primero ya proceso). No escribir historial ni emitir
      // socket — evita filas fantasma en historial y notificaciones duplicadas.
      if (result.carasAprobadas === 0) {
        res.json({
          success: true,
          message: 'No hay caras pendientes de aprobación',
          data: result,
        });
        return;
      }

      // Guardar historial de aprobación (con usuarioRol para auditoria admin)
      const propuestaId = parseInt(idquote);
      if (!isNaN(propuestaId)) {
        await logHistorial({
          tipo: 'autorizacion_aprobacion',
          refId: propuestaId,
          accion: `Aprobación ${tipo.toUpperCase()} por ${userName}`,
          usuario: userName,
          usuarioId: userId,
          usuarioRol: req.user?.rol,
          origen: 'autorizacion',
          extras: {
            tipo: tipo.toUpperCase(),
            carasAprobadas: result.carasAprobadas,
            aprobadoPor: userName,
          },
        });

        emitToAll(SOCKET_EVENTS.AUTORIZACION_APROBADA, { propuestaId, idquote });
      }

      res.json({
        success: true,
        message: `${result.carasAprobadas} circuito(s) aprobado(s) exitosamente`,
        data: result,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al aprobar autorización';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Aprueba una tarea de AUTORIZACIÓN DE ELIMINACIÓN (por tareaId). Si es Filtro
   * → crea la tarea DG; si es la tarea DG → ejecuta el borrado real. Permiso:
   * usuario asignado a la tarea, o Admin/DEV.
   */
  async aprobarEliminacion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const tareaId = parseInt(req.params.tareaId);
      const { comentario } = req.body || {};
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      if (!tareaId || isNaN(tareaId)) {
        res.status(400).json({ success: false, error: 'tareaId inválido' });
        return;
      }
      const tarea = await prisma.tareas.findUnique({ where: { id: tareaId }, select: { id_asignado: true, tipo: true } });
      if (!tarea) { res.status(404).json({ success: false, error: 'Tarea no encontrada' }); return; }
      if (!esTareaEliminacion(tarea.tipo)) { res.status(400).json({ success: false, error: 'La tarea no es de autorización de eliminación' }); return; }

      const asignados = (tarea.id_asignado || '').split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n));
      const rol = (req.user?.rol || '').toUpperCase();
      const esAdmin = rol === 'ADMINISTRADOR' || rol === 'DEV';
      if (!esAdmin && !(userId && asignados.includes(userId))) {
        res.status(403).json({ success: false, error: 'No tienes permiso para aprobar esta eliminación' });
        return;
      }

      const result = await aprobarEliminacionCampana(tareaId, userName, comentario);
      res.json({
        success: true,
        message: `Eliminación aprobada: ${result.eliminadas} circuito(s) borrado(s).`,
        data: result,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al aprobar eliminación';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Rechaza una tarea de AUTORIZACIÓN DE ELIMINACIÓN (por tareaId): NO borra,
   * marca Rechazado y guarda el motivo. Permiso: asignado a la tarea o Admin/DEV.
   */
  async rechazarEliminacion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const tareaId = parseInt(req.params.tareaId);
      const { comentario, motivo } = req.body || {};
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const motivoFinal = String(motivo || comentario || '').trim();
      if (!tareaId || isNaN(tareaId)) { res.status(400).json({ success: false, error: 'tareaId inválido' }); return; }
      if (!motivoFinal) { res.status(400).json({ success: false, error: 'Se requiere un motivo de rechazo' }); return; }
      if (motivoFinal.replace(/[\s\p{P}\p{S}]+/gu, '').length < 3) { res.status(400).json({ success: false, error: 'El motivo de rechazo debe explicar la razón (no solo puntuación).' }); return; }

      const tarea = await prisma.tareas.findUnique({ where: { id: tareaId }, select: { id_asignado: true, tipo: true } });
      if (!tarea) { res.status(404).json({ success: false, error: 'Tarea no encontrada' }); return; }
      if (!esTareaEliminacion(tarea.tipo)) { res.status(400).json({ success: false, error: 'La tarea no es de autorización de eliminación' }); return; }

      const asignados = (tarea.id_asignado || '').split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n));
      const rol = (req.user?.rol || '').toUpperCase();
      const esAdmin = rol === 'ADMINISTRADOR' || rol === 'DEV';
      if (!esAdmin && !(userId && asignados.includes(userId))) {
        res.status(403).json({ success: false, error: 'No tienes permiso para rechazar esta eliminación' });
        return;
      }

      await rechazarEliminacionCampana(tareaId, userName, motivoFinal);
      res.json({ success: true, message: 'Eliminación rechazada.' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al rechazar eliminación';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Rechaza toda la solicitud
   */
  async rechazarAutorizacion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { idquote } = req.params;
      const { comentario } = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';

      if (!idquote) {
        res.status(400).json({
          success: false,
          error: 'Se requiere el idquote de la solicitud',
        });
        return;
      }

      if (!comentario || comentario.trim() === '') {
        res.status(400).json({
          success: false,
          error: 'Se requiere un comentario/motivo de rechazo',
        });
        return;
      }
      // Endurecer: no aceptar motivos triviales (solo puntuación/espacios como
      // "." o "-"), que dejaban el historial con "Motivo: ." (feedback Jos).
      if (String(comentario).replace(/[\s\p{P}\p{S}]+/gu, '').length < 3) {
        res.status(400).json({
          success: false,
          error: 'El motivo de rechazo debe explicar la razón (mínimo 3 caracteres, no solo puntuación).',
        });
        return;
      }

      // Verificar que el usuario tiene permiso para rechazar (DG o DCM)
      const usuario = await prisma.usuario.findUnique({
        where: { id: userId },
        select: { puesto: true },
      });

      if (!usuario) {
        res.status(403).json({
          success: false,
          error: 'Usuario no encontrado',
        });
        return;
      }

      const puestoUpper = (usuario.puesto || '').toUpperCase().trim();

      // Determinar el tipo de autorización según el puesto del usuario
      const esDG = puestoUpper === 'DG' || puestoUpper === 'DIRECTOR GENERAL' || puestoUpper === 'DIRECCIÓN GENERAL' || puestoUpper === 'DIRECCION GENERAL';
      // 'Director Comercial Aeropuerto' (Marcos) aprueba el slot DCM de UDC.
      const esDCM = puestoUpper === 'DCM' || puestoUpper === 'DIRECTOR COMERCIAL' || puestoUpper === 'DIRECCIÓN COMERCIAL' || puestoUpper === 'DIRECCION COMERCIAL' || puestoUpper === 'DIRECTOR COMERCIAL AEROPUERTO';

      let tipoAutorizacion: 'dg' | 'dcm';
      if (esDG) {
        tipoAutorizacion = 'dg';
      } else if (esDCM) {
        tipoAutorizacion = 'dcm';
      } else {
        res.status(403).json({
          success: false,
          error: 'No tienes permiso para rechazar solicitudes',
        });
        return;
      }

      // El idquote es en realidad el propuesta_id como string
      const propuestaId = parseInt(idquote);
      if (isNaN(propuestaId)) {
        res.status(400).json({
          success: false,
          error: 'idquote inválido',
        });
        return;
      }

      // Obtener la propuesta para conseguir el solicitud_id
      const propuesta = await prisma.propuesta.findUnique({
        where: { id: propuestaId },
        select: { solicitud_id: true },
      });

      if (!propuesta) {
        res.status(404).json({
          success: false,
          error: 'Propuesta no encontrada',
        });
        return;
      }

      const result = await rechazarSolicitud(idquote, propuesta.solicitud_id, userId || 0, userName, comentario, tipoAutorizacion);

      // Idempotencia: si carasRechazadas === 0, este request es un retry (doble-click o
      // reenvio despues de que el primero ya proceso). No escribir historial ni emitir.
      if (result.carasRechazadas === 0) {
        res.json({
          success: true,
          message: 'No hay caras pendientes de rechazo',
        });
        return;
      }

      // Guardar historial de rechazo (con usuarioRol para auditoria admin)
      await logHistorial({
        tipo: 'autorizacion_rechazo',
        refId: propuestaId,
        accion: `Rechazo ${tipoAutorizacion.toUpperCase()} por ${userName}`,
        usuario: userName,
        usuarioId: userId,
        usuarioRol: req.user?.rol,
        origen: 'autorizacion',
        extras: {
          tipo: tipoAutorizacion.toUpperCase(),
          motivo: comentario,
          rechazadoPor: userName,
        },
      });

      // Emit socket event for real-time updates
      emitToAll(SOCKET_EVENTS.AUTORIZACION_RECHAZADA, { propuestaId, idquote });

      res.json({
        success: true,
        message: 'Solicitud rechazada exitosamente',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al rechazar solicitud';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Obtiene las caras de una solicitud con su estado de autorización
   */
  async getCarasAutorizacion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { idquote } = req.params;

      if (!idquote) {
        res.status(400).json({
          success: false,
          error: 'Se requiere el idquote de la solicitud',
        });
        return;
      }

      // Obtener información de la solicitud (cliente, campaña)
      // idquote puede ser el cuic o el id de la solicitud
      const solicitudId = parseInt(idquote);
      const solicitud = await prisma.solicitud.findFirst({
        where: {
          OR: [
            { cuic: idquote },
            ...(isNaN(solicitudId) ? [] : [{ id: solicitudId }])
          ],
          deleted_at: null
        },
        select: {
          cliente_id: true,
          razon_social: true,
          descripcion: true,
          producto_nombre: true,
        },
      });

      // Feedback 2026-08-24: solicitud.cliente_id es cliente.id (PK), NO
      // cliente.CUIC. La query anterior comparaba CUIC contra id y por eso
      // nunca encontraba el registro — se caia al fallback razon_social.
      // Mismo bug que ya se corrigio en inventarios.controller.ts:838.
      //
      // Feedback 2026-09-10 (Jos): los clientes lead (creados a mano, sin
      // CUIC) apuntan al cliente placeholder #152 que tiene T0_U_Cliente='Cliente'
      // literal. En esos casos el bloque de abajo sobrescribia la buena
      // razon_social por el string "Cliente" y el modal filtro autorizacion
      // se veia raro. Solucion: si el cliente es placeholder (T0_U_Cliente='Cliente'
      // o vacio, o CUIC=0), preferir solicitud.razon_social (que trae el
      // nombre real del lead).
      let clienteNombre: string | null = solicitud?.razon_social || null;
      if (solicitud?.cliente_id) {
        const clienteRecord = await prisma.cliente.findUnique({
          where: { id: solicitud.cliente_id },
          select: { CUIC: true, T0_U_Cliente: true, T0_U_RazonSocial: true },
        });
        const nombreCliente = (clienteRecord?.T0_U_Cliente || '').trim();
        const esPlaceholder = !clienteRecord?.CUIC || nombreCliente === '' || nombreCliente === 'Cliente';
        if (!esPlaceholder && nombreCliente) {
          clienteNombre = nombreCliente;
        } else if (!esPlaceholder && clienteRecord?.T0_U_RazonSocial) {
          clienteNombre = clienteRecord.T0_U_RazonSocial;
        }
        // Si es placeholder (lead), clienteNombre se queda como solicitud.razon_social.
      }

      const caras = await prisma.solicitudCaras.findMany({
        where: { idquote },
        select: {
          id: true,
          idquote: true,
          ciudad: true,
          estados: true,
          formato: true,
          tipo: true,
          caras: true,
          bonificacion: true,
          costo: true,
          tarifa_publica: true,
          autorizacion_dg: true,
          autorizacion_dcm: true,
          articulo: true,
          inicio_periodo: true,
          fin_periodo: true,
          grupo_rt_bf: true,
        },
      });

      // Get unique inicio_periodo dates and resolve catorcena for each
      const uniquePeriodos = [...new Set(caras.map(c => c.inicio_periodo?.toISOString()).filter(Boolean))] as string[];
      const catorcenaMap = new Map<string, string>();
      for (const periodoStr of uniquePeriodos) {
        const fecha = new Date(periodoStr);
        const catorcena = await prisma.catorcenas.findFirst({
          where: {
            fecha_inicio: { lte: fecha },
            fecha_fin: { gte: fecha },
          },
        });
        if (catorcena) {
          catorcenaMap.set(periodoStr, `Cat ${catorcena.numero_catorcena} - ${catorcena.a_o}`);
        }
      }

      // Calcular tarifa efectiva para cada cara e incluir cliente/campaña/catorcena
      // Build grupo_rt_bf map to find BF pair caras for effective tarifa calculation
      const grupoCarasMap = new Map<number, number>();
      for (const c of caras) {
        if (c.grupo_rt_bf) {
          grupoCarasMap.set(c.grupo_rt_bf, (grupoCarasMap.get(c.grupo_rt_bf) || 0) + (c.caras || 0) + (Number(c.bonificacion) || 0));
        }
      }

      // Etapa visual del filtro DG (mismo criterio que propuestas.controller:970
      // y campanas.controller getCaras). idquote aqui es el id_propuesta como
      // string, igual que lo guarda solicitudCaras y tareas.id_propuesta.
      const filtroDgAbierto = await prisma.tareas.count({
        where: {
          id_propuesta: idquote,
          tipo: 'Filtro Autorización DG',
          estatus: { in: ['Pendiente', 'En proceso', 'En Proceso'] },
        },
      });
      const enFiltroDg = filtroDgAbierto > 0;

      const carasConTarifa = caras.map(cara => {
        const totalCarasLocal = (cara.caras || 0) + (Number(cara.bonificacion) || 0);
        const totalCarasGrupo = cara.grupo_rt_bf ? (grupoCarasMap.get(cara.grupo_rt_bf) || totalCarasLocal) : totalCarasLocal;
        const tarifaEfectiva = totalCarasGrupo > 0 ? (Number(cara.costo) || 0) / totalCarasGrupo : 0;
        const tarifaPublicaReal = (cara.caras || 0) > 0 ? (Number(cara.costo) || 0) / (cara.caras || 1) : Number(cara.tarifa_publica) || 0;
        const catorcenaInfo = cara.inicio_periodo ? catorcenaMap.get(cara.inicio_periodo.toISOString()) || null : null;
        return {
          ...cara,
          total_caras: totalCarasLocal,
          tarifa_efectiva: tarifaEfectiva,
          tarifa_publica: tarifaPublicaReal,
          catorcena: catorcenaInfo,
          cliente: clienteNombre,
          campana: solicitud?.producto_nombre || solicitud?.descripcion || null,
          en_filtro_dg: enFiltroDg,
        };
      });

      res.json({
        success: true,
        data: carasConTarifa,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener caras de autorización';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }
  async getHistorialAutorizacion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { idquote } = req.params;
      const refId = parseInt(idquote);

      if (isNaN(refId)) {
        res.status(400).json({ success: false, error: 'idquote inválido' });
        return;
      }

      const historial = await prisma.historial.findMany({
        where: {
          ref_id: refId,
          tipo: {
            in: [
              'autorizacion_aprobacion',
              'autorizacion_rechazo',
              'autorizacion_cambio_solicitud',
              'autorizacion_cambio_propuesta',
              'autorizacion_cambio_campana',
              'autorizacion_nueva_cara_solicitud',
              'autorizacion_nueva_cara_propuesta',
              'autorizacion_nueva_cara_campana',
              'autorizacion_solicitud_solicitud',
              'autorizacion_solicitud_propuesta',
              'autorizacion_solicitud_campana',
            ],
          },
        },
        orderBy: { fecha_hora: 'asc' },
      });

      const formatted = historial.map(h => ({
        id: Number(h.id),
        tipo: h.tipo,
        accion: h.accion,
        fecha: h.fecha_hora,
        detalles: h.detalles ? JSON.parse(h.detalles) : null,
      }));

      res.json({ success: true, data: formatted });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener historial';
      res.status(500).json({ success: false, error: message });
    }
  }
  async depurarAutorizaciones(req: AuthRequest, res: Response) {
    try {
      const finalizadas = await depurarTareasAutorizacionResueltas();
      res.json({ success: true, data: { finalizadas } });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al depurar autorizaciones';
      res.status(500).json({ success: false, error: message });
    }
  }

  // ============================================================
  // ACTIVIDAD COMERCIAL - Tarea manual del asesor comercial
  // Reemplaza a la "acción manual" que vivía en Historial de Acciones.
  // Guardada en tabla `tareas` con tipo='Actividad Comercial' y
  // categoria='Actividad Comercial' para diferenciarla en la UI.
  // ============================================================

  // Lista campañas donde el usuario aparece como asignado/creador (via propuesta).
  // Solo status distinto de "inactiva"/"Rechazada" para reducir ruido en el dropdown.
  async getCampanasParaActividad(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const rol = req.user?.rol || '';
      if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
      if (!puedeCrearActividadComercial(rol)) {
        res.status(403).json({ success: false, error: 'Rol no autorizado' });
        return;
      }
      const search = (req.query.search as string || '').trim();
      const like = search ? `%${search}%` : null;

      // Misma logica de visibilidad que /campanas: DEV/Admin/Gerente ven todo,
      // Asesor Comercial ve suyas + donde tenga tarea abierta. Antes el modal
      // solo mostraba las "propias" por FIND_IN_SET, lo que impedia buscar por
      // ID campanas ajenas (reporte Jos 2026-11-04 con 80905 PINTURAS BEREL).
      let visibleClause = '';
      const visibleParams: unknown[] = [];
      if (!hasFullVisibility(rol)) {
        const teamIds = hasTeamVisibility(rol) ? await getTeamMemberIds(prisma, userId) : undefined;
        const visibleIds = await getVisibleCampanaIds(prisma, userId, teamIds);
        if (visibleIds.length === 0) { res.json({ success: true, data: [] }); return; }
        visibleClause = `AND c.id IN (${visibleIds.map(() => '?').join(',')})`;
        visibleParams.push(...visibleIds);
      }

      const rows = await prisma.$queryRawUnsafe<Array<{
        id: number; nombre: string; status: string;
        cliente: string | null; marca: string | null;
      }>>(`
        SELECT DISTINCT
          c.id, c.nombre, c.status,
          COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), NULLIF(cl.T0_U_RazonSocial, ''), s.razon_social) AS cliente,
          s.marca_nombre AS marca
        FROM campania c
        LEFT JOIN cotizacion ct ON ct.id = c.cotizacion_id
        LEFT JOIN propuesta p ON p.id = ct.id_propuesta
        LEFT JOIN solicitud s ON s.id = p.solicitud_id
        LEFT JOIN cliente cl ON cl.id = c.cliente_id
        WHERE c.status <> 'Rechazada'
          ${visibleClause}
          ${like ? 'AND (CAST(c.id AS CHAR) LIKE ? OR c.nombre LIKE ? OR cl.T0_U_Cliente LIKE ? OR s.marca_nombre LIKE ?)' : ''}
        ORDER BY c.fecha_inicio DESC
        LIMIT 100
      `, ...visibleParams, ...(like ? [like, like, like, like] : []));

      res.json({ success: true, data: rows });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener campañas';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Lista propuestas del asesor (id_asignado contiene su id, no descartadas).
  async getPropuestasParaActividad(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const rol = req.user?.rol || '';
      if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
      if (!puedeCrearActividadComercial(rol)) {
        res.status(403).json({ success: false, error: 'Rol no autorizado' });
        return;
      }
      const search = (req.query.search as string || '').trim();
      const like = search ? `%${search}%` : null;

      // Misma logica de visibilidad que /propuestas (ver getCampanasParaActividad).
      let visibleClause = '';
      const visibleParams: unknown[] = [];
      if (!hasFullVisibility(rol)) {
        const teamIds = hasTeamVisibility(rol) ? await getTeamMemberIds(prisma, userId) : undefined;
        const visibleIds = await getVisiblePropuestaIds(prisma, userId, teamIds);
        if (visibleIds.length === 0) { res.json({ success: true, data: [] }); return; }
        visibleClause = `AND p.id IN (${visibleIds.map(() => '?').join(',')})`;
        visibleParams.push(...visibleIds);
      }

      const rows = await prisma.$queryRawUnsafe<Array<{
        id: number; status: string;
        cliente: string | null; marca: string | null;
      }>>(`
        SELECT
          p.id, p.status,
          COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), NULLIF(cl.T0_U_RazonSocial, ''), s.razon_social) AS cliente,
          s.marca_nombre AS marca
        FROM propuesta p
        LEFT JOIN solicitud s ON s.id = p.solicitud_id
        LEFT JOIN cliente cl ON cl.id = p.cliente_id
        WHERE p.deleted_at IS NULL
          AND p.status NOT IN ('Descartada','Rechazada')
          ${visibleClause}
          ${like ? 'AND (CAST(p.id AS CHAR) LIKE ? OR cl.T0_U_Cliente LIKE ? OR s.marca_nombre LIKE ?)' : ''}
        ORDER BY p.updated_at DESC, p.id DESC
        LIMIT 100
      `, ...visibleParams, ...(like ? [like, like, like] : []));

      res.json({ success: true, data: rows });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener propuestas';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Lista solicitudes para vincular una actividad comercial. Solicitudes NO
  // tiene filtro de visibilidad (igual que /solicitudes — cualquier rol de la
  // whitelist de Actividad Comercial ve todas).
  async getSolicitudesParaActividad(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const rol = req.user?.rol || '';
      if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
      if (!puedeCrearActividadComercial(rol)) {
        res.status(403).json({ success: false, error: 'Rol no autorizado' });
        return;
      }
      const search = (req.query.search as string || '').trim();
      const like = search ? `%${search}%` : null;

      const rows = await prisma.$queryRawUnsafe<Array<{
        id: number; status: string;
        cliente: string | null; marca: string | null;
      }>>(`
        SELECT
          s.id, s.status,
          COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), NULLIF(cl.T0_U_RazonSocial, ''), s.razon_social) AS cliente,
          s.marca_nombre AS marca
        FROM solicitud s
        LEFT JOIN cliente cl ON cl.id = s.cliente_id
        WHERE s.status <> 'Rechazada'
          ${like ? 'AND (CAST(s.id AS CHAR) LIKE ? OR cl.T0_U_Cliente LIKE ? OR s.marca_nombre LIKE ? OR s.razon_social LIKE ?)' : ''}
        ORDER BY s.updated_at DESC, s.id DESC
        LIMIT 100
      `, ...(like ? [like, like, like, like] : []));

      res.json({ success: true, data: rows });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener solicitudes';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Crea una tarea de tipo "Actividad Comercial" para el asesor.
  // El servidor deriva cliente/marca desde el ref_id para evitar spoofing del front.
  async crearActividadComercial(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const rol = req.user?.rol;
      if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
      if (!puedeCrearActividadComercial(rol)) {
        res.status(403).json({ success: false, error: 'Rol no autorizado' });
        return;
      }

      const {
        subtipo,
        ref_id,
        cliente: clienteInput,
        marca: marcaInput,
        descripcion,
        fecha_fin,
        activar_recordatorio,
        recordar_dias_antes,
        anio,
        catorcena,
        catorcenas: catorcenasInput,
        estatus_actividad,
        base,
        tipo_cliente,
        tipo_actividad,
      } = req.body as {
        subtipo?: string;
        ref_id?: number | string;
        cliente?: string;
        marca?: string;
        descripcion?: string;
        fecha_fin?: string;
        activar_recordatorio?: boolean;
        recordar_dias_antes?: number;
        anio?: number | string;
        catorcena?: number | string;
        catorcenas?: Array<number | string>;
        estatus_actividad?: string;
        base?: string;
        tipo_cliente?: string;
        tipo_actividad?: string;
      };

      const descripcionTrim = (descripcion || '').trim();
      if (!descripcionTrim) {
        res.status(400).json({ success: false, error: 'Descripción requerida' });
        return;
      }

      // Feedback Jos 2026-07-31: subtipo/ref_id ahora OPCIONALES. Cliente y
      // marca vienen del payload (el usuario los edita). Si vino ref_id, se
      // deriva cliente/marca del server como respaldo — pero lo que mandó el
      // usuario tiene prioridad.
      let subtipoOut: string | null = null;
      let refIdOut: number | null = null;
      let cliente: string | null = (clienteInput || '').trim() || null;
      let marca: string | null = (marcaInput || '').trim() || null;
      let campaniaId: number | null = null;
      let idPropuestaStr: string | null = null;
      let idSolicitud = '';

      const refIdNum = ref_id != null ? Number(ref_id) : NaN;
      const hasRef = subtipo && ['Campaña', 'Propuesta', 'Solicitud'].includes(subtipo) && !Number.isNaN(refIdNum) && refIdNum > 0;

      // Lead: subtipo valido sin referencia (no se busca en BD).
      // Feedback ajuste 2026-08-13: el asesor puede registrar actividad sobre
      // un prospecto/lead que aun no tiene campaña ni propuesta.
      if (!hasRef && subtipo === 'Lead') {
        subtipoOut = 'Lead';
      }

      // 'Actividad' (feedback Jos 2026-11-10): standalone sin referencia,
      // usado para registrar actividades sueltas sin vincular a un recurso.
      if (!hasRef && subtipo === 'Actividad') {
        subtipoOut = 'Actividad';
      }

      if (hasRef) {
        subtipoOut = subtipo as string;
        refIdOut = refIdNum;

        // Derivar cliente/marca desde el ref (solo si el usuario no los mandó)
        if (subtipo === 'Campaña') {
          const rows = await prisma.$queryRawUnsafe<Array<{
            cliente: string | null; marca: string | null; solicitud_id: number | null;
          }>>(`
            SELECT
              COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), NULLIF(cl.T0_U_RazonSocial, ''), s.razon_social) AS cliente,
              s.marca_nombre AS marca,
              s.id AS solicitud_id
            FROM campania c
            LEFT JOIN cotizacion ct ON ct.id = c.cotizacion_id
            LEFT JOIN propuesta p ON p.id = ct.id_propuesta
            LEFT JOIN solicitud s ON s.id = p.solicitud_id
            LEFT JOIN cliente cl ON cl.id = c.cliente_id
            WHERE c.id = ?
            LIMIT 1
          `, refIdNum);
          if (!rows.length) {
            res.status(404).json({ success: false, error: 'Campaña no encontrada' });
            return;
          }
          if (!cliente) cliente = rows[0].cliente;
          if (!marca) marca = rows[0].marca;
          campaniaId = refIdNum;
          idSolicitud = rows[0].solicitud_id ? String(rows[0].solicitud_id) : '';
        } else if (subtipo === 'Propuesta') {
          const rows = await prisma.$queryRawUnsafe<Array<{
            cliente: string | null; marca: string | null; solicitud_id: number | null;
          }>>(`
            SELECT
              COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), NULLIF(cl.T0_U_RazonSocial, ''), s.razon_social) AS cliente,
              s.marca_nombre AS marca,
              s.id AS solicitud_id
            FROM propuesta p
            LEFT JOIN solicitud s ON s.id = p.solicitud_id
            LEFT JOIN cliente cl ON cl.id = p.cliente_id
            WHERE p.id = ?
            LIMIT 1
          `, refIdNum);
          if (!rows.length) {
            res.status(404).json({ success: false, error: 'Propuesta no encontrada' });
            return;
          }
          if (!cliente) cliente = rows[0].cliente;
          if (!marca) marca = rows[0].marca;
          idPropuestaStr = String(refIdNum);
          idSolicitud = rows[0].solicitud_id ? String(rows[0].solicitud_id) : '';
        } else {
          // Solicitud (feedback Jos 2026-11-04)
          const rows = await prisma.$queryRawUnsafe<Array<{
            cliente: string | null; marca: string | null;
          }>>(`
            SELECT
              COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), NULLIF(cl.T0_U_RazonSocial, ''), s.razon_social) AS cliente,
              s.marca_nombre AS marca
            FROM solicitud s
            LEFT JOIN cliente cl ON cl.id = s.cliente_id
            WHERE s.id = ?
            LIMIT 1
          `, refIdNum);
          if (!rows.length) {
            res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
            return;
          }
          if (!cliente) cliente = rows[0].cliente;
          if (!marca) marca = rows[0].marca;
          idSolicitud = String(refIdNum);
        }
      }

      const nowMx = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
      // Default fecha_fin: +7 dias (misma convencion que create() existente).
      const defaultFin = new Date(nowMx); defaultFin.setDate(defaultFin.getDate() + 7);

      // Ajuste feedback 2026-08-15: los 4 campos de clasificacion se guardan
      // dentro del JSON contenido (no requiere migration). Validaciones
      // defensivas: anio en un rango razonable, catorcena 1..26, y los
      // enums solo aceptan los valores exactos definidos.
      const anioNum = anio != null && anio !== '' ? Number(anio) : null;
      const anioValido = Number.isFinite(anioNum as number) && (anioNum as number) >= 2020 && (anioNum as number) <= 2035
        ? (anioNum as number)
        : null;
      // Catorcenas: aceptamos array nuevo (preferido) + fallback al singular.
      // Normalizamos a lista unica y ordenada (1..26). Guardamos ambos: el
      // array `catorcenas` + el primer valor como `catorcena` singular para
      // que la UI vieja que lee `.catorcena` siga mostrando algo.
      let catorcenasValidas: number[] = [];
      if (Array.isArray(catorcenasInput)) {
        const set = new Set<number>();
        for (const raw of catorcenasInput) {
          const n = Number(raw);
          if (Number.isFinite(n) && n >= 1 && n <= 26) set.add(Math.trunc(n));
        }
        catorcenasValidas = [...set].sort((a, b) => a - b);
      } else {
        const n = catorcena != null && catorcena !== '' ? Number(catorcena) : NaN;
        if (Number.isFinite(n) && n >= 1 && n <= 26) catorcenasValidas = [Math.trunc(n)];
      }
      const catorcenaValida = catorcenasValidas[0] ?? null;
      // Estatus: 3 opciones (feedback Jos 2026-10-19). 'Cerrado' legacy se
      // normaliza a 'Finalizado' al escribir, para que todas las nuevas
      // actividades usen el vocabulario nuevo.
      const estatusActividadValido: 'Abierto' | 'Activo' | 'Finalizado' | null =
        estatus_actividad === 'Abierto' || estatus_actividad === 'Activo' || estatus_actividad === 'Finalizado'
          ? estatus_actividad
          : estatus_actividad === 'Cerrado' ? 'Finalizado' : null;
      const baseValida: 'CIMU' | 'TRADE' | 'UDC' | null =
        base === 'CIMU' || base === 'TRADE' || base === 'UDC' ? base : null;

      // Nuevos campos (feedback Jos 2026-11-04): "Tipo Cliente" (Lead/Cliente)
      // y "Tipo Actividad". Se guardan en el JSON contenido para no requerir
      // migration. Picker ampliado a 10 opciones por Jos 2026-11-10. Legacy
      // 'Mail'/'Visita' siguen aceptados para no romper flujos existentes
      // (filas viejas ya tienen esos valores guardados).
      const tipoClienteValido: 'Lead' | 'Cliente' | null =
        tipo_cliente === 'Lead' || tipo_cliente === 'Cliente' ? tipo_cliente : null;
      const TIPOS_ACTIVIDAD_ACEPTADOS = [
        'Llamada', 'Correo',
        'Reunión virtual', 'Reunión en oficina', 'Reunión fuera de oficina',
        'Recorrido',
        'Presentación general virtual', 'Presentación general presencial',
        'Presentación estratégica virtual', 'Presentación estratégica presencial',
        // Legacy (pre 2026-11-10): se mantienen para filas viejas.
        'Mail', 'Visita',
      ];
      const tipoActividadValido: string | null =
        typeof tipo_actividad === 'string' && TIPOS_ACTIVIDAD_ACEPTADOS.includes(tipo_actividad)
          ? tipo_actividad
          : null;

      const contenido = JSON.stringify({
        cliente,
        marca,
        subtipo: subtipoOut,
        ref_id: refIdOut,
        activar_recordatorio: !!activar_recordatorio,
        recordar_dias_antes: activar_recordatorio && recordar_dias_antes != null
          ? Math.max(0, Math.min(365, Number(recordar_dias_antes) || 0))
          : null,
        anio: anioValido,
        catorcena: catorcenaValida,
        catorcenas: catorcenasValidas,
        estatus_actividad: estatusActividadValido,
        base: baseValida,
        tipo_cliente: tipoClienteValido,
        tipo_actividad: tipoActividadValido,
      });

      // Título dinámico según si hay referencia a campaña/propuesta o no.
      const tituloExtra = [cliente, marca].filter(Boolean).join(' · ');
      const titulo = hasRef
        ? `Actividad Comercial · ${subtipoOut} #${refIdOut}`
        : (tituloExtra ? `Actividad Comercial · ${tituloExtra}` : 'Actividad Comercial');

      const tarea = await prisma.tareas.create({
        data: {
          titulo,
          descripcion: descripcionTrim,
          tipo: 'Actividad Comercial',
          categoria: 'Actividad Comercial',
          // Tablero CRM + listado comparten `tareas.estatus`. Sincronizamos con
          // lo que el usuario eligio en el modal (estatus_actividad). Default
          // 'Abierto'. Antes estaba hard-coded a 'Abierto' lo que hacia que el
          // listado mostrara otro valor que el modal (feedback Jos 2026-10-20).
          estatus: estatusActividadValido || 'Abierto',
          fecha_inicio: nowMx,
          fecha_fin: fecha_fin ? new Date(fecha_fin) : defaultFin,
          id_responsable: userId,
          responsable: userName,
          asignado: userName,
          id_asignado: String(userId),
          id_solicitud: idSolicitud,
          id_propuesta: idPropuestaStr,
          campania_id: campaniaId,
          contenido,
        },
      });

      await logHistorial({
        tipo: 'Tarea',
        refId: tarea.id,
        accion: hasRef
          ? `Creó actividad comercial (${subtipoOut} #${refIdOut})`
          : `Creó actividad comercial (sin campaña/propuesta)`,
        usuario: userName,
        usuarioId: userId,
        usuarioRol: rol,
        origen: 'notificaciones_actividad_comercial',
        extras: {
          cliente, marca, subtipo: subtipoOut, ref_id: refIdOut,
          anio: anioValido,
          catorcena: catorcenaValida,
          catorcenas: catorcenasValidas,
          estatus_actividad: estatusActividadValido, base: baseValida,
        },
      });

      // Espejo en el historial del ID vinculado para que desde la campaña,
      // propuesta o solicitud también se vea la actividad — feedback Jos
      // 2026-09-25 / 2026-11-04 (Solicitud).
      if (campaniaId) {
        await logHistorial({
          tipo: 'Campaña', refId: campaniaId,
          accion: `Actividad comercial #${tarea.id} creada`,
          usuario: userName, usuarioId: userId, usuarioRol: rol,
          origen: 'notificaciones_actividad_comercial',
          extras: { tareaId: tarea.id, descripcion: descripcionTrim.slice(0, 200) },
        });
      } else if (idPropuestaStr) {
        await logHistorial({
          tipo: 'Propuesta', refId: Number(idPropuestaStr),
          accion: `Actividad comercial #${tarea.id} creada`,
          usuario: userName, usuarioId: userId, usuarioRol: rol,
          origen: 'notificaciones_actividad_comercial',
          extras: { tareaId: tarea.id, descripcion: descripcionTrim.slice(0, 200) },
        });
      } else if (subtipoOut === 'Solicitud' && idSolicitud) {
        await logHistorial({
          tipo: 'Solicitud', refId: Number(idSolicitud),
          accion: `Actividad comercial #${tarea.id} creada`,
          usuario: userName, usuarioId: userId, usuarioRol: rol,
          origen: 'notificaciones_actividad_comercial',
          extras: { tareaId: tarea.id, descripcion: descripcionTrim.slice(0, 200) },
        });
      }

      emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
        tareaId: tarea.id,
        tipo: tarea.tipo,
      });

      res.status(201).json({
        success: true,
        data: {
          id: tarea.id,
          titulo: tarea.titulo,
          descripcion: tarea.descripcion,
          tipo: tarea.tipo,
          categoria: tarea.categoria,
          estatus: tarea.estatus,
          fecha_creacion: tarea.fecha_inicio,
          fecha_fin: tarea.fecha_fin,
          responsable: tarea.responsable,
          asignado: tarea.asignado,
          cliente,
          marca,
          subtipo: subtipoOut,
          ref_id: refIdOut,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al crear actividad comercial';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Edita una tarea de tipo "Actividad Comercial" existente. Reusa el mismo
  // modelo de campos que crearActividadComercial. Solo el creador o roles
  // Admin/DEV pueden editar. Feedback Jos 2026-09-25: al editar se debe
  // dejar registro en historial con el diff completo.
  async editarActividadComercial(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const rol = req.user?.rol;
      if (!userId) { res.status(401).json({ success: false, error: 'No autenticado' }); return; }
      if (!puedeCrearActividadComercial(rol)) {
        res.status(403).json({ success: false, error: 'Rol no autorizado' });
        return;
      }

      const tareaId = Number(req.params.id);
      if (!Number.isFinite(tareaId) || tareaId <= 0) {
        res.status(400).json({ success: false, error: 'id invalido' });
        return;
      }

      const previa = await prisma.tareas.findUnique({ where: { id: tareaId } });
      if (!previa) { res.status(404).json({ success: false, error: 'Tarea no encontrada' }); return; }
      if (previa.tipo !== 'Actividad Comercial') {
        res.status(400).json({ success: false, error: 'La tarea no es de tipo Actividad Comercial' });
        return;
      }
      // Solo el creador o roles administrativos pueden editar.
      const esCreador = previa.id_responsable === userId;
      const esAdmin = rol === 'Administrador' || rol === 'DEV';
      if (!esCreador && !esAdmin) {
        res.status(403).json({ success: false, error: 'Solo el creador puede editar esta actividad' });
        return;
      }

      const {
        subtipo,
        ref_id,
        cliente: clienteInput,
        marca: marcaInput,
        descripcion,
        fecha_fin,
        activar_recordatorio,
        recordar_dias_antes,
        anio,
        catorcena,
        catorcenas: catorcenasInput,
        estatus_actividad,
        base,
        tipo_cliente,
        tipo_actividad,
      } = req.body as {
        subtipo?: string;
        ref_id?: number | string;
        cliente?: string;
        marca?: string;
        descripcion?: string;
        fecha_fin?: string;
        activar_recordatorio?: boolean;
        recordar_dias_antes?: number;
        anio?: number | string;
        catorcena?: number | string;
        catorcenas?: Array<number | string>;
        estatus_actividad?: string;
        base?: string;
        tipo_cliente?: string;
        tipo_actividad?: string;
      };

      const descripcionTrim = (descripcion || '').trim();
      if (!descripcionTrim) {
        res.status(400).json({ success: false, error: 'Descripción requerida' });
        return;
      }

      // Reusamos la misma logica de resolucion de subtipo/ref_id de crear.
      let subtipoOut: string | null = null;
      let refIdOut: number | null = null;
      let cliente: string | null = (clienteInput || '').trim() || null;
      let marca: string | null = (marcaInput || '').trim() || null;
      let campaniaId: number | null = null;
      let idPropuestaStr: string | null = null;
      let idSolicitud = previa.id_solicitud || '';

      const refIdNum = ref_id != null ? Number(ref_id) : NaN;
      const hasRef = subtipo && ['Campaña', 'Propuesta'].includes(subtipo) && !Number.isNaN(refIdNum) && refIdNum > 0;

      if (!hasRef && subtipo === 'Lead') {
        subtipoOut = 'Lead';
      }

      // 'Actividad' (feedback Jos 2026-11-10): standalone sin referencia.
      if (!hasRef && subtipo === 'Actividad') {
        subtipoOut = 'Actividad';
      }

      if (hasRef) {
        subtipoOut = subtipo as string;
        refIdOut = refIdNum;
        if (subtipo === 'Campaña') {
          const rows = await prisma.$queryRawUnsafe<Array<{
            cliente: string | null; marca: string | null; solicitud_id: number | null;
          }>>(`
            SELECT
              COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), NULLIF(cl.T0_U_RazonSocial, ''), s.razon_social) AS cliente,
              s.marca_nombre AS marca,
              s.id AS solicitud_id
            FROM campania c
            LEFT JOIN cotizacion ct ON ct.id = c.cotizacion_id
            LEFT JOIN propuesta p ON p.id = ct.id_propuesta
            LEFT JOIN solicitud s ON s.id = p.solicitud_id
            LEFT JOIN cliente cl ON cl.id = c.cliente_id
            WHERE c.id = ?
            LIMIT 1
          `, refIdNum);
          if (!rows.length) { res.status(404).json({ success: false, error: 'Campaña no encontrada' }); return; }
          if (!cliente) cliente = rows[0].cliente;
          if (!marca) marca = rows[0].marca;
          campaniaId = refIdNum;
          idSolicitud = rows[0].solicitud_id ? String(rows[0].solicitud_id) : '';
        } else {
          const rows = await prisma.$queryRawUnsafe<Array<{
            cliente: string | null; marca: string | null; solicitud_id: number | null;
          }>>(`
            SELECT
              COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), NULLIF(cl.T0_U_RazonSocial, ''), s.razon_social) AS cliente,
              s.marca_nombre AS marca,
              s.id AS solicitud_id
            FROM propuesta p
            LEFT JOIN solicitud s ON s.id = p.solicitud_id
            LEFT JOIN cliente cl ON cl.id = p.cliente_id
            WHERE p.id = ?
            LIMIT 1
          `, refIdNum);
          if (!rows.length) { res.status(404).json({ success: false, error: 'Propuesta no encontrada' }); return; }
          if (!cliente) cliente = rows[0].cliente;
          if (!marca) marca = rows[0].marca;
          idPropuestaStr = String(refIdNum);
          idSolicitud = rows[0].solicitud_id ? String(rows[0].solicitud_id) : '';
        }
      }

      const anioNum = anio != null && anio !== '' ? Number(anio) : null;
      const anioValido = Number.isFinite(anioNum as number) && (anioNum as number) >= 2020 && (anioNum as number) <= 2035
        ? (anioNum as number) : null;
      // Catorcenas multi (feedback Jos 2026-10-19): preferimos array;
      // fallback a singular legacy.
      let catorcenasValidas: number[] = [];
      if (Array.isArray(catorcenasInput)) {
        const set = new Set<number>();
        for (const raw of catorcenasInput) {
          const n = Number(raw);
          if (Number.isFinite(n) && n >= 1 && n <= 26) set.add(Math.trunc(n));
        }
        catorcenasValidas = [...set].sort((a, b) => a - b);
      } else {
        const n = catorcena != null && catorcena !== '' ? Number(catorcena) : NaN;
        if (Number.isFinite(n) && n >= 1 && n <= 26) catorcenasValidas = [Math.trunc(n)];
      }
      const catorcenaValida = catorcenasValidas[0] ?? null;
      // Estatus: 3 opciones + alias 'Cerrado' → 'Finalizado' (feedback Jos 2026-10-19).
      const estatusActividadValido: 'Abierto' | 'Activo' | 'Finalizado' | null =
        estatus_actividad === 'Abierto' || estatus_actividad === 'Activo' || estatus_actividad === 'Finalizado'
          ? estatus_actividad
          : estatus_actividad === 'Cerrado' ? 'Finalizado' : null;
      const baseValida: 'CIMU' | 'TRADE' | 'UDC' | null =
        base === 'CIMU' || base === 'TRADE' || base === 'UDC' ? base : null;

      // Akary 2026-11-17: tipo_cliente y tipo_actividad llegaban en el body pero
      // no se persistian en contenidoNuevo ni se diffeaban, asi que al editar
      // una actividad comercial se BORRABAN del JSON contenido (regresion desde
      // el commit que los agrego a crear). Mismo whitelist que crearActividadComercial
      // (mantener en sync con la lista de L2516).
      const tipoClienteValido: 'Lead' | 'Cliente' | null =
        tipo_cliente === 'Lead' || tipo_cliente === 'Cliente' ? tipo_cliente : null;
      const TIPOS_ACTIVIDAD_ACEPTADOS = [
        'Llamada', 'Correo',
        'Reunión virtual', 'Reunión en oficina', 'Reunión fuera de oficina',
        'Recorrido',
        'Presentación general virtual', 'Presentación general presencial',
        'Presentación estratégica virtual', 'Presentación estratégica presencial',
        'Mail', 'Visita',
      ];
      const tipoActividadValido: string | null =
        typeof tipo_actividad === 'string' && TIPOS_ACTIVIDAD_ACEPTADOS.includes(tipo_actividad)
          ? tipo_actividad
          : null;
      const recordarDiasAntesValido: number | null =
        activar_recordatorio && recordar_dias_antes != null
          ? Math.max(0, Math.min(365, Number(recordar_dias_antes) || 0))
          : null;

      // Snapshot previo para diff + para decidir si preservamos el marcador
      // de recordatorio ya enviado (ver bloque siguiente). Se movio arriba del
      // contenidoNuevo para poder consultar prevContenido.recordatorio_enviado_at
      // al armar el JSON.
      const prevContenido = previa.contenido ? (() => {
        try { return JSON.parse(previa.contenido); } catch { return {}; }
      })() : {};

      // Akary 2026-11-17: idempotencia del recordatorio por correo. El scanner
      // (enviarRecordatoriosActividadComercial en recordatorios.service) marca
      // contenido.recordatorio_enviado_at tras disparar; si editamos la tarea
      // sin tocar los triggers del recordatorio debemos PRESERVARLO (si no se
      // reenviaria al dia siguiente). Si el usuario cambia fecha_fin,
      // activar_recordatorio o recordar_dias_antes, lo RESETEAMOS a null para
      // que la proxima pasada del cron vuelva a disparar.
      const fechaFinNueva = fecha_fin ? new Date(fecha_fin) : (previa.fecha_fin as Date | null);
      const fechaFinPrevISO = previa.fecha_fin instanceof Date ? previa.fecha_fin.toISOString() : String(previa.fecha_fin || '');
      const fechaFinNuevaISO = fechaFinNueva instanceof Date ? fechaFinNueva.toISOString() : String(fechaFinNueva || '');
      const fechaCambio = fechaFinPrevISO !== fechaFinNuevaISO;
      const activarCambio = !!prevContenido.activar_recordatorio !== !!activar_recordatorio;
      const diasCambio = (prevContenido.recordar_dias_antes ?? null) !== (recordarDiasAntesValido ?? null);
      const invalidarRecordatorio = fechaCambio || activarCambio || diasCambio;
      const recordatorioEnviadoAt: string | null = invalidarRecordatorio
        ? null
        : (typeof prevContenido.recordatorio_enviado_at === 'string' ? prevContenido.recordatorio_enviado_at : null);

      const contenidoNuevo = JSON.stringify({
        cliente, marca,
        subtipo: subtipoOut, ref_id: refIdOut,
        activar_recordatorio: !!activar_recordatorio,
        recordar_dias_antes: recordarDiasAntesValido,
        anio: anioValido,
        catorcena: catorcenaValida,
        catorcenas: catorcenasValidas,
        estatus_actividad: estatusActividadValido, base: baseValida,
        tipo_cliente: tipoClienteValido,
        tipo_actividad: tipoActividadValido,
        recordatorio_enviado_at: recordatorioEnviadoAt,
      });

      const tituloExtra = [cliente, marca].filter(Boolean).join(' · ');
      const tituloNuevo = hasRef
        ? `Actividad Comercial · ${subtipoOut} #${refIdOut}`
        : (tituloExtra ? `Actividad Comercial · ${tituloExtra}` : 'Actividad Comercial');

      const tareaUpd = await prisma.tareas.update({
        where: { id: tareaId },
        data: {
          titulo: tituloNuevo,
          descripcion: descripcionTrim,
          fecha_fin: fecha_fin ? new Date(fecha_fin) : previa.fecha_fin,
          id_solicitud: idSolicitud,
          id_propuesta: idPropuestaStr,
          campania_id: campaniaId,
          contenido: contenidoNuevo,
          // Sincroniza tareas.estatus con lo que el usuario eligio en el modal.
          // Si no manda nada mantiene el estatus previo (feedback Jos 2026-10-20).
          ...(estatusActividadValido ? { estatus: estatusActividadValido } : {}),
        },
      });

      // Diff de cambios legibles para el historial.
      const cambios: Array<{ campo: string; label: string; antes: unknown; despues: unknown }> = [];
      const cmp = (campo: string, label: string, antes: unknown, despues: unknown) => {
        const a = antes == null || antes === '' ? null : antes;
        const d = despues == null || despues === '' ? null : despues;
        if (JSON.stringify(a) !== JSON.stringify(d)) cambios.push({ campo, label, antes: a, despues: d });
      };
      cmp('descripcion', 'Descripción', previa.descripcion, descripcionTrim);
      cmp('fecha_fin', 'Fecha fin', previa.fecha_fin, tareaUpd.fecha_fin);
      cmp('subtipo', 'Vínculo', prevContenido.subtipo, subtipoOut);
      cmp('ref_id', 'ID vinculado', prevContenido.ref_id, refIdOut);
      cmp('cliente', 'Cliente', prevContenido.cliente, cliente);
      cmp('marca', 'Marca', prevContenido.marca, marca);
      cmp('anio', 'Año', prevContenido.anio, anioValido);
      // Catorcenas: comparamos el array completo. Si solo cambia el array
      // pero no el singular, debe quedar registrado como un solo cambio.
      cmp('catorcenas', PERIODOS_LIBRES ? 'Periodo (meses)' : 'Periodo (catorcenas)',
        Array.isArray(prevContenido.catorcenas) ? prevContenido.catorcenas : (prevContenido.catorcena ? [prevContenido.catorcena] : []),
        catorcenasValidas);
      cmp('estatus_actividad', 'Estatus', prevContenido.estatus_actividad, estatusActividadValido);
      cmp('base', 'Base', prevContenido.base, baseValida);
      cmp('activar_recordatorio', 'Recordatorio', !!prevContenido.activar_recordatorio, !!activar_recordatorio);
      // Akary 2026-11-17: faltaba diff para los dias del recordatorio y para los
      // dos campos nuevos (tipo_cliente, tipo_actividad). Sin esto cambiarlos
      // no quedaba en la bitacora del drawer.
      cmp('recordar_dias_antes', 'Días antes del recordatorio', prevContenido.recordar_dias_antes, recordarDiasAntesValido);
      cmp('tipo_cliente', 'Tipo Cliente', prevContenido.tipo_cliente, tipoClienteValido);
      cmp('tipo_actividad', 'Tipo Actividad', prevContenido.tipo_actividad, tipoActividadValido);

      await logHistorial({
        tipo: 'Tarea',
        refId: tareaUpd.id,
        accion: `Editó actividad comercial${cambios.length ? ` (${cambios.length} cambio${cambios.length === 1 ? '' : 's'})` : ''}`,
        usuario: userName,
        usuarioId: userId,
        usuarioRol: rol,
        origen: 'notificaciones_actividad_comercial',
        cambios: cambios.length > 0 ? cambios : undefined,
        extras: {
          cliente, marca, subtipo: subtipoOut, ref_id: refIdOut,
          anio: anioValido,
          catorcena: catorcenaValida,
          catorcenas: catorcenasValidas,
          estatus_actividad: estatusActividadValido, base: baseValida,
          // Akary 2026-11-17: incluir tambien los dos campos nuevos para que
          // el extras del log tenga la foto completa (igual que crear).
          tipo_cliente: tipoClienteValido,
          tipo_actividad: tipoActividadValido,
        },
      });

      // Espejo en el historial del ID vinculado (campaña o propuesta) para que
      // desde ahí también se vea la actividad — feedback Jos 2026-09-25.
      if (campaniaId) {
        await logHistorial({
          tipo: 'Campaña', refId: campaniaId,
          accion: `Actividad comercial #${tareaUpd.id} editada`,
          usuario: userName, usuarioId: userId, usuarioRol: rol,
          origen: 'notificaciones_actividad_comercial',
          extras: { tareaId: tareaUpd.id, descripcion: descripcionTrim.slice(0, 200) },
        });
      } else if (idPropuestaStr) {
        await logHistorial({
          tipo: 'Propuesta', refId: Number(idPropuestaStr),
          accion: `Actividad comercial #${tareaUpd.id} editada`,
          usuario: userName, usuarioId: userId, usuarioRol: rol,
          origen: 'notificaciones_actividad_comercial',
          extras: { tareaId: tareaUpd.id, descripcion: descripcionTrim.slice(0, 200) },
        });
      }

      emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
        tareaId: tareaUpd.id, tipo: tareaUpd.tipo, editada: true,
      });

      res.json({
        success: true,
        data: {
          id: tareaUpd.id,
          titulo: tareaUpd.titulo,
          descripcion: tareaUpd.descripcion,
          tipo: tareaUpd.tipo,
          estatus: tareaUpd.estatus,
          fecha_fin: tareaUpd.fecha_fin,
          cliente, marca, subtipo: subtipoOut, ref_id: refIdOut,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al editar actividad comercial';
      res.status(500).json({ success: false, error: message });
    }
  }
}

export const notificacionesController = new NotificacionesController();
