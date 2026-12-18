import { APP_URL } from '../config/appUrl';
import { normalizarModoTarifa } from '../services/tarifa-inventario.service';
import { reservarSelecciones } from '../services/seleccion-circuito.service';
import { cache } from '../utils/cache';
import { normalizarZona } from '../utils/zonaMapa';
import { Response } from 'express';
import prisma from '../utils/prisma';
import { AuthRequest } from '../types';
import { getMexicoDate, normalizaHoraHHMM } from '../utils/dateHelper';
import {
  calcularEstadoAutorizacion,
  verificarCarasPendientes,
  verificarCarasRechazadas,
  crearTareasAutorizacion,
  obtenerResumenAutorizacion,
  conservarAprobacionSiIncrementa,
  aprobarFiltroDg,
  rechazarFiltroDgComoCorreccion,
} from '../services/autorizacion.service';
import { AUTORIZACIONES_DIRECCION_HABILITADAS, PERIODOS_LIBRES } from '../config/demo';
import { fechaCorta } from '../utils/catorcena';
import { autoReservarCircuitoSiAplica } from '../services/circuitos.service';
import { isCircuitoDigital } from '../lib/circuitos';
import { bonifCaraOverride } from '../utils/bonifCara';
import { emitToSolicitudes, emitToSolicitud, emitToDashboard, emitToCampanas, emitToAll, SOCKET_EVENTS } from '../config/socket';
import { hasFullVisibility, hasTeamVisibility, getTeamMemberIds } from '../utils/permissions';
import { correoPermitido } from '../utils/correoPrefs';
import nodemailer from 'nodemailer';
import { uploadBufferToSpaces } from '../config/spaces';
import { serializeBigInt } from '../utils/serialization';
import { recalcularPresupuestoSolicitud } from '../services/solicitud-presupuesto.service';
import {
  parseAutorizacionFiltro,
  parseStatusLista,
  parseEstatusValorLista,
  sqlDetallesDespuesEn,
  periodoDesdeFiltro,
  sqlExisteCaraConAutorizacion,
  sqlPropuestasConCambioAutorizacion,
  resumenAutorizacionPorPropuesta,
  cambiosAutorizacionPorPropuesta,
  cambiosEstatusPorRef,
  unirCambios,
  type CambiosFechas,
} from '../utils/autorizacionFiltro';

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

async function enviarCorreoTarea(
  tareaId: number,
  titulo: string,
  descripcion: string,
  fechaFin: Date,
  destinatarioEmail: string,
  destinatarioNombre: string,
  datosAdicionales: {
    cliente?: string;
    producto?: string;
    creador?: string;
    periodoInicio?: string;
    periodoFin?: string;
    idSolicitud?: number;
    idPropuesta?: number;
    idCampania?: number;
  } = {},
  linkUrl?: string
): Promise<void> {
  const formatearFecha = (fecha: Date) => fecha.toLocaleDateString('es-MX', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });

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

            <!-- Main Content -->
            <tr>
              <td style="padding: 40px;">
                
                <!-- Title -->
                <h2 style="color: #1f2937; margin: 0 0 8px 0; font-size: 22px; font-weight: 600;">Nueva Tarea Asignada</h2>
                <p style="color: #6b7280; margin: 0 0 12px 0; font-size: 15px; line-height: 1.5;">
                  Hola <strong style="color: #374151;">${destinatarioNombre}</strong>, se te ha asignado una nueva tarea.
                </p>
                <div style="background-color: #f5f3ff; border-left: 4px solid #8b5cf6; padding: 14px 16px; border-radius: 0 8px 8px 0; margin: 0 0 24px 0;">
                  <p style="color: #6b7280; margin: 0 0 4px 0; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Tarea</p>
                  <p style="color: #1f2937; margin: 0; font-size: 16px; font-weight: 600;">${descripcion}</p>
                </div>

                <!-- Info Grid -->
                <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 28px;">
                  ${datosAdicionales.cliente ? `
                  <tr>
                    <td style="padding: 12px 0; border-bottom: 1px solid #e5e7eb;">
                      <table width="100%" cellpadding="0" cellspacing="0">
                        <tr>
                          <td width="24" valign="top">
                            <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">🏢</div>
                          </td>
                          <td style="padding-left: 12px;">
                            <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Cliente</p>
                            <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${datosAdicionales.cliente}</p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                  ` : ''}
                  
                  ${datosAdicionales.producto ? `
                  <tr>
                    <td style="padding: 12px 0; border-bottom: 1px solid #e5e7eb;">
                      <table width="100%" cellpadding="0" cellspacing="0">
                        <tr>
                          <td width="24" valign="top">
                            <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">📦</div>
                          </td>
                          <td style="padding-left: 12px;">
                            <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Producto</p>
                            <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${datosAdicionales.producto}</p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                  ` : ''}

                  ${datosAdicionales.creador ? `
                  <tr>
                    <td style="padding: 12px 0; border-bottom: 1px solid #e5e7eb;">
                      <table width="100%" cellpadding="0" cellspacing="0">
                        <tr>
                          <td width="24" valign="top">
                            <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">✨</div>
                          </td>
                          <td style="padding-left: 12px;">
                            <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Creado por</p>
                            <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${datosAdicionales.creador}</p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                  ` : ''}

                  <tr>
                    <td style="padding: 12px 0;">
                      <table width="100%" cellpadding="0" cellspacing="0">
                        <tr>
                          <td width="24" valign="top">
                            <div style="width: 20px; height: 20px; background-color: #ede9fe; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">📅</div>
                          </td>
                          <td style="padding-left: 12px;">
                            <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Período</p>
                            <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">
                              ${datosAdicionales.periodoInicio && datosAdicionales.periodoFin 
                                ? `${datosAdicionales.periodoInicio} → ${datosAdicionales.periodoFin}` 
                                : 'Sin período definido'}
                            </p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                </table>

                ${(datosAdicionales.idSolicitud || datosAdicionales.idPropuesta || datosAdicionales.idCampania) ? `
                <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 20px;">
                  <tr>
                    <td style="padding: 10px 14px; background-color: #f9fafb; border-radius: 8px;">
                      <p style="color: #9ca3af; margin: 0 0 4px 0; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Referencia</p>
                      <p style="color: #374151; margin: 0; font-size: 13px; font-weight: 500;">${[
                        datosAdicionales.idSolicitud ? `Cotización #${datosAdicionales.idSolicitud}` : '',
                        datosAdicionales.idPropuesta ? `Propuesta #${datosAdicionales.idPropuesta}` : '',
                        datosAdicionales.idCampania ? `Campaña #${datosAdicionales.idCampania}` : '',
                      ].filter(Boolean).join('  ·  ')}</p>
                    </td>
                  </tr>
                </table>
                ` : ''}

                <!-- CTA Button -->
                <table width="100%" cellpadding="0" cellspacing="0">
                  <tr>
                    <td align="center">
                      <a href="${linkUrl || `${APP_URL}/solicitudes?viewId=${tareaId}`}" style="display: inline-block; background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); color: #ffffff; padding: 14px 40px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 15px; box-shadow: 0 4px 14px rgba(139, 92, 246, 0.4);">${datosAdicionales.idCampania ? 'Ver Campaña' : linkUrl ? 'Ver Propuesta' : 'Ver Solicitud'}</a>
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

  if (process.env.SMTP_USER && process.env.SMTP_PASS) {
    await transporter.sendMail({
      from: process.env.SMTP_FROM || '"QEB Sistema" <no-reply@qeb.mx>',
      to: destinatarioEmail,
      subject: `Nueva tarea: ${titulo}`,
      html: htmlBody,
    });

    await prisma.correos_enviados.create({
      data: {
        remitente: 'no-reply@qeb.mx',
        destinatario: destinatarioEmail,
        asunto: `Nueva tarea: ${titulo}`,
        cuerpo: htmlBody,
      },
    });
  }
}

async function enviarCorreoNotificacion(
  solicitudId: number,
  titulo: string,
  descripcion: string,
  destinatarioEmail: string,
  destinatarioNombre: string,
  datosAdicionales: {
    accion?: string;
    usuario?: string;
    cliente?: string;
  } = {}
): Promise<void> {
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

            <!-- Main Content -->
            <tr>
              <td style="padding: 40px;">
                
                <!-- Title -->
                <div style="display: flex; align-items: center; margin-bottom: 8px;">
                  <span style="display: inline-block; background-color: #fef3c7; color: #92400e; font-size: 11px; font-weight: 600; padding: 4px 10px; border-radius: 20px; text-transform: uppercase; letter-spacing: 0.5px;">🔔 Notificación</span>
                </div>
                <h2 style="color: #1f2937; margin: 12px 0 8px 0; font-size: 20px; font-weight: 600;">${titulo}</h2>
                <p style="color: #6b7280; margin: 0 0 24px 0; font-size: 15px; line-height: 1.5;">
                  Hola <strong style="color: #374151;">${destinatarioNombre}</strong>, tienes una nueva notificación.
                </p>

                <!-- Notification Card -->
                <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #fffbeb; border-radius: 12px; border: 1px solid #fde68a; margin-bottom: 24px;">
                  <tr>
                    <td style="padding: 20px;">
                      <p style="color: #92400e; margin: 0; font-size: 14px; line-height: 1.6;">${descripcion}</p>
                    </td>
                  </tr>
                </table>

                <!-- Info Grid -->
                <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 28px;">
                  ${datosAdicionales.usuario ? `
                  <tr>
                    <td style="padding: 12px 0; border-bottom: 1px solid #e5e7eb;">
                      <table width="100%" cellpadding="0" cellspacing="0">
                        <tr>
                          <td width="24" valign="top">
                            <div style="width: 20px; height: 20px; background-color: #fef3c7; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">👤</div>
                          </td>
                          <td style="padding-left: 12px;">
                            <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Realizado por</p>
                            <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${datosAdicionales.usuario}</p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                  ` : ''}

                  ${datosAdicionales.cliente ? `
                  <tr>
                    <td style="padding: 12px 0; border-bottom: 1px solid #e5e7eb;">
                      <table width="100%" cellpadding="0" cellspacing="0">
                        <tr>
                          <td width="24" valign="top">
                            <div style="width: 20px; height: 20px; background-color: #fef3c7; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">🏢</div>
                          </td>
                          <td style="padding-left: 12px;">
                            <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Cliente</p>
                            <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${datosAdicionales.cliente}</p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                  ` : ''}

                  ${datosAdicionales.accion ? `
                  <tr>
                    <td style="padding: 12px 0;">
                      <table width="100%" cellpadding="0" cellspacing="0">
                        <tr>
                          <td width="24" valign="top">
                            <div style="width: 20px; height: 20px; background-color: #fef3c7; border-radius: 6px; text-align: center; line-height: 20px; font-size: 12px;">⚡</div>
                          </td>
                          <td style="padding-left: 12px;">
                            <p style="color: #9ca3af; margin: 0; font-size: 12px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px;">Acción</p>
                            <p style="color: #374151; margin: 2px 0 0 0; font-size: 14px; font-weight: 500;">${datosAdicionales.accion}</p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                  ` : ''}
                </table>

                <!-- CTA Button -->
                <table width="100%" cellpadding="0" cellspacing="0">
                  <tr>
                    <td align="center">
                      <a href="${APP_URL}/solicitudes?viewId=${solicitudId}" style="display: inline-block; background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); color: #ffffff; padding: 14px 40px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 15px; box-shadow: 0 4px 14px rgba(245, 158, 11, 0.4);">Ver en QEB</a>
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

  if (process.env.SMTP_USER && process.env.SMTP_PASS) {
    await transporter.sendMail({
      from: process.env.SMTP_FROM || '"QEB Sistema" <no-reply@qeb.mx>',
      to: destinatarioEmail,
      subject: `🔔 ${titulo}`,
      html: htmlBody,
    });

    await prisma.correos_enviados.create({
      data: {
        remitente: 'no-reply@qeb.mx',
        destinatario: destinatarioEmail,
        asunto: `🔔 ${titulo}`,
        cuerpo: htmlBody,
      },
    });
  }
}


export class SolicitudesController {
  async getAll(req: AuthRequest, res: Response): Promise<void> {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const status = req.query.status as string;
      const search = req.query.search as string;
      const yearInicio = req.query.yearInicio as string;
      const yearFin = req.query.yearFin as string;
      const catorcenaInicio = req.query.catorcenaInicio as string;
      const catorcenaFin = req.query.catorcenaFin as string;
      const sortBy = req.query.sortBy as string;
      const sortOrder = (req.query.sortOrder as string) || 'desc';
      const groupBy = req.query.groupBy as string;
      const tipoPeriodo = req.query.tipoPeriodo as string;
      // Filtros por historial — nuevo formato: modo + fechaDesde/Hasta + estatusValor.
      // modo: 'creacion' filtra por accion 'Creación', 'cambio_estatus' por 'Cambio de estado'.
      // estatusValor (opcional, solo en cambio_estatus): filtra ademas el JSON
      // detalles para que el "despues" del cambio coincida con ese valor.
      // Compat hacia atras: si llegan los params viejos los aceptamos tambien.
      const modoHistorial = req.query.modo as string;
      const fechaDesde = req.query.fechaDesde as string;
      const fechaHasta = req.query.fechaHasta as string;
      const estatusValor = req.query.estatusValor as string;
      const cambioEstatusDesde = (modoHistorial === 'cambio_estatus' ? fechaDesde : '') || (req.query.cambioEstatusDesde as string);
      const cambioEstatusHasta = (modoHistorial === 'cambio_estatus' ? fechaHasta : '') || (req.query.cambioEstatusHasta as string);
      const creacionDesde = (modoHistorial === 'creacion' ? fechaDesde : '') || (req.query.creacionDesde as string);
      const creacionHasta = (modoHistorial === 'creacion' ? fechaHasta : '') || (req.query.creacionHasta as string);
      const excludeRechazadas = req.query.excludeRechazadas === 'true';
      // Filtro por autorización de circuitos (`autorizacion=pend_dg,...`) y
      // estatus de autorización en el filtro de historial (`estatusValor=auth:x`).
      // `includeCambios` agrega por fila las fechas de último cambio por estatus
      // (para el orden "Último cambio"). Ver utils/autorizacionFiltro.
      const autorizacionKeys = parseAutorizacionFiltro(req.query.autorizacion);
      const estatusValorLista = parseEstatusValorLista(estatusValor);
      const includeCambios = req.query.includeCambios === 'true';

      const where: Record<string, unknown> = {
        deleted_at: null,
      };

      // Filtro por default: ocultar 'Rechazada'. Si el usuario pide otro status
      // específico (Aprobada, Pendiente, etc.) se respeta. Si pide Rechazada
      // con excludeRechazadas=true, gana excludeRechazadas (siempre se ocultan).
      // `status` es multiselect (CSV). Si además viene `autorizacion`, el IN se
      // combina en OR con el EXISTS de circuitos más abajo (misma lista en la UI).
      const statusLista = parseStatusLista(status).filter(s => !excludeRechazadas || s !== 'Rechazada');
      const statusEnOr = autorizacionKeys.length > 0;
      if (statusLista.length > 0 && !statusEnOr) {
        where.status = { in: statusLista };
      } else if (excludeRechazadas) {
        where.status = { not: 'Rechazada' };
      }

      // Search filter — semántica OR entre tags y OR entre campos. Permite
      // sumar términos (ej. "walmart|paramount" devuelve ambos clientes).
      // Para tags textuales se busca también en nombre_campania (vive en
      // cotización) via subquery por tag.
      if (search) {
        const phrases = search.split('|').map(p => p.trim()).filter(Boolean);
        const textPhrases = phrases.filter(p => isNaN(parseInt(p)) || String(parseInt(p)) !== p);
        const numericPhrases = phrases.filter(p => !isNaN(parseInt(p)) && String(parseInt(p)) === p);

        const orConditions: any[] = [];

        // Pool numérico: matchear por sol.id natural Y por campania.id asociado.
        // El front muestra cm.id en la columna ID del listing, así que si el user
        // teclea ese número debe encontrar la fila aunque sol.id sea distinto
        // (caso del desfase de IDs: 68 cams donde sol.id ≠ cm.id).
        if (numericPhrases.length > 0) {
          orConditions.push({ id: { in: numericPhrases.map(p => parseInt(p)) } });

          const camRows = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT DISTINCT s.id
             FROM solicitud s
             INNER JOIN propuesta pr ON pr.solicitud_id = s.id AND pr.deleted_at IS NULL
             INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
             INNER JOIN campania cm ON cm.cotizacion_id = ct.id
             WHERE s.deleted_at IS NULL AND cm.id IN (${numericPhrases.map(() => '?').join(',')})`,
            ...numericPhrases.map(p => parseInt(p))
          );
          if (camRows.length > 0) {
            orConditions.push({ id: { in: camRows.map(r => Number(r.id)) } });
          }
        }

        for (const phrase of textPhrases) {
          orConditions.push(
            { razon_social: { contains: phrase } },
            { descripcion: { contains: phrase } },
            { marca_nombre: { contains: phrase } },
            { asignado: { contains: phrase } },
            { cuic: { contains: phrase } },
            { nombre_usuario: { contains: phrase } },
          );

          const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT DISTINCT s.id
             FROM solicitud s
             INNER JOIN propuesta pr ON pr.solicitud_id = s.id AND pr.deleted_at IS NULL
             INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
             WHERE s.deleted_at IS NULL AND ct.nombre_campania LIKE ?`,
            `%${phrase}%`
          );
          if (rows.length > 0) {
            orConditions.push({ id: { in: rows.map(r => Number(r.id)) } });
          }
        }

        if (orConditions.length > 0) {
          where.OR = orConditions;
        }
      }

      // Year range and catorcena filter — filter by cotizacion period dates, not solicitud.fecha
      let filterFechaInicio: Date | null = null;
      let filterFechaFin: Date | null = null;

      if (yearInicio && yearFin && catorcenaInicio && catorcenaFin) {
        const catorcenasInicioData = await prisma.catorcenas.findFirst({
          where: {
            a_o: parseInt(yearInicio),
            numero_catorcena: parseInt(catorcenaInicio),
          },
        });
        const catorcenasFinData = await prisma.catorcenas.findFirst({
          where: {
            a_o: parseInt(yearFin),
            numero_catorcena: parseInt(catorcenaFin),
          },
        });

        if (catorcenasInicioData && catorcenasFinData) {
          filterFechaInicio = catorcenasInicioData.fecha_inicio;
          filterFechaFin = catorcenasFinData.fecha_fin;
          const periodIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT DISTINCT s.id FROM solicitud s
             INNER JOIN propuesta pr ON pr.solicitud_id = s.id
             INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
             WHERE s.deleted_at IS NULL
               AND ct.fecha_inicio <= ?
               AND ct.fecha_fin >= ?`,
            catorcenasFinData.fecha_fin,
            catorcenasInicioData.fecha_inicio
          );
          if (periodIds.length > 0) {
            where.id = { ...(where.id as any), in: periodIds.map(r => r.id) };
          } else {
            where.id = { in: [] };
          }
        }
      } else if (yearInicio && yearFin) {
        const periodIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
          `SELECT DISTINCT s.id FROM solicitud s
           INNER JOIN propuesta pr ON pr.solicitud_id = s.id
           INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
           WHERE s.deleted_at IS NULL
             AND ct.fecha_inicio <= ?
             AND ct.fecha_fin >= ?`,
          new Date(`${yearFin}-12-31`),
          new Date(`${yearInicio}-01-01`)
        );
        if (periodIds.length > 0) {
          where.id = { ...(where.id as any), in: periodIds.map(r => r.id) };
        } else {
          where.id = { in: [] };
        }
      } else if (yearInicio) {
        const periodIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
          `SELECT DISTINCT s.id FROM solicitud s
           INNER JOIN propuesta pr ON pr.solicitud_id = s.id
           INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
           WHERE s.deleted_at IS NULL
             AND ct.fecha_inicio <= ?
             AND ct.fecha_fin >= ?`,
          new Date(`${yearInicio}-12-31`),
          new Date(`${yearInicio}-01-01`)
        );
        if (periodIds.length > 0) {
          where.id = { ...(where.id as any), in: periodIds.map(r => r.id) };
        } else {
          where.id = { in: [] };
        }
      }

      // Filtros por historial (cambio de estatus / creacion) en rango de fechas.
      // Usa la tabla historial: tipo='Solicitud', filtrando por accion y fecha_hora.
      // Se combina como AND adicional (interseccion) con el resto de filtros.
      const addHistorialIdFilter = (ids: number[]) => {
        if (!Array.isArray(where.AND)) where.AND = where.AND ? [where.AND] : [];
        (where.AND as any[]).push({ id: { in: ids } });
      };
      const endOfDay = (s: string): Date => { const d = new Date(s); d.setHours(23, 59, 59, 999); return d; };
      if (cambioEstatusDesde || cambioEstatusHasta) {
        // "Cambió a ..." es multiselect: OR entre estatus de la entidad (EXISTS
        // sobre "Cambio de estado") y estatus de autorización de circuitos
        // (historial de autorización de la propuesta; ver utils/autorizacionFiltro).
        // Sin selección, cualquier cambio de estado en el rango.
        const idsCambio = new Set<number>();
        if (estatusValorLista.estatus.length > 0 || estatusValorLista.auth.length === 0) {
          const conds = [`tipo = 'Solicitud'`, `accion = 'Cambio de estado'`];
          const qp: any[] = [];
          if (cambioEstatusDesde) { conds.push('fecha_hora >= ?'); qp.push(new Date(cambioEstatusDesde)); }
          if (cambioEstatusHasta) { conds.push('fecha_hora <= ?'); qp.push(endOfDay(cambioEstatusHasta)); }
          // Estatus especifico(s): match en el JSON `detalles` por "despues".
          const d = sqlDetallesDespuesEn('detalles', estatusValorLista.estatus);
          if (d.sql) { conds.push(d.sql); qp.push(...d.params); }
          const rows = await prisma.$queryRawUnsafe<{ ref_id: number }[]>(
            `SELECT DISTINCT ref_id FROM historial WHERE ${conds.join(' AND ')}`, ...qp);
          rows.forEach(r => idsCambio.add(Number(r.ref_id)));
        }
        if (estatusValorLista.auth.length > 0) {
          // Solicitudes cuya propuesta tiene historial de autorización con esas claves.
          const sub = sqlPropuestasConCambioAutorizacion(estatusValorLista.auth, cambioEstatusDesde, cambioEstatusHasta);
          const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT DISTINCT s.id FROM solicitud s
             INNER JOIN propuesta pr ON pr.solicitud_id = s.id AND pr.deleted_at IS NULL
             WHERE s.deleted_at IS NULL AND pr.id IN (${sub.sql})`, ...sub.params);
          rows.forEach(r => idsCambio.add(Number(r.id)));
        }
        addHistorialIdFilter([...idsCambio]);
      }
      if (creacionDesde || creacionHasta) {
        const conds = [`tipo = 'Solicitud'`, `accion IN ('Creación','Creacion','Inicio')`];
        const qp: any[] = [];
        if (creacionDesde) { conds.push('fecha_hora >= ?'); qp.push(new Date(creacionDesde)); }
        if (creacionHasta) { conds.push('fecha_hora <= ?'); qp.push(endOfDay(creacionHasta)); }
        const rows = await prisma.$queryRawUnsafe<{ ref_id: number }[]>(
          `SELECT DISTINCT ref_id FROM historial WHERE ${conds.join(' AND ')}`, ...qp);
        addHistorialIdFilter(rows.map(r => Number(r.ref_id)));
      }

      // Filtro por autorización de circuitos: la solicitud entra si AL MENOS
      // UN circuito de su propuesta está en alguno de los estatus pedidos. Con
      // filtro de Periodo solo cuentan los circuitos que solapan ese rango.
      const periodoAut = periodoDesdeFiltro(
        filterFechaInicio && filterFechaFin ? { inicio: filterFechaInicio, fin: filterFechaFin } : null,
        yearInicio, yearFin,
      );
      if (autorizacionKeys.length > 0) {
        const ex = sqlExisteCaraConAutorizacion(autorizacionKeys, 'pr.id', periodoAut);
        const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(
          `SELECT DISTINCT s.id FROM solicitud s
           INNER JOIN propuesta pr ON pr.solicitud_id = s.id AND pr.deleted_at IS NULL
           WHERE s.deleted_at IS NULL AND ${ex.sql}`, ...ex.params);
        const idsAut = rows.map(r => Number(r.id));
        if (statusLista.length > 0) {
          // Estatus de entidad OR autorización de circuitos (una sola lista en la UI).
          if (!Array.isArray(where.AND)) where.AND = where.AND ? [where.AND] : [];
          (where.AND as any[]).push({ OR: [{ status: { in: statusLista } }, { id: { in: idsAut } }] });
        } else {
          addHistorialIdFilter(idsAut);
        }
      }

      // Visibility filter: non-leadership roles only see their own records
      const userId = req.user?.userId;
      const userRol = req.user?.rol || '';
      if (userId && !hasFullVisibility(userRol)) {
        let visibleIds: { id: number }[];
        if (hasTeamVisibility(userRol)) {
          // Asesor Analista: ve lo propio + lo de miembros de su red de trabajo
          const teamIds = await getTeamMemberIds(prisma, userId);
          const placeholders = teamIds.map(() => '?').join(',');
          visibleIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT id FROM solicitud
             WHERE deleted_at IS NULL
               AND (usuario_id IN (${placeholders}) OR FIND_IN_SET(?, REPLACE(IFNULL(id_asignado, ''), ' ', '')) > 0)`,
            ...teamIds, String(userId)
          );
        } else {
          visibleIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT id FROM solicitud
             WHERE deleted_at IS NULL
               AND (usuario_id = ? OR FIND_IN_SET(?, REPLACE(IFNULL(id_asignado, ''), ' ', '')) > 0)`,
            userId, String(userId)
          );
        }
        const visibleSet = new Set(visibleIds.map(r => r.id));
        // Intersect with period filter if both are active
        const existingIn = (where.id as any)?.in as number[] | undefined;
        if (existingIn) {
          where.id = { in: existingIn.filter(id => visibleSet.has(id)) };
        } else {
          where.id = { in: visibleIds.map(r => r.id) };
        }
      }

      // Build orderBy
      let orderBy: Record<string, string> = { fecha: 'desc' };
      if (sortBy) {
        orderBy = { [sortBy]: sortOrder };
      }

      const [solicitudes, total] = await Promise.all([
        prisma.solicitud.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy,
        }),
        prisma.solicitud.count({ where }),
      ]);

      // Enrich solicitudes with cotizacion data (tipo_periodo, dates, catorcenas)
      let enrichedSolicitudes: unknown[] = solicitudes;
      const solicitudIds = solicitudes.map(s => s.id);
      if (solicitudIds.length > 0) {
        const placeholders = solicitudIds.map(() => '?').join(',');
        const enrichmentData = await prisma.$queryRawUnsafe<any[]>(`
          SELECT /*+ MAX_EXECUTION_TIME(30000) */
            s.id as solicitud_id,
            ct.tipo_periodo,
            ct.nombre_campania,
            ct.fecha_inicio as periodo_fecha_inicio,
            ct.fecha_fin as periodo_fecha_fin,
            cat_ini.numero_catorcena as catorcena_inicio,
            cat_ini.año as anio_inicio,
            cat_fin.numero_catorcena as catorcena_fin,
            cat_fin.año as anio_fin,
            cm.id as campania_id,
            pr.id as propuesta_id,
            GROUP_CONCAT(DISTINCT NULLIF(sc.formato, '') ORDER BY sc.formato SEPARATOR ', ') as formatos
          FROM solicitud s
          LEFT JOIN propuesta pr ON pr.solicitud_id = s.id
          LEFT JOIN cotizacion ct ON ct.id_propuesta = pr.id
          LEFT JOIN campania cm ON cm.cotizacion_id = ct.id
          LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
          LEFT JOIN catorcenas cat_ini ON ct.fecha_inicio BETWEEN cat_ini.fecha_inicio AND cat_ini.fecha_fin
          LEFT JOIN catorcenas cat_fin ON ct.fecha_fin BETWEEN cat_fin.fecha_inicio AND cat_fin.fecha_fin
          WHERE s.id IN (${placeholders})
          GROUP BY s.id
        `, ...solicitudIds);

        const enrichMap = new Map(enrichmentData.map((e: any) => [Number(e.solicitud_id), e]));

        // Resumen de autorización por fila (conteo de circuitos por estatus,
        // acotado al periodo filtrado) y, si se pide, fechas de último cambio
        // por estatus de entidad y de autorización para el orden "Último cambio".
        const propuestaIdPorSolicitud = new Map<number, number>();
        enrichmentData.forEach((e: any) => {
          const pid = e.propuesta_id ? Number(e.propuesta_id) : 0;
          if (pid > 0) propuestaIdPorSolicitud.set(Number(e.solicitud_id), pid);
        });
        const propuestaIdsPagina = Array.from(new Set(propuestaIdPorSolicitud.values()));
        const [resumenAutMap, cambiosAutMap, cambiosEstatusMap] = await Promise.all([
          resumenAutorizacionPorPropuesta(propuestaIdsPagina, periodoAut),
          includeCambios ? cambiosAutorizacionPorPropuesta(propuestaIdsPagina) : Promise.resolve(new Map<number, CambiosFechas>()),
          includeCambios ? cambiosEstatusPorRef('Solicitud', solicitudIds) : Promise.resolve(new Map<number, CambiosFechas>()),
        ]);

        enrichedSolicitudes = solicitudes.map(s => {
          const extra = enrichMap.get(s.id);
          const propuestaIdFila = propuestaIdPorSolicitud.get(s.id);
          return {
            ...s,
            autorizacion_resumen: (propuestaIdFila && resumenAutMap.get(propuestaIdFila)) || null,
            ...(includeCambios ? {
              cambios: unirCambios(cambiosEstatusMap.get(s.id), propuestaIdFila ? cambiosAutMap.get(propuestaIdFila) : null),
            } : {}),
            tipo_periodo: extra?.tipo_periodo || null,
            nombre_campania: extra?.nombre_campania || null,
            periodo_fecha_inicio: extra?.periodo_fecha_inicio || null,
            periodo_fecha_fin: extra?.periodo_fecha_fin || null,
            catorcena_inicio: extra?.catorcena_inicio ? Number(extra.catorcena_inicio) : null,
            anio_inicio: extra?.anio_inicio ? Number(extra.anio_inicio) : null,
            catorcena_fin: extra?.catorcena_fin ? Number(extra.catorcena_fin) : null,
            anio_fin: extra?.anio_fin ? Number(extra.anio_fin) : null,
            formatos: extra?.formatos || null,
            // cm.id de la campaña asociada (puede ser null si la solicitud no
            // ha llegado a campaña aún o si no hay cotización). El front lo
            // usa como ID público mostrado en el listing — front muestra
            // `campania_id || id` con fallback al PK natural.
            campania_id: extra?.campania_id ? Number(extra.campania_id) : null,
          };
        });

        // Filter by tipoPeriodo if requested
        if (tipoPeriodo && tipoPeriodo !== 'todas') {
          enrichedSolicitudes = enrichedSolicitudes.filter((s: any) => {
            const tp = s.tipo_periodo || 'catorcena';
            return tp === tipoPeriodo;
          });
        }

        // Jos 2026-11-10 (ticket #516, Elvia #81488): el listado siempre
        // devolvía el valor guardado en `solicitud.presupuesto`, pero ese
        // campo no se actualiza cuando desde Propuestas se agregan o quitan
        // caras. El detalle (modal) sí lo recalcula en vivo, por eso en
        // el listado unos casos se veían mal (34% de las solicitudes del
        // año tenían el número desfasado). Ahora siempre sumamos los
        // `solicitudCaras` reales — misma fuente de verdad que el detalle.
        // Si hay filtro de catorcena activo, se restringe a las caras cuyo
        // periodo intersecta el rango seleccionado (comportamiento previo).
        //
        // `solicitud.id === propuesta.id === solicitudCaras.idquote` en QEB
        // (el id se preserva al escalar de solicitud a propuesta), así que
        // unimos directo sin pasar por propuesta.
        const presupuestoQuery = (filterFechaInicio && filterFechaFin)
          ? `
            SELECT s.id as solicitud_id, COALESCE(SUM(sc.costo), 0) as presupuesto_real
            FROM solicitud s
            LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(s.id AS CHAR) COLLATE utf8mb4_unicode_ci
              AND sc.inicio_periodo <= ?
              AND sc.fin_periodo >= ?
            WHERE s.id IN (${placeholders})
            GROUP BY s.id
          `
          : `
            SELECT s.id as solicitud_id, COALESCE(SUM(sc.costo), 0) as presupuesto_real
            FROM solicitud s
            LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(s.id AS CHAR) COLLATE utf8mb4_unicode_ci
            WHERE s.id IN (${placeholders})
            GROUP BY s.id
          `;
        const presupuestoParams = (filterFechaInicio && filterFechaFin)
          ? [filterFechaFin, filterFechaInicio, ...solicitudIds]
          : [...solicitudIds];
        const presupuestoData = await prisma.$queryRawUnsafe<{ solicitud_id: number; presupuesto_real: number }[]>(
          presupuestoQuery,
          ...presupuestoParams
        );
        const presupuestoMap = new Map(presupuestoData.map((p: any) => [Number(p.solicitud_id), Number(p.presupuesto_real)]));
        enrichedSolicitudes = enrichedSolicitudes.map((s: any) => {
          const presupuestoCalculado = presupuestoMap.get(s.id);
          // Si la solicitud tiene caras, usamos la suma real. Si no tiene
          // ninguna cara (caso raro pero posible — solicitud borrador),
          // respetamos el valor guardado.
          return {
            ...s,
            presupuesto: presupuestoCalculado && presupuestoCalculado > 0
              ? presupuestoCalculado
              : s.presupuesto,
          };
        });
      }

      // Group data if requested
      let groupedData = null;
      if (groupBy && ['status', 'marca_nombre', 'asignado', 'razon_social', 'asesor', 'nombre_usuario'].includes(groupBy)) {
        const grouped = await prisma.solicitud.groupBy({
          by: [groupBy as 'status' | 'marca_nombre' | 'asignado' | 'razon_social' | 'asesor' | 'nombre_usuario'],
          where,
          _count: true,
        });
        groupedData = grouped;
      }

      res.json({
        success: true,
        data: enrichedSolicitudes,
        groupedData,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener cotizaciones';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getById(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      const solicitud = await prisma.solicitud.findFirst({
        where: {
          id: parseInt(id),
          deleted_at: null,
        },
      });

      if (!solicitud) {
        res.status(404).json({
          success: false,
          error: 'Cotización no encontrada',
        });
        return;
      }

      // Fallback SAP codes from cliente when solicitud has nulls
      if (!solicitud.card_code || !solicitud.salesperson_code || !solicitud.sap_database) {
        const cliente = await prisma.cliente.findUnique({ where: { id: solicitud.cliente_id } });
        if (cliente) {
          (solicitud as any).card_code = solicitud.card_code || cliente.card_code;
          (solicitud as any).salesperson_code = solicitud.salesperson_code || cliente.salesperson_code;
          (solicitud as any).sap_database = solicitud.sap_database || cliente.sap_database;
        }
      }

      // Get related propuesta
      const propuesta = await prisma.propuesta.findFirst({
        where: { solicitud_id: solicitud.id, deleted_at: null },
      });

      // Get related cotizacion
      const cotizacion = propuesta ? await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuesta.id },
      }) : null;

      // Get related campania (exclude posted_aps - column may not exist in production)
      const campania = cotizacion ? await prisma.campania.findFirst({
        where: { cotizacion_id: cotizacion.id },
        select: {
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
        },
      }) : null;

      // Get solicitudCaras by propuesta id (idquote)
      const caras = propuesta ? await prisma.solicitudCaras.findMany({
        where: { idquote: propuesta.id.toString() },
      }) : [];

      // Get comentarios
      const comentarios = await prisma.comentarios.findMany({
        where: { solicitud_id: solicitud.id },
        orderBy: { creado_en: 'desc' },
      });

      // Get autor names and photos for comentarios
      const autorIds = [...new Set(comentarios.map(c => c.autor_id))].filter(id => id != null);
      const autores = autorIds.length > 0 ? await prisma.usuario.findMany({
        where: { id: { in: autorIds } },
        select: { id: true, nombre: true, foto_perfil: true },
      }) : [];
      const autoresMap = new Map(autores.map(a => [a.id, { nombre: a.nombre, foto_perfil: a.foto_perfil }]));

      const comentariosWithAuthor = comentarios.map(c => ({
        ...c,
        autor_nombre: c.autor_id ? (autoresMap.get(c.autor_id)?.nombre || 'Usuario desconocido') : 'Sistema',
        autor_foto: c.autor_id ? (autoresMap.get(c.autor_id)?.foto_perfil || null) : null,
      }));

      // Get historial. Incluye las entradas de CARA (nueva/cambio) que se guardan
      // con ref_id = propuesta.id y tipo 'autorizacion_*_solicitud' — antes NO
      // salían en el detalle de la solicitud (bug Jos: las caras no aparecían).
      const historial = await prisma.historial.findMany({
        where: {
          OR: [
            { ref_id: solicitud.id, tipo: 'Solicitud' },
            ...(propuesta ? [{ ref_id: propuesta.id, tipo: { in: ['autorizacion_nueva_cara_solicitud', 'autorizacion_cambio_solicitud'] } }] : []),
          ],
        },
        orderBy: { fecha_hora: 'desc' },
      });

      res.json(serializeBigInt({
        success: true,
        data: {
          solicitud,
          propuesta,
          cotizacion,
          campania,
          caras,
          comentarios: comentariosWithAuthor,
          historial,
        },
      }));
    } catch (error) {
      console.error('Error in getById:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener cotización';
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
      const userId = req.user?.userId;
      // Get user name from database if not in token
      let userName = req.user?.nombre;
      if (!userName && userId) {
        const user = await prisma.usuario.findUnique({ where: { id: userId }, select: { nombre: true } });
        userName = user?.nombre || 'Usuario';
      }
      userName = userName || 'Usuario';

      // Obtener solicitud antes de actualizar
      const solicitudAnterior = await prisma.solicitud.findUnique({
        where: { id: parseInt(id) },
      });

      if (!solicitudAnterior) {
        res.status(404).json({ success: false, error: 'Cotización no encontrada' });
        return;
      }

      const statusAnterior = solicitudAnterior.status;

      // Atendida es estado final permanente: una solicitud que ya generó
      // propuesta no puede regresar. El front lo bloquea desde el botón
      // Bitácora del detalle (SolicitudesPage.tsx statusReadOnly), pero
      // esta validación cierra la puerta a llamadas directas a la API
      // o a caches stale del listado. Casos vistos: 80179, 80127, 80780.
      if (statusAnterior === 'Atendida' && status !== 'Atendida') {
        res.status(400).json({
          success: false,
          error: `No se puede cambiar el estatus de "Atendida" a "${status}". Atendida es estado final — la cotización ya generó su propuesta. Si necesitas cancelar el flujo, rechaza la propuesta o campaña desde su detalle.`,
        });
        return;
      }

      // Guard de autorizacion — se divide por sentido de la transicion.
      //
      // AVANCE (Aprobada / Atendida): bloquea si hay circuitos con
      //   pendiente / correccion / rechazado. Todo debe estar aprobado.
      //
      // CIERRE (Rechazada / Cancelada): bloquea si hay pendiente o
      //   correccion (direccion aun no responde). Los 'rechazado' NO
      //   bloquean SI todos los circuitos estan rechazados (limpio: se
      //   puede cerrar). Si hay MEZCLA rechazado + aprobado → tambien
      //   bloquea, porque cerrar tiraria trabajo aprobado que el asesor
      //   probablemente quiere salvar (feedback Jos 2026-08-31).
      //
      // Historia: f71eea3 (2026-08-14) agrego rechazado a las 4 transiciones
      // — contradictorio para el cierre puro. 6df5b99 (2026-08-31) lo saco
      // pero era muy permisivo (permitia cerrar con mezcla). Este ajuste
      // agrega la regla de "todos rechazados o ninguno".
      if (status === 'Aprobada' || status === 'Atendida' || status === 'Rechazada' || status === 'Cancelada') {
        const auth = await verificarCarasPendientes(parseInt(id).toString());
        const bloqueo = await verificarCarasRechazadas(parseInt(id).toString());
        const esAvance = status === 'Aprobada' || status === 'Atendida';
        const totalPend = auth.pendientesDg.length + auth.pendientesDcm.length;
        const totalCorr = bloqueo.correccionDg.length + bloqueo.correccionDcm.length;
        const totalRech = bloqueo.rechazadasDg.length + bloqueo.rechazadasDcm.length;
        // Contar aprobadas para detectar mezcla en el cierre
        const totalAprob = !esAvance ? await prisma.solicitudCaras.count({
          where: {
            idquote: parseInt(id).toString(),
            autorizacion_dg: 'aprobado',
            autorizacion_dcm: 'aprobado',
          },
        }) : 0;

        const bloqueaAvance = totalPend > 0 || totalCorr > 0 || totalRech > 0;
        // Cierre (Rechazada/Cancelada): SOLO bloquea si hay circuitos
        // 'pendiente' (direccion aun no respondio). Rechazado, correccion y
        // aprobado — en cualquier combinacion — SI permite cerrar. Feedback
        // Jos 2026-09-11: si el asesor quiere rechazar/cancelar aunque tenga
        // algunos aprobados/en correccion, se le permite (asume que sabe lo
        // que hace).
        const bloqueaCierre = totalPend > 0;

        if ((esAvance && bloqueaAvance) || (!esAvance && bloqueaCierre)) {
          const partes: string[] = [];
          if (totalPend > 0) partes.push(`${totalPend} pendiente(s)`);
          if (esAvance && totalCorr > 0) partes.push(`${totalCorr} en correccion`);
          if (esAvance && totalRech > 0) partes.push(`${totalRech} rechazado(s)`);
          res.status(400).json({
            success: false,
            error: `No se puede cambiar el estatus a "${status}": hay circuitos que impiden ${esAvance ? 'el avance' : 'el cierre'} — ${partes.join(', ')}. ${esAvance ? 'Corrigelos y espera la autorizacion antes de continuar.' : 'Espera a que direccion resuelva los pendientes antes de cerrar.'}`,
            autorizacion: {
              pendientesDg: auth.pendientesDg.length,
              pendientesDcm: auth.pendientesDcm.length,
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

      const solicitud = await prisma.solicitud.update({
        where: { id: parseInt(id) },
        data: { status },
      });

      // Si la solicitud pasa a un status "negativo" (Rechazada/Cancelada),
      // liberar todas las reservas activas asociadas (soft-delete).
      // NO se elimina ningún SC ni se tocan propuesta/campaña — solo reservas.
      // El listado ya oculta 'Rechazada' por default, así que se ve "desaparecida".
      if (status === 'Rechazada' || status === 'Cancelada') {
        const propuestasRel = await prisma.propuesta.findMany({
          where: { solicitud_id: solicitud.id, deleted_at: null },
          select: { id: true },
        });
        const propuestaIdsStr = propuestasRel.map(p => String(p.id));
        if (propuestaIdsStr.length > 0) {
          const scs = await prisma.solicitudCaras.findMany({
            where: { idquote: { in: propuestaIdsStr } },
            select: { id: true },
          });
          const scIds = scs.map(s => s.id);
          if (scIds.length > 0) {
            const lib = await prisma.reservas.updateMany({
              where: { solicitudCaras_id: { in: scIds }, deleted_at: null },
              data: { deleted_at: new Date() },
            });
            console.log(`[Solicitud #${solicitud.id} → ${status}] ${lib.count} reservas liberadas (soft-delete)`);
          }
        }
      }

      // Crear notificaciones para los involucrados
      const nombreSolicitud = solicitud.razon_social || solicitud.marca_nombre || 'Sin nombre';
      const tituloNotificacion = `Cambio de estado en cotización #${solicitud.id}`;
      const descripcionNotificacion = `${userName} cambió el estado de "${statusAnterior}" a "${status}" - ${nombreSolicitud}`;

      // Obtener propuesta y campaña relacionadas
      const propuesta = await prisma.propuesta.findFirst({
        where: { solicitud_id: solicitud.id, deleted_at: null },
      });
      const cotizacion = propuesta ? await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuesta.id },
      }) : null;
      const campania = cotizacion ? await prisma.campania.findFirst({
        where: { cotizacion_id: cotizacion.id },
      }) : null;

      // Recopilar involucrados (sin duplicados, excluyendo al autor)
      const involucrados = new Set<number>();

      // Agregar usuarios asignados
      if (solicitud.id_asignado) {
        solicitud.id_asignado.split(',').forEach(id => {
          const parsed = parseInt(id.trim());
          if (!isNaN(parsed) && parsed !== userId) {
            involucrados.add(parsed);
          }
        });
      }

      // Agregar creador de la solicitud
      if (solicitud.usuario_id && solicitud.usuario_id !== userId) {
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
            id_solicitud: solicitud.id.toString(),
            id_propuesta: propuesta?.id?.toString() || '',
            campania_id: campania?.id || null,
            fecha_inicio: now,
            fecha_fin: fechaFin,
            asignado: userName,
            id_asignado: userId?.toString() || '',
          },
        });
      }

      // Registrar en historial
      await prisma.historial.create({
        data: {
          tipo: 'Solicitud',
          ref_id: solicitud.id,
          accion: 'Cambio de estado',
          fecha_hora: now,
          detalles: JSON.stringify({ usuario: userName, cambios: [{ campo: 'Estado', label: 'Estado', antes: statusAnterior, despues: status }] }),
        },
      });

      // Enviar correo
      const usuariosNotificar = await prisma.usuario.findMany({
        where: { id: { in: Array.from(involucrados) } },
        select: { id: true, correo_electronico: true, nombre: true },
      });

      for (const usuario of usuariosNotificar) {
        if (usuario.correo_electronico && await correoPermitido(usuario.id, 'notificacion', 'cambio_estatus')) {
          enviarCorreoNotificacion(
            solicitud.id,
            tituloNotificacion,
            descripcionNotificacion,
            usuario.correo_electronico,
            usuario.nombre,
            {
              accion: 'Cambio de estado',
              usuario: userName,
              cliente: nombreSolicitud,
            }
          ).catch(err => console.error('Error enviando correo notificación:', err));
        }
      }

      res.json({
        success: true,
        data: solicitud,
      });

      // Emitir eventos WebSocket
      emitToSolicitudes(SOCKET_EVENTS.SOLICITUD_STATUS_CHANGED, {
        solicitudId: solicitud.id,
        statusAnterior,
        statusNuevo: status,
        usuario: userName,
      });
      if (campania) {
        emitToCampanas(SOCKET_EVENTS.CAMPANA_STATUS_CHANGED, {
          campaniaId: campania.id,
          usuario: userName,
        });
      }
      emitToDashboard(SOCKET_EVENTS.DASHBOARD_UPDATED, { tipo: 'solicitud', accion: 'status_changed' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al actualizar status';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async delete(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = req.user?.userId;
      // Get user name from database if not in token
      let userName = req.user?.nombre;
      if (!userName && userId) {
        const user = await prisma.usuario.findUnique({ where: { id: userId }, select: { nombre: true } });
        userName = user?.nombre || 'Usuario';
      }
      userName = userName || 'Usuario';

      // Obtener la solicitud antes de eliminar
      const solicitud = await prisma.solicitud.findFirst({
        where: { id: parseInt(id), deleted_at: null },
      });

      if (!solicitud) {
        res.status(404).json({ success: false, error: 'Cotización no encontrada' });
        return;
      }

      // Guard del bote de basura — mismo criterio que updateStatus cierre.
      // Bloquea con pendiente / correccion. Los rechazado solo bloquean si
      // hay mezcla con aprobado (feedback Jos 2026-08-31: si TODOS los
      // circuitos estan rechazados se puede eliminar limpio; si hay
      // aprobados mezclados se tiraria trabajo bueno).
      {
        const auth = await verificarCarasPendientes(solicitud.id.toString());
        const bloqueo = await verificarCarasRechazadas(solicitud.id.toString());
        const totalPend = auth.pendientesDg.length + auth.pendientesDcm.length;
        const totalCorr = bloqueo.correccionDg.length + bloqueo.correccionDcm.length;
        const totalRech = bloqueo.rechazadasDg.length + bloqueo.rechazadasDcm.length;
        const totalAprob = await prisma.solicitudCaras.count({
          where: {
            idquote: solicitud.id.toString(),
            autorizacion_dg: 'aprobado',
            autorizacion_dcm: 'aprobado',
          },
        });
        // Bote de basura: SOLO bloquea con pendiente. Aprobado, rechazado
        // y correccion se permiten (feedback Jos 2026-09-11).
        const bloquea = totalPend > 0;
        if (bloquea) {
          const partes: string[] = [];
          if (totalPend > 0) partes.push(`${totalPend} pendiente(s)`);
          res.status(400).json({
            success: false,
            error: `No se puede eliminar la cotización: hay circuitos que impiden el cierre — ${partes.join(', ')}. Espera a que direccion resuelva los pendientes antes de continuar.`,
            autorizacion: {
              pendientesDg: auth.pendientesDg.length,
              pendientesDcm: auth.pendientesDcm.length,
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

      // Cascade: cuando se elimina una solicitud hay que liberar inventario
      // y marcar como inactivos los descendientes (propuesta + cotización +
      // campaña + reservas + sc), si no quedan reservas zombi vivas.
      const propuestas = await prisma.propuesta.findMany({
        where: { solicitud_id: solicitud.id, deleted_at: null },
        select: { id: true },
      });
      const propuestaIds = propuestas.map(p => p.id);

      // 1. Liberar reservas + borrar sc (mismo patrón que rechazo de propuesta)
      const carasIds = propuestaIds.length > 0
        ? (await prisma.solicitudCaras.findMany({
            where: { idquote: { in: propuestaIds.map(String) } },
            select: { id: true },
          })).map(c => c.id)
        : [];
      let reservasLiberadas = 0;
      if (carasIds.length > 0) {
        const [libRes, _delSc] = await prisma.$transaction([
          prisma.reservas.updateMany({
            where: { solicitudCaras_id: { in: carasIds }, deleted_at: null },
            data: { deleted_at: new Date() },
          }),
          prisma.solicitudCaras.deleteMany({ where: { id: { in: carasIds } } }),
        ]);
        reservasLiberadas = libRes.count;
      }

      // 2. Soft-delete propuestas
      if (propuestaIds.length > 0) {
        await prisma.propuesta.updateMany({
          where: { id: { in: propuestaIds } },
          data: { deleted_at: new Date() },
        });
        // 3. Marcar campañas asociadas como Cancelada (vía cotización)
        await prisma.$executeRawUnsafe(
          `UPDATE campania cm
             INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
             SET cm.status = 'Cancelada'
           WHERE ct.id_propuesta IN (${propuestaIds.map(() => '?').join(',')})
             AND cm.status NOT IN ('Cancelada','Rechazada','Finalizada')`,
          ...propuestaIds
        );
      }

      // 4. Soft-delete la solicitud
      await prisma.solicitud.update({
        where: { id: parseInt(id) },
        data: { deleted_at: new Date() },
      });

      console.log(`[Solicitud #${solicitud.id} eliminada] cascade: ${propuestaIds.length} propuestas, ${carasIds.length} sc, ${reservasLiberadas} reservas liberadas`);

      // Cancelar tareas pendientes asociadas a esta solicitud
      await prisma.tareas.updateMany({
        where: {
          id_solicitud: solicitud.id.toString(),
          estatus: 'Pendiente',
        },
        data: { estatus: 'Atendido' },
      });

      // Crear notificaciones para usuarios involucrados
      const involucrados = new Set<number>();

      if (solicitud.usuario_id && solicitud.usuario_id !== userId) {
        involucrados.add(solicitud.usuario_id);
      }

      if (solicitud.id_asignado) {
        solicitud.id_asignado.split(',').forEach(idStr => {
          const parsed = parseInt(idStr.trim());
          if (!isNaN(parsed) && parsed !== userId) {
            involucrados.add(parsed);
          }
        });
      }

      const now = new Date();
      for (const responsableId of involucrados) {
        await prisma.tareas.create({
          data: {
            titulo: 'Cotización eliminada',
            descripcion: `La cotización "${solicitud.descripcion || solicitud.id}" ha sido eliminada por ${userName}`,
            tipo: 'Notificación',
            estatus: 'Pendiente',
            id_responsable: responsableId,
            asignado: userName,
            id_asignado: userId?.toString() || '',
            id_solicitud: solicitud.id.toString(),
            fecha_inicio: now,
            fecha_fin: now,
          },
        });
      }

      // Registrar en historial
      await prisma.historial.create({
        data: {
          tipo: 'Solicitud',
          ref_id: solicitud.id,
          accion: 'Eliminación',
          fecha_hora: now,
          detalles: JSON.stringify({ usuario: userName }),
        },
      });

      res.json({
        success: true,
        message: 'Cotización eliminada correctamente',
      });

      // Enviar correo
      const usuariosNotificar = await prisma.usuario.findMany({
        where: { id: { in: Array.from(involucrados) } },
        select: { id: true, correo_electronico: true, nombre: true },
      });

      for (const usuario of usuariosNotificar) {
        if (usuario.correo_electronico && await correoPermitido(usuario.id, 'notificacion', 'general')) {
          enviarCorreoNotificacion(
            solicitud.id,
            'Cotización eliminada',
            `La cotización "${solicitud.descripcion || solicitud.id}" ha sido eliminada por ${userName}`,
            usuario.correo_electronico,
            usuario.nombre,
            {
              accion: 'Eliminación',
              usuario: userName,
            }
          ).catch(err => console.error('Error enviando correo notificación:', err));
        }
      }

      // Emitir eventos WebSocket
      emitToSolicitudes(SOCKET_EVENTS.SOLICITUD_ELIMINADA, {
        solicitudId: solicitud.id,
        usuario: userName,
      });
      emitToDashboard(SOCKET_EVENTS.DASHBOARD_UPDATED, { tipo: 'solicitud', accion: 'eliminada' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al eliminar cotización';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getStats(req: AuthRequest, res: Response): Promise<void> {
    try {
      const yearInicio = req.query.yearInicio as string;
      const yearFin = req.query.yearFin as string;
      const catorcenaInicio = req.query.catorcenaInicio as string;
      const catorcenaFin = req.query.catorcenaFin as string;
      const status = req.query.status as string;
      const search = req.query.search as string;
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
      // Filtro por autorización de circuitos — mismo contrato que getAll.
      const autorizacionKeys = parseAutorizacionFiltro(req.query.autorizacion);
      const estatusValorLista = parseEstatusValorLista(estatusValor);

      const where: Record<string, unknown> = { deleted_at: null };

      // Multiselect (CSV); con `autorizacion` el IN va en OR más abajo. Mismo
      // criterio que getAll.
      const statusLista = parseStatusLista(status).filter(s => !excludeRechazadas || s !== 'Rechazada');
      const statusEnOr = autorizacionKeys.length > 0;
      if (statusLista.length > 0 && !statusEnOr) {
        where.status = { in: statusLista };
      } else if (excludeRechazadas) {
        where.status = { not: 'Rechazada' };
      }

      // Search filter — mismo formato que getAll: OR entre tags, OR entre
      // los campos por tag (incluyendo nombre_campania via subquery).
      if (search) {
        const phrases = search.split('|').map(p => p.trim()).filter(Boolean);
        const textPhrases = phrases.filter(p => isNaN(parseInt(p)) || String(parseInt(p)) !== p);
        const numericPhrases = phrases.filter(p => !isNaN(parseInt(p)) && String(parseInt(p)) === p);

        const orConditions: any[] = [];

        if (numericPhrases.length > 0) {
          orConditions.push({ id: { in: numericPhrases.map(p => parseInt(p)) } });
        }

        for (const phrase of textPhrases) {
          orConditions.push(
            { razon_social: { contains: phrase } },
            { descripcion: { contains: phrase } },
            { marca_nombre: { contains: phrase } },
            { asignado: { contains: phrase } },
            { cuic: { contains: phrase } },
            { nombre_usuario: { contains: phrase } },
          );
          const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT DISTINCT s.id
             FROM solicitud s
             INNER JOIN propuesta pr ON pr.solicitud_id = s.id AND pr.deleted_at IS NULL
             INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
             WHERE s.deleted_at IS NULL AND ct.nombre_campania LIKE ?`,
            `%${phrase}%`
          );
          if (rows.length > 0) {
            orConditions.push({ id: { in: rows.map(r => Number(r.id)) } });
          }
        }

        if (orConditions.length > 0) {
          where.OR = orConditions;
        }
      }

      // Filtros por historial (cambio de estatus / creacion) en rango de fechas.
      // Mismo pre-query de `ref_id` que usa getAll, intersectado como AND para
      // no pisar el `where.id` que ponen visibilidad y periodo. Sin esto los
      // KPIs se quedan en el universo sin filtrar y no cuadran con el listado.
      const addIdFilter = (ids: number[]) => {
        if (!Array.isArray(where.AND)) where.AND = where.AND ? [where.AND] : [];
        (where.AND as any[]).push({ id: { in: ids } });
      };
      const endOfDay = (s: string): Date => { const d = new Date(s); d.setHours(23, 59, 59, 999); return d; };
      if (cambioEstatusDesde || cambioEstatusHasta) {
        // "Cambió a ..." es multiselect: OR entre estatus de la entidad (EXISTS
        // sobre "Cambio de estado") y estatus de autorización de circuitos
        // (historial de autorización de la propuesta; ver utils/autorizacionFiltro).
        // Sin selección, cualquier cambio de estado en el rango.
        const idsCambio = new Set<number>();
        if (estatusValorLista.estatus.length > 0 || estatusValorLista.auth.length === 0) {
          const conds = [`tipo = 'Solicitud'`, `accion = 'Cambio de estado'`];
          const qp: any[] = [];
          if (cambioEstatusDesde) { conds.push('fecha_hora >= ?'); qp.push(new Date(cambioEstatusDesde)); }
          if (cambioEstatusHasta) { conds.push('fecha_hora <= ?'); qp.push(endOfDay(cambioEstatusHasta)); }
          // Estatus especifico(s): match en el JSON `detalles` por "despues".
          const d = sqlDetallesDespuesEn('detalles', estatusValorLista.estatus);
          if (d.sql) { conds.push(d.sql); qp.push(...d.params); }
          const rows = await prisma.$queryRawUnsafe<{ ref_id: number }[]>(
            `SELECT DISTINCT ref_id FROM historial WHERE ${conds.join(' AND ')}`, ...qp);
          rows.forEach(r => idsCambio.add(Number(r.ref_id)));
        }
        if (estatusValorLista.auth.length > 0) {
          // Solicitudes cuya propuesta tiene historial de autorización con esas claves.
          const sub = sqlPropuestasConCambioAutorizacion(estatusValorLista.auth, cambioEstatusDesde, cambioEstatusHasta);
          const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT DISTINCT s.id FROM solicitud s
             INNER JOIN propuesta pr ON pr.solicitud_id = s.id AND pr.deleted_at IS NULL
             WHERE s.deleted_at IS NULL AND pr.id IN (${sub.sql})`, ...sub.params);
          rows.forEach(r => idsCambio.add(Number(r.id)));
        }
        addIdFilter([...idsCambio]);
      }
      if (creacionDesde || creacionHasta) {
        const conds = [`tipo = 'Solicitud'`, `accion IN ('Creación','Creacion','Inicio')`];
        const qp: any[] = [];
        if (creacionDesde) { conds.push('fecha_hora >= ?'); qp.push(new Date(creacionDesde)); }
        if (creacionHasta) { conds.push('fecha_hora <= ?'); qp.push(endOfDay(creacionHasta)); }
        const rows = await prisma.$queryRawUnsafe<{ ref_id: number }[]>(
          `SELECT DISTINCT ref_id FROM historial WHERE ${conds.join(' AND ')}`, ...qp);
        addIdFilter(rows.map(r => Number(r.ref_id)));
      }

      // tipoPeriodo (catorcena / mensual). getAll lo aplica en JS sobre el
      // enrichment; aquí no hay filas que enriquecer, así que se resuelve como
      // pre-query con el mismo COALESCE: sin cotizacion cuenta como catorcena.
      if (tipoPeriodo && tipoPeriodo !== 'todas') {
        const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(
          `SELECT DISTINCT s.id
           FROM solicitud s
           LEFT JOIN propuesta pr ON pr.solicitud_id = s.id AND pr.deleted_at IS NULL
           LEFT JOIN cotizacion ct ON ct.id_propuesta = pr.id
           WHERE s.deleted_at IS NULL AND COALESCE(ct.tipo_periodo, 'catorcena') = ?`,
          tipoPeriodo);
        addIdFilter(rows.map(r => Number(r.id)));
      }

      // Visibility filter
      const userId = req.user?.userId;
      const userRol = req.user?.rol || '';
      if (userId && !hasFullVisibility(userRol)) {
        let visibleIds: { id: number }[];
        if (hasTeamVisibility(userRol)) {
          const teamIds = await getTeamMemberIds(prisma, userId);
          const placeholders = teamIds.map(() => '?').join(',');
          visibleIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT id FROM solicitud
             WHERE deleted_at IS NULL
               AND (usuario_id IN (${placeholders}) OR FIND_IN_SET(?, REPLACE(IFNULL(id_asignado, ''), ' ', '')) > 0)`,
            ...teamIds, String(userId)
          );
        } else {
          visibleIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT id FROM solicitud
             WHERE deleted_at IS NULL
               AND (usuario_id = ? OR FIND_IN_SET(?, REPLACE(IFNULL(id_asignado, ''), ' ', '')) > 0)`,
            userId, String(userId)
          );
        }
        where.id = { in: visibleIds.map(r => r.id) };
      }

      // Apply date filters — filter by cotizacion period dates, not solicitud.fecha
      if (yearInicio && yearFin && catorcenaInicio && catorcenaFin) {
        const catorcenasInicioData = await prisma.catorcenas.findFirst({
          where: {
            a_o: parseInt(yearInicio),
            numero_catorcena: parseInt(catorcenaInicio),
          },
        });
        const catorcenasFinData = await prisma.catorcenas.findFirst({
          where: {
            a_o: parseInt(yearFin),
            numero_catorcena: parseInt(catorcenaFin),
          },
        });

        if (catorcenasInicioData && catorcenasFinData) {
          const periodIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT DISTINCT s.id FROM solicitud s
             INNER JOIN propuesta pr ON pr.solicitud_id = s.id
             INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
             WHERE s.deleted_at IS NULL
               AND ct.fecha_inicio <= ?
               AND ct.fecha_fin >= ?`,
            catorcenasFinData.fecha_fin,
            catorcenasInicioData.fecha_inicio
          );
          const periodIdSet = new Set(periodIds.map(r => r.id));
          const existingIn = (where.id as any)?.in as number[] | undefined;
          if (existingIn) {
            where.id = { in: existingIn.filter(id => periodIdSet.has(id)) };
          } else if (periodIds.length > 0) {
            where.id = { in: periodIds.map(r => r.id) };
          } else {
            where.id = { in: [] };
          }
        }
      } else if (yearInicio && yearFin) {
        const periodIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
          `SELECT DISTINCT s.id FROM solicitud s
           INNER JOIN propuesta pr ON pr.solicitud_id = s.id
           INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
           WHERE s.deleted_at IS NULL
             AND ct.fecha_inicio <= ?
             AND ct.fecha_fin >= ?`,
          new Date(`${yearFin}-12-31`),
          new Date(`${yearInicio}-01-01`)
        );
        const periodIdSet = new Set(periodIds.map(r => r.id));
        const existingIn = (where.id as any)?.in as number[] | undefined;
        if (existingIn) {
          where.id = { in: existingIn.filter(id => periodIdSet.has(id)) };
        } else if (periodIds.length > 0) {
          where.id = { in: periodIds.map(r => r.id) };
        } else {
          where.id = { in: [] };
        }
      }

      // Filtro por autorización de circuitos (mismo EXISTS que getAll, con el
      // mismo recorte por periodo) para que los KPIs cuadren con el listado.
      if (autorizacionKeys.length > 0) {
        let catRango: { inicio: Date; fin: Date } | null = null;
        if (yearInicio && yearFin && catorcenaInicio && catorcenaFin) {
          const [ci, cf] = await Promise.all([
            prisma.catorcenas.findFirst({ where: { a_o: parseInt(yearInicio), numero_catorcena: parseInt(catorcenaInicio) } }),
            prisma.catorcenas.findFirst({ where: { a_o: parseInt(yearFin), numero_catorcena: parseInt(catorcenaFin) } }),
          ]);
          if (ci && cf) catRango = { inicio: ci.fecha_inicio, fin: cf.fecha_fin };
        }
        const ex = sqlExisteCaraConAutorizacion(autorizacionKeys, 'pr.id', periodoDesdeFiltro(catRango, yearInicio, yearFin));
        const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(
          `SELECT DISTINCT s.id FROM solicitud s
           INNER JOIN propuesta pr ON pr.solicitud_id = s.id AND pr.deleted_at IS NULL
           WHERE s.deleted_at IS NULL AND ${ex.sql}`, ...ex.params);
        const idsAut = rows.map(r => Number(r.id));
        if (statusLista.length > 0) {
          if (!Array.isArray(where.AND)) where.AND = where.AND ? [where.AND] : [];
          (where.AND as any[]).push({ OR: [{ status: { in: statusLista } }, { id: { in: idsAut } }] });
        } else {
          addIdFilter(idsAut);
        }
      }

      // Get all distinct status values
      const statusGroups = await prisma.solicitud.groupBy({
        by: ['status'],
        where,
        _count: true,
      });

      const total = statusGroups.reduce((acc, s) => acc + s._count, 0);
      const byStatus: Record<string, number> = {};
      statusGroups.forEach(s => {
        byStatus[s.status] = s._count;
      });

      res.json({
        success: true,
        data: {
          total,
          byStatus,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener estadisticas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getCatorcenas(req: AuthRequest, res: Response): Promise<void> {
    // Demo (PERIODOS_LIBRES): no hay catorcenas. Solo se exponen los años para
    // los selectores de periodo (del año pasado a tres años adelante).
    if (PERIODOS_LIBRES) {
      const actual = new Date().getFullYear();
      const years = Array.from({ length: 5 }, (_, i) => actual + 3 - i);
      res.json({ success: true, data: [], years });
      return;
    }
    try {
      const year = req.query.year as string;

      const where: Record<string, unknown> = {};
      if (year) {
        where.a_o = parseInt(year);
      }

      const catorcenas = await prisma.catorcenas.findMany({
        where,
        orderBy: [{ a_o: 'desc' }, { numero_catorcena: 'asc' }],
      });

      // Get distinct years
      const years = await prisma.catorcenas.findMany({
        select: { a_o: true },
        distinct: ['a_o'],
        orderBy: { a_o: 'desc' },
      });

      res.json({
        success: true,
        data: catorcenas,
        years: years.map(y => y.a_o),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener catorcenas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async exportAll(req: AuthRequest, res: Response): Promise<void> {
    try {
      const status = req.query.status as string;
      const search = req.query.search as string;
      const yearInicio = req.query.yearInicio as string;
      const yearFin = req.query.yearFin as string;
      const catorcenaInicio = req.query.catorcenaInicio as string;
      const catorcenaFin = req.query.catorcenaFin as string;

      const where: Record<string, unknown> = {
        deleted_at: null,
      };

      // Visibility filter
      const userId = req.user?.userId;
      const userRol = req.user?.rol || '';
      if (userId && !hasFullVisibility(userRol)) {
        let visibleIds: { id: number }[];
        if (hasTeamVisibility(userRol)) {
          const teamIds = await getTeamMemberIds(prisma, userId);
          const placeholders = teamIds.map(() => '?').join(',');
          visibleIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT id FROM solicitud
             WHERE deleted_at IS NULL
               AND (usuario_id IN (${placeholders}) OR FIND_IN_SET(?, REPLACE(IFNULL(id_asignado, ''), ' ', '')) > 0)`,
            ...teamIds, String(userId)
          );
        } else {
          visibleIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT id FROM solicitud
             WHERE deleted_at IS NULL
               AND (usuario_id = ? OR FIND_IN_SET(?, REPLACE(IFNULL(id_asignado, ''), ' ', '')) > 0)`,
            userId, String(userId)
          );
        }
        where.id = { in: visibleIds.map(r => r.id) };
      }

      if (status) {
        where.status = status;
      }

      if (search) {
        where.OR = [
          { razon_social: { contains: search } },
          { descripcion: { contains: search } },
          { marca_nombre: { contains: search } },
          { asignado: { contains: search } },
          { cuic: { contains: search } },
        ];
      }

      // Period filter — filter by cotizacion period dates, not solicitud.fecha
      if (yearInicio && yearFin && catorcenaInicio && catorcenaFin) {
        const catorcenasInicioData = await prisma.catorcenas.findFirst({
          where: {
            a_o: parseInt(yearInicio),
            numero_catorcena: parseInt(catorcenaInicio),
          },
        });
        const catorcenasFinData = await prisma.catorcenas.findFirst({
          where: {
            a_o: parseInt(yearFin),
            numero_catorcena: parseInt(catorcenaFin),
          },
        });

        if (catorcenasInicioData && catorcenasFinData) {
          const periodIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT DISTINCT s.id FROM solicitud s
             INNER JOIN propuesta pr ON pr.solicitud_id = s.id
             INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
             WHERE s.deleted_at IS NULL
               AND ct.fecha_inicio <= ?
               AND ct.fecha_fin >= ?`,
            catorcenasFinData.fecha_fin,
            catorcenasInicioData.fecha_inicio
          );
          const periodIdSet = new Set(periodIds.map(r => r.id));
          const existingIn = (where.id as any)?.in as number[] | undefined;
          if (existingIn) {
            where.id = { in: existingIn.filter(id => periodIdSet.has(id)) };
          } else if (periodIds.length > 0) {
            where.id = { in: periodIds.map(r => r.id) };
          } else {
            where.id = { in: [] };
          }
        }
      } else if (yearInicio && yearFin) {
        const periodIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
          `SELECT DISTINCT s.id FROM solicitud s
           INNER JOIN propuesta pr ON pr.solicitud_id = s.id
           INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
           WHERE s.deleted_at IS NULL
             AND ct.fecha_inicio <= ?
             AND ct.fecha_fin >= ?`,
          new Date(`${yearFin}-12-31`),
          new Date(`${yearInicio}-01-01`)
        );
        const periodIdSet = new Set(periodIds.map(r => r.id));
        const existingIn = (where.id as any)?.in as number[] | undefined;
        if (existingIn) {
          where.id = { in: existingIn.filter(id => periodIdSet.has(id)) };
        } else if (periodIds.length > 0) {
          where.id = { in: periodIds.map(r => r.id) };
        } else {
          where.id = { in: [] };
        }
      } else if (yearInicio) {
        const periodIds = await prisma.$queryRawUnsafe<{ id: number }[]>(
          `SELECT DISTINCT s.id FROM solicitud s
           INNER JOIN propuesta pr ON pr.solicitud_id = s.id
           INNER JOIN cotizacion ct ON ct.id_propuesta = pr.id
           WHERE s.deleted_at IS NULL
             AND ct.fecha_inicio <= ?
             AND ct.fecha_fin >= ?`,
          new Date(`${yearInicio}-12-31`),
          new Date(`${yearInicio}-01-01`)
        );
        const periodIdSet = new Set(periodIds.map(r => r.id));
        const existingIn = (where.id as any)?.in as number[] | undefined;
        if (existingIn) {
          where.id = { in: existingIn.filter(id => periodIdSet.has(id)) };
        } else if (periodIds.length > 0) {
          where.id = { in: periodIds.map(r => r.id) };
        } else {
          where.id = { in: [] };
        }
      }

      const solicitudes = await prisma.solicitud.findMany({
        where,
        orderBy: { fecha: 'desc' },
      });

      res.json({
        success: true,
        data: solicitudes,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al exportar cotizaciones';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getUsers(req: AuthRequest, res: Response): Promise<void> {
    try {
      const area = req.query.area as string;
      const userRol = req.user?.rol || '';
      // Roles con visibilidad total ignoran filterByTeam — necesitan acceder
      // a usuarios fuera de sus propios equipos (ej. Coordinador de Diseño
      // puede asignar diseñadores aunque no este en ningun equipo de diseño).
      const skipTeamFilter = ['Administrador', 'DEV', 'Coordinador de Diseño'].includes(userRol);
      const filterByTeam = !skipTeamFilter && req.query.filterByTeam === 'true';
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

      const where: Record<string, unknown> = {
        deleted_at: null,
      };

      if (area) {
        where.area = area;
      }

      // Si hay filtro por equipo y el usuario tiene equipos, filtrar por miembros
      if (filterByTeam && teamMemberIds.length > 0) {
        where.id = { in: teamMemberIds };
      }

      const users = await prisma.usuario.findMany({
        where,
        select: {
          id: true,
          nombre: true,
          area: true,
          puesto: true,
          user_role: true,
          sap_asesor_id: true,
        },
        orderBy: { nombre: 'asc' },
      });

      res.json({
        success: true,
        data: users,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener usuarios';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getInventarioFilters(req: AuthRequest, res: Response): Promise<void> {
    try {
      // Get distinct estados
      const estados = await prisma.inventarios.findMany({
        select: { estado: true },
        distinct: ['estado'],
        where: { estado: { not: null } },
        orderBy: { estado: 'asc' },
      });

      // Get distinct municipios (ciudades) con su plaza y estado
      const ciudades = await prisma.inventarios.findMany({
        select: { municipio: true, estado: true, plaza: true },
        distinct: ['municipio'],
        where: { municipio: { not: null } },
        orderBy: { municipio: 'asc' },
      });

      // Get distinct mueble (formatos)
      const formatos = await prisma.inventarios.findMany({
        select: { mueble: true },
        distinct: ['mueble'],
        where: { mueble: { not: null } },
        orderBy: { mueble: 'asc' },
      });

      // Get distinct nivel_socioeconomico
      const nse = await prisma.inventarios.findMany({
        select: { nivel_socioeconomico: true },
        distinct: ['nivel_socioeconomico'],
        where: { nivel_socioeconomico: { not: null } },
        orderBy: { nivel_socioeconomico: 'asc' },
      });

      // Get distinct plazas con sus ciudades y estados
      const plazasRaw = await prisma.inventarios.findMany({
        select: { plaza: true, municipio: true, estado: true },
        where: { plaza: { not: null } },
        orderBy: { plaza: 'asc' },
      });
      const plazaMap = new Map<string, { plaza: string; estados: Set<string>; ciudades: Set<string> }>();
      for (const r of plazasRaw) {
        if (!r.plaza) continue;
        if (!plazaMap.has(r.plaza)) plazaMap.set(r.plaza, { plaza: r.plaza, estados: new Set(), ciudades: new Set() });
        const e = plazaMap.get(r.plaza)!;
        if (r.estado) e.estados.add(r.estado);
        if (r.municipio) e.ciudades.add(r.municipio);
      }
      const plazas = Array.from(plazaMap.values()).map(p => ({
        plaza: p.plaza,
        estados: Array.from(p.estados).sort(),
        ciudades: Array.from(p.ciudades).sort(),
      }));

      res.json({
        success: true,
        data: {
          estados: estados.map(e => e.estado).filter(Boolean),
          ciudades: ciudades.map(c => ({ ciudad: c.municipio, estado: c.estado, plaza: c.plaza })),
          formatos: formatos.map(f => f.mueble).filter(Boolean),
          nse: nse.map(n => n.nivel_socioeconomico).filter(Boolean),
          plazas,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener filtros de inventario';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getFormatosByCiudades(req: AuthRequest, res: Response): Promise<void> {
    try {
      const ciudades = req.query.ciudades as string;

      if (!ciudades) {
        res.json({ success: true, data: [] });
        return;
      }

      const ciudadesArray = ciudades.split(',').map(c => c.trim());

      const formatos = await prisma.inventarios.findMany({
        select: { mueble: true },
        distinct: ['mueble'],
        where: {
          municipio: { in: ciudadesArray },
          mueble: { not: null },
        },
        orderBy: { mueble: 'asc' },
      });

      res.json({
        success: true,
        data: formatos.map(f => f.mueble).filter(Boolean),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener formatos';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getInventarioOptions(req: AuthRequest, res: Response): Promise<void> {
    try {
      const estado = req.query.estado as string | undefined;
      const ciudadesParam = req.query.ciudades as string | undefined;
      const ciudadesArray = ciudadesParam ? ciudadesParam.split(',').map(c => c.trim()).filter(Boolean) : [];

      // Build WHERE condition: filter by estado(s) and/or municipios
      const estadosArray = estado ? (estado as string).split(',').map(e => e.trim()).filter(Boolean) : [];
      const whereCondition: any = {};
      if (estadosArray.length > 0 && ciudadesArray.length > 0) {
        whereCondition.OR = [
          { estado: estadosArray.length === 1 ? estadosArray[0] : { in: estadosArray } },
          { municipio: { in: ciudadesArray } },
        ];
      } else if (estadosArray.length === 1) {
        whereCondition.estado = estadosArray[0];
      } else if (estadosArray.length > 1) {
        whereCondition.estado = { in: estadosArray };
      } else if (ciudadesArray.length > 0) {
        whereCondition.municipio = { in: ciudadesArray };
      }
      // If no filters, return everything (fallback)

      const [formatos, tipos, nse] = await Promise.all([
        prisma.inventarios.findMany({
          select: { mueble: true },
          distinct: ['mueble'],
          where: { ...whereCondition, mueble: { not: null } },
          orderBy: { mueble: 'asc' },
        }),
        prisma.inventarios.findMany({
          select: { tradicional_digital: true },
          distinct: ['tradicional_digital'],
          where: { ...whereCondition, tradicional_digital: { not: null } },
          orderBy: { tradicional_digital: 'asc' },
        }),
        prisma.inventarios.findMany({
          select: { nivel_socioeconomico: true },
          distinct: ['nivel_socioeconomico'],
          where: { ...whereCondition, nivel_socioeconomico: { not: null } },
          orderBy: { nivel_socioeconomico: 'asc' },
        }),
      ]);

      res.json({
        success: true,
        data: {
          formatos: formatos.map(f => f.mueble).filter(Boolean),
          tipos: tipos.map(t => t.tradicional_digital).filter(Boolean),
          nse: nse.map(n => n.nivel_socioeconomico).filter(Boolean),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener opciones de inventario';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getNextId(req: AuthRequest, res: Response): Promise<void> {
    try {
      // Get max ID from solicitud, propuesta, cotizacion, campania tables
      const result = await prisma.$queryRaw<{ proximo_id: bigint }[]>`
        SELECT COALESCE(
          GREATEST(
            (SELECT COALESCE(MAX(id), 0) FROM solicitud),
            (SELECT COALESCE(MAX(id), 0) FROM propuesta),
            (SELECT COALESCE(MAX(id), 0) FROM cotizacion),
            (SELECT COALESCE(MAX(id), 0) FROM campania)
          ) + 1,
          1
        ) AS proximo_id
      `;

      const nextId = result[0]?.proximo_id ? Number(result[0].proximo_id) : 1;

      res.json({
        success: true,
        data: { nextId },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener próximo ID';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async create(req: AuthRequest, res: Response): Promise<void> {
    try {
      // Guard de rol — Feedback 2026-09-10 (Jos, caso Andrea 81315/81188):
      // el back no validaba rol al crear solicitud. Cualquier usuario con
      // token valido podia pegarle al endpoint aunque el front oculte el
      // boton (ejemplo Analista de Servicio al Cliente creando solicitudes
      // desde su sesion sin permiso). Whitelist estricta: solo asesores y
      // roles administrativos pueden crear. Debe estar sincronizado con
      // canCreateSolicitudes=true de front/src/lib/permissions.ts.
      const ROLES_CREAR_SOLICITUD = new Set([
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
      const userRolReq = req.user?.rol;
      if (!userRolReq || !ROLES_CREAR_SOLICITUD.has(userRolReq)) {
        res.status(403).json({
          success: false,
          error: `Tu rol (${userRolReq || 'sin rol'}) no tiene permiso para crear cotizaciones.`,
        });
        return;
      }

      const {
        // Client data
        cliente_id,
        cuic,
        razon_social,
        unidad_negocio,
        marca_id,
        marca_nombre,
        asesor,
        producto_id,
        producto_nombre,
        agencia,
        categoria_id,
        categoria_nombre,
        card_code, // SAP CardCode (ACA_U_SAPCode)
        salesperson_code, // SAP SalesPersonCode (ASESOR_U_SAPCode_Original)
        sap_database, // CIMU, TEST, or TRADE
        // Campaign data
        nombre_campania,
        descripcion,
        notas,
        presupuesto,
        // Articulo
        articulo,
        // Asignados (array of user IDs and names)
        asignados,
        // Date range
        fecha_inicio,
        fecha_fin,
        // File
        archivo,
        tipo_archivo,
        // IMU
        IMU,
        // Tipo de periodo (catorcena o personalizado)
        tipo_periodo,
        // Caras data (array)
        caras,
      } = req.body;

      // Validar fechas obligatorias — el front antes permitía guardar sin
      // catorcena/mes definidos y eso dejaba registros sin periodo.
      if (!fecha_inicio || !fecha_fin) {
        res.status(400).json({
          success: false,
          error: 'fecha_inicio y fecha_fin son obligatorios para crear la cotización',
        });
        return;
      }

      // Validar tipo (Digital/Tradicional) en cada cara — sin esto el back
      // defaulteaba a 'Tradicional' silenciosamente y se reportaron bugs
      // del tipo "se cambió de Digital a Tradicional al reactivar".
      if (Array.isArray(caras)) {
        for (let i = 0; i < caras.length; i++) {
          const c = caras[i];
          if (!c.tipo || (c.tipo !== 'Digital' && c.tipo !== 'Tradicional')) {
            res.status(400).json({
              success: false,
              error: `Cara #${i + 1} (artículo ${c.articulo || 's/d'}): el campo 'tipo' es obligatorio y debe ser 'Digital' o 'Tradicional'`,
            });
            return;
          }
        }
      }
      if (Array.isArray(caras) && caras.length > 0) {
        for (let i = 0; i < caras.length; i++) {
          const c = caras[i];
          if (!c.inicio_periodo || !c.fin_periodo) {
            res.status(400).json({
              success: false,
              error: `La cara ${i + 1} (${c.articulo || 'sin articulo'}) no tiene fecha inicio o fin de periodo. Define la catorcena/mes antes de guardar.`,
            });
            return;
          }
        }
      }

      const userId = req.user?.userId;
      // Get user name from database if not in token
      let userName = req.user?.nombre;
      if (!userName && userId) {
        const user = await prisma.usuario.findUnique({ where: { id: userId }, select: { nombre: true } });
        userName = user?.nombre || 'Usuario';
      }
      userName = userName || 'Usuario';

      // Calculate totals from caras
      const totalCaras = caras.reduce((acc: number, c: { caras: number; bonificacion: number }) => acc + c.caras + (c.bonificacion || 0), 0);
      const totalBonificacion = caras.reduce((acc: number, c: { bonificacion: number }) => acc + (c.bonificacion || 0), 0);
      const totalInversion = caras.reduce((acc: number, c: { costo: number }) => acc + c.costo, 0);

      // Format asignados string
      const asignadosStr = asignados.map((a: { nombre: string }) => a.nombre).join(', ');
      const asignadosIds = asignados.map((a: { id: number }) => a.id).join(',');

      // Re-leer SIEMPRE card_code/salesperson_code/sap_database desde cliente
      // para evitar desincronización. Lookup robusta: por id primero, fallback
      // por CUIC. Si nada encuentra, conserva los valores que mandó el front
      // (no los sobreescribe con null).
      // El front a veces manda CUIC en cliente_id (SAPCuicItem no tiene id interno);
      // remapeamos a cliente.id real para no guardar el CUIC en cliente_id.
      let card_code_final: string | null = card_code || null;
      let salesperson_code_final: number | null = salesperson_code != null ? Number(salesperson_code) : null;
      let sap_database_final: string | null = sap_database || null;
      let cliente_id_final: number = Number(cliente_id) || 0;
      let clienteRow: { id: number; card_code: string | null; salesperson_code: number | null; sap_database: string | null } | null = null;
      if (cliente_id) {
        clienteRow = await prisma.cliente.findFirst({
          where: { id: Number(cliente_id) },
          select: { id: true, card_code: true, salesperson_code: true, sap_database: true },
        });
      }
      // NO hacemos fallback por CUIC: CUIC se repite entre filas duplicadas de
      // cliente (mismo CUIC, distintas sap_database). Esa búsqueda escogía un
      // cliente aleatorio y causó 317 desalineaciones en prod. El front ahora
      // resuelve a cliente.id antes de mandar (clientesService.resolveByCuic).
      if (clienteRow) {
        cliente_id_final = clienteRow.id;
        card_code_final = clienteRow.card_code ?? card_code_final;
        salesperson_code_final = clienteRow.salesperson_code ?? salesperson_code_final;
        sap_database_final = clienteRow.sap_database ?? sap_database_final;
      } else if (cliente_id) {
        res.status(400).json({
          success: false,
          error: `cliente_id inválido (${cliente_id}). Debe ser un cliente.id existente.`,
        });
        return;
      }

      // Use transaction for complex creation with extended timeout
      const seleccionPorCara = new Map<number, number[]>();
      const result = await prisma.$transaction(async (tx) => {
        // 1. Create solicitud
        const solicitud = await tx.solicitud.create({
          data: {
            fecha: getMexicoDate(),
            descripcion,
            presupuesto: presupuesto || totalInversion,
            notas: notas || '',
            cliente_id: cliente_id_final,
            usuario_id: userId,
            status: 'Pendiente',
            nombre_usuario: userName,
            asignado: asignadosStr,
            id_asignado: asignadosIds,
            cuic: cuic?.toString(),
            razon_social,
            unidad_negocio,
            marca_id,
            marca_nombre,
            asesor,
            producto_id,
            producto_nombre,
            agencia,
            categoria_id,
            categoria_nombre,
            IMU: IMU ? 1 : 0,
            archivo,
            tipo_archivo,
            card_code: card_code_final,
            salesperson_code: salesperson_code_final,
            sap_database: sap_database_final,
          },
        });

        // 2. Create historial
        await tx.historial.create({
          data: {
            tipo: 'Solicitud',
            ref_id: solicitud.id,
            accion: 'Creacion',
            fecha_hora: getMexicoDate(),
            detalles: JSON.stringify({ usuario: userName }),
          },
        });

        // 3. Create propuesta
        const propuesta = await tx.propuesta.create({
          data: {
            cliente_id: cliente_id_final,
            fecha: getMexicoDate(),
            status: 'Abierto',
            descripcion,
            notas,
            solicitud_id: solicitud.id,
            asignado: asignadosStr,
            id_asignado: asignadosIds,
            inversion: totalInversion,
            precio: totalInversion,
            comentario_cambio_status: '',
            articulo,
          },
        });

        // 4. Create cotizacion
        const cotizacion = await tx.cotizacion.create({
          data: {
            user_id: userId || 0,
            clientes_id: cliente_id_final,
            nombre_campania,
            numero_caras: totalCaras,
            fecha_inicio: new Date(fecha_inicio),
            fecha_fin: new Date(fecha_fin),
            frontal: caras.reduce((acc: number, c: { caras_flujo: number }) => acc + (c.caras_flujo || 0), 0),
            cruzada: caras.reduce((acc: number, c: { caras_contraflujo: number }) => acc + (c.caras_contraflujo || 0), 0),
            // Deduplicar NSE — antes concatenaba 1 por cada cara y propuestas con
            // muchas caras pasaban el límite → error P2000. Columna ya es TEXT
            // pero seguimos dedupeando para no inflar la BD con valores redundantes.
            nivel_socioeconomico: [...new Set(caras.map((c: { nivel_socioeconomico: string }) => (c.nivel_socioeconomico || '').trim()).filter(Boolean))].join(','),
            observaciones: notas || '',
            bonificacion: totalBonificacion,
            descuento: 0,
            precio: totalInversion,
            contacto: asignadosStr,
            status: 'Pendiente',
            id_propuesta: propuesta.id,
            articulo,
            tipo_periodo: PERIODOS_LIBRES ? 'mensual' : (tipo_periodo || 'catorcena'),
          },
        });

        // 5. Create campania
        const campania = await tx.campania.create({
          data: {
            cliente_id: cliente_id_final,
            nombre: nombre_campania,
            fecha_inicio: new Date(fecha_inicio),
            fecha_fin: new Date(fecha_fin),
            total_caras: totalCaras.toString(),
            bonificacion: totalBonificacion,
            status: 'inactiva',
            cotizacion_id: cotizacion.id,
            articulo,
          },
        });

        // 6. Create solicitud_original
        await tx.solicitud_original.create({
          data: {
            fecha: getMexicoDate(),
            descripcion,
            presupuesto: presupuesto || totalInversion,
            notas: notas || '',
            cliente_id: cliente_id_final,
            usuario_id: userId,
            status: 'Pendiente',
            nombre_usuario: userName,
            propuesta_id: propuesta.id,
            nombre_campania,
            fecha_inicio: new Date(fecha_inicio),
            fecha_fin: new Date(fecha_fin),
            flujo: caras.reduce((acc: number, c: { caras_flujo: number }) => acc + (c.caras_flujo || 0), 0),
            contraflujo: caras.reduce((acc: number, c: { caras_contraflujo: number }) => acc + (c.caras_contraflujo || 0), 0),
            total_flujo: totalCaras,
            bonificacion: totalBonificacion,
            nombre_cliente: razon_social,
            articulo,
          },
        });

        // 7. Crear tareas para cada asignado
        await tx.tareas.create({
          data: {
            tipo: 'Seguimiento Solicitud',
            titulo: 'Seguimiento Cotización',
            descripcion: nombre_campania, 
            contenido: razon_social, 
            estatus: 'Pendiente',
            id_responsable: userId || 0,
            responsable: userName,
            asignado: userName,
            id_asignado: userId?.toString() || '0',
            id_solicitud: solicitud.id.toString(),
            campania_id: campania.id,
            fecha_inicio: getMexicoDate(), 
            fecha_fin: new Date(fecha_fin), 
          },
        });

        // 8. Create solicitudCaras for each cara entry with authorization status
        // Pre-compute BF bonificacion per grupo_rt_bf so RT rows use total caras for auth
        const bfBonifByGrupo: Record<number, number> = {};
        for (const c of caras) {
          const art = (c.articulo || '').toUpperCase();
          if ((art.startsWith('BF') || art.startsWith('CF')) && c.grupo_rt_bf) {
            bfBonifByGrupo[c.grupo_rt_bf] = (c.bonificacion || c.caras || 0);
          }
        }

        const createdCaras = [];
        for (const cara of caras) {
          const artUpper = (cara.articulo || '').toUpperCase();
          const isRtOfPair = !!cara.grupo_rt_bf && !artUpper.startsWith('BF') && !artUpper.startsWith('CF');
          const bonificacionForAuth = isRtOfPair
            ? (bfBonifByGrupo[cara.grupo_rt_bf] || cara.bonificacion || 0)
            : (cara.bonificacion || 0);

          // Calcular estado de autorización
          const estadoResult = await calcularEstadoAutorizacion({
            ciudad: cara.ciudad,
            estado: cara.estado,
            formato: cara.formato,
            tipo: cara.tipo,
            caras: cara.caras,
            bonificacion: bonificacionForAuth,
            costo: cara.costo,
            tarifa_publica: cara.tarifa_publica || 0,
            articulo: cara.articulo || null,
            sap_database: sap_database_final,
          }, userId);

          // BF/CF/CT: el conteo total va a bonificacion; caras/flujo/contra = 0
          // (el split de bonificadas es front-only). Corrige CT-DIG que metía
          // el conteo en caras_flujo/caras_contraflujo.
          const artEfectivo = cara.articulo || articulo;
          const bonifOv = bonifCaraOverride(artEfectivo, cara.caras, cara.bonificacion, cara.caras_flujo, cara.caras_contraflujo);

          const solicitudCara = await tx.solicitudCaras.create({
            data: {
              idquote: propuesta.id.toString(),
              ciudad: cara.ciudad,
              estados: cara.estado,
              tipo: cara.tipo, // validado al inicio del handler (Digital/Tradicional)
              flujo: cara.flujo || 'Ambos',
              bonificacion: bonifOv ? bonifOv.bonificacion : (cara.bonificacion || 0),
              caras: bonifOv ? bonifOv.caras : cara.caras,
              nivel_socioeconomico: cara.nivel_socioeconomico || '',
              formato: cara.formato,
              costo: cara.costo,
              tarifa_publica: cara.tarifa_publica || 0,
              inicio_periodo: new Date(cara.inicio_periodo),
              fin_periodo: new Date(cara.fin_periodo),
              caras_flujo: bonifOv ? bonifOv.caras_flujo : (cara.caras_flujo || 0),
              caras_contraflujo: bonifOv ? bonifOv.caras_contraflujo : (cara.caras_contraflujo || 0),
              articulo: cara.articulo || articulo,
              descuento: cara.descuento || 0,
              autorizacion_dg: estadoResult.autorizacion_dg,
              autorizacion_dcm: estadoResult.autorizacion_dcm,
              cortesia: (cara.articulo || articulo || '').toUpperCase().startsWith('CT') ? 1 : 0,
              grupo_rt_bf: cara.grupo_rt_bf || null,
              // Horario diario solo para circuitos digitales (feature Horario inicio/fin).
              hora_inicio: cara.tipo === 'Digital' ? normalizaHoraHHMM(cara.hora_inicio) : null,
              hora_fin: cara.tipo === 'Digital' ? normalizaHoraHHMM(cara.hora_fin) : null,
              zona_mapa: normalizarZona(cara.zona_mapa) ?? null,
              modo_tarifa: normalizarModoTarifa(cara.modo_tarifa),
            },
          });
          // grupo_masivo_id (campo nuevo, escrito por SQL crudo hasta regenerar Prisma client)
          if (cara.grupo_masivo_id) {
            await tx.$executeRawUnsafe(
              `UPDATE solicitudCaras SET grupo_masivo_id = ? WHERE id = ?`,
              cara.grupo_masivo_id, solicitudCara.id
            );
          }
          createdCaras.push(solicitudCara);
          // Demo: caras ya elegidas (autoselección o mapa) → se reservan al terminar.
          if (Array.isArray(cara.inventario_ids)) {
            seleccionPorCara.set(solicitudCara.id, cara.inventario_ids.map(Number).filter((n: number) => Number.isFinite(n) && n > 0));
          }

          // [APAGADO TEMPORAL 2026-05-07] Auto-reserva circuito digital — el equipo
          // pidió tenerla deshabilitada por un rato. Para reactivar, descomenta
          // el bloque y borra este comentario.
          /*
          // Si la cara es parte de un grupo BF (grupo_rt_bf no null) → respetar cantidad pedida
          // (RT toma N libres, BF toma los restantes para no doblar reservas).
          // Sin grupo BF → comportamiento legacy (reservar todos los inventarios del circuito).
          // Para BF: la cantidad real está en bonificacion (no en caras, que es 0)
          const tieneGrupoBf = !!cara.grupo_rt_bf;
          const esBfArt = (cara.articulo || '').toUpperCase().startsWith('BF') || (cara.articulo || '').toUpperCase().startsWith('CF');
          const cantidadReal = esBfArt ? Number(cara.bonificacion) : Number(cara.caras);
          const autoRes = await autoReservarCircuitoSiAplica(tx, {
            solicitudCaraId: solicitudCara.id,
            itemCode: cara.articulo || articulo,
            clienteId: cliente_id_final,
            calendarioId: null,
            fechaInicio: new Date(cara.inicio_periodo),
            fechaFin: new Date(cara.fin_periodo),
            esBf: esBfArt,
            cantidad: tieneGrupoBf && cantidadReal > 0 ? cantidadReal : undefined,
            tipoPeriodo: PERIODOS_LIBRES || tipo_periodo === 'mensual' ? 'mensual' : 'catorcena',
          });
          if (autoRes) {
            console.log(`[circuitos] solicitudCara ${solicitudCara.id} auto-reservó ${autoRes.reservadas} inventarios`);
          }
          */
        }

        // Propagate RT auth state to BF pairs within each grupo_rt_bf
        const gruposProcessed = new Set<number>();
        for (const created of createdCaras) {
          if (!created.grupo_rt_bf || gruposProcessed.has(created.grupo_rt_bf)) continue;
          gruposProcessed.add(created.grupo_rt_bf);
          const artUp = (created.articulo || '').toUpperCase();
          if (!artUp.startsWith('BF') && !artUp.startsWith('CF')) {
            // This is the RT row — propagate its auth to the BF pair
            const bfPair = createdCaras.find(c => c.grupo_rt_bf === created.grupo_rt_bf && c.id !== created.id);
            if (bfPair && (bfPair.autorizacion_dg !== created.autorizacion_dg || bfPair.autorizacion_dcm !== created.autorizacion_dcm)) {
              await tx.solicitudCaras.update({
                where: { id: bfPair.id },
                data: { autorizacion_dg: created.autorizacion_dg, autorizacion_dcm: created.autorizacion_dcm },
              });
              bfPair.autorizacion_dg = created.autorizacion_dg;
              bfPair.autorizacion_dcm = created.autorizacion_dcm;
            }
          }
        }

        // [Regla GLOBAL de paridad ELIMINADA] Antes: si el total de caras NO-digitales
        // de TODA la solicitud era impar, se mandaban todas las tradicionales a DCM.
        // La oddness se evalúa AHORA solo POR CIRCUITO en calcularEstadoAutorizacion
        // (renta + bonificación del par), igual que en propuestas/campañas. Ej: 69+1=70
        // = PAR → no va a DCM por impar.

        return {
          solicitud,
          propuesta,
          cotizacion,
          campania,
          caras: createdCaras,
        };
      }, {
        maxWait: 60000, // 60 seconds max wait to acquire transaction
        timeout: 120000, // 2 minutes for the transaction to complete
      });

      // Audit historial 'Creación de circuito' por cada cara creada (hueco previo al caso Oral B:
      // solicitudes.controller.create/update creaban caras completas sin pasar por registrarCaraNueva,
      // que solo se llamaba en propuestas/campanas.controller.createCara — ese se dispara solo con
      // circuitos shell '0 caras'. Las caras COMPLETAS que entran por este path quedaban silenciosas).
      try {
        const { registrarCaraNueva } = await import('../utils/historialCaras');
        for (const cara of result.caras) {
          await registrarCaraNueva(result.propuesta.id, 'solicitud', userName, cara.id);
        }
      } catch (err) {
        console.error('[audit creación de circuito solicitud.create] fallo:', err);
      }

      // Demo: "Crear propuesta" (ya no hay vista de cotizaciones). La propuesta
      // queda visible de una vez y se reservan las caras elegidas por circuito.
      const crearPropuesta = req.body?.crear_propuesta === true;
      let seleccionInfo: Awaited<ReturnType<typeof reservarSelecciones>> | undefined;
      if (crearPropuesta) {
        try {
          await prisma.solicitud.update({ where: { id: result.solicitud.id }, data: { status: 'Atendida' } });
          result.solicitud.status = 'Atendida';
        } catch (err) {
          console.error('[create] marcar solicitud atendida falló (no-blocking):', err);
        }
      }
      if (seleccionPorCara.size > 0) {
        try {
          seleccionInfo = await reservarSelecciones(result.propuesta.id, result.propuesta.cliente_id, seleccionPorCara);
        } catch (err) {
          console.error('[create] reservar selección falló (no-blocking):', err);
        }
      }

      // Verificar caras pendientes de autorización (no debe bloquear la respuesta)
      let autorizacionInfo: { tienePendientes: boolean; pendientesDg: any[]; pendientesDcm: any[] } = { tienePendientes: false, pendientesDg: [], pendientesDcm: [] };
      try {
        autorizacionInfo = await verificarCarasPendientes(result.propuesta.id.toString());
        console.log('[create] Verificando pendientes después de transacción:', autorizacionInfo);
      } catch (err) {
        console.error('[create] Error verificando pendientes (no-blocking):', err);
      }

      // Ligar pruebas de color pre-existentes de la propuesta al campania_id
      // recién creado. Feedback Jos 2026-09-25: las pruebas hechas desde
      // propuesta deben aparecer también en el gestor de artes de la campaña.
      try {
        const { vincularPruebasConCampania } = await import('../services/pruebasColor.service');
        const vinculadas = await vincularPruebasConCampania(result.propuesta.id, result.campania.id);
        if (vinculadas > 0) {
          console.log(`[create] ${vinculadas} prueba(s) de color vinculadas a campaña #${result.campania.id}`);
        }
      } catch (err) {
        console.error('[create] vincularPruebasConCampania falló (no-blocking):', err);
      }

      // Crear tareas de autorización ANTES de responder, dentro del ciclo de
      // vida del request, con reintentos. Antes esto corría DESPUÉS de res.json
      // (fire-and-forget) y se perdía si el proceso se reciclaba o la conexión
      // parpadeaba justo después de responder → tareas huérfanas para DG/DCM
      // (caso 80875 Aldonza / 80876 Leonor). Si aun con reintentos falla, el
      // cron de madrugada (depurarTareasAutorizacionResueltas) lo repara.
      if (autorizacionInfo.tienePendientes && userId) {
        const MAX_INTENTOS = 3;
        for (let intento = 1; intento <= MAX_INTENTOS; intento++) {
          try {
            await crearTareasAutorizacion(
              result.solicitud.id,
              result.propuesta.id,
              userId,
              userName,
              autorizacionInfo.pendientesDg,
              autorizacionInfo.pendientesDcm
            );
            break;
          } catch (err) {
            console.error(`[create] Error creando tareas autorización (intento ${intento}/${MAX_INTENTOS}):`, err);
            if (intento < MAX_INTENTOS) {
              await new Promise(r => setTimeout(r, 1000 * intento));
            } else {
              console.error('[create] FALLO definitivo creando tareas; el cron de madrugada reparará el huérfano');
            }
          }
        }
      }

      // "Crear disponibilidad" (botón de Propuestas): la cotización se crea con el
      // mismo flujo, pero la propuesta nace atendida y con el switch de
      // disponibilidad encendido. Si hay autorizaciones pendientes, se queda como
      // cualquier cotización hasta que se autoricen (el switch ya queda listo).
      const crearDisponibilidad = req.body?.crear_disponibilidad === true;
      let disponibilidadInfo: { activa: boolean; atendida: boolean } | undefined;
      if (crearDisponibilidad) {
        try {
          const { nuevoToken } = await import('../services/disponibilidad.service');
          await prisma.propuesta_disponibilidad.upsert({
            where: { propuesta_id: result.propuesta.id },
            create: { propuesta_id: result.propuesta.id, token: nuevoToken(), activo: true, origen: 'directo', created_by: userId ?? null },
            update: { activo: true, origen: 'directo' },
          });
          let atendida = false;
          if (!autorizacionInfo.tienePendientes) {
            await prisma.solicitud.update({ where: { id: result.solicitud.id }, data: { status: 'Atendida' } });
            result.solicitud.status = 'Atendida';
            atendida = true;
          }
          disponibilidadInfo = { activa: true, atendida };
        } catch (err) {
          console.error('[create] crear_disponibilidad falló (no-blocking):', err);
        }
      }

      // La propuesta nueva debe verse ya en Propuestas (el listado cachea 2 min).
      if (crearPropuesta || crearDisponibilidad) {
        cache.deletePattern('propuestas:list:');
        cache.deletePattern('propuestas:stats:');
      }

      // Build message with authorization info
      let mensaje = crearDisponibilidad
        ? (disponibilidadInfo?.atendida
          ? `Disponibilidad creada: propuesta #${result.propuesta.id} con el switch de disponibilidad encendido.`
          : `Disponibilidad creada (propuesta #${result.propuesta.id}). Pasará a Propuestas cuando se autoricen sus circuitos.`)
        : crearPropuesta
          ? `Propuesta #${result.propuesta.id} creada${seleccionInfo ? ` con ${seleccionInfo.reduce((n, r) => n + r.reservadas, 0)} caras reservadas` : ''}.`
          : 'Cotización creada exitosamente';
      if (autorizacionInfo.tienePendientes) {
        const totalPendientes = autorizacionInfo.pendientesDg.length + autorizacionInfo.pendientesDcm.length;
        mensaje = crearDisponibilidad
          ? `Disponibilidad creada. ${totalPendientes} circuito(s) requieren autorización antes de pasar a Propuestas.`
          : `Cotización creada. ${totalPendientes} circuito(s) requieren autorización.`;
      }

      // SIEMPRE enviar respuesta exitosa si la transacción commiteó
      res.status(201).json({
        success: true,
        data: result,
        message: mensaje,
        autorizacion: autorizacionInfo,
        disponibilidad: disponibilidadInfo,
        seleccion: seleccionInfo,
      });

      // Asegurar que solicitud.presupuesto quede sincronizado con la suma real
      // de caras (Jos 2026-11-10, ticket #516). El flujo normal ya calcula
      // `presupuesto: presupuesto || totalInversion` al insertar la solicitud,
      // pero si el front manda un presupuesto distinto al total (ej. el valor
      // tecleado por el asesor en el modal), queda guardado algo distinto a la
      // suma real. Este fire-and-forget la re-suma al final para blindar.
      void recalcularPresupuestoSolicitud(result.solicitud.id);

      // Emitir eventos WebSocket (siempre, independiente de lógica post-transacción)
      emitToSolicitudes(SOCKET_EVENTS.SOLICITUD_CREADA, {
        solicitud: result.solicitud,
        propuesta: result.propuesta,
        campania: result.campania,
        usuario: userName,
      });
      emitToCampanas(SOCKET_EVENTS.CAMPANA_CREADA, {
        campania: result.campania,
        usuario: userName,
      });
      emitToDashboard(SOCKET_EVENTS.DASHBOARD_UPDATED, { tipo: 'solicitud', accion: 'creada' });
      emitToAll(SOCKET_EVENTS.TAREA_CREADA, {
        solicitudId: result.solicitud.id,
        campanaId: result.campania.id,
        usuario: userName,
      });

      // (Las tareas de autorización ya se crearon ARRIBA, antes de res.json,
      // dentro del ciclo de vida del request. Ya no se hace fire-and-forget.)

      // Lógica post-respuesta: correo electrónico (no bloquea al usuario)
      try {
        const catorcenaInicio = await prisma.catorcenas.findFirst({
          where: {
            fecha_inicio: { lte: new Date(fecha_inicio) },
            fecha_fin: { gte: new Date(fecha_inicio) },
          },
        });
        const catorcenaFin = await prisma.catorcenas.findFirst({
          where: {
            fecha_inicio: { lte: new Date(fecha_fin) },
            fecha_fin: { gte: new Date(fecha_fin) },
          },
        });

        const periodoInicioStr = PERIODOS_LIBRES ? fechaCorta(fecha_inicio) : catorcenaInicio
          ? `Cat ${catorcenaInicio.numero_catorcena} - ${catorcenaInicio.a_o}`
          : null;
        const periodoFinStr = PERIODOS_LIBRES ? fechaCorta(fecha_fin) : catorcenaFin
          ? `Cat ${catorcenaFin.numero_catorcena} - ${catorcenaFin.a_o}`
          : null;

        if (userId) {
          const creadorConEmail = await prisma.usuario.findUnique({
            where: { id: userId },
            select: { correo_electronico: true },
          });

          if (creadorConEmail?.correo_electronico
              && await correoPermitido(userId, 'tarea', 'Seguimiento')) {
            enviarCorreoTarea(
              result.solicitud.id,
              nombre_campania,
              `Dar seguimiento a cotización: ${nombre_campania}`,
              new Date(fecha_fin),
              creadorConEmail.correo_electronico,
              userName,
              {
                cliente: razon_social,
                producto: producto_nombre,
                creador: userName,
                periodoInicio: periodoInicioStr || undefined,
                periodoFin: periodoFinStr || undefined,
                idSolicitud: result.solicitud.id,
              }
            ).catch(err => console.error('Error enviando correo:', err));
          }
        }
      } catch (err) {
        console.error('[create] Error obteniendo catorcenas/enviando correo (no-blocking):', err);
      }
    } catch (error) {
      console.error('Error creating solicitud:', error);
      const message = error instanceof Error ? error.message : 'Error al crear cotización';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Add comment to solicitud
  async addComment(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { comentario } = req.body;
      const userId = req.user?.userId;
      // Get user name from database if not in token
      let userName = req.user?.nombre;
      if (!userName && userId) {
        const user = await prisma.usuario.findUnique({ where: { id: userId }, select: { nombre: true } });
        userName = user?.nombre || 'Usuario';
      }
      userName = userName || 'Usuario';

      if (!userId) {
        res.status(401).json({ success: false, error: 'No autorizado' });
        return;
      }

      // Get solicitud and its campania_id
      const solicitud = await prisma.solicitud.findFirst({
        where: { id: parseInt(id), deleted_at: null },
      });

      if (!solicitud) {
        res.status(404).json({ success: false, error: 'Cotización no encontrada' });
        return;
      }

      // Get campania_id from propuesta -> cotizacion -> campania
      const propuesta = await prisma.propuesta.findFirst({
        where: { solicitud_id: solicitud.id, deleted_at: null },
      });
      const cotizacion = propuesta ? await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuesta.id },
      }) : null;
      const campania = cotizacion ? await prisma.campania.findFirst({
        where: { cotizacion_id: cotizacion.id },
      }) : null;

      const newComment = await prisma.comentarios.create({
        data: {
          autor_id: userId,
          comentario,
          creado_en: new Date(),
          campania_id: campania?.id || 0,
          solicitud_id: solicitud.id,
          origen: 'solicitud',
        },
      });

      // Crear notificaciones para todos los involucrados (excepto el autor)
      const nombreSolicitud = solicitud.razon_social || solicitud.marca_nombre || 'Sin nombre';
      const tituloNotificacion = `Nuevo comentario en cotización #${solicitud.id} - ${nombreSolicitud}`;
      const descripcionNotificacion = `${userName} comentó: ${comentario.substring(0, 100)}${comentario.length > 100 ? '...' : ''}`;

      // Recopilar todos los involucrados (sin duplicados, excluyendo al autor)
      const involucrados = new Set<number>();

      // Agregar usuarios asignados
      if (solicitud.id_asignado) {
        solicitud.id_asignado.split(',').forEach(id => {
          const parsed = parseInt(id.trim());
          if (!isNaN(parsed) && parsed !== userId) {
            involucrados.add(parsed);
          }
        });
      }

      // Agregar creador de la solicitud
      if (solicitud.usuario_id && solicitud.usuario_id !== userId) {
        involucrados.add(solicitud.usuario_id);
      }

      // Crear una notificación para cada involucrado — cada una en su propio
      // try/catch (Promise.allSettled) para que un fallo no rompa las demas.
      // Esto cierra el caso de fallos silenciosos en los que el for-await
      // se cortaba en el primer error.
      const now = new Date();
      const fechaFin = new Date(now.getTime() + 24 * 60 * 60 * 1000); // +1 día

      const resultados = await Promise.allSettled(
        Array.from(involucrados).map(responsableId =>
          prisma.tareas.create({
            data: {
              titulo: tituloNotificacion,
              descripcion: descripcionNotificacion,
              tipo: 'Notificación',
              categoria: 'comentario',
              estatus: 'Pendiente',
              id_responsable: responsableId,
              id_solicitud: solicitud.id.toString(),
              id_propuesta: propuesta?.id?.toString() || '',
              campania_id: campania?.id || null,
              fecha_inicio: now,
              fecha_fin: fechaFin,
              responsable: '',
              asignado: userName,
              id_asignado: userId.toString(),
            },
          })
        )
      );
      const notifsCreadas = resultados.filter(r => r.status === 'fulfilled').length;
      const notifsFalladas = resultados.length - notifsCreadas;
      if (notifsFalladas > 0) {
        console.error(`solicitudes.addComment: ${notifsFalladas}/${resultados.length} notifs fallaron en solicitud ${solicitud.id}`,
          resultados.filter(r => r.status === 'rejected').map((r: any) => r.reason?.message));
      }
      console.log(`solicitudes.addComment[sol=${solicitud.id}]: notifs ${notifsCreadas} creadas, ${notifsFalladas} falladas, ${involucrados.size} involucrados`);

      // Refrescar la bitácora abierta del detalle de la solicitud en vivo.
      emitToSolicitud(solicitud.id, SOCKET_EVENTS.SOLICITUD_ACTUALIZADA, { solicitudId: solicitud.id });

      res.json({
        success: true,
        data: {
          ...newComment,
          autor_nombre: userName,
        },
      });
      // Enviar correo
      const usuariosNotificar = await prisma.usuario.findMany({
        where: { id: { in: Array.from(involucrados) } },
        select: { id: true, correo_electronico: true, nombre: true },
      });

      for (const usuario of usuariosNotificar) {
        if (usuario.correo_electronico && await correoPermitido(usuario.id, 'notificacion', 'comentario')) {
          enviarCorreoNotificacion(
            solicitud.id,
            tituloNotificacion,
            descripcionNotificacion,
            usuario.correo_electronico,
            usuario.nombre,
            {
              accion: 'Nuevo comentario',
              usuario: userName,
              cliente: nombreSolicitud,
            }
          ).catch(err => console.error('Error enviando correo notificación:', err));
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al agregar comentario';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Get comments for solicitud
  async getComments(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      const comentarios = await prisma.comentarios.findMany({
        where: { solicitud_id: parseInt(id) },
        orderBy: { creado_en: 'desc' },
      });

      // Get autor names and photos
      const autorIds = [...new Set(comentarios.map(c => c.autor_id))];
      const autores = await prisma.usuario.findMany({
        where: { id: { in: autorIds } },
        select: { id: true, nombre: true, foto_perfil: true },
      });
      const autoresMap = new Map(autores.map(a => [a.id, { nombre: a.nombre, foto_perfil: a.foto_perfil }]));

      const comentariosWithAuthor = comentarios.map(c => ({
        ...c,
        autor_nombre: autoresMap.get(c.autor_id)?.nombre || 'Usuario desconocido',
        autor_foto: autoresMap.get(c.autor_id)?.foto_perfil || null,
      }));

      res.json({
        success: true,
        data: comentariosWithAuthor,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener comentarios';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Atender solicitud (change status to Atendida and create tasks)
  async atender(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { asignados } = req.body as { asignados?: { id: number; nombre: string }[] };
      const userId = req.user?.userId;
      // Get user name from database if not in token
      let userName = req.user?.nombre;
      if (!userName && userId) {
        const user = await prisma.usuario.findUnique({ where: { id: userId }, select: { nombre: true } });
        userName = user?.nombre || 'Usuario';
      }
      userName = userName || 'Usuario';

      // Process asignados - convert to strings for storage
      const asignadoNombres = asignados?.map(a => a.nombre).join(', ') || '';
      const asignadoIds = asignados?.map(a => a.id.toString()).join(', ') || '';

      if (!userId) {
        res.status(401).json({ success: false, error: 'No autorizado' });
        return;
      }

      const solicitud = await prisma.solicitud.findFirst({
        where: { id: parseInt(id), deleted_at: null },
      });

      if (!solicitud) {
        res.status(404).json({ success: false, error: 'Cotización no encontrada' });
        return;
      }

      if (solicitud.status !== 'Aprobada') {
        res.status(400).json({ success: false, error: 'Solo se pueden atender cotizaciones aprobadas' });
        return;
      }

      // Defensa en profundidad: aunque updateStatus ya bloquea Aprobada con pendientes,
      // re-verificamos aquí por si la solicitud llegó a este estado por otra vía.
      {
        const auth = await verificarCarasPendientes(solicitud.id.toString());
        if (auth.tienePendientes) {
          const partes: string[] = [];
          if (auth.pendientesDg.length > 0) partes.push(`${auth.pendientesDg.length} pendiente(s) de Dirección General`);
          if (auth.pendientesDcm.length > 0) partes.push(`${auth.pendientesDcm.length} pendiente(s) de Dirección Comercial`);
          res.status(400).json({
            success: false,
            error: `No se puede atender la cotización mientras existan autorizaciones pendientes (${partes.join(' y ')}).`,
            autorizacion: { pendientesDg: auth.pendientesDg.length, pendientesDcm: auth.pendientesDcm.length },
          });
          return;
        }
      }

      // Bloqueo si existe CUALQUIER circuito rechazado o en correccion por DG/DCM.
      // Feedback 2026-08-13: los circuitos enviados a correccion desde el filtro
      // DG/DCM tambien deben bloquear el avance, no solo los rechazados.
      {
        const rech = await verificarCarasRechazadas(solicitud.id.toString());
        if (rech.tieneRechazadas) {
          const totalRech = rech.rechazadasDg.length + rech.rechazadasDcm.length;
          const totalCorr = rech.correccionDg.length + rech.correccionDcm.length;
          const partesEstado: string[] = [];
          if (totalRech > 0) {
            const detalle: string[] = [];
            if (rech.rechazadasDg.length > 0) detalle.push(`${rech.rechazadasDg.length} por DG`);
            if (rech.rechazadasDcm.length > 0) detalle.push(`${rech.rechazadasDcm.length} por DCM`);
            partesEstado.push(`${totalRech} rechazado(s) (${detalle.join(', ')})`);
          }
          if (totalCorr > 0) {
            const detalle: string[] = [];
            if (rech.correccionDg.length > 0) detalle.push(`${rech.correccionDg.length} por DG`);
            if (rech.correccionDcm.length > 0) detalle.push(`${rech.correccionDcm.length} por DCM`);
            partesEstado.push(`${totalCorr} en correccion (${detalle.join(', ')})`);
          }
          res.status(400).json({
            success: false,
            error: `No se puede atender: hay circuitos que impiden el avance — ${partesEstado.join(' y ')}. Corrigelos o quitalos antes de continuar.`,
            autorizacion: {
              rechazadasDg: rech.rechazadasDg.length,
              rechazadasDcm: rech.rechazadasDcm.length,
              correccionDg: rech.correccionDg.length,
              correccionDcm: rech.correccionDcm.length,
            },
          });
          return;
        }
      }

      // Get propuesta
      const propuesta = await prisma.propuesta.findFirst({
        where: { solicitud_id: solicitud.id, deleted_at: null },
      });

      // Get cotizacion
      const cotizacion = propuesta ? await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuesta.id },
      }) : null;

      // Declarar involucrados ANTES de la transacción para usarlos después
      const involucrados = new Set<number>();

      // Agregar creador de la solicitud
      if (solicitud.usuario_id && solicitud.usuario_id !== userId) {
        involucrados.add(solicitud.usuario_id);
      }

      // Agregar usuarios asignados
      if (solicitud.id_asignado) {
        solicitud.id_asignado.split(',').forEach(idStr => {
          const parsed = parseInt(idStr.trim());
          if (!isNaN(parsed) && parsed !== userId) {
            involucrados.add(parsed);
          }
        });
      }

      await prisma.$transaction(async (tx) => {
        // Update solicitud status
        await tx.solicitud.update({
          where: { id: solicitud.id },
          data: { status: 'Atendida' },
        });

        // Update propuesta status and asignados
        if (propuesta) {
          await tx.propuesta.update({
            where: { id: propuesta.id },
            data: {
              status: 'Abierto',
              // Update asignados if provided, otherwise keep existing
              ...(asignados && asignados.length > 0 ? {
                asignado: asignadoNombres,
                id_asignado: asignadoIds,
              } : {}),
            },
          });
        }

        // Update existing tareas to "Atendido"
        await tx.tareas.updateMany({
          where: { id_solicitud: solicitud.id.toString() },
          data: { estatus: 'Atendido' },
        });

        // Create new tareas after attending and seguimiento de propuesta
        if (propuesta) {
          const cotizacionData = await tx.cotizacion.findFirst({
            where: { id_propuesta: propuesta.id },
          });
          const campaniaData = await tx.campania.findFirst({
            where: { cotizacion_id: cotizacionData?.id },
          });
          const ahoraMx = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
          const fechaFinMx = new Date(ahoraMx);
          fechaFinMx.setDate(fechaFinMx.getDate() + 7);

          // Seguimiento Propuesta (asignado ORIGINAL )
          const asignadoOriginal = solicitud.usuario_id || userId;
          const nombreAsignadoOriginal = solicitud.nombre_usuario || userName || '';

          await tx.tareas.create({
            data: {
              fecha_inicio: ahoraMx,
              fecha_fin: fechaFinMx,
              tipo: 'Seguimiento Propuesta',
              responsable: nombreAsignadoOriginal,
              id_responsable: asignadoOriginal,
              asignado: nombreAsignadoOriginal,
              id_asignado: asignadoOriginal.toString(),
              estatus: 'Pendiente',
              descripcion: `Dar seguimiento a la propuesta: ${cotizacionData?.nombre_campania || ''}`,
              titulo: `Seguimiento Propuesta`,
              id_propuesta: propuesta.id.toString(),
              id_solicitud: solicitud.id.toString(),
              campania_id: campaniaData?.id || null,
            },
          });

          // Atender Propuesta 
          const nuevosAsignadosIds = asignados && asignados.length > 0 
            ? asignados.map((a: { id: number }) => a.id)
            : [];

          let usuariosTrafico: { id: number; nombre: string; correo_electronico: string | null }[] = [];

          // Construir condición de exclusión solo si hay creador
          const excludeCreator = solicitud.usuario_id ? { not: solicitud.usuario_id } : {};

          if (nuevosAsignadosIds.length === 0) {
            usuariosTrafico = await tx.usuario.findMany({
              where: {
                OR: [
                  { puesto: { contains: 'Tráfico' } },
                  { puesto: { contains: 'Trafico' } },
                  { area: { contains: 'Tráfico' } },
                  { area: { contains: 'Trafico' } }
                ],
                ...(solicitud.usuario_id ? { id: { not: solicitud.usuario_id } } : {}),
                deleted_at: null,
                // Coordinador de Diseño nunca recibe "Atender Propuesta".
                NOT: { user_role: 'Coordinador de Diseño' }
              },
              select: { id: true, nombre: true, correo_electronico: true }
            });
          } else {
            // Si hay asignados específicos, filtrar al creador manualmente después del query
            const usuariosTraficoRaw = await tx.usuario.findMany({
              where: {
                id: { in: nuevosAsignadosIds },
                deleted_at: null,
                NOT: { user_role: 'Coordinador de Diseño' }
              },
              select: { id: true, nombre: true, correo_electronico: true }
            });

            // Filtrar al creador si existe
            usuariosTrafico = solicitud.usuario_id
              ? usuariosTraficoRaw.filter(u => u.id !== solicitud.usuario_id)
              : usuariosTraficoRaw;
          }

          //  tarea para usuario de Tráfico
          for (const usuarioTrafico of usuariosTrafico) {
            await tx.tareas.create({
              data: {
                fecha_inicio: ahoraMx,
                fecha_fin: fechaFinMx,
                tipo: 'Atender Propuesta',
                responsable: usuarioTrafico.nombre,
                id_responsable: usuarioTrafico.id,
                asignado: usuarioTrafico.nombre,
                id_asignado: usuarioTrafico.id.toString(),
                estatus: 'Pendiente',
                descripcion: `Atender propuesta: ${cotizacionData?.nombre_campania || ''}`,
                titulo: `Atender Propuesta`,
                id_propuesta: propuesta.id.toString(),
                id_solicitud: solicitud.id.toString(),
                campania_id: campaniaData?.id || null,
              },
            });
          }

          // Seguimiento Propuesta para Analistas de Servicio al Cliente.
          // Antes solo el creador y Trafico recibian tarea al atender la solicitud;
          // los Analistas quedaban fuera del flujo hasta que la propuesta pasaba a
          // Ventas y se convertia en campania (ahi recien les llegaba Seguimiento
          // Campania). Ahora se les asigna desde este pase para que participen y
          // reciban la notificacion de propuesta nueva.
          const analistas = await tx.usuario.findMany({
            where: {
              puesto: 'Analista de Servicio al Cliente',
              deleted_at: null,
              ...(solicitud.usuario_id ? { id: { not: solicitud.usuario_id } } : {}),
            },
            select: { id: true, nombre: true },
          });
          for (const analista of analistas) {
            await tx.tareas.create({
              data: {
                fecha_inicio: ahoraMx,
                fecha_fin: fechaFinMx,
                tipo: 'Seguimiento Propuesta',
                responsable: analista.nombre,
                id_responsable: analista.id,
                asignado: analista.nombre,
                id_asignado: analista.id.toString(),
                estatus: 'Pendiente',
                descripcion: `Dar seguimiento a la propuesta: ${cotizacionData?.nombre_campania || ''}`,
                titulo: `Seguimiento Propuesta`,
                id_propuesta: propuesta.id.toString(),
                id_solicitud: solicitud.id.toString(),
                campania_id: campaniaData?.id || null,
              },
            });
          }

          // Agregar Analistas al id_asignado de la propuesta sin duplicar lo que ya
          // tiene (puede traer Trafico + creador segun seleccion del modal). Asi el
          // pase a Ventas los conserva (el front filtra Trafico y mantiene los que
          // tengan puesto permitido, incluido Analista de Servicio al Cliente).
          if (analistas.length > 0) {
            const current = propuesta.id_asignado || '';
            const currentIds = new Set(
              current.split(',').map(s => s.trim()).filter(Boolean)
            );
            const currentNombres = (propuesta.asignado || '')
              .split(',')
              .map(s => s.trim())
              .filter(Boolean);
            const nuevosIds: string[] = [];
            const nuevosNombres: string[] = [];
            for (const a of analistas) {
              const idStr = a.id.toString();
              if (!currentIds.has(idStr)) {
                nuevosIds.push(idStr);
                nuevosNombres.push(a.nombre);
                currentIds.add(idStr);
              }
            }
            if (nuevosIds.length > 0) {
              const mergedIds = [...current.split(',').map(s => s.trim()).filter(Boolean), ...nuevosIds].join(',');
              const mergedNombres = [...currentNombres, ...nuevosNombres].join(', ');
              await tx.propuesta.update({
                where: { id: propuesta.id },
                data: { id_asignado: mergedIds, asignado: mergedNombres },
              });
            }
          }
        }

        // Create historial for solicitud
        await tx.historial.create({
          data: {
            tipo: 'Solicitud',
            ref_id: solicitud.id,
            accion: 'Activación',
            fecha_hora: new Date(),
            detalles: 'Se ha atendido la cotización.',
          },
        });

        // Create historial for propuesta
        if (propuesta) {
          await tx.historial.create({
            data: {
              tipo: 'Propuesta',
              ref_id: propuesta.id,
              accion: 'Inicio',
              fecha_hora: new Date(),
              detalles: 'Se ha creado la propuesta.',
            },
          });
        }

        // Crear notificación para cada involucrado
        const now = new Date();
        for (const responsableId of involucrados) {
          await tx.tareas.create({
            data: {
              titulo: 'Cotización atendida',
              descripcion: `La cotización "${solicitud.descripcion || solicitud.id}" ha sido atendida por ${userName}`,
              tipo: 'Notificación',
              estatus: 'Pendiente',
              id_responsable: responsableId,
              asignado: userName,
              id_asignado: userId.toString(),
              id_solicitud: solicitud.id.toString(),
              id_propuesta: propuesta?.id.toString() || '',
              fecha_inicio: now,
              fecha_fin: now,
            },
          });
        }
      }, { timeout: 30000 });

      // Re-crear tareas de Autorización a nivel propuesta si quedaron caras pendientes
      // tras la conversión solicitud→propuesta. La tx anterior cerró todas las tareas
      // del id_solicitud (incluyendo Autorización Pendiente sin aprobar), por lo que sin
      // este bloque las caras quedarían en pendiente sin tarea visible para DG/DCM.
      if (propuesta) {
        try {
          const autorizacion = await verificarCarasPendientes(propuesta.id.toString());
          if (autorizacion.tienePendientes) {
            await crearTareasAutorizacion(
              solicitud.id,
              propuesta.id,
              userId,
              userName,
              autorizacion.pendientesDg,
              autorizacion.pendientesDcm,
              'propuesta'
            );
          }
        } catch (err) {
          console.error('[atender] Error replicando tareas de autorización a propuesta:', err);
        }
      }

      // Obtener catorcenas para el correo
      const cotizacionData = cotizacion || await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuesta?.id },
      });
      const fechaFin = cotizacionData?.fecha_fin || solicitud.fecha || new Date();

      const catorcenaInicio = cotizacionData?.fecha_inicio ? await prisma.catorcenas.findFirst({
        where: {
          fecha_inicio: { lte: cotizacionData.fecha_inicio },
          fecha_fin: { gte: cotizacionData.fecha_inicio },
        },
      }) : null;

      const catorcenaFin = await prisma.catorcenas.findFirst({
        where: {
          fecha_inicio: { lte: fechaFin },
          fecha_fin: { gte: fechaFin },
        },
      });

      const periodoInicioStr = PERIODOS_LIBRES ? fechaCorta(cotizacionData?.fecha_inicio) : catorcenaInicio 
        ? `Cat ${catorcenaInicio.numero_catorcena} - ${catorcenaInicio.a_o}` 
        : undefined;
      const periodoFinStr = PERIODOS_LIBRES ? fechaCorta(fechaFin) : catorcenaFin 
        ? `Cat ${catorcenaFin.numero_catorcena} - ${catorcenaFin.a_o}` 
        : undefined;

      // Enviar correo al creador (Seguimiento Propuesta)
      const asignadoOriginal = solicitud.usuario_id || userId;
      const nombreAsignadoOriginal = solicitud.nombre_usuario || userName || '';

      if (asignadoOriginal) {
        const creador = await prisma.usuario.findUnique({
          where: { id: asignadoOriginal },
          select: { correo_electronico: true, nombre: true },
        });

        if (creador?.correo_electronico
            && await correoPermitido(asignadoOriginal, 'tarea', 'Seguimiento')) {
          enviarCorreoTarea(
            solicitud.id,
            cotizacionData?.nombre_campania || '',
            `Dar seguimiento a la propuesta: ${cotizacionData?.nombre_campania || ''}`,
            fechaFin,
            creador.correo_electronico,
            nombreAsignadoOriginal,
            {
              cliente: solicitud?.razon_social || undefined,
              producto: solicitud?.producto_nombre || undefined,
              creador: userName,
              periodoInicio: periodoInicioStr,
              periodoFin: periodoFinStr,
              idPropuesta: propuesta?.id || undefined,
            },
            `${APP_URL}/propuestas?viewId=${propuesta?.id || ''}`
          ).catch(err => console.error('Error enviando correo:', err));
        }
      }

      // Enviar correo a usuarios de Tráfico (Atender Propuesta)
      const nuevosAsignadosIds = asignados && asignados.length > 0 
        ? asignados.map((a: { id: number }) => a.id)
        : [];

      let usuariosTrafico: { id: number; nombre: string; correo_electronico: string | null }[] = [];

      if (nuevosAsignadosIds.length === 0) {
        usuariosTrafico = await prisma.usuario.findMany({
          where: {
            OR: [
              { puesto: { contains: 'Tráfico' } },
              { puesto: { contains: 'Trafico' } },
              { area: { contains: 'Tráfico' } },
              { area: { contains: 'Trafico' } }
            ],
            ...(solicitud.usuario_id ? { id: { not: solicitud.usuario_id } } : {}),
            deleted_at: null,
          },
          select: { id: true, nombre: true, correo_electronico: true }
        });
      } else {
        const usuariosTraficoRaw = await prisma.usuario.findMany({
          where: {
            id: { in: nuevosAsignadosIds },
            deleted_at: null,
          },
          select: { id: true, nombre: true, correo_electronico: true }
        });

        // Filtrar al creador si existe
        usuariosTrafico = solicitud.usuario_id
          ? usuariosTraficoRaw.filter(u => u.id !== solicitud.usuario_id)
          : usuariosTraficoRaw;
      }

      for (const usuarioTrafico of usuariosTrafico) {
        if (usuarioTrafico.correo_electronico
            && await correoPermitido(usuarioTrafico.id, 'tarea', 'Seguimiento')) {
          enviarCorreoTarea(
            solicitud.id,
            cotizacionData?.nombre_campania || '',
            `Atender propuesta: ${cotizacionData?.nombre_campania || ''}`,
            fechaFin,
            usuarioTrafico.correo_electronico,
            usuarioTrafico.nombre,
            {
              cliente: solicitud?.razon_social || undefined,
              producto: solicitud?.producto_nombre || undefined,
              creador: userName,
              periodoInicio: periodoInicioStr,
              periodoFin: periodoFinStr,
              idPropuesta: propuesta?.id || undefined,
            },
            `${APP_URL}/propuestas?viewId=${propuesta?.id || ''}`
          ).catch(err => console.error('Error enviando correo:', err));
        }
      }



      res.json({
        success: true,
        message: 'Cotización atendida exitosamente',
      });
      // Enviar correo
      const usuariosNotificar = await prisma.usuario.findMany({
        where: { id: { in: Array.from(involucrados) } },
        select: { id: true, correo_electronico: true, nombre: true },
      });

      for (const usuario of usuariosNotificar) {
        if (usuario.correo_electronico && await correoPermitido(usuario.id, 'notificacion', 'cambio_estatus')) {
          enviarCorreoNotificacion(
            solicitud.id,
            'Cotización atendida',
            `La cotización "${solicitud.descripcion || solicitud.id}" ha sido atendida por ${userName}`,
            usuario.correo_electronico,
            usuario.nombre,
            {
              accion: 'Atendida',
              usuario: userName,
            }
          ).catch(err => console.error('Error enviando correo notificación:', err));
        }
      }
    } catch (error) {
      console.error('Error atendiendo solicitud:', error);
      const message = error instanceof Error ? error.message : 'Error al atender cotización';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Update solicitud
  async update(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = req.user?.userId;
      // Get user name from database if not in token
      let userName = req.user?.nombre;
      if (!userName && userId) {
        const user = await prisma.usuario.findUnique({ where: { id: userId }, select: { nombre: true } });
        userName = user?.nombre || 'Usuario';
      }
      userName = userName || 'Usuario';

      const {
        cliente_id,
        cuic,
        razon_social,
        unidad_negocio,
        marca_id,
        marca_nombre,
        asesor,
        producto_id,
        producto_nombre,
        agencia,
        categoria_id,
        categoria_nombre,
        nombre_campania,
        descripcion,
        notas,
        presupuesto,
        articulo,
        asignados,
        fecha_inicio,
        fecha_fin,
        archivo,
        tipo_archivo,
        IMU,
        tipo_periodo,
        caras,
      } = req.body;

      // Validar fechas obligatorias.
      if (!fecha_inicio || !fecha_fin) {
        res.status(400).json({
          success: false,
          error: 'fecha_inicio y fecha_fin son obligatorios para actualizar la cotización',
        });
        return;
      }
      if (Array.isArray(caras) && caras.length > 0) {
        for (let i = 0; i < caras.length; i++) {
          const c = caras[i];
          if (!c.inicio_periodo || !c.fin_periodo) {
            res.status(400).json({
              success: false,
              error: `La cara ${i + 1} (${c.articulo || 'sin articulo'}) no tiene fecha inicio o fin de periodo. Define la catorcena/mes antes de guardar.`,
            });
            return;
          }
          // Validar tipo — sin esto el back defaulteaba a 'Tradicional' al
          // re-crear caras tras un rechazo y se reportaron casos de cambio
          // silencioso Digital→Tradicional (campaña 70739).
          if (!c.tipo || (c.tipo !== 'Digital' && c.tipo !== 'Tradicional')) {
            res.status(400).json({
              success: false,
              error: `La cara ${i + 1} (${c.articulo || 'sin articulo'}): el campo 'tipo' es obligatorio y debe ser 'Digital' o 'Tradicional'`,
            });
            return;
          }
        }
      }

      const solicitud = await prisma.solicitud.findFirst({
        where: { id: parseInt(id), deleted_at: null },
      });

      if (!solicitud) {
        res.status(404).json({ success: false, error: 'Cotización no encontrada' });
        return;
      }

      // Calculate totals from caras
      const totalCaras = caras.reduce((acc: number, c: { caras: number; bonificacion: number }) => acc + c.caras + (c.bonificacion || 0), 0);
      const totalBonificacion = caras.reduce((acc: number, c: { bonificacion: number }) => acc + (c.bonificacion || 0), 0);
      const totalInversion = caras.reduce((acc: number, c: { costo: number }) => acc + c.costo, 0);

      // Format asignados string
      const asignadosStr = asignados.map((a: { nombre: string }) => a.nombre).join(', ');
      const asignadosIds = asignados.map((a: { id: number }) => a.id).join(',');

      // Re-leer card_code/salesperson_code/sap_database desde cliente cuando se
      // actualiza la solicitud — evita el bug de desincronización cuando se
      // cambia el cliente_id/cuic pero los campos derivados quedan del cliente
      // anterior, rompiendo el POST a SAP (casos NESQUIK 70873, BONAFONT 80090).
      // Lookup por id primero, fallback por CUIC. Si nada encuentra, preserva
      // los valores actuales en la solicitud (no los borra).
      // El front a veces manda CUIC en cliente_id (SAPCuicItem no tiene id interno);
      // remapeamos a cliente.id real para no guardar el CUIC en cliente_id.
      let card_code_upd: string | null = solicitud.card_code;
      let salesperson_code_upd: number | null = solicitud.salesperson_code;
      let sap_database_upd: string | null = solicitud.sap_database;
      let cliente_id_upd: number = cliente_id ?? solicitud.cliente_id ?? 0;
      let clienteRowUpd: { id: number; card_code: string | null; salesperson_code: number | null; sap_database: string | null } | null = null;
      if (cliente_id) {
        clienteRowUpd = await prisma.cliente.findFirst({
          where: { id: cliente_id },
          select: { id: true, card_code: true, salesperson_code: true, sap_database: true },
        });
      }
      // No hacemos fallback por CUIC (puede duplicarse). El front resuelve a cliente.id antes.
      if (clienteRowUpd) {
        cliente_id_upd = clienteRowUpd.id;
        card_code_upd = clienteRowUpd.card_code ?? card_code_upd;
        salesperson_code_upd = clienteRowUpd.salesperson_code ?? salesperson_code_upd;
        sap_database_upd = clienteRowUpd.sap_database ?? sap_database_upd;
      } else if (cliente_id && Number(cliente_id) !== solicitud.cliente_id) {
        res.status(400).json({
          success: false,
          error: `cliente_id inválido (${cliente_id}). Debe ser un cliente.id existente.`,
        });
        return;
      }

      // Get existing propuesta
      const propuesta = await prisma.propuesta.findFirst({
        where: { solicitud_id: solicitud.id, deleted_at: null },
      });

      // Bloqueo: no permitir AGREGAR circuitos nuevos mientras la solicitud
      // tenga autorización de dirección pendiente (DG/DCM). Editar caras
      // existentes y metadatos sí se permite; solo se rechaza una adición neta
      // (llegan más circuitos que los guardados). El front ya bloquea el botón;
      // esto es el candado de servidor (no se puede saltar por API directa).
      if (AUTORIZACIONES_DIRECCION_HABILITADAS && propuesta && Array.isArray(caras)) {
        const carasActuales = await prisma.solicitudCaras.findMany({
          where: { idquote: propuesta.id.toString() },
          select: { autorizacion_dg: true, autorizacion_dcm: true },
        });
        const hayPendientes = carasActuales.some(
          c => c.autorizacion_dg === 'pendiente' || c.autorizacion_dcm === 'pendiente'
        );
        if (hayPendientes && caras.length > carasActuales.length) {
          res.status(409).json({
            success: false,
            error: 'No se puede agregar un circuito: la cotización tiene circuito(s) pendientes de autorización de dirección (DG/DCM). Espera la aprobación o rechazo antes de agregar nuevos.',
          });
          return;
        }
      }

      // Get existing cotizacion
      const cotizacion = propuesta ? await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuesta.id },
      }) : null;

      // Get existing campania
      const campania = cotizacion ? await prisma.campania.findFirst({
        where: { cotizacion_id: cotizacion.id },
      }) : null;

      // Resumen de cambios (se llena dentro de la tx) para reusar en el correo.
      let cambiosResumen = 'datos generales';

      // IDs de caras nuevas creadas en el bulk update, para auditar fuera del tx
      // (hueco previo al caso Oral B — estas caras nacian sin registro en historial).
      const nuevasCarasIds: number[] = [];
      // Snapshot ANTES de caras que se ACTUALIZAN en sitio (id estable), para
      // registrar los cambios (caras/inversion/tarifa/autorizacion…) fuera del tx.
      // Bug Jos: "cambié caras y el historial solo decía del presupuesto".
      const carasCambiadasBefore = new Map<number, import('../utils/historialCaras').CaraSnapshot>();

      await prisma.$transaction(async (tx) => {
        // Update solicitud
        await tx.solicitud.update({
          where: { id: solicitud.id },
          data: {
            descripcion,
            presupuesto: presupuesto || totalInversion,
            notas: notas || '',
            cliente_id: cliente_id_upd,
            asignado: asignadosStr,
            id_asignado: asignadosIds,
            cuic: cuic?.toString(),
            razon_social,
            unidad_negocio,
            marca_id,
            marca_nombre,
            asesor,
            producto_id,
            producto_nombre,
            agencia,
            categoria_id,
            categoria_nombre,
            IMU: IMU ? 1 : 0,
            archivo,
            tipo_archivo,
            card_code: card_code_upd,
            salesperson_code: salesperson_code_upd,
            sap_database: sap_database_upd,
          },
        });

        // Update propuesta if exists
        if (propuesta) {
          await tx.propuesta.update({
            where: { id: propuesta.id },
            data: {
              cliente_id: cliente_id_upd,
              descripcion,
              notas,
              asignado: asignadosStr,
              id_asignado: asignadosIds,
              inversion: totalInversion,
              precio: totalInversion,
              articulo,
            },
          });
        }

        // Update cotizacion if exists
        if (cotizacion) {
          await tx.cotizacion.update({
            where: { id: cotizacion.id },
            data: {
              clientes_id: cliente_id_upd,
              nombre_campania,
              numero_caras: totalCaras,
              fecha_inicio: new Date(fecha_inicio),
              fecha_fin: new Date(fecha_fin),
              frontal: caras.reduce((acc: number, c: { caras_flujo: number }) => acc + (c.caras_flujo || 0), 0),
              cruzada: caras.reduce((acc: number, c: { caras_contraflujo: number }) => acc + (c.caras_contraflujo || 0), 0),
              // Deduplicar NSE — antes concatenaba 1 por cada cara y propuestas con
            // muchas caras pasaban el límite → error P2000. Columna ya es TEXT
            // pero seguimos dedupeando para no inflar la BD con valores redundantes.
            nivel_socioeconomico: [...new Set(caras.map((c: { nivel_socioeconomico: string }) => (c.nivel_socioeconomico || '').trim()).filter(Boolean))].join(','),
              observaciones: notas || '',
              bonificacion: totalBonificacion,
              precio: totalInversion,
              contacto: asignadosStr,
              articulo,
              tipo_periodo: PERIODOS_LIBRES ? 'mensual' : (tipo_periodo || 'catorcena'),
            },
          });
        }

        // Update campania if exists
        if (campania) {
          await tx.campania.update({
            where: { id: campania.id },
            data: {
              cliente_id: cliente_id_upd,
              nombre: nombre_campania,
              fecha_inicio: new Date(fecha_inicio),
              fecha_fin: new Date(fecha_fin),
              total_caras: totalCaras.toString(),
              bonificacion: totalBonificacion,
              articulo,
            },
          });
        }

        // Diff-based upsert de caras (fix 2026-07-29): antes se hacía
        // "delete all + recreate", lo que borraba caras cuando el front (por
        // cualquier bug) omitía alguna del payload. Ejemplo real: solicitud
        // 81311 perdió las caras 16812 y 16813 en ediciones sucesivas.
        //
        // Ahora:
        //   - cara con `id` que existe en oldCaras -> UPDATE en sitio
        //   - cara con `id` no existente o sin `id` -> intenta match por clave
        //     natural (articulo+ciudad+formato+tipo+inicio_periodo). Si match
        //     con una old no reclamada, UPDATE; si no, CREATE.
        //   - oldCaras que ninguna incoming reclamó -> DELETE (con log al
        //     historial) y sus reservas se soft-delete.
        if (propuesta) {
          const oldCaras = await tx.solicitudCaras.findMany({
            where: { idquote: propuesta.id.toString() },
          });

          // Direcciones Aprobadas: mapa de caras VIEJAS por llave natural para
          // fallback cuando el front no manda id.
          const keyCaraAuth = (c: { articulo?: string | null; ciudad?: string | null; formato?: string | null; tipo?: string | null; inicio_periodo?: Date | string | null }) => {
            const ini = c.inicio_periodo ? new Date(c.inicio_periodo).toISOString().slice(0, 10) : '';
            return [c.articulo || '', c.ciudad || '', c.formato || '', c.tipo || '', ini].join('|');
          };
          const oldById = new Map<number, typeof oldCaras[number]>(oldCaras.map(c => [c.id, c]));
          const oldByKeyRemaining = new Map<string, typeof oldCaras>();
          for (const oc of oldCaras) {
            const k = keyCaraAuth(oc);
            if (!oldByKeyRemaining.has(k)) oldByKeyRemaining.set(k, []);
            oldByKeyRemaining.get(k)!.push(oc);
          }

          // Resolver match old<->incoming (por id primero, luego por clave)
          const claimedOldIds = new Set<number>();
          const carasToUpdate: Array<{ oldCara: typeof oldCaras[number]; cara: any }> = [];
          const carasToCreate: any[] = [];
          for (const cara of caras) {
            const incomingId = cara.id != null ? Number(cara.id) : NaN;
            let matched: typeof oldCaras[number] | undefined;
            if (!Number.isNaN(incomingId) && oldById.has(incomingId) && !claimedOldIds.has(incomingId)) {
              matched = oldById.get(incomingId);
            } else {
              const k = keyCaraAuth({ articulo: cara.articulo, ciudad: cara.ciudad, formato: cara.formato, tipo: cara.tipo, inicio_periodo: cara.inicio_periodo });
              const bucket = oldByKeyRemaining.get(k);
              if (bucket) {
                const idx = bucket.findIndex(oc => !claimedOldIds.has(oc.id));
                if (idx >= 0) matched = bucket[idx];
              }
            }
            if (matched) {
              claimedOldIds.add(matched.id);
              carasToUpdate.push({ oldCara: matched, cara });
            } else {
              carasToCreate.push(cara);
            }
          }
          const idsToDelete = oldCaras.filter(oc => !claimedOldIds.has(oc.id)).map(oc => oc.id);

          // Snapshot ANTES de las caras reclamadas (update en sitio) para diff
          // post-tx vía registrarCambiosCaras (campos: caras, inversion, tarifa,
          // autorizaciones, tipo, formato). Se arma desde oldCara en memoria (sin query).
          for (const { oldCara } of carasToUpdate) {
            carasCambiadasBefore.set(oldCara.id, {
              id: oldCara.id,
              caras: oldCara.caras,
              bonificacion: oldCara.bonificacion != null ? Number(oldCara.bonificacion) : null,
              costo: oldCara.costo != null ? Number(oldCara.costo) : null,
              tarifa_publica: oldCara.tarifa_publica != null ? Number(oldCara.tarifa_publica) : null,
              autorizacion_dg: oldCara.autorizacion_dg,
              autorizacion_dcm: oldCara.autorizacion_dcm,
              articulo: oldCara.articulo,
              ciudad: oldCara.ciudad,
              tipo: oldCara.tipo,
              formato: oldCara.formato,
              inicio_periodo: oldCara.inicio_periodo ?? null,
            });
          }

          // Log al historial ANTES de borrar (para que quede rastro).
          if (idsToDelete.length > 0) {
            const carasDeleted = oldCaras.filter(oc => idsToDelete.includes(oc.id));
            await tx.historial.create({
              data: {
                tipo: 'Propuesta',
                ref_id: propuesta.id,
                accion: `Eliminación de ${carasDeleted.length} circuito(s) en edición de cotización`,
                fecha_hora: new Date(),
                detalles: JSON.stringify({
                  usuario: userName,
                  origen: 'update_solicitud',
                  caras_eliminadas: carasDeleted.map(oc => ({
                    id: oc.id,
                    articulo: oc.articulo,
                    ciudad: oc.ciudad,
                    formato: oc.formato,
                    tipo: oc.tipo,
                    caras: oc.caras,
                    costo: oc.costo,
                    autorizacion_dg: oc.autorizacion_dg,
                    autorizacion_dcm: oc.autorizacion_dcm,
                  })),
                }),
              },
            });
            // Soft-delete de reservas de esas caras (deleted_at) y hard-delete de las caras.
            await tx.reservas.updateMany({
              where: { solicitudCaras_id: { in: idsToDelete }, deleted_at: null },
              data: { deleted_at: new Date() },
            });
            await tx.solicitudCaras.deleteMany({
              where: { id: { in: idsToDelete } },
            });
          }

          // Pre-compute BF bonificacion per grupo_rt_bf for RT auth evaluation
          const bfBonifByGrupoUpd: Record<number, number> = {};
          for (const c of caras) {
            const art = (c.articulo || '').toUpperCase();
            if ((art.startsWith('BF') || art.startsWith('CF')) && c.grupo_rt_bf) {
              bfBonifByGrupoUpd[c.grupo_rt_bf] = (c.bonificacion || c.caras || 0);
            }
          }

          const recreatedCaras: any[] = [];

          // Helper: computa autorizacion y overrides de BF/CF/CT para una cara.
          const buildDataCara = async (cara: any, oldMatch: typeof oldCaras[number] | undefined) => {
            // Demo: sin autorizaciones de Dirección se ignora el estado que mande
            // el front (p.ej. 'pendiente'/'correccion' heredados) y queda aprobado.
            let autorizacion_dg = AUTORIZACIONES_DIRECCION_HABILITADAS ? (cara.autorizacion_dg || '') : 'aprobado';
            let autorizacion_dcm = AUTORIZACIONES_DIRECCION_HABILITADAS ? (cara.autorizacion_dcm || '') : 'aprobado';
            if (!autorizacion_dg && !autorizacion_dcm) {
              const artUpdUpper = (cara.articulo || '').toUpperCase();
              const isRtUpd = !!cara.grupo_rt_bf && !artUpdUpper.startsWith('BF') && !artUpdUpper.startsWith('CF');
              const bonifForAuthUpd = isRtUpd
                ? (bfBonifByGrupoUpd[cara.grupo_rt_bf] || cara.bonificacion || 0)
                : (cara.bonificacion || 0);
              const estadoResult = await calcularEstadoAutorizacion({
                ciudad: cara.ciudad,
                estado: cara.estado,
                formato: cara.formato,
                tipo: cara.tipo,
                caras: cara.caras,
                bonificacion: bonifForAuthUpd,
                costo: cara.costo,
                tarifa_publica: cara.tarifa_publica || 0,
                articulo: cara.articulo || null,
                sap_database: sap_database_upd,
              }, userId);
              autorizacion_dg = estadoResult.autorizacion_dg;
              autorizacion_dcm = estadoResult.autorizacion_dcm;
            }
            if (oldMatch) {
              const conserved = conservarAprobacionSiIncrementa(
                { autorizacion_dg: autorizacion_dg as any, autorizacion_dcm: autorizacion_dcm as any },
                { autorizacion_dg: oldMatch.autorizacion_dg, autorizacion_dcm: oldMatch.autorizacion_dcm, costo: Number(oldMatch.costo || 0), caras: Number(oldMatch.caras || 0) },
                { costo: Number(cara.costo || 0), caras: Number(cara.caras || 0), tarifa_publica: Number(cara.tarifa_publica || 0) }
              );
              autorizacion_dg = conserved.autorizacion_dg;
              autorizacion_dcm = conserved.autorizacion_dcm;
            }
            const bonifOvUpd = bonifCaraOverride(cara.articulo || articulo, cara.caras, cara.bonificacion, cara.caras_flujo, cara.caras_contraflujo);
            return {
              autorizacion_dg,
              autorizacion_dcm,
              bonifOvUpd,
            };
          };

          // UPDATE de caras existentes reclamadas
          for (const { oldCara, cara } of carasToUpdate) {
            const { autorizacion_dg, autorizacion_dcm, bonifOvUpd } = await buildDataCara(cara, oldCara);
            // Si cambia articulo, ciudad, formato, tipo o periodo -> liberar reservas (mismo criterio que propuestas bulkUpdateCaras).
            const articuloChanged = (cara.articulo || articulo) !== oldCara.articulo;
            const inicioChanged = new Date(cara.inicio_periodo).getTime() !== (oldCara.inicio_periodo?.getTime() || 0);
            const finChanged = new Date(cara.fin_periodo).getTime() !== (oldCara.fin_periodo?.getTime() || 0);
            if (articuloChanged || inicioChanged || finChanged) {
              await tx.reservas.updateMany({
                where: { solicitudCaras_id: oldCara.id, deleted_at: null },
                data: { deleted_at: new Date() },
              });
            }
            const updated = await tx.solicitudCaras.update({
              where: { id: oldCara.id },
              data: {
                ciudad: cara.ciudad,
                estados: cara.estado,
                tipo: cara.tipo,
                flujo: cara.flujo || 'Ambos',
                bonificacion: bonifOvUpd ? bonifOvUpd.bonificacion : (cara.bonificacion || 0),
                caras: bonifOvUpd ? bonifOvUpd.caras : cara.caras,
                nivel_socioeconomico: cara.nivel_socioeconomico,
                formato: cara.formato,
                costo: cara.costo,
                tarifa_publica: cara.tarifa_publica || 0,
                inicio_periodo: new Date(cara.inicio_periodo),
                fin_periodo: new Date(cara.fin_periodo),
                caras_flujo: bonifOvUpd ? bonifOvUpd.caras_flujo : (cara.caras_flujo || 0),
                caras_contraflujo: bonifOvUpd ? bonifOvUpd.caras_contraflujo : (cara.caras_contraflujo || 0),
                articulo: cara.articulo || articulo,
                descuento: cara.descuento || 0,
                autorizacion_dg,
                autorizacion_dcm,
                grupo_rt_bf: cara.grupo_rt_bf || null,
                hora_inicio: cara.tipo === 'Digital' ? normalizaHoraHHMM(cara.hora_inicio) : null,
                hora_fin: cara.tipo === 'Digital' ? normalizaHoraHHMM(cara.hora_fin) : null,
                zona_mapa: normalizarZona(cara.zona_mapa),
                modo_tarifa: cara.modo_tarifa !== undefined ? normalizarModoTarifa(cara.modo_tarifa) : undefined,
              },
            });
            if (cara.grupo_masivo_id) {
              await tx.$executeRawUnsafe(
                `UPDATE solicitudCaras SET grupo_masivo_id = ? WHERE id = ?`,
                cara.grupo_masivo_id, updated.id
              );
            }
            recreatedCaras.push(updated);
          }

          // CREATE de caras nuevas (sin id / sin match natural)
          for (const cara of carasToCreate) {
            const { autorizacion_dg, autorizacion_dcm, bonifOvUpd } = await buildDataCara(cara, undefined);
            const createdCara = await tx.solicitudCaras.create({
              data: {
                idquote: propuesta.id.toString(),
                ciudad: cara.ciudad,
                estados: cara.estado,
                tipo: cara.tipo,
                flujo: cara.flujo || 'Ambos',
                bonificacion: bonifOvUpd ? bonifOvUpd.bonificacion : (cara.bonificacion || 0),
                caras: bonifOvUpd ? bonifOvUpd.caras : cara.caras,
                nivel_socioeconomico: cara.nivel_socioeconomico || '',
                formato: cara.formato,
                costo: cara.costo,
                tarifa_publica: cara.tarifa_publica || 0,
                inicio_periodo: new Date(cara.inicio_periodo),
                fin_periodo: new Date(cara.fin_periodo),
                caras_flujo: bonifOvUpd ? bonifOvUpd.caras_flujo : (cara.caras_flujo || 0),
                caras_contraflujo: bonifOvUpd ? bonifOvUpd.caras_contraflujo : (cara.caras_contraflujo || 0),
                articulo: cara.articulo || articulo,
                descuento: cara.descuento || 0,
                autorizacion_dg,
                autorizacion_dcm,
                grupo_rt_bf: cara.grupo_rt_bf || null,
                hora_inicio: cara.tipo === 'Digital' ? normalizaHoraHHMM(cara.hora_inicio) : null,
                hora_fin: cara.tipo === 'Digital' ? normalizaHoraHHMM(cara.hora_fin) : null,
                zona_mapa: normalizarZona(cara.zona_mapa) ?? null,
                modo_tarifa: normalizarModoTarifa(cara.modo_tarifa),
              },
            });
            // grupo_masivo_id (SQL crudo hasta regenerar Prisma client)
            if (cara.grupo_masivo_id) {
              await tx.$executeRawUnsafe(
                `UPDATE solicitudCaras SET grupo_masivo_id = ? WHERE id = ?`,
                cara.grupo_masivo_id, createdCara.id
              );
            }
            recreatedCaras.push(createdCara);
            nuevasCarasIds.push(createdCara.id);

            // [APAGADO 2026-06-02] Auto-reserva circuito digital — el equipo
            // pidió tenerla deshabilitada (las asesoras reservan manualmente
            // desde el modal de asignar inventario). Mismo apagón que las
            // otras 5 llamadas en propuestas/campanas/atender solicitud.
            // Para reactivar, descomenta el bloque y borra este comentario.
            /*
            // Para BF: la cantidad real está en bonificacion (caras es 0)
            const tieneGrupoBfUpd = !!cara.grupo_rt_bf;
            const esBfArtUpd = (cara.articulo || '').toUpperCase().startsWith('BF') || (cara.articulo || '').toUpperCase().startsWith('CF');
            const cantidadRealUpd = esBfArtUpd ? Number(cara.bonificacion) : Number(cara.caras);
            const autoRes = await autoReservarCircuitoSiAplica(tx, {
              solicitudCaraId: createdCara.id,
              itemCode: cara.articulo || articulo,
              clienteId: cliente_id_upd,
              calendarioId: null,
              fechaInicio: new Date(cara.inicio_periodo),
              fechaFin: new Date(cara.fin_periodo),
              esBf: esBfArtUpd,
              cantidad: tieneGrupoBfUpd && cantidadRealUpd > 0 ? cantidadRealUpd : undefined,
              tipoPeriodo: PERIODOS_LIBRES || tipo_periodo === 'mensual' ? 'mensual' : 'catorcena',
            });
            if (autoRes) {
              console.log(`[circuitos] update: solicitudCara ${createdCara.id} auto-reservó ${autoRes.reservadas} inventarios`);
            }
            */
          }

          // Propagate RT auth state to BF pairs within each grupo_rt_bf
          const gruposUpdProcessed = new Set<number>();
          for (const rc of recreatedCaras) {
            if (!rc.grupo_rt_bf || gruposUpdProcessed.has(rc.grupo_rt_bf)) continue;
            gruposUpdProcessed.add(rc.grupo_rt_bf);
            const artUp = (rc.articulo || '').toUpperCase();
            if (!artUp.startsWith('BF') && !artUp.startsWith('CF')) {
              const bfPair = recreatedCaras.find(c => c.grupo_rt_bf === rc.grupo_rt_bf && c.id !== rc.id);
              if (bfPair && (bfPair.autorizacion_dg !== rc.autorizacion_dg || bfPair.autorizacion_dcm !== rc.autorizacion_dcm)) {
                await tx.solicitudCaras.update({
                  where: { id: bfPair.id },
                  data: { autorizacion_dg: rc.autorizacion_dg, autorizacion_dcm: rc.autorizacion_dcm },
                });
              }
            }
          }
          // Nota: La verificación y creación de tareas de autorización se hace DESPUÉS de la transacción
        }

        // Detectar qué campos cambiaron con valores antes/después
        const cambiosDetalle: { campo: string; label: string; antes: string; despues: string }[] = [];
        const cambiosLabels: string[] = [];
        const addCambio = (label: string, antes: unknown, despues: unknown) => {
          cambiosLabels.push(label);
          cambiosDetalle.push({ campo: label, label, antes: antes != null ? String(antes) : '', despues: despues != null ? String(despues) : '' });
        };
        if (descripcion !== solicitud.descripcion) addCambio('descripción', solicitud.descripcion, descripcion);
        if (razon_social !== solicitud.razon_social) addCambio('razón social', solicitud.razon_social, razon_social);
        if (marca_nombre !== solicitud.marca_nombre) addCambio('marca', solicitud.marca_nombre, marca_nombre);
        // Solo loguear presupuesto si el body mandó un valor explícito y distinto.
        // Al editar SOLO caras el body no manda presupuesto (o lo manda vacío) y se
        // recalcula server-side → antes salía el falso "presupuesto: 62000 → (vacío)" (bug Jos).
        const presupuestoBody = presupuesto != null && String(presupuesto).trim() !== '' ? Number(presupuesto) : null;
        if (presupuestoBody != null && !Number.isNaN(presupuestoBody) && presupuestoBody !== Number(solicitud.presupuesto || 0)) {
          addCambio('presupuesto', solicitud.presupuesto, presupuestoBody);
        }
        if (asignadosStr !== solicitud.asignado) addCambio('asignados', solicitud.asignado, asignadosStr);
        if (nombre_campania && cotizacion && nombre_campania !== cotizacion.nombre_campania) addCambio('nombre de campaña', cotizacion.nombre_campania, nombre_campania);
        if (fecha_inicio && cotizacion && new Date(fecha_inicio).getTime() !== cotizacion.fecha_inicio?.getTime()) addCambio('fecha inicio', cotizacion.fecha_inicio?.toISOString()?.split('T')[0], fecha_inicio);
        if (fecha_fin && cotizacion && new Date(fecha_fin).getTime() !== cotizacion.fecha_fin?.getTime()) addCambio('fecha fin', cotizacion.fecha_fin?.toISOString()?.split('T')[0], fecha_fin);
        if (notas !== solicitud.notas) addCambio('notas', solicitud.notas, notas);
        // Archivo: solo loguear si REALMENTE cambió. Tratar null/''/undefined como
        // "sin archivo" y, si el body no lo manda (undefined), asumir que no cambió.
        // Antes salía "archivo: no → no" en cada guardado (undefined vs null) — ruido (Jos).
        const archivoPrev = solicitud.archivo || null;
        const archivoNuevo = archivo === undefined ? archivoPrev : (archivo || null);
        if (archivoNuevo !== archivoPrev) addCambio('archivo', archivoPrev ? 'sí' : 'no', archivoNuevo ? 'sí' : 'no');

        const cambiosStr = cambiosLabels.length > 0 ? cambiosLabels.join(', ') : 'datos generales';
        cambiosResumen = cambiosStr;

        // Create historial entry
        await tx.historial.create({
          data: {
            tipo: 'Solicitud',
            ref_id: solicitud.id,
            accion: 'Edición',
            fecha_hora: new Date(),
            detalles: JSON.stringify({ usuario: userName, cambios: cambiosDetalle }),
          },
        });

        // Crear notificaciones para usuarios involucrados
        const nombreSolicitud = razon_social || marca_nombre || solicitud.razon_social || 'Sin nombre';
        const tituloNotificacion = `Cotización #${solicitud.id} editada - ${nombreSolicitud}`;
        const descripcionNotificacion = `${userName} modificó: ${cambiosStr}`;

        // Recopilar involucrados (sin duplicados, excluyendo al autor)
        const involucrados = new Set<number>();

        // Agregar creador de la solicitud
        if (solicitud.usuario_id && solicitud.usuario_id !== userId) {
          involucrados.add(solicitud.usuario_id);
        }

        // Agregar usuarios asignados anteriores
        if (solicitud.id_asignado) {
          solicitud.id_asignado.split(',').forEach((idStr: string) => {
            const parsed = parseInt(idStr.trim());
            if (!isNaN(parsed) && parsed !== userId) {
              involucrados.add(parsed);
            }
          });
        }

        // Agregar nuevos asignados
        if (asignados && Array.isArray(asignados)) {
          asignados.forEach((a: { id: number }) => {
            if (a.id && a.id !== userId) {
              involucrados.add(a.id);
            }
          });
        }

        // Crear notificación para cada involucrado
        const now = new Date();
        const fechaFin = new Date(now.getTime() + 24 * 60 * 60 * 1000);

        for (const responsableId of involucrados) {
          await tx.tareas.create({
            data: {
              titulo: tituloNotificacion,
              descripcion: descripcionNotificacion,
              tipo: 'Notificación',
              categoria: 'general',
              estatus: 'Pendiente',
              id_responsable: responsableId,
              responsable: '',
              id_solicitud: solicitud.id.toString(),
              id_propuesta: propuesta?.id?.toString() || '',
              campania_id: campania?.id || null,
              fecha_inicio: now,
              fecha_fin: fechaFin,
              asignado: userName,
              id_asignado: userId?.toString() || '',
            },
          });
        }
      }, {
        maxWait: 60000,
        timeout: 120000,
      });

      // Audit historial 'Creación de circuito' por cada cara nueva creada en el bulk update
      // (hueco previo al caso Oral B — pasaba silencioso para caras completas).
      if (nuevasCarasIds.length > 0 && propuesta) {
        try {
          const { registrarCaraNueva } = await import('../utils/historialCaras');
          for (const caraId of nuevasCarasIds) {
            await registrarCaraNueva(propuesta.id, 'solicitud', userName, caraId);
          }
        } catch (err) {
          console.error('[audit creación de circuito solicitud.update] fallo:', err);
        }
      }

      // Audit historial 'Cambios de circuito' por cada cara ACTUALIZADA en sitio
      // (bug Jos: cambiar caras en un circuito no dejaba rastro, solo salía el
      // presupuesto). registrarCambiosCaras compara el before vs los valores ya
      // commiteados y solo escribe si hubo cambios reales.
      if (carasCambiadasBefore.size > 0 && propuesta) {
        try {
          const { registrarCambiosCaras } = await import('../utils/historialCaras');
          await registrarCambiosCaras(
            propuesta.id,
            'solicitud',
            userName,
            carasCambiadasBefore,
            Array.from(carasCambiadasBefore.keys()),
          );
        } catch (err) {
          console.error('[audit cambios de circuito solicitud.update] fallo:', err);
        }
      }

      // Enviar correo
      const involucradosCorreo = new Set<number>();
      
      if (solicitud.usuario_id && solicitud.usuario_id !== userId) {
        involucradosCorreo.add(solicitud.usuario_id);
      }
      
      if (solicitud.id_asignado) {
        solicitud.id_asignado.split(',').forEach((idStr: string) => {
          const parsed = parseInt(idStr.trim());
          if (!isNaN(parsed) && parsed !== userId) {
            involucradosCorreo.add(parsed);
          }
        });
      }
      
      if (asignados && Array.isArray(asignados)) {
        asignados.forEach((a: { id: number }) => {
          if (a.id && a.id !== userId) {
            involucradosCorreo.add(a.id);
          }
        });
      }

      const usuariosNotificarUpdate = await prisma.usuario.findMany({
        where: { id: { in: Array.from(involucradosCorreo) } },
        select: { id: true, correo_electronico: true, nombre: true },
      });

      const nombreSolicitudCorreo = razon_social || marca_nombre || solicitud.razon_social || 'Sin nombre';

      for (const usuario of usuariosNotificarUpdate) {
        if (usuario.correo_electronico && await correoPermitido(usuario.id, 'notificacion', 'general')) {
          enviarCorreoNotificacion(
            solicitud.id,
            `Cotización #${solicitud.id} editada`,
            `${userName} modificó: ${cambiosResumen}`,
            usuario.correo_electronico,
            usuario.nombre,
            {
              accion: 'Edición',
              usuario: userName,
              cliente: nombreSolicitudCorreo,
            }
          ).catch(err => console.error('Error enviando correo notificación:', err));
        }
      }

      // Check for pending authorizations after transaction and create tasks
      let autorizacion = { tienePendientes: false, pendientesDg: [] as number[], pendientesDcm: [] as number[] };
      if (propuesta) {
        autorizacion = await verificarCarasPendientes(propuesta.id.toString());

        // Crear tareas de autorización si hay pendientes
        if (autorizacion.tienePendientes && userId) {
          await crearTareasAutorizacion(
            solicitud.id,
            propuesta.id,
            userId,
            userName,
            autorizacion.pendientesDg,
            autorizacion.pendientesDcm
          );
        }
      }

      // Build message with authorization info
      let mensaje = 'Cotización actualizada exitosamente';
      if (autorizacion.tienePendientes) {
        const totalPendientes = autorizacion.pendientesDg.length + autorizacion.pendientesDcm.length;
        mensaje = `Cotización actualizada. ${totalPendientes} circuito(s) requieren autorización.`;
      }

      // Notificar a Tráfico sobre el ajuste de caras si hay propuesta
      if (propuesta && caras && caras.length > 0) {
        const usuariosTrafico = await prisma.usuario.findMany({
          where: {
            OR: [
              { puesto: { contains: 'Tráfico' } },
              { puesto: { contains: 'Trafico' } },
              { area: { contains: 'Tráfico' } },
              { area: { contains: 'Trafico' } }
            ],
            deleted_at: null
          },
          select: { id: true, nombre: true }
        });

        if (usuariosTrafico.length > 0) {
          const fechaFin = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
          fechaFin.setDate(fechaFin.getDate() + 7);

          for (const usuarioTrafico of usuariosTrafico) {
            if (usuarioTrafico.id !== userId) {
              await prisma.tareas.create({
                data: {
                  tipo: 'Ajuste de Caras',
                  titulo: `Cotización #${solicitud.id} - Ajuste de caras`,
                  descripcion: `${userName} modificó las caras de la cotización. Total de caras: ${caras.length}`,
                  estatus: 'Pendiente',
                  id_responsable: usuarioTrafico.id,
                  responsable: usuarioTrafico.nombre,
                  id_solicitud: solicitud.id.toString(),
                  id_propuesta: propuesta.id.toString(),
                  id_asignado: usuarioTrafico.id.toString(),
                  asignado: usuarioTrafico.nombre,
                  fecha_fin: fechaFin
                }
              });
            }
          }

          // Emitir notificación via WebSocket
          emitToAll(SOCKET_EVENTS.TAREA_CREADA, {
            tipo: 'Ajuste de Caras',
            solicitudId: solicitud.id
          });
        }
      }

      res.json({
        success: true,
        message: mensaje,
        autorizacion,
      });

      // Blindar que solicitud.presupuesto quede igual a SUM(caras.costo) tras
      // la edición (Jos 2026-11-10, ticket #516). El flujo de update ya hace
      // `presupuesto: presupuesto || totalInversion`, pero al agregar/quitar
      // caras individuales dentro del PUT el `presupuesto` recibido del body
      // puede quedar desfasado. Este fire-and-forget lo normaliza al final.
      void recalcularPresupuestoSolicitud(solicitud.id);

      // Emitir eventos WebSocket
      emitToSolicitudes(SOCKET_EVENTS.SOLICITUD_ACTUALIZADA, {
        solicitudId: solicitud.id,
        usuario: userName,
      });
      if (campania) {
        emitToCampanas(SOCKET_EVENTS.CAMPANA_ACTUALIZADA, {
          campaniaId: campania.id,
          usuario: userName,
        });
      }
      emitToDashboard(SOCKET_EVENTS.DASHBOARD_UPDATED, { tipo: 'solicitud', accion: 'actualizada' });
    } catch (error) {
      console.error('Error updating solicitud:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar cotización';
      res.status(500).json({ success: false, error: message });
    }
  }

  async uploadArchivo(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!req.file) {
        res.status(400).json({ success: false, error: 'No se proporcionó archivo' });
        return;
      }

      const uploaded = await uploadBufferToSpaces(req.file.buffer, {
        folder: 'solicitudes',
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
      });

      await prisma.solicitud.update({
        where: { id: parseInt(id) },
        data: {
          archivo: uploaded.url,
        },
      });

      res.json({ success: true, data: { url: uploaded.url } });
    } catch (error) {
      console.error('Error uploading archivo:', error);
      const message = error instanceof Error ? error.message : 'Error al subir archivo';
      res.status(500).json({ success: false, error: message });
    }
  }

  /**
   * Evalúa el estado de autorización de una cara sin guardarla
   * Útil para mostrar preview en el frontend antes de crear la solicitud
   */
  async evaluarAutorizacion(req: AuthRequest, res: Response): Promise<void> {
    try {
      console.log('[evaluarAutorizacion] Body recibido:', req.body);
      const userId = req.user?.userId;
      const { ciudad, estado, formato, tipo, caras, bonificacion, costo, tarifa_publica, articulo, sap_database } = req.body;

      // Validar datos requeridos
      if (!formato || caras === undefined || costo === undefined) {
        res.status(400).json({
          success: false,
          error: 'Faltan datos requeridos: formato, caras y costo son obligatorios'
        });
        return;
      }

      // Calcular estado de autorización
      const resultado = await calcularEstadoAutorizacion({
        ciudad: ciudad || null,
        estado: estado || null,
        formato,
        tipo: tipo || null,
        caras: Number(caras) || 0,
        bonificacion: Number(bonificacion) || 0,
        costo: Number(costo) || 0,
        tarifa_publica: Number(tarifa_publica) || 0,
        articulo: articulo || null,
        sap_database: sap_database || null,
      }, userId);

      res.json({
        success: true,
        data: resultado
      });
    } catch (error) {
      console.error('Error evaluando autorización:', error);
      const message = error instanceof Error ? error.message : 'Error al evaluar autorización';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Bitacora de Notas Direccion: lista todas las notas + la nota inicial de
  // solicitud.notas como entrada #0 sintetica (para compatibilidad con las
  // solicitudes previas a la introduccion de la tabla).
  async getNotasDireccion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const idSolicitud = parseInt(req.params.id);
      if (isNaN(idSolicitud)) {
        res.status(400).json({ success: false, error: 'id invalido' });
        return;
      }

      const solicitud = await prisma.solicitud.findFirst({
        where: { id: idSolicitud, deleted_at: null },
        select: { id: true, notas: true, fecha: true, nombre_usuario: true, usuario_id: true, asesor: true },
      });
      if (!solicitud) {
        res.status(404).json({ success: false, error: 'Cotización no encontrada' });
        return;
      }

      const notas = await prisma.solicitud_nota_direccion.findMany({
        where: { id_solicitud: idSolicitud },
        orderBy: { created_at: 'asc' },
      });

      const entries: {
        id: number | string;
        texto: string;
        autor_nombre: string | null;
        autor_rol: string | null;
        autor_id: number | null;
        created_at: Date;
        origen: 'inicial' | 'bitacora';
      }[] = [];

      // Nota inicial (del asesor al crear la solicitud). Se muestra como
      // entrada sintetica si el campo solicitud.notas tiene texto.
      const notaInicial = (solicitud.notas || '').trim();
      if (notaInicial) {
        entries.push({
          id: `inicial-${solicitud.id}`,
          texto: notaInicial,
          autor_nombre: solicitud.nombre_usuario || solicitud.asesor || null,
          autor_rol: 'Asesor',
          autor_id: solicitud.usuario_id ?? null,
          created_at: solicitud.fecha,
          origen: 'inicial',
        });
      }
      for (const n of notas) {
        entries.push({
          id: n.id,
          texto: n.texto,
          autor_nombre: n.usuario_nombre,
          autor_rol: n.usuario_rol,
          autor_id: n.id_usuario,
          created_at: n.created_at,
          origen: 'bitacora',
        });
      }

      res.json({ success: true, data: entries });
    } catch (error) {
      console.error('Error getNotasDireccion:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener notas de direccion';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Agregar una nota nueva a la bitacora. Solo Direccion (DG/DCM) y admins.
  async addNotaDireccion(req: AuthRequest, res: Response): Promise<void> {
    try {
      const idSolicitud = parseInt(req.params.id);
      const { texto } = req.body as { texto?: string };
      const userId = req.user?.userId;
      const userName = req.user?.nombre;
      const userRol = req.user?.rol;

      if (isNaN(idSolicitud)) {
        res.status(400).json({ success: false, error: 'id invalido' });
        return;
      }
      if (!texto || !texto.trim()) {
        res.status(400).json({ success: false, error: 'texto requerido' });
        return;
      }
      // Notas de Direccion las escriben quienes DISPARAN la autorizacion (asesor
      // / analista / coordinador). Direccion (DG/DCM) solo LEE la nota mas
      // reciente en su modal de autorizacion, no agrega — feedback de Jos 2026-07-08.
      const rolesPermitidos = [
        'Asesor Comercial', 'Asesor Analista', 'Analista de Servicio al Cliente',
        'Asesor Comercial Aeropuerto', 'Analista de Aeropuerto',
        'Coordinador de Facturación y Cobranza', 'Analista de Facturación y Cobranza',
        'Mesa de Control',
        'Coordinador de Facturación', 'Especialista de Facturación',
        'Administrador', 'DEV',
      ];
      if (!userRol || !rolesPermitidos.includes(userRol)) {
        res.status(403).json({ success: false, error: 'No tienes permiso para agregar notas de direccion' });
        return;
      }

      const solicitud = await prisma.solicitud.findFirst({
        where: { id: idSolicitud, deleted_at: null },
        select: { id: true },
      });
      if (!solicitud) {
        res.status(404).json({ success: false, error: 'Cotización no encontrada' });
        return;
      }

      const creada = await prisma.solicitud_nota_direccion.create({
        data: {
          id_solicitud: idSolicitud,
          texto: texto.trim(),
          id_usuario: userId ?? null,
          usuario_nombre: userName ?? null,
          usuario_rol: userRol ?? null,
        },
      });

      res.status(201).json({ success: true, data: creada });
    } catch (error) {
      console.error('Error addNotaDireccion:', error);
      const message = error instanceof Error ? error.message : 'Error al agregar nota de direccion';
      res.status(500).json({ success: false, error: message });
    }
  }

  // ============ FILTRO DG (Director General Adjunto) ============
  // Feedback 2026-07-15: paso extra donde el DGA revisa antes de que la
  // autorización llegue al DG. Puede aprobar (→ crea Autorización DG real)
  // o rechazar como Corrección (→ crea Corrección al creador).

  async aprobarFiltroDg(req: AuthRequest, res: Response): Promise<void> {
    try {
      const tareaId = parseInt(req.params.tareaId);
      const { comentario } = (req.body || {}) as { comentario?: string };
      const userName = req.user?.nombre || 'Gerente Comercial';
      const userRol = req.user?.rol;
      const rolesPermitidos = [
        'Gerente Comercial Vía Pública',
        'Gerente Comercial Via Publica',
        'Gerente Comercial Plazas',
        'Gerente Comercial (Plazas)',
        'Gerente Comercial',
        'Administrador',
        'DEV',
      ];
      if (!userRol || !rolesPermitidos.includes(userRol)) {
        res.status(403).json({ success: false, error: 'No tienes permiso para aprobar el filtro DG' });
        return;
      }
      if (isNaN(tareaId)) {
        res.status(400).json({ success: false, error: 'tareaId invalido' });
        return;
      }
      const result = await aprobarFiltroDg(tareaId, userName, comentario);
      res.json({ success: true, data: result });
    } catch (error) {
      console.error('Error aprobarFiltroDg:', error);
      const message = error instanceof Error ? error.message : 'Error al aprobar filtro DG';
      res.status(500).json({ success: false, error: message });
    }
  }

  async rechazarFiltroDg(req: AuthRequest, res: Response): Promise<void> {
    try {
      const tareaId = parseInt(req.params.tareaId);
      const { motivo } = req.body as { motivo?: string };
      const userName = req.user?.nombre || 'Gerente Comercial';
      const userRol = req.user?.rol;
      const rolesPermitidos = [
        'Gerente Comercial Vía Pública',
        'Gerente Comercial Via Publica',
        'Gerente Comercial Plazas',
        'Gerente Comercial (Plazas)',
        'Gerente Comercial',
        'Administrador',
        'DEV',
      ];
      if (!userRol || !rolesPermitidos.includes(userRol)) {
        res.status(403).json({ success: false, error: 'No tienes permiso para rechazar el filtro DG' });
        return;
      }
      if (isNaN(tareaId)) {
        res.status(400).json({ success: false, error: 'tareaId invalido' });
        return;
      }
      if (!motivo || !motivo.trim()) {
        res.status(400).json({ success: false, error: 'Motivo requerido' });
        return;
      }
      const result = await rechazarFiltroDgComoCorreccion(tareaId, userName, motivo.trim());
      res.json({ success: true, data: result });
    } catch (error) {
      console.error('Error rechazarFiltroDg:', error);
      const message = error instanceof Error ? error.message : 'Error al rechazar filtro DG';
      res.status(500).json({ success: false, error: message });
    }
  }

}

export const solicitudesController = new SolicitudesController();
