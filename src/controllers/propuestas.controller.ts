import { APP_URL } from '../config/appUrl';
import { normalizarModoTarifa } from '../services/tarifa-inventario.service';
import { normalizarZona } from '../utils/zonaMapa';
import { Response } from 'express';
import prisma from '../utils/prisma';
import { AuthRequest } from '../types';
import { serializeBigInt } from '../utils/serialization';
import {
  calcularEstadoAutorizacion,
  verificarCarasPendientes,
  verificarCarasRechazadas,
  crearTareasAutorizacion,
  reconciliarCierreTareasAutorizacion,
  conservarAprobacionSiIncrementa,
  getSapDatabaseDePropuesta
} from '../services/autorizacion.service';
import { AUTORIZACIONES_DIRECCION_HABILITADAS, PERIODOS_LIBRES } from '../config/demo';
import { etiquetaEstatus } from '../utils/estatusLabels';
import { reservarSelecciones } from '../services/seleccion-circuito.service';
import { autoReservarCircuito, redistribuirReservasCircuito, liberarReservasCircuitoPorEdicion, cambioTipoOperacion, validarFechaEnPeriodoCara, resolverCalendarioReserva, anclarPeriodoCatorcena } from '../services/circuitos.service';
import { getEspaciosBloqueados, createReservaConLock, venderReservasPropuestaConGuardian, VentaConflictoError, DesplazadaInfo, notificarReservasDesplazadas, ESTATUS_INVENTARIO_NO_UTILIZABLE_SQL, esInventarioNoUtilizable, bloquearCircuitoPropuesta, desbloquearCircuitoPropuesta } from '../services/inventario-bloqueo.service';
import { evaluarCompletadoSeguro, evaluarCompletadoPorReservasSeguro } from '../services/circuito-completado.service';
import { registrarPaseVentasSeguro } from '../services/pase-ventas.service';
import { getInventarioPropuestaConVersion } from '../services/inventario-propuesta.service';
import { calcularAudienciaRegistro, mostrarAudienciaPropuesta } from '../services/audiencia.service';
import { listarCapasPropuesta } from '../services/capas-mapa.service';
import { isCircuitoDigital } from '../lib/circuitos';
import { bonifCaraOverride, rtCarasInvariante, esArticuloServicioCF } from '../utils/bonifCara';
import { emitToPropuesta, emitToAll, emitToPropuestas, emitToDashboard, SOCKET_EVENTS } from '../config/socket';
import { hasFullVisibility, hasTeamVisibility, getTeamMemberIds, getVisiblePropuestaIds, esAsesorComercial, bloqueoAjusteComercialPropuesta, esTrafico, cambiosTarifaCostoProhibidos, mensajeBloqueoTrafico, logIntentoTrafico } from '../utils/permissions';
import { uploadBufferToSpaces } from '../config/spaces';
import { correoPermitido } from '../utils/correoPrefs';
import nodemailer from 'nodemailer';
import { cache, CACHE_KEYS, CACHE_TTL } from '../utils/cache';
import { logHistorial } from '../utils/historial';
import { catorcenaLabel, fechaCorta } from '../utils/catorcena';
import { normalizaHoraHHMM } from '../utils/dateHelper';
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
import { recalcularPresupuestoSolicitud, recalcularPresupuestoMultiple } from '../services/solicitud-presupuesto.service';

// transporter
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
                        datosAdicionales.idSolicitud ? `Solicitud ID #${datosAdicionales.idSolicitud}` : '',
                        datosAdicionales.idPropuesta ? `Propuesta ID #${datosAdicionales.idPropuesta}` : '',
                        datosAdicionales.idCampania ? `Campaña ID #${datosAdicionales.idCampania}` : '',
                      ].filter(Boolean).join('  ·  ')}</p>
                    </td>
                  </tr>
                </table>
                ` : ''}

                <!-- CTA Button -->
                <table width="100%" cellpadding="0" cellspacing="0">
                  <tr>
                    <td align="center">
                      <a href="${linkUrl || `${APP_URL}/solicitudes?viewId=${tareaId}`}" style="display: inline-block; background: linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%); color: #ffffff; padding: 14px 40px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 15px; box-shadow: 0 4px 14px rgba(139, 92, 246, 0.4);">${datosAdicionales.idCampania ? 'Ver Campaña' : 'Ver Propuesta'}</a>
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


/**
 * (R6) Error para abortar el pase a ventas cuando un circuito quedó incompleto por un
 * desplazamiento concurrente (otra venta/campaña le robó piezas durante el proceso).
 */
class CircuitoIncompletoError extends Error {
  constructor() { super('CIRCUITO_INCOMPLETO_TRAS_VENTA'); this.name = 'CircuitoIncompletoError'; }
}

/**
 * (R6) Devuelve true si ALGÚN circuito de la propuesta tiene reservas incompletas
 * (flujo/contraflujo/bonificación no cubiertos). Mismo criterio que el guard de
 * updateStatus; reutilizable DENTRO de la tx del approve. Cuenta Vendido/Vendido
 * bonificado igual que Reservado/Bonificado (funciona antes o después del flip a firme).
 * IM no requiere reservas. Recibe el tx client para ver el estado tras el guardián.
 */
async function propuestaTieneCircuitosIncompletos(client: any, propuestaId: number): Promise<boolean> {
  const caras = await client.solicitudCaras.findMany({ where: { idquote: String(propuestaId) } });
  const reservas: any[] = await client.$queryRawUnsafe(`
    SELECT rsv.id, rsv.estatus, i.tipo_de_cara, sc.id as solicitud_cara_id
    FROM reservas rsv
      INNER JOIN espacio_inventario epIn ON rsv.inventario_id = epIn.id
      INNER JOIN inventarios i ON epIn.inventario_id = i.id
      INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
    WHERE sc.idquote = ? AND rsv.deleted_at IS NULL
  `, String(propuestaId));
  const cot = await client.cotizacion.findFirst({ where: { id_propuesta: propuestaId }, select: { tipo_periodo: true } });
  const esMensual = cot?.tipo_periodo === 'mensual';
  return caras.some((cara: any) => {
    const articulo = (cara.articulo || '').toUpperCase();
    // IM (impresión), ES/ESP (ejec. especial) y CF-#### (servicio/mantenimiento)
    // no requieren inventario → nunca incompletos.
    if (articulo.startsWith('IM') || articulo.startsWith('ESP') || articulo.startsWith('ES-') || esArticuloServicioCF(articulo)) return false;
    const caraReservas = reservas.filter(r => r.solicitud_cara_id === cara.id);
    const bonificacionReservado = caraReservas.filter(r => r.estatus === 'Bonificado' || r.estatus === 'Vendido bonificado').length;
    const isBonifSplit = articulo.startsWith('BF') || articulo.startsWith('CF') || articulo.startsWith('CT');
    if (isBonifSplit) return bonificacionReservado !== (Number(cara.bonificacion) || 0);
    const nonBonificacion = caraReservas.filter(r => r.estatus !== 'Bonificado' && r.estatus !== 'Vendido bonificado');
    const rawFlujoReservado = nonBonificacion.filter(r => String(r.tipo_de_cara).startsWith('Flujo')).length;
    const rawContraReservado = nonBonificacion.filter(r => String(r.tipo_de_cara).startsWith('Contraflujo')).length;
    const rawFlujoRequerido = Number(cara.caras_flujo) || 0;
    const rawContraRequerido = Number(cara.caras_contraflujo) || 0;
    const bonificacionRequerido = Number(cara.bonificacion) || 0;
    const flujoReservado = esMensual ? rawFlujoReservado + rawContraReservado : rawFlujoReservado;
    const contraflujoReservado = esMensual ? 0 : rawContraReservado;
    const flujoRequerido = esMensual ? rawFlujoRequerido + rawContraRequerido : rawFlujoRequerido;
    const contraflujoRequerido = esMensual ? 0 : rawContraRequerido;
    return flujoReservado !== flujoRequerido || contraflujoReservado !== contraflujoRequerido || bonificacionReservado !== bonificacionRequerido;
  });
}

export class PropuestasController {
  async getAll(req: AuthRequest, res: Response): Promise<void> {
    try {
      const page = parseInt(req.query.page as string) || 1;
      // Tope 5000: el front pide todo el universo (~1.7k propuestas) cuando hay
      // agrupación, filtros avanzados o el filtro Incompleta/Completa, que se
      // evalúan en cliente (mismo patrón que campañas).
      const limit = Math.min(parseInt(req.query.limit as string) || 20, 5000);
      const status = req.query.status as string;
      const search = req.query.search as string;
      const soloAtendidas = req.query.soloAtendidas === 'true';
      const tipoPeriodo = req.query.tipoPeriodo as string;
      // Periodo por fechas (meses o días); tiene prioridad sobre año/catorcena.
      const rangoPeriodo = parseRangoPeriodo(req.query.fechaInicio, req.query.fechaFin);
      const yearInicio = req.query.yearInicio as string;
      const yearFin = req.query.yearFin as string;
      const catorcenaInicio = req.query.catorcenaInicio as string;
      const catorcenaFin = req.query.catorcenaFin as string;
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

      // Caché: misma combinación usuario+filtros devuelve resultado cacheado (30s)
      const cacheKey = CACHE_KEYS.PROPUESTAS_LIST(JSON.stringify({
        u: req.user?.userId, page, limit, status, search, soloAtendidas, tipoPeriodo, yearInicio, yearFin, catorcenaInicio, catorcenaFin, rangoPeriodo,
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
      let whereConditions = `pr.deleted_at IS NULL AND pr.status <> 'Sin solicitud activa' AND pr.status <> 'pendiente'`;
      const params: any[] = [];

      // Filter by solicitudes that have been attended
      if (soloAtendidas) {
        whereConditions += ` AND sl.status = 'Atendida'`;
      }

      // Filtro por default: ocultar 'Rechazada'. Si el usuario pide otro status
      // específico se respeta. Si pide Rechazada con excludeRechazadas=true,
      // gana excludeRechazadas (siempre se ocultan).
      // `status` es multiselect (CSV). Si además viene `autorizacion`, el IN se
      // combina en OR con el EXISTS de circuitos más abajo (misma lista en la UI).
      const statusLista = parseStatusLista(status).filter(s => !excludeRechazadas || s !== 'Rechazada');
      const statusEnOr = autorizacionKeys.length > 0;
      if (statusLista.length > 0 && !statusEnOr) {
        whereConditions += ` AND pr.status IN (${statusLista.map(() => '?').join(',')})`;
        params.push(...statusLista);
      }
      if (excludeRechazadas) {
        whereConditions += ` AND pr.status <> 'Rechazada'`;
      }

      if (tipoPeriodo && tipoPeriodo !== 'todas') {
        whereConditions += ` AND COALESCE(ct.tipo_periodo, 'catorcena') = ?`;
        params.push(tipoPeriodo);
      }

      if (search) {
        // Cada tag (separado por '|') aporta condiciones OR. Semántica OR
        // entre tags y entre campos: "paramount|bbva" devuelve propuestas que
        // toquen paramount O bbva. Permite al usuario sumar clientes/términos
        // en una sola consulta.
        const phrases = search.split('|').map(p => p.trim()).filter(Boolean);
        const numericTerms = phrases.filter(t => !isNaN(parseInt(t)) && String(parseInt(t)) === t);
        const textTerms = phrases.filter(t => isNaN(parseInt(t)) || String(parseInt(t)) !== t);

        const orClauses: string[] = [];
        if (numericTerms.length > 0) {
          // Matchear por pr.id natural Y por cm.id asociado. El listado muestra
          // cm.id en la columna ID, así que el user debe poder buscar por ese
          // número aunque pr.id sea distinto (caso desfase de IDs).
          orClauses.push(`(pr.id IN (${numericTerms.map(() => '?').join(',')}) OR cm.id IN (${numericTerms.map(() => '?').join(',')}))`);
          params.push(...numericTerms.map(t => parseInt(t)));
          params.push(...numericTerms.map(t => parseInt(t)));
        }
        for (const term of textTerms) {
          const sp = `%${term}%`;
          orClauses.push(`(
            pr.descripcion LIKE ? OR
            COALESCE(sl.marca_nombre, cl.T2_U_Marca) LIKE ? OR
            cl.T0_U_RazonSocial LIKE ? OR
            cl.CUIC LIKE ? OR
            pr.asignado LIKE ? OR
            pr.articulo LIKE ? OR
            cm.nombre LIKE ? OR
            ct.nombre_campania LIKE ? OR
            sl.nombre_usuario LIKE ?
          )`);
          params.push(sp, sp, sp, sp, sp, sp, sp, sp, sp);
        }
        if (orClauses.length > 0) {
          whereConditions += ` AND (${orClauses.join(' OR ')})`;
        }
      }

      // Filtros por historial (cambio de estatus / creacion) en rango de fechas.
      // EXISTS contra historial con tipo='Propuesta'. fecha hasta = fin de dia.
      const endOfDayStr = (s: string): string => `${s} 23:59:59`;
      if (cambioEstatusDesde || cambioEstatusHasta) {
        // "Cambió a ..." es multiselect: OR entre estatus de la entidad (EXISTS
        // sobre "Cambio de estado") y estatus de autorización de circuitos
        // (historial de autorización de la propuesta; ver utils/autorizacionFiltro).
        // Sin selección, cualquier cambio de estado en el rango.
        const ors: string[] = [];
        if (estatusValorLista.estatus.length > 0 || estatusValorLista.auth.length === 0) {
          let sub = `EXISTS (SELECT 1 FROM historial h_ce WHERE h_ce.ref_id = pr.id AND h_ce.tipo = 'Propuesta' AND h_ce.accion = 'Cambio de estado'`;
          if (cambioEstatusDesde) { sub += ` AND h_ce.fecha_hora >= ?`; params.push(new Date(cambioEstatusDesde)); }
          if (cambioEstatusHasta) { sub += ` AND h_ce.fecha_hora <= ?`; params.push(endOfDayStr(cambioEstatusHasta)); }
          const d = sqlDetallesDespuesEn('h_ce.detalles', estatusValorLista.estatus);
          if (d.sql) { sub += ` AND ${d.sql}`; params.push(...d.params); }
          sub += `)`;
          ors.push(sub);
        }
        if (estatusValorLista.auth.length > 0) {
          const sub = sqlPropuestasConCambioAutorizacion(estatusValorLista.auth, cambioEstatusDesde, cambioEstatusHasta);
          ors.push(`pr.id IN (${sub.sql})`);
          params.push(...sub.params);
        }
        whereConditions += ` AND ${ors.length === 1 ? ors[0] : `(${ors.join(' OR ')})`}`;
      }
      if (creacionDesde || creacionHasta) {
        let sub = `EXISTS (SELECT 1 FROM historial h_cr WHERE h_cr.ref_id = pr.id AND h_cr.tipo = 'Propuesta' AND h_cr.accion IN ('Creación','Creacion','Inicio')`;
        if (creacionDesde) { sub += ` AND h_cr.fecha_hora >= ?`; params.push(new Date(creacionDesde)); }
        if (creacionHasta) { sub += ` AND h_cr.fecha_hora <= ?`; params.push(endOfDayStr(creacionHasta)); }
        sub += `)`;
        whereConditions += ` AND ${sub}`;
      }

      // Period filter — filter by cotizacion/campania dates
      let filterFechaInicio: Date | null = null;
      let filterFechaFin: Date | null = null;
      // Tablas derivadas para alinear el filtro de catorcena con el desglose
      // y stats: una propuesta cuenta para Cat X si tiene caras que arrancan
      // en el rango, o si no tiene caras y la campaña inicia en el rango.
      let getAllExtraJoins = '';
      const getAllJoinParams: any[] = [];

      if (rangoPeriodo) {
        whereConditions += ` AND ${SQL_CAMPANIA_EN_RANGO}`;
        params.push(...paramsCampaniaEnRango(rangoPeriodo));
      } else if (yearInicio && yearFin && catorcenaInicio && catorcenaFin) {
        const catorcenasInicioData = await prisma.catorcenas.findFirst({
          where: { a_o: parseInt(yearInicio), numero_catorcena: parseInt(catorcenaInicio) },
        });
        const catorcenasFinData = await prisma.catorcenas.findFirst({
          where: { a_o: parseInt(yearFin), numero_catorcena: parseInt(catorcenaFin) },
        });
        if (catorcenasInicioData && catorcenasFinData) {
          filterFechaInicio = catorcenasInicioData.fecha_inicio;
          filterFechaFin = catorcenasFinData.fecha_fin;
          getAllExtraJoins = `
            LEFT JOIN (
              SELECT DISTINCT CAST(idquote AS UNSIGNED) AS propuesta_id
              FROM solicitudCaras
              WHERE inicio_periodo BETWEEN ? AND ?
            ) cir ON cir.propuesta_id = pr.id
            LEFT JOIN (
              SELECT DISTINCT CAST(idquote AS UNSIGNED) AS propuesta_id
              FROM solicitudCaras
            ) cany ON cany.propuesta_id = pr.id
          `;
          getAllJoinParams.push(filterFechaInicio, filterFechaFin);
          whereConditions += `
            AND cm.fecha_inicio <= ? AND cm.fecha_fin >= ?
            AND (
              cir.propuesta_id IS NOT NULL
              OR (cany.propuesta_id IS NULL AND cm.fecha_inicio BETWEEN ? AND ?)
            )
          `;
          params.push(filterFechaFin, filterFechaInicio, filterFechaInicio, filterFechaFin);
        }
      } else if (yearInicio && yearFin) {
        whereConditions += ` AND cm.fecha_inicio <= ? AND cm.fecha_fin >= ?`;
        params.push(new Date(`${yearFin}-12-31`), new Date(`${yearInicio}-01-01`));
      } else if (yearInicio) {
        whereConditions += ` AND cm.fecha_inicio <= ? AND cm.fecha_fin >= ?`;
        params.push(new Date(`${yearInicio}-12-31`), new Date(`${yearInicio}-01-01`));
      }

      // Filtro por autorización de circuitos: entra la propuesta con AL MENOS
      // UN circuito en alguno de los estatus pedidos; con filtro de Periodo
      // solo cuentan los circuitos que solapan ese rango.
      const periodoAut = periodoDesdeFiltro(
        rangoPeriodo ?? (filterFechaInicio && filterFechaFin ? { inicio: filterFechaInicio, fin: filterFechaFin } : null),
        yearInicio, yearFin,
      );
      if (autorizacionKeys.length > 0) {
        const ex = sqlStatusOAutorizacion('pr.status', statusLista, sqlExisteCaraConAutorizacion(autorizacionKeys, 'pr.id', periodoAut));
        whereConditions += ` AND ${ex.sql}`;
        params.push(...ex.params);
      }

      // Visibility filter: pre-computar IDs visibles (cacheado) en vez de FIND_IN_SET por fila
      const userId = req.user?.userId;
      const userRol = req.user?.rol || '';
      if (userId && !hasFullVisibility(userRol)) {
        const teamIds = hasTeamVisibility(userRol) ? await getTeamMemberIds(prisma, userId) : undefined;
        const visibleIds = await getVisiblePropuestaIds(prisma, userId, teamIds);
        if (visibleIds.length === 0) {
          res.json({ success: true, data: [], pagination: { page, limit, total: 0, totalPages: 0 } });
          return;
        }
        const visiblePh = visibleIds.map(() => '?').join(',');
        whereConditions += ` AND pr.id IN (${visiblePh})`;
        params.push(...visibleIds);
      }

      // Count y main query en paralelo
      const countQuery = `
        SELECT /*+ MAX_EXECUTION_TIME(30000) */ COUNT(DISTINCT pr.id) as total
        FROM propuesta pr
        LEFT JOIN solicitud sl ON sl.id = pr.solicitud_id
        LEFT JOIN cliente cl ON cl.id = pr.cliente_id OR (cl.CUIC = pr.cliente_id AND (sl.sap_database IS NULL OR cl.sap_database = sl.sap_database))
        LEFT JOIN cotizacion ct ON ct.id_propuesta = pr.id
        LEFT JOIN campania cm ON cm.cotizacion_id = ct.id
        ${getAllExtraJoins}
        WHERE ${whereConditions}
      `;

      const offset = (page - 1) * limit;
      const mainQuery = `
        SELECT /*+ MAX_EXECUTION_TIME(30000) */
          pr.id,
          pr.cliente_id,
          pr.fecha,
          pr.status,
          pr.descripcion,
          pr.precio,
          pr.notas,
          pr.solicitud_id,
          pr.precio_simulado,
          pr.asignado,
          pr.id_asignado,
          pr.inversion,
          pr.comentario_cambio_status,
          pr.articulo,
          pr.updated_at,
          cm.fecha_inicio,
          cm.fecha_fin,
          cm.nombre AS campana_nombre,
          cm.id AS campania_id,
          cm.status AS campania_status,
          cl.T1_U_Cliente AS nombre_comercial,
          cl.T0_U_Asesor AS asesor,
          cl.T0_U_Agencia AS agencia,
          cl.T2_U_Marca AS marca,
          cl.T2_U_Producto AS producto,
          cl.CUIC AS cuic,
          sl.nombre_usuario AS creador_nombre,
          sl.archivo AS archivo_solicitud,
          sl.marca_nombre,
          sl.sap_database AS sap_database,
          cat_inicio.numero_catorcena AS catorcena_inicio,
          cat_inicio.año AS anio_inicio,
          cat_fin.numero_catorcena AS catorcena_fin,
          cat_fin.año AS anio_fin,
          ct.tipo_periodo AS tipo_periodo,
          cm.fecha_inicio AS min_inicio_periodo,
          cm.fecha_fin AS max_inicio_periodo,
          GROUP_CONCAT(DISTINCT sc.formato ORDER BY sc.formato SEPARATOR ',') AS formatos
        FROM propuesta pr
        LEFT JOIN cotizacion ct ON ct.id_propuesta = pr.id
        LEFT JOIN campania cm ON cm.cotizacion_id = ct.id
        LEFT JOIN solicitud sl ON sl.id = pr.solicitud_id
        LEFT JOIN cliente cl ON cl.id = pr.cliente_id OR (cl.CUIC = pr.cliente_id AND (sl.sap_database IS NULL OR cl.sap_database = sl.sap_database))
        LEFT JOIN catorcenas cat_inicio ON cm.fecha_inicio BETWEEN cat_inicio.fecha_inicio AND cat_inicio.fecha_fin
        LEFT JOIN catorcenas cat_fin ON cm.fecha_fin BETWEEN cat_fin.fecha_inicio AND cat_fin.fecha_fin
        LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
        ${getAllExtraJoins}
        WHERE ${whereConditions}
        GROUP BY pr.id
        ORDER BY pr.id DESC
        LIMIT ? OFFSET ?
      `;

      const [propuestas, countResult] = await Promise.all([
        prisma.$queryRawUnsafe<any[]>(mainQuery, ...getAllJoinParams, ...params, limit, offset),
        prisma.$queryRawUnsafe<[{ total: bigint }]>(countQuery, ...getAllJoinParams, ...params),
      ]);
      const total = Number(countResult[0]?.total || 0);

      // Convert BigInt values and format dates
      const formattedPropuestas = propuestas.map(p => ({
        ...p,
        id: Number(p.id),
        cliente_id: Number(p.cliente_id),
        solicitud_id: Number(p.solicitud_id),
        precio: p.precio ? Number(p.precio) : null,
        precio_simulado: p.precio_simulado ? Number(p.precio_simulado) : null,
        inversion: p.inversion ? Number(p.inversion) : null,
        cuic: p.cuic ? Number(p.cuic) : null,
        campania_id: p.campania_id ? Number(p.campania_id) : null,
        campania_status: p.campania_status || null,
        marca_nombre: p.marca_nombre || p.marca || p.articulo,
        creador_nombre: p.creador_nombre || 'Sistema',
        catorcena_inicio: p.catorcena_inicio ? Number(p.catorcena_inicio) : null,
        anio_inicio: p.anio_inicio ? Number(p.anio_inicio) : null,
        catorcena_fin: p.catorcena_fin ? Number(p.catorcena_fin) : null,
        anio_fin: p.anio_fin ? Number(p.anio_fin) : null,
        tipo_periodo: p.tipo_periodo || 'catorcena',
        min_inicio_periodo: p.min_inicio_periodo ? (p.min_inicio_periodo instanceof Date ? p.min_inicio_periodo.toISOString().split('T')[0] : String(p.min_inicio_periodo).split('T')[0]) : null,
        max_inicio_periodo: p.max_inicio_periodo ? (p.max_inicio_periodo instanceof Date ? p.max_inicio_periodo.toISOString().split('T')[0] : String(p.max_inicio_periodo).split('T')[0]) : null,
        formatos: p.formatos || null,
      }));

      // Recalcular SIEMPRE inversion como SUM(sc.costo) — si hay filtro de
      // catorcena, sólo cuenta caras que solapan con el rango. Sin filtro,
      // suma todas las caras de la propuesta. Esto evita el drift donde
      // propuesta.inversion quedaba congelada con el valor del momento de
      // creación y nunca se actualizaba al editar caras.
      if (formattedPropuestas.length > 0) {
        const propuestaIds = formattedPropuestas.map(p => p.id);
        const placeholders = propuestaIds.map(() => '?').join(',');
        const usarFiltro = !!(filterFechaInicio && filterFechaFin);
        const dateClause = usarFiltro
          ? 'AND sc.inicio_periodo <= ? AND sc.fin_periodo >= ?'
          : '';
        const dateParams = usarFiltro ? [filterFechaFin, filterFechaInicio] : [];
        const inversionData = await prisma.$queryRawUnsafe<{ propuesta_id: number; inversion_filtrada: number }[]>(`
          SELECT pr.id as propuesta_id, COALESCE(SUM(sc.costo), 0) as inversion_filtrada
          FROM propuesta pr
          LEFT JOIN solicitudCaras sc ON sc.idquote = CAST(pr.id AS CHAR) COLLATE utf8mb4_unicode_ci
            ${dateClause}
          WHERE pr.id IN (${placeholders})
          GROUP BY pr.id
        `, ...dateParams, ...propuestaIds);

        const inversionMap = new Map(inversionData.map((p: any) => [Number(p.propuesta_id), Number(p.inversion_filtrada)]));
        formattedPropuestas.forEach(p => {
          const fresh = inversionMap.get(p.id);
          if (fresh !== undefined) {
            p.inversion = fresh;
          }
        });

        // Totales de completitud para el badge "Incompleta" del listado.
        // MISMO criterio que campañas (inc_agg de campanas.controller): solo
        // circuitos catorcenales (INNER JOIN catorcenas — mensual queda fuera)
        // y mismas exclusiones IM/ESP/ES-/-QR/CF-#.
        const completitudData = await prisma.$queryRawUnsafe<{ propuesta_id: string; caras_esperadas: bigint; reservas_validas: bigint }[]>(`
          SELECT sc.idquote AS propuesta_id,
                 COALESCE(SUM(sc.caras + sc.bonificacion), 0) AS caras_esperadas,
                 COALESCE(SUM((SELECT COUNT(*) FROM reservas r
                               WHERE r.solicitudCaras_id = sc.id AND r.deleted_at IS NULL)), 0) AS reservas_validas
          FROM solicitudCaras sc
          ${PERIODOS_LIBRES ? '' : 'INNER JOIN catorcenas cat ON sc.inicio_periodo >= cat.fecha_inicio AND sc.fin_periodo <= cat.fecha_fin'}
          WHERE sc.idquote IN (${placeholders})
            AND COALESCE(sc.articulo, '') NOT LIKE 'IM-%' AND COALESCE(sc.articulo, '') NOT LIKE 'ESP%' AND COALESCE(sc.articulo, '') NOT LIKE 'ES-%' AND COALESCE(sc.articulo, '') NOT LIKE '%-QR' AND COALESCE(sc.articulo, '') NOT REGEXP '^CF-[0-9]'
          GROUP BY sc.idquote
        `, ...propuestaIds.map(id => String(id)));
        const completitudMap = new Map(completitudData.map(r => [Number(r.propuesta_id), r]));
        formattedPropuestas.forEach(p => {
          const comp = completitudMap.get(p.id);
          (p as any).caras_esperadas_total = comp ? Number(comp.caras_esperadas) : 0;
          (p as any).reservas_validas_total = comp ? Number(comp.reservas_validas) : 0;
        });

        // Resumen de autorización por fila (circuitos por estatus, acotado al
        // periodo filtrado) y, si se pide, fechas de último cambio por estatus
        // de propuesta y de autorización para el orden "Último cambio".
        const [resumenAutMap, cambiosAutMap, cambiosEstatusMap] = await Promise.all([
          resumenAutorizacionPorPropuesta(propuestaIds, periodoAut),
          includeCambios ? cambiosAutorizacionPorPropuesta(propuestaIds) : Promise.resolve(new Map<number, CambiosFechas>()),
          includeCambios ? cambiosEstatusPorRef('Propuesta', propuestaIds) : Promise.resolve(new Map<number, CambiosFechas>()),
        ]);
        formattedPropuestas.forEach(p => {
          (p as any).autorizacion_resumen = resumenAutMap.get(p.id) || null;
          if (includeCambios) {
            (p as any).cambios = unirCambios(cambiosEstatusMap.get(p.id), cambiosAutMap.get(p.id));
          }
        });
      }

      const response = {
        success: true,
        data: formattedPropuestas,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      };

      cache.set(cacheKey, response, CACHE_TTL.SHORT);

      res.json(response);
    } catch (error) {
      console.error('Error in getAll propuestas:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener propuestas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  /**
   * Desglose de completitud por catorcena para el badge "Incompleta" del
   * listado de propuestas. MISMA query y criterio que incompleteness_detail
   * del getById de campañas (solo circuitos catorcenales, exclusiones
   * IM/ESP/ES-/-QR/CF-#), anclada directo al idquote = id de la propuesta.
   */
  async getCompletitud(req: AuthRequest, res: Response): Promise<void> {
    try {
      const propuestaId = parseInt(req.params.id, 10);
      if (!Number.isFinite(propuestaId) || propuestaId <= 0) {
        res.status(400).json({ success: false, error: 'Propuesta inválida' });
        return;
      }

      const detailResult = await prisma.$queryRawUnsafe<any[]>(
        `SELECT
          ${PERIODOS_LIBRES
            ? "NULL as catorcena, YEAR(sc.inicio_periodo) as anio, DATE_FORMAT(sc.inicio_periodo, '%Y-%m-%d') as inicio_periodo, DATE_FORMAT(sc.fin_periodo, '%Y-%m-%d') as fin_periodo,"
            : 'cat.numero_catorcena as catorcena, cat.año as anio,'}
          sc.articulo,
          sc.ciudad,
          (sc.caras + sc.bonificacion) as caras_esperadas,
          (SELECT COUNT(*) FROM reservas r2
           WHERE r2.solicitudCaras_id = sc.id AND r2.deleted_at IS NULL
          ) as reservas_count
        FROM solicitudCaras sc
        ${PERIODOS_LIBRES ? '' : 'INNER JOIN catorcenas cat ON sc.inicio_periodo >= cat.fecha_inicio AND sc.fin_periodo <= cat.fecha_fin'}
        WHERE sc.idquote = ?
          AND COALESCE(sc.articulo, '') NOT LIKE 'IM-%' AND COALESCE(sc.articulo, '') NOT LIKE 'ESP%' AND COALESCE(sc.articulo, '') NOT LIKE 'ES-%' AND COALESCE(sc.articulo, '') NOT LIKE '%-QR' AND COALESCE(sc.articulo, '') NOT REGEXP '^CF-[0-9]'
        ORDER BY ${PERIODOS_LIBRES ? 'sc.inicio_periodo, sc.fin_periodo' : 'cat.año, cat.numero_catorcena'}, sc.articulo`,
        String(propuestaId),
      );

      // Agrupar por catorcena — mismo post-procesamiento que campañas.
      // Demo (PERIODOS_LIBRES): agrupa por periodo (rango de fechas del circuito).
      const byCat: Record<string, any> = {};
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
      const detail = Object.values(byCat)
        .map((c: any) => ({ ...c, completa: c.reservas_count >= c.caras_esperadas }))
        .filter((c: any) => c.caras_esperadas > 0);

      res.json({ success: true, data: detail });
    } catch (error) {
      console.error('Error en getCompletitud propuesta:', error);
      res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Error al obtener completitud' });
    }
  }

  async getById(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      const propuesta = await prisma.propuesta.findFirst({
        where: {
          id: parseInt(id),
          deleted_at: null,
        },
      });

      if (!propuesta) {
        res.status(404).json({
          success: false,
          error: 'Propuesta no encontrada',
        });
        return;
      }

      // tipo_periodo vive en cotizacion; el front lo necesita para aplicar la regla
      // "mensual = solo Flujo" en el modal de asignación de inventario.
      const cotiTP = await prisma.$queryRawUnsafe<{ tipo_periodo: string | null }[]>(
        `SELECT tipo_periodo FROM cotizacion WHERE id_propuesta = ? LIMIT 1`,
        parseInt(id)
      );
      const tipo_periodo = cotiTP[0]?.tipo_periodo || 'catorcena';

      res.json({
        success: true,
        data: { ...propuesta, tipo_periodo },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener propuesta';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async getCaras(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      const caras = await prisma.solicitudCaras.findMany({
        where: {
          idquote: String(id),
        },
        select: {
          id: true,
          idquote: true,
          ciudad: true,
          estados: true,
          tipo: true,
          flujo: true,
          bonificacion: true,
          caras: true,
          nivel_socioeconomico: true,
          formato: true,
          costo: true,
          tarifa_publica: true,
          inicio_periodo: true,
          fin_periodo: true,
          caras_flujo: true,
          caras_contraflujo: true,
          articulo: true,
          descuento: true,
          autorizacion_dg: true,
          autorizacion_dcm: true,
          hora_inicio: true,
          hora_fin: true,
          modo_tarifa: true,
        },
      });

      // Jos 2026-10-26: etapa visual del filtro DG. Si la propuesta tiene
      // una tarea 'Filtro Autorización DG' abierta (gerente comercial aun
      // revisando), el front pinta un embudo ambar junto al "Pend. DG" para
      // distinguirlo del rojo normal (que corresponde al director general).
      // Al aprobar el filtro, la tarea pasa a 'Autorización DG' y el flag se
      // apaga -> embudo desaparece.
      const filtroDgAbierto = await prisma.tareas.count({
        where: {
          id_propuesta: String(id),
          tipo: 'Filtro Autorización DG',
          estatus: { in: ['Pendiente', 'En proceso', 'En Proceso'] },
        },
      });
      const enFiltroDg = filtroDgAbierto > 0;

      res.json({
        success: true,
        data: caras.map(c => ({ ...c, en_filtro_dg: enFiltroDg })),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener caras de propuesta';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async updateStatus(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { status, comentario_cambio_status } = req.body;
      const userId = req.user?.userId || 0;
      const userName = req.user?.nombre || 'Usuario';
      const propuestaId = parseInt(id);

      // Obtener propuesta antes de actualizar
      const propuestaAnterior = await prisma.propuesta.findUnique({
        where: { id: propuestaId },
      });

      if (!propuestaAnterior) {
        res.status(404).json({ success: false, error: 'Propuesta no encontrada' });
        return;
      }

      // GUARD: 'Liberada' lo asigna ÚNICAMENTE el job de liberación automática
      // (liberacion-reservas.service.ts, criterio 30 días). No es un estatus que
      // se elija: es el registro de que el sistema quitó las reservas. Ponerlo a
      // mano dejaría propuestas marcadas como liberadas sin que se haya liberado
      // nada (y sin historial ni notificación que lo respalde). SALIR de
      // 'Liberada' hacia otro estatus sí está permitido — eso es retomarla.
      if (status === 'Liberada') {
        res.status(400).json({
          success: false,
          error: 'El estatus "Liberada" lo asigna únicamente el sistema cuando libera las reservas por el criterio de 30 días. No se puede establecer manualmente.',
        });
        return;
      }

      // GUARD: si la propuesta ya tiene una campaña activa ligada, NO permitir
      // ningun cambio de status sobre la propuesta. La invariante es: una propuesta
      // con campaña activa esta congelada en 'Aprobada'. Si se quiere cancelar el
      // flujo se debe rechazar la campaña (en su propia pantalla), lo cual a su vez
      // libera reservas y elimina circuitos. No se permite tocar la propuesta directamente.
      if (status !== propuestaAnterior.status) {
        const campActiva: any[] = await prisma.$queryRawUnsafe(`
          SELECT cm.id, cm.status, cm.nombre
          FROM cotizacion ct
          INNER JOIN campania cm ON cm.cotizacion_id = ct.id
          WHERE ct.id_propuesta = ?
            AND cm.status NOT IN ('Rechazada', 'Cancelada', 'inactiva', 'finalizada', 'Finalizada')
          LIMIT 1
        `, propuestaId);
        if (campActiva.length > 0) {
          const camp = campActiva[0];
          res.status(400).json({
            success: false,
            error: `No se puede modificar el estatus de la propuesta porque ya existe la campaña #${camp.id} (${camp.status}). Si necesitas cancelar el flujo, rechaza la campaña desde su detalle.`,
          });
          return;
        }
      }

      // Guard de cierre (Rechazada / Cancelada) — feedback 2026-08-14/18/31.
      // Bloquea si hay pendiente/correccion. Los rechazado solo bloquean si
      // hay MEZCLA con aprobado (feedback Jos 2026-08-31: si TODOS los
      // circuitos estan rechazados se puede cerrar limpio; con aprobados
      // mezclados se tiraria trabajo bueno).
      if (status === 'Rechazada' || status === 'Cancelada') {
        const autorizacion = await verificarCarasPendientes(propuestaId.toString());
        const bloqueo = await verificarCarasRechazadas(propuestaId.toString());
        const totalPend = autorizacion.pendientesDg.length + autorizacion.pendientesDcm.length;
        const totalCorr = bloqueo.correccionDg.length + bloqueo.correccionDcm.length;
        const totalRech = bloqueo.rechazadasDg.length + bloqueo.rechazadasDcm.length;
        const totalAprob = await prisma.solicitudCaras.count({
          where: {
            idquote: propuestaId.toString(),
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
            error: `No se puede cambiar a "${etiquetaEstatus(status)}": hay circuitos que impiden el cierre — ${partes.join(', ')}. Espera a que direccion resuelva los pendientes antes de continuar.`,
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

      // Si intenta cambiar a "Aprobada" o "Pase a ventas", verificar cliente con CUIC, autorizaciones y reservas
      if (status === 'Aprobada' || status === 'Pase a ventas') {
        // Verificar que la solicitud tenga un cliente con CUIC
        const solicitud = await prisma.solicitud.findFirst({
          where: { id: propuestaAnterior.solicitud_id },
        });
        if (solicitud && (!solicitud.cuic || solicitud.cuic === '0' || solicitud.cuic === 'NULL')) {
          res.status(400).json({
            success: false,
            error: `No se puede cambiar a "${etiquetaEstatus(status)}". La solicitud no tiene un cliente asignado.`,
          });
          return;
        }

        // Feedback 2026-08-15: verificar tambien caras en 'correccion' — no
        // solo pendientes. Antes solo se checaban 'pendiente' y Jos reporto
        // que con una cara en correccion el pase a ventas se ejecutaba sin
        // alerta. Ahora reusamos verificarCarasRechazadas (que desde el
        // ajuste de ayer incluye correccion + rechazado) y armamos el
        // mensaje con el desglose de ambos estados.
        const autorizacion = await verificarCarasPendientes(propuestaId.toString());
        const bloqueo = await verificarCarasRechazadas(propuestaId.toString());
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
            error: `No se puede cambiar a "${etiquetaEstatus(status)}": hay circuitos que impiden el avance — ${partes.join(', ')}. Corrigelos y espera la autorizacion antes de continuar.`,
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

        // Ajuste 2026-08-25: se ELIMINÓ la validación de reservas completas.
        // Circuitos con reservas incompletas (de menos o de más) ya NO bloquean
        // el cambio a "Pase a ventas" / "Aprobada" — el front solo muestra un
        // aviso informativo. (Antes aquí se comparaba caras_flujo/contraflujo/
        // bonificación vs reservas reales y se devolvía 400.)
      }

      const statusAnterior = propuestaAnterior.status;

      // Contador de liberación automática (Criterio 30 días): SOLO al salir de
      // 'Liberada' hacia otro status (retoman la propuesta) se reinicia el conteo
      // desde ahora. Cualquier otro cambio de status NO lo toca.
      const reiniciaContadorLiberacion = statusAnterior === 'Liberada' && status !== 'Liberada';

      const propuesta = await prisma.propuesta.update({
        where: { id: propuestaId },
        data: {
          status,
          comentario_cambio_status: comentario_cambio_status || '',
          updated_at: new Date(),
          ...(reiniciaContadorLiberacion ? { contador_liberacion_desde: new Date() } : {}),
        },
      });

      // Invalidar caché de listados
      cache.deletePattern('propuestas:list:');
      cache.deletePattern('campanas:list:');

      // Si la propuesta pasa a un status "negativo" (Rechazada/Cancelada/Descartada),
      // liberar todas las reservas activas asociadas (soft-delete).
      // NO se eliminan SC ni se tocan otras tablas — solo reservas.
      if (status === 'Rechazada' || status === 'Cancelada' || status === 'Descartada') {
        const caras = await prisma.solicitudCaras.findMany({
          where: { idquote: String(propuestaId) },
        });
        const caraIds = caras.map(c => c.id);
        if (caraIds.length > 0) {
          const liberadas = await prisma.reservas.updateMany({
            where: { solicitudCaras_id: { in: caraIds }, deleted_at: null },
            data: { deleted_at: new Date() },
          });
          console.log(`[Propuesta #${propuestaId} → ${status}] ${liberadas.count} reservas liberadas (soft-delete)`);
        }

        // Finalizar tareas de autorización pendientes asociadas a esta propuesta
        const tareasAuth = await prisma.tareas.updateMany({
          where: {
            OR: [
              { id_propuesta: String(propuestaId) },
              ...(propuesta.solicitud_id ? [{ id_solicitud: String(propuesta.solicitud_id), id_propuesta: null }] : []),
            ],
            tipo: { contains: 'Autorización' },
            estatus: { notIn: ['Atendido', 'Cancelado', 'Rechazado'] },
          },
          data: { estatus: 'Atendido' },
        });
        if (tareasAuth.count > 0) {
          console.log(`[${status}] Propuesta #${propuestaId}: ${tareasAuth.count} tareas de autorización finalizadas`);
        }

        // Propagar el rechazo a la SOLICITUD para que la oportunidad desaparezca
        // de TODOS los listados (Solicitudes la mostraba como "Atendida") y de BI
        // (V_Oportunidades toma el "Estatus de Oportunidad" de la solicitud).
        // Antes solo se rechazaba la propuesta, dejando la solicitud en Atendida —
        // resultado: 77 oportunidades rechazadas seguian saliendo como vivas.
        if (propuesta.solicitud_id) {
          const solRej = await prisma.solicitud.updateMany({
            where: { id: propuesta.solicitud_id, status: { not: 'Rechazada' } },
            data: { status: 'Rechazada' },
          });
          if (solRej.count > 0) {
            console.log(`[${status}] Propuesta #${propuestaId}: solicitud #${propuesta.solicitud_id} → Rechazada`);
          }
        }
      }

      // Obtener datos relacionados para la notificación
      const cotizacion = await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuestaId },
      });
      const campania = cotizacion ? await prisma.campania.findFirst({
        where: { cotizacion_id: cotizacion.id },
      }) : null;
      const solicitud = propuesta.solicitud_id
        ? await prisma.solicitud.findUnique({ where: { id: propuesta.solicitud_id } })
        : null;

      // Crear notificaciones para los involucrados
      const nombrePropuesta = cotizacion?.nombre_campania || `Propuesta #${propuestaId}`;
      const tituloNotificacion = `Cambio de estado en propuesta: ${nombrePropuesta}`;
      const descripcionNotificacion = `${userName} cambió el estado de "${etiquetaEstatus(statusAnterior)}" a "${etiquetaEstatus(status)}"${comentario_cambio_status ? ` - ${comentario_cambio_status}` : ''}`;

      // Recopilar involucrados (sin duplicados, excluyendo al autor)
      const involucrados = new Set<number>();

      // Agregar usuarios asignados de la propuesta
      if (propuesta.id_asignado) {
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

      const now = new Date();
      const fechaFin = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      // Si el cambio es a "Ajuste Cto Cliente", crear tareas para los asignados de la propuesta
      if (status === 'Ajuste Cto-Cliente') {
        const idsAsignados = propuesta.id_asignado
          ? propuesta.id_asignado.split(',').map(i => parseInt(i.trim())).filter(i => !isNaN(i) && i !== userId)
          : [];

        const usuariosTrafico = idsAsignados.length > 0
          ? await prisma.usuario.findMany({
              where: { id: { in: idsAsignados }, deleted_at: null },
              select: { id: true, nombre: true, correo_electronico: true },
            })
          : [];

        // Crear tarea para cada usuario de Tráfico seleccionado
        for (const usuarioTrafico of usuariosTrafico) {
          if (usuarioTrafico.id !== userId) {
            // Crear tarea
            await prisma.tareas.create({
              data: {
                titulo: `Ajustar propuesta: ${nombrePropuesta}`,
                descripcion: `Ajustar propuesta: ${nombrePropuesta}`,
                tipo: 'Ajuste Cto Cliente',
                estatus: 'Pendiente',
                id_responsable: usuarioTrafico.id,
                responsable: usuarioTrafico.nombre,
                asignado: usuarioTrafico.nombre,
                id_asignado: usuarioTrafico.id.toString(),
                id_solicitud: propuesta.solicitud_id?.toString() || '',
                id_propuesta: propuestaId.toString(),
                campania_id: campania?.id || null,
                fecha_inicio: now,
                fecha_fin: fechaFin,
              },
            });
          }
        }

        // Obtener catorcenas para el correo (DESPUÉS de la transacción)
        const catorcenaInicio = cotizacion?.fecha_inicio ? await prisma.catorcenas.findFirst({
          where: {
            fecha_inicio: { lte: cotizacion.fecha_inicio },
            fecha_fin: { gte: cotizacion.fecha_inicio },
          },
        }) : null;

        const catorcenaFin = cotizacion?.fecha_fin ? await prisma.catorcenas.findFirst({
          where: {
            fecha_inicio: { lte: cotizacion.fecha_fin },
            fecha_fin: { gte: cotizacion.fecha_fin },
          },
        }) : null;

        const periodoInicioStr = PERIODOS_LIBRES ? fechaCorta(cotizacion?.fecha_inicio) : catorcenaInicio 
          ? `Cat ${catorcenaInicio.numero_catorcena} - ${catorcenaInicio.a_o}` 
          : undefined;
        const periodoFinStr = PERIODOS_LIBRES ? fechaCorta(cotizacion?.fecha_fin) : catorcenaFin 
          ? `Cat ${catorcenaFin.numero_catorcena} - ${catorcenaFin.a_o}` 
          : undefined;

        // Enviar correos a usuarios de Tráfico
        for (const usuarioTrafico of usuariosTrafico) {
          if (usuarioTrafico.id !== userId && usuarioTrafico.correo_electronico
              && await correoPermitido(usuarioTrafico.id, 'tarea', 'Ajuste Cto Cliente')) {
            enviarCorreoTarea(
              propuesta.solicitud_id || 0,
              nombrePropuesta,
              `Ajustar propuesta: ${nombrePropuesta}`,
              fechaFin,
              usuarioTrafico.correo_electronico,
              usuarioTrafico.nombre,
              {
                cliente: solicitud?.razon_social || undefined,
                creador: userName,
                periodoInicio: periodoInicioStr,
                periodoFin: periodoFinStr,
                idPropuesta: propuestaId,
              },
              `${APP_URL}/propuestas?viewId=${propuestaId}`
            ).catch(err => console.error('Error enviando correo:', err));
          }
        }
      }

      // Si el cambio es a "Ajuste Comercial", crear tareas para el creador/asesor de la solicitud
      if (status === 'Ajuste Comercial' && solicitud?.usuario_id) {
        const creadorSolicitud = await prisma.usuario.findUnique({
          where: { id: solicitud.usuario_id, deleted_at: null },
          select: { id: true, nombre: true, correo_electronico: true },
        });

        if (creadorSolicitud && creadorSolicitud.id !== userId) {
          // Crear tarea para el asesor/creador
          await prisma.tareas.create({
            data: {
              titulo: `Ajuste comercial: ${nombrePropuesta}`,
              descripcion: `Ajuste comercial: ${nombrePropuesta}`,
              tipo: 'Ajuste Comercial',
              estatus: 'Pendiente',
              id_responsable: creadorSolicitud.id,
              responsable: creadorSolicitud.nombre,
              asignado: creadorSolicitud.nombre,
              id_asignado: creadorSolicitud.id.toString(),
              id_solicitud: propuesta.solicitud_id?.toString() || '',
              id_propuesta: propuestaId.toString(),
              campania_id: campania?.id || null,
              fecha_inicio: now,
              fecha_fin: fechaFin,
            },
          });

          // Obtener catorcenas para el correo
          const catorcenaInicio = cotizacion?.fecha_inicio ? await prisma.catorcenas.findFirst({
            where: {
              fecha_inicio: { lte: cotizacion.fecha_inicio },
              fecha_fin: { gte: cotizacion.fecha_inicio },
            },
          }) : null;

          const catorcenaFin = cotizacion?.fecha_fin ? await prisma.catorcenas.findFirst({
            where: {
              fecha_inicio: { lte: cotizacion.fecha_fin },
              fecha_fin: { gte: cotizacion.fecha_fin },
            },
          }) : null;

          const periodoInicioStr = PERIODOS_LIBRES ? fechaCorta(cotizacion?.fecha_inicio) : catorcenaInicio
            ? `Cat ${catorcenaInicio.numero_catorcena} - ${catorcenaInicio.a_o}`
            : undefined;
          const periodoFinStr = PERIODOS_LIBRES ? fechaCorta(cotizacion?.fecha_fin) : catorcenaFin
            ? `Cat ${catorcenaFin.numero_catorcena} - ${catorcenaFin.a_o}`
            : undefined;

          // Enviar correo al asesor/creador
          if (creadorSolicitud.correo_electronico
              && await correoPermitido(creadorSolicitud.id, 'tarea', 'Ajuste Comercial')) {
            enviarCorreoTarea(
              propuesta.solicitud_id || 0,
              nombrePropuesta,
              `Ajuste comercial: ${nombrePropuesta}`,
              fechaFin,
              creadorSolicitud.correo_electronico,
              creadorSolicitud.nombre,
              {
                cliente: solicitud?.razon_social || undefined,
                creador: userName,
                periodoInicio: periodoInicioStr,
                periodoFin: periodoFinStr,
                idPropuesta: propuestaId,
              },
              `${APP_URL}/propuestas?viewId=${propuestaId}`
            ).catch(err => console.error('Error enviando correo:', err));
          }
        }
      }

      // Si el cambio es de "Ajuste Comercial" a otro status, notificar a los asignados de tráfico
      if (statusAnterior === 'Ajuste Comercial' && status !== 'Atendida') {
        const idsAsignados = propuesta.id_asignado
          ? propuesta.id_asignado.split(',').map(i => parseInt(i.trim())).filter(i => !isNaN(i) && i !== userId)
          : [];

        if (idsAsignados.length > 0) {
          const usuariosTrafico = await prisma.usuario.findMany({
            where: { id: { in: idsAsignados }, deleted_at: null },
            select: { id: true, nombre: true, correo_electronico: true },
          });

          for (const usuarioTrafico of usuariosTrafico) {
            if (usuarioTrafico.correo_electronico
                && await correoPermitido(usuarioTrafico.id, 'notificacion', 'cambio_estatus')) {
              enviarCorreoNotificacion(
                propuesta.solicitud_id || 0,
                `Propuesta ajustada: ${nombrePropuesta}`,
                `${userName} cambió el estado de la propuesta "${nombrePropuesta}" de "Ajuste Comercial" a "${etiquetaEstatus(status)}"`,
                usuarioTrafico.correo_electronico,
                usuarioTrafico.nombre,
                {
                  accion: 'Cambio de estado',
                  usuario: userName,
                  cliente: solicitud?.razon_social || undefined,
                }
              ).catch(err => console.error('Error enviando correo:', err));
            }
          }
        }
      }

      // Si el cambio es manual a "Atendida", notificar al creador con correo específico
      if (status === 'Atendida' && solicitud?.usuario_id) {
        const creadorAtendida = await prisma.usuario.findUnique({
          where: { id: solicitud.usuario_id },
          select: { nombre: true, correo_electronico: true },
        });
        if (creadorAtendida) {
          const cotizacionAtendida = await prisma.cotizacion.findFirst({
            where: { id_propuesta: propuestaId },
            select: { nombre_campania: true },
          });
          const nombreCampAtendida = cotizacionAtendida?.nombre_campania || nombrePropuesta;

          const nowNotif = new Date();
          await prisma.tareas.create({
            data: {
              titulo: `Ajuste completado: ${nombreCampAtendida}`,
              descripcion: 'El estado de la propuesta cambió a Atendida.',
              tipo: 'Notificación',
              estatus: 'Pendiente',
              id_responsable: solicitud!.usuario_id,
              responsable: '',
              id_solicitud: propuesta.solicitud_id?.toString() || '',
              id_propuesta: propuestaId.toString(),
              campania_id: campania?.id || null,
              fecha_inicio: nowNotif,
              fecha_fin: new Date(nowNotif.getTime() + 24 * 60 * 60 * 1000),
              asignado: userName,
              id_asignado: userId.toString(),
            },
          });

          if (creadorAtendida.correo_electronico
              && await correoPermitido(solicitud!.usuario_id, 'notificacion', 'cambio_estatus')) {
            enviarCorreoNotificacion(
              propuesta.solicitud_id || 0,
              `Ajuste completado: ${nombreCampAtendida}`,
              `${userName} cambió el estado de la propuesta "${nombreCampAtendida}" a "Atendida"`,
              creadorAtendida.correo_electronico,
              creadorAtendida.nombre,
              { accion: 'Cambio de estado', usuario: userName, cliente: solicitud?.razon_social || undefined }
            ).catch(err => console.error('Error enviando correo Atendida:', err));
          }
        }
      }

      // Si el cambio es de "Ajuste Cto-Cliente" a otro status, notificar al creador de la solicitud
      if (statusAnterior === 'Ajuste Cto-Cliente' && status !== 'Atendida' && solicitud?.usuario_id) {
        const creador = await prisma.usuario.findUnique({
          where: { id: solicitud.usuario_id },
          select: { nombre: true, correo_electronico: true }
        });

        if (creador?.correo_electronico
            && await correoPermitido(solicitud.usuario_id, 'notificacion', 'cambio_estatus')) {
          enviarCorreoNotificacion(
            propuesta.solicitud_id || 0,
            `Propuesta atendida: ${nombrePropuesta}`,
            `${userName} cambió el estado de la propuesta "${nombrePropuesta}" de "Ajuste Cto-Cliente" a "${etiquetaEstatus(status)}"`,
            creador.correo_electronico,
            creador.nombre,
            {
              accion: 'Cambio de estado',
              usuario: userName,
              cliente: solicitud?.razon_social || undefined,
            }
          ).catch(err => console.error('Error enviando correo:', err));
        }
      }

      // Crear notificación estándar para el resto de involucrados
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
            id_solicitud: propuesta.solicitud_id?.toString() || '',
            id_propuesta: propuestaId.toString(),
            campania_id: campania?.id || null,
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
          tipo: 'Propuesta',
          ref_id: propuestaId,
          accion: 'Cambio de estado',
          fecha_hora: now,
          detalles: JSON.stringify({ usuario: userName, cambios: [{ campo: 'Estado', label: 'Estado', antes: statusAnterior, despues: status }], ...(comentario_cambio_status ? { motivo: comentario_cambio_status } : {}) }),
        },
      });

      res.json({
        success: true,
        data: propuesta,
      });

      // Emitir eventos WebSocket
      emitToPropuesta(propuestaId, SOCKET_EVENTS.PROPUESTA_STATUS_CHANGED, {
        propuestaId,
        statusAnterior,
        statusNuevo: status,
        usuario: userName,
      });
      emitToPropuestas(SOCKET_EVENTS.PROPUESTA_STATUS_CHANGED, {
        propuestaId,
        statusAnterior,
        statusNuevo: status,
        usuario: userName,
      });
      emitToDashboard(SOCKET_EVENTS.DASHBOARD_UPDATED, { tipo: 'propuesta', accion: 'status_changed' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al actualizar status';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  async updateAsignados(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { asignados, id_asignados } = req.body;
      const userId = req.user?.userId || 0;
      const userName = req.user?.nombre || 'Usuario';
      const propuestaId = parseInt(id);

      // Obtener propuesta antes de actualizar para comparar asignados
      const propuestaAnterior = await prisma.propuesta.findUnique({
        where: { id: propuestaId },
      });

      if (!propuestaAnterior) {
        res.status(404).json({ success: false, error: 'Propuesta no encontrada' });
        return;
      }

      const asignadosAnteriores = propuestaAnterior.id_asignado?.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id)) || [];

      const propuesta = await prisma.propuesta.update({
        where: { id: propuestaId },
        data: {
          asignado: asignados,
          id_asignado: id_asignados,
          updated_at: new Date(),
        },
      });

      // Obtener datos relacionados para la notificación
      const cotizacion = await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuestaId },
      });
      const campania = cotizacion ? await prisma.campania.findFirst({
        where: { cotizacion_id: cotizacion.id },
      }) : null;

      const nombrePropuesta = cotizacion?.nombre_campania || `Propuesta #${propuestaId}`;

      // Identificar nuevos asignados (los que no estaban antes)
      const nuevosAsignadosIds = id_asignados?.split(',').map((id: string) => parseInt(id.trim())).filter((id: number) => !isNaN(id)) || [];
      const nuevosAsignados = nuevosAsignadosIds.filter((id: number) => !asignadosAnteriores.includes(id) && id !== userId);

      // Crear notificación para los NUEVOS asignados
      const now = new Date();
      const fechaFin = cotizacion?.fecha_fin || new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

      for (const responsableId of nuevosAsignados) {
        await prisma.tareas.create({
          data: {
            titulo: `Asignación a propuesta: ${nombrePropuesta}`,
            descripcion: `${userName} te asignó a esta propuesta`,
            tipo: 'Solicitud',
            estatus: 'Pendiente',
            id_responsable: responsableId,
            responsable: '',
            id_solicitud: propuesta.solicitud_id?.toString() || '',
            id_propuesta: propuestaId.toString(),
            campania_id: campania?.id || null,
            fecha_inicio: now,
            fecha_fin: fechaFin,
            asignado: userName,
            id_asignado: userId.toString(),
          },
        });
      }

      // Notificar a los asignados que fueron removidos
      const removidos = asignadosAnteriores.filter(id => !nuevosAsignadosIds.includes(id) && id !== userId);
      for (const responsableId of removidos) {
        await prisma.tareas.create({
          data: {
            titulo: `Removido de propuesta: ${nombrePropuesta}`,
            descripcion: `${userName} te removió de esta propuesta`,
            tipo: 'Notificación',
            estatus: 'Pendiente',
            id_responsable: responsableId,
            responsable: '',
            id_solicitud: propuesta.solicitud_id?.toString() || '',
            id_propuesta: propuestaId.toString(),
            campania_id: campania?.id || null,
            fecha_inicio: now,
            fecha_fin: new Date(now.getTime() + 24 * 60 * 60 * 1000),
            asignado: userName,
            id_asignado: userId.toString(),
          },
        });
      }

      // Registrar en historial
      await prisma.historial.create({
        data: {
          tipo: 'Propuesta',
          ref_id: propuestaId,
          accion: 'Reasignación',
          fecha_hora: now,
          detalles: JSON.stringify({ usuario: userName, cambios: [{ campo: 'Asignados', label: 'Asignados', antes: propuestaAnterior.asignado || '', despues: asignados }] }),
        },
      });

      res.json({
        success: true,
        data: propuesta,
        message: 'Asignados actualizados correctamente',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al actualizar asignados';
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
      const tipoPeriodo = req.query.tipoPeriodo as string;
      // Periodo por fechas (meses o días); tiene prioridad sobre año/catorcena.
      const rangoPeriodo = parseRangoPeriodo(req.query.fechaInicio, req.query.fechaFin);
      const yearInicio = req.query.yearInicio as string;
      const yearFin = req.query.yearFin as string;
      const catorcenaInicio = req.query.catorcenaInicio as string;
      const catorcenaFin = req.query.catorcenaFin as string;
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

      const userId = req.user?.userId;
      const userRol = req.user?.rol || '';

      const cacheKey = CACHE_KEYS.PROPUESTAS_STATS(JSON.stringify({
        u: userId, status, search, tipoPeriodo, yearInicio, yearFin, catorcenaInicio, catorcenaFin, rangoPeriodo,
        cambioEstatusDesde, cambioEstatusHasta, creacionDesde, creacionHasta, estatusValor, excludeRechazadas,
        autorizacion: autorizacionKeys,
      }));
      const cached = cache.get<any>(cacheKey);
      if (cached) {
        res.json(cached);
        return;
      }

      let whereConditions = `pr.deleted_at IS NULL AND pr.status NOT IN ('pendiente', 'Pendiente', 'Sin solicitud activa') AND sl.status = 'Atendida'`;
      const statsParams: any[] = [];

      // Multiselect (CSV); con `autorizacion` el IN va en OR más abajo (igual que getAll).
      const statusLista = parseStatusLista(status).filter(s => !excludeRechazadas || s !== 'Rechazada');
      const statusEnOr = autorizacionKeys.length > 0;
      if (statusLista.length > 0 && !statusEnOr) {
        whereConditions += ` AND pr.status IN (${statusLista.map(() => '?').join(',')})`;
        statsParams.push(...statusLista);
      }
      if (excludeRechazadas) {
        whereConditions += ` AND pr.status <> 'Rechazada'`;
      }

      if (tipoPeriodo && tipoPeriodo !== 'todas') {
        whereConditions += ` AND COALESCE(ct.tipo_periodo, 'catorcena') = ?`;
        statsParams.push(tipoPeriodo);
      }

      if (search) {
        // Mismo formato que getAll: OR entre tags, OR entre campos por tag.
        const phrases = search.split('|').map(p => p.trim()).filter(Boolean);
        const numericTerms = phrases.filter(t => !isNaN(parseInt(t)) && String(parseInt(t)) === t);
        const textTerms = phrases.filter(t => isNaN(parseInt(t)) || String(parseInt(t)) !== t);

        const orClauses: string[] = [];
        if (numericTerms.length > 0) {
          // Matchear por pr.id natural Y por cm.id asociado (caso desfase de IDs).
          orClauses.push(`(pr.id IN (${numericTerms.map(() => '?').join(',')}) OR cm.id IN (${numericTerms.map(() => '?').join(',')}))`);
          statsParams.push(...numericTerms.map(t => parseInt(t)));
          statsParams.push(...numericTerms.map(t => parseInt(t)));
        }
        for (const term of textTerms) {
          const sp = `%${term}%`;
          orClauses.push(`(
            pr.descripcion LIKE ? OR
            COALESCE(sl.marca_nombre, cl.T2_U_Marca) LIKE ? OR
            cl.T0_U_RazonSocial LIKE ? OR
            cl.CUIC LIKE ? OR
            pr.asignado LIKE ? OR
            pr.articulo LIKE ? OR
            cm.nombre LIKE ? OR
            ct.nombre_campania LIKE ? OR
            sl.nombre_usuario LIKE ?
          )`);
          statsParams.push(sp, sp, sp, sp, sp, sp, sp, sp, sp);
        }
        if (orClauses.length > 0) {
          whereConditions += ` AND (${orClauses.join(' OR ')})`;
        }
      }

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
          let sub = `EXISTS (SELECT 1 FROM historial h_ce WHERE h_ce.ref_id = pr.id AND h_ce.tipo = 'Propuesta' AND h_ce.accion = 'Cambio de estado'`;
          if (cambioEstatusDesde) { sub += ` AND h_ce.fecha_hora >= ?`; statsParams.push(new Date(cambioEstatusDesde)); }
          if (cambioEstatusHasta) { sub += ` AND h_ce.fecha_hora <= ?`; statsParams.push(endOfDayStr(cambioEstatusHasta)); }
          const d = sqlDetallesDespuesEn('h_ce.detalles', estatusValorLista.estatus);
          if (d.sql) { sub += ` AND ${d.sql}`; statsParams.push(...d.params); }
          sub += `)`;
          ors.push(sub);
        }
        if (estatusValorLista.auth.length > 0) {
          const sub = sqlPropuestasConCambioAutorizacion(estatusValorLista.auth, cambioEstatusDesde, cambioEstatusHasta);
          ors.push(`pr.id IN (${sub.sql})`);
          statsParams.push(...sub.params);
        }
        whereConditions += ` AND ${ors.length === 1 ? ors[0] : `(${ors.join(' OR ')})`}`;
      }
      if (creacionDesde || creacionHasta) {
        let sub = `EXISTS (SELECT 1 FROM historial h_cr WHERE h_cr.ref_id = pr.id AND h_cr.tipo = 'Propuesta' AND h_cr.accion IN ('Creación','Creacion','Inicio')`;
        if (creacionDesde) { sub += ` AND h_cr.fecha_hora >= ?`; statsParams.push(new Date(creacionDesde)); }
        if (creacionHasta) { sub += ` AND h_cr.fecha_hora <= ?`; statsParams.push(endOfDayStr(creacionHasta)); }
        sub += `)`;
        whereConditions += ` AND ${sub}`;
      }

      // Tablas derivadas (LEFT JOIN extra) cuando hay filtro de catorcena. Se
      // computan una sola vez en vez de evaluar EXISTS por cada fila — pasa la
      // query de O(N²) a O(N) cuando hay miles de propuestas.
      let statsExtraJoins = '';
      const statsJoinParams: any[] = [];
      if (rangoPeriodo) {
        whereConditions += ` AND ${SQL_CAMPANIA_EN_RANGO}`;
        statsParams.push(...paramsCampaniaEnRango(rangoPeriodo));
      } else if (yearInicio && yearFin && catorcenaInicio && catorcenaFin) {
        const [catorcenasInicioData, catorcenasFinData] = await Promise.all([
          prisma.catorcenas.findFirst({ where: { a_o: parseInt(yearInicio), numero_catorcena: parseInt(catorcenaInicio) } }),
          prisma.catorcenas.findFirst({ where: { a_o: parseInt(yearFin), numero_catorcena: parseInt(catorcenaFin) } }),
        ]);
        if (catorcenasInicioData && catorcenasFinData) {
          // Alineado con el desglose ([propuestas.controller.ts:2443] usa
          // `sc.inicio_periodo BETWEEN start AND end`). Una propuesta cuenta
          // para Cat X si:
          // (a) tiene al menos una cara que ARRANCA dentro del rango, o
          // (b) no tiene caras (incompleta) y su campaña inicia en el rango.
          statsExtraJoins = `
            LEFT JOIN (
              SELECT DISTINCT CAST(idquote AS UNSIGNED) AS propuesta_id
              FROM solicitudCaras
              WHERE inicio_periodo BETWEEN ? AND ?
            ) cir ON cir.propuesta_id = pr.id
            LEFT JOIN (
              SELECT DISTINCT CAST(idquote AS UNSIGNED) AS propuesta_id
              FROM solicitudCaras
            ) cany ON cany.propuesta_id = pr.id
          `;
          statsJoinParams.push(catorcenasInicioData.fecha_inicio, catorcenasFinData.fecha_fin);
          whereConditions += `
            AND cm.fecha_inicio <= ? AND cm.fecha_fin >= ?
            AND (
              cir.propuesta_id IS NOT NULL
              OR (cany.propuesta_id IS NULL AND cm.fecha_inicio BETWEEN ? AND ?)
            )
          `;
          statsParams.push(
            catorcenasFinData.fecha_fin, catorcenasInicioData.fecha_inicio,
            catorcenasInicioData.fecha_inicio, catorcenasFinData.fecha_fin,
          );
        }
      } else if (yearInicio && yearFin) {
        whereConditions += ` AND cm.fecha_inicio <= ? AND cm.fecha_fin >= ?`;
        statsParams.push(new Date(`${yearFin}-12-31`), new Date(`${yearInicio}-01-01`));
      } else if (yearInicio) {
        whereConditions += ` AND cm.fecha_inicio <= ? AND cm.fecha_fin >= ?`;
        statsParams.push(new Date(`${yearInicio}-12-31`), new Date(`${yearInicio}-01-01`));
      }

      // Filtro por autorización de circuitos (mismo EXISTS y recorte por
      // periodo que getAll) para que los KPIs cuadren con el listado.
      if (autorizacionKeys.length > 0) {
        let catRango: { inicio: Date; fin: Date } | null = null;
        if (yearInicio && yearFin && catorcenaInicio && catorcenaFin) {
          const [ci, cf] = await Promise.all([
            prisma.catorcenas.findFirst({ where: { a_o: parseInt(yearInicio), numero_catorcena: parseInt(catorcenaInicio) } }),
            prisma.catorcenas.findFirst({ where: { a_o: parseInt(yearFin), numero_catorcena: parseInt(catorcenaFin) } }),
          ]);
          if (ci && cf) catRango = { inicio: ci.fecha_inicio, fin: cf.fecha_fin };
        }
        const ex = sqlStatusOAutorizacion('pr.status', statusLista, sqlExisteCaraConAutorizacion(autorizacionKeys, 'pr.id', periodoDesdeFiltro(rangoPeriodo ?? catRango, yearInicio, yearFin)));
        whereConditions += ` AND ${ex.sql}`;
        statsParams.push(...ex.params);
      }

      if (userId && !hasFullVisibility(userRol)) {
        const teamIds = hasTeamVisibility(userRol) ? await getTeamMemberIds(prisma, userId) : undefined;
        const visibleIds = await getVisiblePropuestaIds(prisma, userId, teamIds);
        if (visibleIds.length === 0) {
          const emptyResponse = { success: true, data: { total: 0, byStatus: {}, pendientes: 0, aprobadas: 0, rechazadas: 0 } };
          res.json(emptyResponse);
          return;
        }
        const visiblePh = visibleIds.map(() => '?').join(',');
        whereConditions += ` AND pr.id IN (${visiblePh})`;
        statsParams.push(...visibleIds);
      }

      const statusCounts = await prisma.$queryRawUnsafe<Array<{ status: string; count: bigint }>>(`
        SELECT pr.status, COUNT(DISTINCT pr.id) as count
        FROM propuesta pr
        LEFT JOIN solicitud sl ON sl.id = pr.solicitud_id
        LEFT JOIN cliente cl ON cl.id = pr.cliente_id OR (cl.CUIC = pr.cliente_id AND (sl.sap_database IS NULL OR cl.sap_database = sl.sap_database))
        LEFT JOIN cotizacion ct ON ct.id_propuesta = pr.id
        LEFT JOIN campania cm ON cm.cotizacion_id = ct.id
        ${statsExtraJoins}
        WHERE ${whereConditions}
        GROUP BY pr.status
      `, ...statsJoinParams, ...statsParams);

      const byStatus: Record<string, number> = {};
      let total = 0;
      statusCounts.forEach(item => {
        const status = item.status || 'Sin estado';
        const count = Number(item.count);
        byStatus[status] = count;
        total += count;
      });

      const response = {
        success: true,
        data: {
          total,
          byStatus,
          pendientes: byStatus['Abierto'] || byStatus['Pendiente'] || byStatus['Por aprobar'] || 0,
          aprobadas: byStatus['Atendido'] || byStatus['Aprobada'] || byStatus['Activa'] || 0,
          rechazadas: byStatus['Rechazada'] || 0,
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

  // Get comments for a propuesta (using solicitud_id to share comments with solicitudes)
  async getComments(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const propuestaId = parseInt(id);

      // Get propuesta to find solicitud_id
      const propuesta = await prisma.propuesta.findUnique({
        where: { id: propuestaId },
        select: { solicitud_id: true },
      });

      if (!propuesta) {
        res.status(404).json({ success: false, error: 'Propuesta no encontrada' });
        return;
      }

      // Get comments from 'comentarios' table using solicitud_id (shared with solicitudes)
      const comments = await prisma.comentarios.findMany({
        where: { solicitud_id: propuesta.solicitud_id },
        orderBy: { creado_en: 'desc' },
      });

      // Get user photos by autor_id
      const autorIds = [...new Set(comments.map(c => c.autor_id))];
      const usuarios = autorIds.length > 0 ? await prisma.usuario.findMany({
        where: { id: { in: autorIds } },
        select: { id: true, nombre: true, foto_perfil: true },
      }) : [];
      const usuarioMap = new Map(usuarios.map(u => [u.id, { nombre: u.nombre, foto: u.foto_perfil }]));

      const formattedComments = comments.map(c => ({
        id: c.id,
        comentario: c.comentario,
        creado_en: c.creado_en,
        autor_nombre: usuarioMap.get(c.autor_id)?.nombre || 'Usuario',
        autor_foto: usuarioMap.get(c.autor_id)?.foto || null,
        origen: c.origen,
      }));

      res.json({
        success: true,
        data: formattedComments,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener comentarios';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Add comment to a propuesta (saves to comentarios table using solicitud_id to share with solicitudes)
  async addComment(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { comentario } = req.body;
      const userName = req.user?.nombre || 'Usuario';
      const userId = req.user?.userId || 0;
      const propuestaId = parseInt(id);

      // Obtener la propuesta para conseguir los asignados y solicitud_id
      const propuesta = await prisma.propuesta.findUnique({
        where: { id: propuestaId },
      });

      if (!propuesta) {
        res.status(404).json({ success: false, error: 'Propuesta no encontrada' });
        return;
      }

      // Get campania_id from cotizacion -> campania
      const cotizacionForComment = await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuestaId },
      });
      const campaniaForComment = cotizacionForComment ? await prisma.campania.findFirst({
        where: { cotizacion_id: cotizacionForComment.id },
      }) : null;

      // Save to comentarios table (shared with solicitudes)
      const newComment = await prisma.comentarios.create({
        data: {
          autor_id: userId,
          comentario,
          creado_en: new Date(),
          campania_id: campaniaForComment?.id || 0,
          solicitud_id: propuesta.solicitud_id,
          origen: 'propuesta',
        },
      });

      // Crear notificaciones para todos los involucrados (excepto el autor)
      // Obtener nombre de la cotización/campaña para el título
      const cotizacion = await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuestaId },
      });
      const nombrePropuesta = cotizacion?.nombre_campania || `Propuesta #${propuestaId}`;
      const tituloNotificacion = `Nuevo comentario en propuesta: ${nombrePropuesta}`;
      const descripcionNotificacion = `${userName} comentó: ${comentario.substring(0, 100)}${comentario.length > 100 ? '...' : ''}`;

      // Obtener campaña si existe
      const campania = cotizacion ? await prisma.campania.findFirst({
        where: { cotizacion_id: cotizacion.id },
      }) : null;

      // Obtener solicitud para el creador
      const solicitudData = propuesta.solicitud_id
        ? await prisma.solicitud.findUnique({ where: { id: propuesta.solicitud_id } })
        : null;

      // Recopilar todos los involucrados (sin duplicados, excluyendo al autor)
      const involucrados = new Set<number>();

      // Agregar usuarios asignados de la propuesta
      if (propuesta.id_asignado) {
        propuesta.id_asignado.split(',').forEach(id => {
          const parsed = parseInt(id.trim());
          if (!isNaN(parsed) && parsed !== userId) {
            involucrados.add(parsed);
          }
        });
      }

      // Agregar creador de la solicitud
      if (solicitudData?.usuario_id && solicitudData.usuario_id !== userId) {
        involucrados.add(solicitudData.usuario_id);
      }

      // Notifs: cada una en su propio try/catch (Promise.allSettled) para
      // que un fallo no rompa las demas.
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
              id_solicitud: propuesta.solicitud_id?.toString() || '',
              id_propuesta: propuestaId.toString(),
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
        console.error(`propuestas.addComment: ${notifsFalladas}/${resultados.length} notifs fallaron en propuesta ${propuestaId}`,
          resultados.filter(r => r.status === 'rejected').map((r: any) => r.reason?.message));
      }
      console.log(`propuestas.addComment[prop=${propuestaId}]: notifs ${notifsCreadas} creadas, ${notifsFalladas} falladas, ${involucrados.size} involucrados`);

      // Refrescar la bitácora abierta del detalle de la propuesta en vivo.
      emitToPropuestas(SOCKET_EVENTS.PROPUESTA_ACTUALIZADA, { propuestaId });

      // Audit log SOLO si el autor es Administrador o DEV (no saturar el log
      // con comentarios de usuarios normales en propuestas).
      const rol = req.user?.rol;
      if (rol === 'Administrador' || rol === 'DEV') {
        await logHistorial({
          tipo: 'propuesta',
          refId: propuestaId,
          accion: `Comentó en propuesta #${propuestaId}`,
          usuario: userName,
          usuarioId: userId,
          usuarioRol: rol,
          origen: 'propuestas_comentario',
          extras: {
            propuesta: { id: propuestaId, nombre: nombrePropuesta, campaniaId: campania?.id },
            comentarioPreview: comentario.substring(0, 100),
          },
        });
      }

      res.json({
        success: true,
        data: {
          id: newComment.id,
          comentario: newComment.comentario,
          creado_en: newComment.creado_en,
          autor_nombre: userName,
        },
        message: 'Comentario agregado',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al agregar comentario';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Approve propuesta - complex operation
  async approve(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { precio_simulado, asignados, id_asignados } = req.body;
      const propuestaId = parseInt(id);

      // Get propuesta with related data
      const propuesta = await prisma.propuesta.findUnique({
        where: { id: propuestaId },
      });

      if (!propuesta) {
        res.status(404).json({ success: false, error: 'Propuesta no encontrada' });
        return;
      }

      // Switch de disponibilidad: si algo de lo que eligió el cliente ya lo vendió
      // otra campaña, hay que sustituirlo en la propuesta antes del pase a ventas.
      {
        const disp = await prisma.propuesta_disponibilidad.findUnique({ where: { propuesta_id: propuestaId } });
        if (disp?.activo) {
          if (disp.estado !== 'seleccion_recibida') {
            res.status(409).json({ success: false, error: 'La propuesta usa el switch de disponibilidad y el cliente aún no envía su selección.' });
            return;
          }
          const { reservasPropuesta } = await import('../services/disponibilidad.service');
          const ocupadas = (await reservasPropuesta(propuestaId)).filter(r => r.ocupado);
          if (ocupadas.length > 0) {
            res.status(409).json({
              success: false,
              error: `Sustituye lo ocupado para poder pasar a ventas: ${ocupadas.map(r => r.codigo_unico || r.reserva_id).join(', ')}.`,
            });
            return;
          }
        }
      }

      // Bloqueo si existe CUALQUIER circuito rechazado o en correccion por DG/DCM.
      // Feedback 2026-08-13: mismo criterio que atender solicitud — los circuitos
      // en 'correccion' derivados del filtro DG/DCM tambien impiden avanzar.
      {
        const rech = await verificarCarasRechazadas(propuestaId.toString());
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
            error: `No se puede aprobar: hay circuitos que impiden el avance — ${partesEstado.join(' y ')}. Corrigelos o quitalos antes de continuar.`,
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

      // Get solicitud data
      const solicitud = await prisma.solicitud.findUnique({
        where: { id: propuesta.solicitud_id },
      });

      // Declare outside transaction so post-tx code can use them
      let cotizacion: any = null;
      let campania: any = null;
      // Reservas de OTRAS propuestas desplazadas por esta venta (para notificar).
      let desplazadasVenta: DesplazadaInfo[] = [];
      // Reservas que CRUZAN de la propuesta a la campaña en este pase a ventas.
      // Se registran tras el commit (ver pase-ventas.service) para que la Vista
      // Compartir pinte distinto lo que se agregue despues dentro de la campaña.
      let vendidasIdsPase: number[] = [];

      // Start transaction with extended timeout (30s)
      await prisma.$transaction(async (tx) => {
        // Get cotizacion and campania INSIDE the transaction to avoid race conditions
        cotizacion = await tx.cotizacion.findFirst({
          where: { id_propuesta: propuestaId },
        });

        campania = cotizacion ? await tx.campania.findFirst({
          where: { cotizacion_id: cotizacion.id },
        }) : null;

        // 1. Flip de reservas tentativas a firmes CON guardián de colisión.
        // Feedback jefe 2026-09-08: la aprobación YA NO se bloquea por conflicto
        // ni por quedar incompleta. Las piezas que ya se vendieron firme en otra
        // campaña se QUITAN de la propuesta (el guardián las soft-deletea) y el
        // resto se vende; la campaña puede quedar incompleta (aceptable). Sin
        // riesgo de doble venta: esas piezas se quedan con la otra campaña.
        // (Se removió el candado R6 y el VentaConflictoError/409.)
        const ventaResult = await venderReservasPropuestaConGuardian(tx, propuestaId);
        desplazadasVenta = ventaResult.desplazadas;
        vendidasIdsPase = ventaResult.vendidasIds;
        if (ventaResult.conflictivas > 0) {
          console.log(`[aprobar] propuesta ${propuestaId}: ${ventaResult.conflictivas} pieza(s) ya vendidas en otra campaña se quitaron; puede quedar incompleta.`);
        }

        // 2. Update tareas status
        await tx.tareas.updateMany({
          where: { id_propuesta: String(propuestaId) },
          data: { estatus: 'Aprobada' },
        });

        // Autocomplete "Seguimiento Propuesta" task for the creator
        await tx.tareas.updateMany({
          where: { id_propuesta: String(propuestaId), tipo: 'Seguimiento Propuesta' },
          data: { estatus: 'Atendido' },
        });

        // Cerrar tareas de Autorización como 'Atendido' (no 'Aprobada'):
        // el filtro del UI de tareas activas excluye 'Atendido/Cancelado/Rechazado'
        // pero NO 'Aprobada', asi que las Autorizaciones colgadas seguian
        // apareciendo como pendientes despues de aprobar la propuesta.
        await tx.tareas.updateMany({
          where: {
            id_propuesta: String(propuestaId),
            tipo: { contains: 'Autorización' },
          },
          data: { estatus: 'Atendido' },
        });

        // 3. Update propuesta
        await tx.propuesta.update({
          where: { id: propuestaId },
          data: {
            status: 'Aprobada',
            precio_simulado: precio_simulado || propuesta.precio_simulado,
            asignado: asignados || propuesta.asignado,
            id_asignado: id_asignados || propuesta.id_asignado,
            updated_at: new Date(),
          },
        });

        // 4. Update cotizacion and campania if exists
        if (cotizacion) {
          await tx.cotizacion.update({
            where: { id: cotizacion.id },
            data: {
              status: 'Activa',
              precio: precio_simulado || cotizacion.precio,
            },
          });

          if (campania) {
            await tx.campania.update({
              where: { id: campania.id },
              data: { status: 'Por iniciar', fecha_aprobacion: new Date() },
            });
          }
        }

        // 5. Create seguimiento task
        // if (solicitud && campania) {
        //   await tx.tareas.create({
        //     data: {
        //       tipo: 'Seguimiento Campaña',
        //       responsable: solicitud.nombre_usuario,
        //       estatus: 'Pendientes',
        //       descripcion: 'Ya se atendió la propuesta pero es necesario darle seguimiento',
        //       titulo: campania.nombre,
        //       id_propuesta: String(propuestaId),
        //       id_responsable: solicitud.usuario_id || 0,
        //       fecha_inicio: propuesta.fecha,
        //       fecha_fin: cotizacion?.fecha_fin || propuesta.fecha,
        //       asignado: asignados || propuesta.asignado,
        //       id_asignado: id_asignados || propuesta.id_asignado,
        //       campania_id: campania.id,
        //       id_solicitud: String(propuesta.solicitud_id),
        //     },
        //   });
        // }

        // 5. Create seguimiento task
        if (campania) {
        // Obtener catorcenas incluidas en la campaña para el contenido de la tarea
        const catorcenasQuery = `
          SELECT DISTINCT
            cat.numero_catorcena,
            cat.año as anio,
            cat.fecha_inicio,
            cat.fecha_fin,
            COUNT(DISTINCT rsv.id) as num_caras
          FROM catorcenas cat
          INNER JOIN solicitudCaras sc ON (
            cat.fecha_inicio <= sc.fin_periodo AND cat.fecha_fin >= sc.inicio_periodo
          )
          LEFT JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          WHERE ct.id = ?
          GROUP BY cat.numero_catorcena, cat.año, cat.fecha_inicio, cat.fecha_fin
          ORDER BY cat.año, cat.numero_catorcena
        `;
        const catorcenas = await tx.$queryRawUnsafe<{
          numero_catorcena: number;
          anio: number;
          fecha_inicio: Date;
          fecha_fin: Date;
          num_caras: bigint;
        }[]>(catorcenasQuery, cotizacion?.id);

        // contenido HTML con tabla de catorcenas
        console.log('Catorcenas result:', JSON.stringify(catorcenas, (_, v) => typeof v === 'bigint' ? Number(v) : v));
        const tablaCatorcenas = catorcenas && catorcenas.length > 0 ? catorcenas.map(cat =>
          `Cat ${cat.numero_catorcena}, ${new Date(cat.fecha_inicio).toLocaleDateString('es-MX')}, ${new Date(cat.fecha_fin).toLocaleDateString('es-MX')}`
        ).join('\n') : 'Sin catorcenas definidas';
        console.log('tablaCatorcenas:', tablaCatorcenas);

        // Demo (PERIODOS_LIBRES): en vez de catorcenas se listan los periodos
        // (rangos de fechas) de los circuitos de la campaña.
        let tablaPeriodos = '';
        if (PERIODOS_LIBRES) {
          const periodos = await tx.$queryRawUnsafe<{ inicio_periodo: Date; fin_periodo: Date }[]>(`
            SELECT DISTINCT sc.inicio_periodo, sc.fin_periodo
            FROM solicitudCaras sc
            INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
            WHERE ct.id = ?
            ORDER BY sc.inicio_periodo, sc.fin_periodo
          `, cotizacion?.id);
          const fmtDia = (d: Date) => {
            const [y, m, dd] = new Date(d).toISOString().slice(0, 10).split('-');
            return `${dd}/${m}/${y}`;
          };
          tablaPeriodos = periodos.length > 0
            ? periodos.map(p => `${fmtDia(p.inicio_periodo)} – ${fmtDia(p.fin_periodo)}`).join('\n')
            : 'Sin periodos definidos';
        }

        const contenidoTarea = `
      Cliente: ${solicitud?.razon_social || 'Sin cliente'}
      Campaña: ${campania.nombre}
      Fecha límite: ${cotizacion?.fecha_fin ? new Date(cotizacion.fecha_fin).toLocaleDateString('es-MX') : 'Sin definir'}

      ${PERIODOS_LIBRES ? 'PERIODOS INCLUIDOS' : 'CATORCENAS INCLUIDAS'}:
      ${PERIODOS_LIBRES ? tablaPeriodos : tablaCatorcenas}

      Ver campaña: ${APP_URL}/campanas/${campania.id}
        `.trim();

        // Obtener los IDs de analistas asignados a esta propuesta/solicitud
        const idsAsignados = (id_asignados || propuesta.id_asignado || '')
          .split(',')
          .map((id: string) => parseInt(id.trim()))
          .filter((id: number) => !isNaN(id));

        const usuariosAnalista = idsAsignados.length > 0
          ? await tx.usuario.findMany({
              where: {
                id: { in: idsAsignados },
                deleted_at: null,
                // Coordinador de Diseño no debe recibir tareas de seguimiento de
                // campaña ni de atender propuesta — su flujo es solo Diseño.
                NOT: { user_role: 'Coordinador de Diseño' }
              },
              select: { id: true, nombre: true, correo_electronico: true }
            })
          : [];

        // Crear tarea "Seguimiento Campaña" para cada Analista asignado
        for (const usuarioAnalista of usuariosAnalista) {
          await tx.tareas.create({
            data: {
              tipo: 'Seguimiento Campaña',
              titulo: 'Seguimiento Campaña',
              descripcion: `Dar seguimiento a la campaña: ${campania.nombre}`,
              contenido: contenidoTarea, // ← AQUÍ está toda la info
              estatus: 'Pendiente',
              id_responsable: usuarioAnalista.id,
              responsable: usuarioAnalista.nombre,
              asignado: usuarioAnalista.nombre,
              id_asignado: usuarioAnalista.id.toString(),
              id_solicitud: String(propuesta.solicitud_id),
              id_propuesta: String(propuestaId),
              campania_id: campania.id,
              fecha_inicio: new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })),
              fecha_fin: (() => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })); d.setDate(d.getDate() + 7); return d; })(),
            },
          });
        }

        // Crear notificaciones para asignados de la propuesta (excluyendo Analistas)
        const asignadosPropuesta = propuesta.id_asignado 
          ? propuesta.id_asignado.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id)) 
          : [];
        const analistaIds = usuariosAnalista.map(u => u.id);
        const asignadosSinAnalistas = asignadosPropuesta.filter(id => !analistaIds.includes(id));

        for (const asignadoId of asignadosSinAnalistas) {
          const usuario = await tx.usuario.findUnique({
            where: { id: asignadoId },
            select: { nombre: true, correo_electronico: true, user_role: true }
          });

          // Coordinador de Diseño no recibe notificación "Campaña nueva" — su
          // flujo es solo Diseño (revisión/corrección de artes).
          if (usuario && usuario.user_role === 'Coordinador de Diseño') continue;

          if (usuario) {
            await tx.tareas.create({
              data: {
                tipo: 'Notificación',
                titulo: `Campaña nueva - ${campania.nombre}`,
                descripcion: `Campaña aprobada: ${campania.nombre}. Cliente: ${solicitud?.razon_social || 'Sin nombre'}. Período: ${cotizacion?.fecha_inicio ? new Date(cotizacion.fecha_inicio).toLocaleDateString() : ''} - ${cotizacion?.fecha_fin ? new Date(cotizacion.fecha_fin).toLocaleDateString() : ''}`,
                estatus: 'Pendiente',
                id_responsable: asignadoId,
                responsable: usuario.nombre,
                asignado: usuario.nombre,
                id_asignado: asignadoId.toString(),
                id_solicitud: String(propuesta.solicitud_id),
                id_propuesta: String(propuestaId),
                campania_id: campania.id,
                fecha_inicio: new Date(),
                fecha_fin: new Date(Date.now() + 24 * 60 * 60 * 1000),
              },
            });
          }
        }

        // Diseñadores ya no reciben notificacion "Campaña nueva" — solo deben ver
        // tareas/notificaciones relacionadas a Diseño (Revisión, Corrección, etc.).
      }

        // 6. Add historial entries
        await tx.historial.createMany({
          data: [
            {
              tipo: 'Propuesta',
              ref_id: propuestaId,
              accion: 'Finalización',
              detalles: 'Propuesta Aprobada',
              fecha_hora: new Date(),
            },
            {
              tipo: 'Campaña',
              ref_id: campania?.id || propuestaId,
              accion: 'Creación',
              detalles: 'Se ha creado la campaña',
              fecha_hora: new Date(),
            },
          ],
        });

        // 7. Create notification for solicitud creator
        if (solicitud) {
          const creador = await tx.usuario.findUnique({
            where: { id: solicitud.usuario_id || 0 },
          });

          if (creador) {
            await tx.tareas.create({
              data: {
                tipo: 'Notificación',
                responsable: creador.nombre,
                id_responsable: creador.id,
                estatus: 'Notificación nueva',
                descripcion: `Se ha aprobado la propuesta con el id: ${propuestaId}`,
                titulo: 'Propuesta aprobada',
                id_propuesta: String(propuestaId),
                asignado: creador.nombre,
                id_asignado: String(creador.id),
                fecha_inicio: propuesta.fecha,
                fecha_fin: cotizacion?.fecha_fin || propuesta.fecha,
                id_solicitud: String(propuesta.solicitud_id),
                campania_id: campania?.id || null,
              },
            });
          }
        }
      }, { timeout: 30000 });

      // Foto del pase a ventas: que reservas se vinieron de la propuesta. Va
      // DESPUES del commit a propósito — un fallo aquí no debe tumbar la
      // aprobación; si no se escribe, la Vista Compartir solo deja de colorear
      // por origen y el backfill puede repararlo.
      if (vendidasIdsPase.length > 0) {
        await registrarPaseVentasSeguro(propuestaId, vendidasIdsPase, {
          campaniaId: campania?.id ?? null,
          usuarioId: req.user?.userId,
          usuarioNombre: req.user?.nombre,
          origen: 'aprobacion',
        });
      }

      // #4b: notificar a los dueños de las propuestas cuyas reservas se
      // desplazaron (perdieron la pieza porque esta propuesta la vendió). Se hace
      // tras el commit para no notificar si la aprobación se revierte. Comparte el
      // helper con el alta directa en campaña (createReservas) → aviso idéntico.
      if (desplazadasVenta.length > 0) {
        await notificarReservasDesplazadas(desplazadasVenta, {
          usuarioNombre: req.user?.nombre,
          usuarioId: req.user?.userId,
          campanaId: propuestaId,
          origen: 'aprobacion',
        });
      }

      // #9 (UDC): al crear una campaña de UDC (aeropuerto), mandarle a Tráfico
      // una tarea de "Seguimiento Campaña UDC". Solo UDC. Post-commit y en
      // try/catch: un fallo aquí no debe tumbar el pase a ventas (ya commiteado).
      if (campania) {
        try {
          const sapDbVenta = await getSapDatabaseDePropuesta(propuestaId);
          if ((sapDbVenta || '').toUpperCase() === 'UDC') {
            const yaExiste = await prisma.tareas.findFirst({
              where: { campania_id: campania.id, tipo: 'Seguimiento Campaña UDC' },
              select: { id: true },
            });
            if (!yaExiste) {
              // "Tráfico normal" = cualquier rol de tráfico (mismo criterio que
              // esTrafico = /trafico/i). No existe un rol "Tráfico Aeropuerto".
              const ROLES_TRAFICO = [
                'Gerente de Trafico', 'Coordinador de trafico',
                'Especialista de trafico', 'Auxiliar de trafico', 'Bi Trafico',
              ];
              const trafico = await prisma.usuario.findMany({
                where: { user_role: { in: ROLES_TRAFICO }, deleted_at: null },
                select: { id: true, nombre: true, correo_electronico: true },
              });
              if (trafico.length > 0) {
                await prisma.tareas.create({
                  data: {
                    tipo: 'Seguimiento Campaña UDC',
                    titulo: `Seguimiento campaña UDC - ${campania.nombre}`,
                    descripcion: `Nueva campaña de UDC (aeropuerto AICM): ${campania.nombre}. Cliente: ${solicitud?.razon_social || 'Sin nombre'}. Dar seguimiento.`,
                    estatus: 'Pendiente',
                    id_responsable: Number(req.user?.userId) || 0,
                    responsable: req.user?.nombre ?? 'Sistema',
                    id_solicitud: String(propuesta.solicitud_id ?? ''),
                    id_propuesta: String(propuestaId),
                    campania_id: campania.id,
                    contenido: 'campana',
                    id_asignado: trafico.map(u => u.id).join(','),
                    asignado: trafico.map(u => u.nombre).join(', '),
                    fecha_fin: cotizacion?.fecha_fin || new Date(),
                  },
                });
                for (const t of trafico) {
                  if (t.correo_electronico && await correoPermitido(t.id, 'tarea', 'Seguimiento')) {
                    enviarCorreoTarea(
                      propuesta.solicitud_id || 0,
                      campania.nombre,
                      `Seguimiento de campaña UDC: ${campania.nombre}`,
                      cotizacion?.fecha_fin || new Date(),
                      t.correo_electronico,
                      t.nombre,
                      { cliente: solicitud?.razon_social || undefined, creador: req.user?.nombre || 'Usuario', idCampania: campania.id },
                      `${APP_URL}/campanas/${campania.id}`
                    ).catch(err => console.error('Error correo Tráfico UDC:', err));
                  }
                }
              }
            }
          }
        } catch (err) {
          console.error('Error creando tarea Seguimiento Campaña UDC para Tráfico:', err);
        }
      }

      // Enviar correos a Analistas asignados (Seguimiento Campaña)
      if (campania) {
        const idsAsignadosCorreo = (id_asignados || propuesta.id_asignado || '')
          .split(',')
          .map((id: string) => parseInt(id.trim()))
          .filter((id: number) => !isNaN(id));

        const usuariosAnalistaCorreo = idsAsignadosCorreo.length > 0
          ? await prisma.usuario.findMany({
              where: {
                id: { in: idsAsignadosCorreo },
                deleted_at: null,
              },
              select: { id: true, nombre: true, correo_electronico: true }
            })
          : [];

        // Obtener catorcenas para el correo
        const catorcenaInicio = cotizacion?.fecha_inicio ? await prisma.catorcenas.findFirst({
          where: {
            fecha_inicio: { lte: cotizacion.fecha_inicio },
            fecha_fin: { gte: cotizacion.fecha_inicio },
          },
        }) : null;

        const catorcenaFin = cotizacion?.fecha_fin ? await prisma.catorcenas.findFirst({
          where: {
            fecha_inicio: { lte: cotizacion.fecha_fin },
            fecha_fin: { gte: cotizacion.fecha_fin },
          },
        }) : null;

        const periodoInicioStr = PERIODOS_LIBRES ? fechaCorta(cotizacion?.fecha_inicio) : catorcenaInicio 
          ? `Cat ${catorcenaInicio.numero_catorcena} - ${catorcenaInicio.a_o}` 
          : undefined;
        const periodoFinStr = PERIODOS_LIBRES ? fechaCorta(cotizacion?.fecha_fin) : catorcenaFin 
          ? `Cat ${catorcenaFin.numero_catorcena} - ${catorcenaFin.a_o}` 
          : undefined;

        for (const analista of usuariosAnalistaCorreo) {
          if (analista.correo_electronico
              && await correoPermitido(analista.id, 'tarea', 'Seguimiento')) {
            enviarCorreoTarea(
              propuesta.solicitud_id || 0,
              campania.nombre,
              `Dar seguimiento a la campaña: ${campania.nombre}`,
              cotizacion?.fecha_fin || new Date(),
              analista.correo_electronico,
              analista.nombre,
              {
                cliente: solicitud?.razon_social || undefined,
                creador: req.user?.nombre || 'Usuario',
                periodoInicio: periodoInicioStr,
                periodoFin: periodoFinStr,
                idCampania: campania.id,
              },
              `${APP_URL}/campanas/${campania.id}`
            ).catch(err => console.error('Error enviando correo:', err));
          }
        }

        // Diseñadores ya no reciben correo "Campaña nueva" — solo deben recibir
        // correos relacionados a tareas de Diseño (Revisión, Corrección).

        // Enviar notificaciones a asignados (excluyendo Analistas)
        const asignadosPropuesta = propuesta.id_asignado 
          ? propuesta.id_asignado.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id)) 
          : [];
        const analistaIds = usuariosAnalistaCorreo.map(u => u.id);
        const asignadosSinAnalistas = asignadosPropuesta.filter(id => !analistaIds.includes(id));

        for (const asignadoId of asignadosSinAnalistas) {
          const usuario = await prisma.usuario.findUnique({
            where: { id: asignadoId },
            select: { nombre: true, correo_electronico: true }
          });

          if (usuario?.correo_electronico
              && await correoPermitido(asignadoId, 'notificacion', 'general')) {
            enviarCorreoNotificacion(
              propuesta.solicitud_id || 0,
              `Campaña nueva - ${campania.nombre}`,
              `Campaña aprobada: ${campania.nombre}. Cliente: ${solicitud?.razon_social || 'Sin nombre'}. Período: ${periodoInicioStr || ''} - ${periodoFinStr || ''}`,
              usuario.correo_electronico,
              usuario.nombre,
              {
                accion: 'Campaña aprobada',
                usuario: req.user?.nombre || 'Usuario',
                cliente: solicitud?.razon_social || undefined,
              }
            ).catch(err => console.error('Error enviando correo notificación:', err));
          }
        }
      }

      cache.deletePattern('propuestas:list:');
      cache.deletePattern('campanas:list:');

      res.json({
        success: true,
        message: 'Propuesta aprobada exitosamente',
      });
    } catch (error) {
      // (R6) Un circuito quedó incompleto por un desplazamiento concurrente durante el pase a ventas.
      if (error instanceof CircuitoIncompletoError) {
        res.status(409).json({
          success: false,
          error: 'No se pudo confirmar la venta: durante el proceso se desplazaron piezas y uno o más circuitos quedaron incompletos (otra venta se procesó primero). Revisa el inventario y reintenta.',
          circuitoIncompleto: true,
        });
        return;
      }
      // Guardián de venta: alguna pieza tradicional ya se vendió en otra campaña.
      if (error instanceof VentaConflictoError) {
        res.status(409).json({
          success: false,
          error: `No se puede aprobar: ${error.conflictos.length} pieza(s) ya se vendieron en otra campaña en el período. Edita esas caras y reintenta.`,
          conflictos: error.conflictos,
        });
        return;
      }
      console.error('Error approving propuesta:', error);
      const message = error instanceof Error ? error.message : 'Error al aprobar propuesta';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Get full details for compartir view
  async getFullDetails(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const propuestaId = parseInt(id);

      // Get propuesta
      const propuesta = await prisma.propuesta.findFirst({
        where: { id: propuestaId, deleted_at: null },
      });

      if (!propuesta) {
        res.status(404).json({ success: false, error: 'Propuesta no encontrada' });
        return;
      }

      // Get related data
      const [solicitud, cotizacion, campania, caras] = await Promise.all([
        prisma.solicitud.findUnique({ where: { id: propuesta.solicitud_id } }),
        prisma.cotizacion.findFirst({ where: { id_propuesta: propuestaId } }),
        prisma.campania.findFirst({
          where: {
            cotizacion_id: { in: (await prisma.cotizacion.findMany({ where: { id_propuesta: propuestaId }, select: { id: true } })).map(c => c.id) }
          }
        }),
        prisma.solicitudCaras.findMany({ where: { idquote: String(propuestaId) } }),
      ]);

      // Get cliente name - try by CUIC first (cliente_id stores CUIC), then by id, then fallback
      let clienteNombre = '';
      if (solicitud?.cuic) {
        const cliente = await prisma.cliente.findFirst({ where: { CUIC: parseInt(solicitud.cuic) } });
        clienteNombre = cliente?.T0_U_Cliente || solicitud.marca_nombre || solicitud.razon_social || '';
      } else if (solicitud?.cliente_id) {
        const cliente = await prisma.cliente.findUnique({ where: { id: solicitud.cliente_id } });
        clienteNombre = cliente?.T0_U_Cliente || solicitud.marca_nombre || solicitud.razon_social || '';
      } else {
        clienteNombre = solicitud?.marca_nombre || solicitud?.razon_social || '';
      }

      // Enriquecer caras con grupo_masivo_id (campo no presente en Prisma client cacheado)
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

      res.json({
        success: true,
        data: {
          propuesta,
          solicitud: solicitud ? { ...solicitud, cliente: clienteNombre } : null,
          cotizacion,
          campania,
          caras: carasEnriched,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener detalles';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Get reserved inventory for propuesta
  async getVersionarioData(req: AuthRequest, res: Response): Promise<void> {
    try {
      const status = req.query.status as string;
      const search = req.query.search as string;
      const tipoPeriodo = req.query.tipoPeriodo as string;
      // Periodo por fechas (meses o días); tiene prioridad sobre año/catorcena.
      const rangoPeriodo = parseRangoPeriodo(req.query.fechaInicio, req.query.fechaFin);
      const yearInicio = req.query.yearInicio as string;
      const yearFin = req.query.yearFin as string;
      const catorcenaInicio = req.query.catorcenaInicio as string;
      const catorcenaFin = req.query.catorcenaFin as string;
      const excludeRechazadas = req.query.excludeRechazadas === 'true';
      // Filtros por historial — mismo contrato que getAll/getStats (modo +
      // fecha + estatusValor). El desglose los ignoraba, por lo que el chip
      // de Historial no acotaba nada en esta vista.
      const modoHistorial = req.query.modo as string;
      const fechaDesde = req.query.fechaDesde as string;
      const fechaHasta = req.query.fechaHasta as string;
      const estatusValor = req.query.estatusValor as string;
      const cambioEstatusDesde = (modoHistorial === 'cambio_estatus' ? fechaDesde : '') || (req.query.cambioEstatusDesde as string);
      const cambioEstatusHasta = (modoHistorial === 'cambio_estatus' ? fechaHasta : '') || (req.query.cambioEstatusHasta as string);
      const creacionDesde = (modoHistorial === 'creacion' ? fechaDesde : '') || (req.query.creacionDesde as string);
      const creacionHasta = (modoHistorial === 'creacion' ? fechaHasta : '') || (req.query.creacionHasta as string);
      // Filtro por autorización de circuitos — mismo contrato que getAll/getStats.
      const autorizacionKeys = parseAutorizacionFiltro(req.query.autorizacion);
      const estatusValorLista = parseEstatusValorLista(estatusValor);
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      // Tope: el desglose pide todo sin paginar pero 5000 OOMeaba el back en DO.
      // 1000 cubre ~858 propuestas activas con margen, sin reventar memoria.
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 1000);

      const emptyPayload = {
        inventarios: [] as any[],
        propuestasInfo: [] as any[],
        carasInfo: [] as any[],
        resumenPorCatorcena: [] as any[],
        total: 0,
        page,
        limit,
      };

      // Build WHERE — alineado con /propuestas/stats para que el KPI y el desglose
      // muestren el mismo total. Exige sl.status='Atendida' y filtra ambos casos
      // de 'Pendiente' (lower/Title).
      let whereConditions = `pr.deleted_at IS NULL AND pr.status NOT IN ('pendiente', 'Pendiente', 'Sin solicitud activa') AND sl.status = 'Atendida'`;
      const params: any[] = [];

      // Multiselect (CSV); con `autorizacion` el IN va en OR más abajo (igual que getAll).
      const statusLista = parseStatusLista(status).filter(s => !excludeRechazadas || s !== 'Rechazada');
      const statusEnOr = autorizacionKeys.length > 0;
      if (statusLista.length > 0 && !statusEnOr) {
        whereConditions += ` AND pr.status IN (${statusLista.map(() => '?').join(',')})`;
        params.push(...statusLista);
      }
      if (excludeRechazadas) whereConditions += ` AND pr.status <> 'Rechazada'`;
      if (tipoPeriodo && tipoPeriodo !== 'todas') { whereConditions += ` AND COALESCE(ct.tipo_periodo, 'catorcena') = ?`; params.push(tipoPeriodo); }
      if (search) {
        // OR entre tags, OR entre campos por tag (alineado con getAll/getStats).
        const phrases = search.split('|').map(p => p.trim()).filter(Boolean);
        const numericTerms = phrases.filter(t => !isNaN(parseInt(t)) && String(parseInt(t)) === t);
        const textTerms = phrases.filter(t => isNaN(parseInt(t)) || String(parseInt(t)) !== t);

        const orClauses: string[] = [];
        if (numericTerms.length > 0) {
          // Matchear por pr.id natural Y por cm.id asociado (caso desfase de IDs).
          orClauses.push(`(pr.id IN (${numericTerms.map(() => '?').join(',')}) OR cm.id IN (${numericTerms.map(() => '?').join(',')}))`);
          params.push(...numericTerms.map(t => parseInt(t)));
          params.push(...numericTerms.map(t => parseInt(t)));
        }
        for (const term of textTerms) {
          const sp = `%${term}%`;
          orClauses.push(`(
            pr.descripcion LIKE ? OR
            ct.nombre_campania LIKE ? OR
            COALESCE(sl.marca_nombre, cl.T2_U_Marca) LIKE ? OR
            cl.T0_U_RazonSocial LIKE ? OR
            cl.CUIC LIKE ? OR
            sl.nombre_usuario LIKE ? OR
            pr.asignado LIKE ? OR
            pr.articulo LIKE ? OR
            cm.nombre LIKE ?
          )`);
          params.push(sp, sp, sp, sp, sp, sp, sp, sp, sp);
        }
        if (orClauses.length > 0) {
          whereConditions += ` AND (${orClauses.join(' OR ')})`;
        }
      }
      if (rangoPeriodo) {
        whereConditions += ` AND ${SQL_CAMPANIA_EN_RANGO}`;
        params.push(...paramsCampaniaEnRango(rangoPeriodo));
      } else if (yearInicio && yearFin && catorcenaInicio && catorcenaFin) {
        whereConditions += ` AND cm.fecha_inicio <= (SELECT fecha_fin FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1) AND cm.fecha_fin >= (SELECT fecha_inicio FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1)`;
        params.push(yearFin, catorcenaFin, yearInicio, catorcenaInicio);
      } else if (yearInicio && yearFin) {
        whereConditions += ` AND cm.fecha_inicio <= ? AND cm.fecha_fin >= ?`;
        params.push(new Date(`${yearFin}-12-31`), new Date(`${yearInicio}-01-01`));
      }

      // Filtros por historial (cambio de estatus / creacion) en rango de fechas.
      // Mismo EXISTS que getAll/getStats: si el desglose no lo aplica, muestra
      // el universo completo mientras el listado y los KPIs si estan acotados.
      const endOfDayStr = (d: string): string => `${d} 23:59:59`;
      if (cambioEstatusDesde || cambioEstatusHasta) {
        // "Cambió a ..." es multiselect: OR entre estatus de la entidad (EXISTS
        // sobre "Cambio de estado") y estatus de autorización de circuitos
        // (historial de autorización de la propuesta; ver utils/autorizacionFiltro).
        // Sin selección, cualquier cambio de estado en el rango.
        const ors: string[] = [];
        if (estatusValorLista.estatus.length > 0 || estatusValorLista.auth.length === 0) {
          let sub = `EXISTS (SELECT 1 FROM historial h_ce WHERE h_ce.ref_id = pr.id AND h_ce.tipo = 'Propuesta' AND h_ce.accion = 'Cambio de estado'`;
          if (cambioEstatusDesde) { sub += ` AND h_ce.fecha_hora >= ?`; params.push(new Date(cambioEstatusDesde)); }
          if (cambioEstatusHasta) { sub += ` AND h_ce.fecha_hora <= ?`; params.push(endOfDayStr(cambioEstatusHasta)); }
          const d = sqlDetallesDespuesEn('h_ce.detalles', estatusValorLista.estatus);
          if (d.sql) { sub += ` AND ${d.sql}`; params.push(...d.params); }
          sub += `)`;
          ors.push(sub);
        }
        if (estatusValorLista.auth.length > 0) {
          const sub = sqlPropuestasConCambioAutorizacion(estatusValorLista.auth, cambioEstatusDesde, cambioEstatusHasta);
          ors.push(`pr.id IN (${sub.sql})`);
          params.push(...sub.params);
        }
        whereConditions += ` AND ${ors.length === 1 ? ors[0] : `(${ors.join(' OR ')})`}`;
      }
      if (creacionDesde || creacionHasta) {
        let sub = `EXISTS (SELECT 1 FROM historial h_cr WHERE h_cr.ref_id = pr.id AND h_cr.tipo = 'Propuesta' AND h_cr.accion IN ('Creación','Creacion','Inicio')`;
        if (creacionDesde) { sub += ` AND h_cr.fecha_hora >= ?`; params.push(new Date(creacionDesde)); }
        if (creacionHasta) { sub += ` AND h_cr.fecha_hora <= ?`; params.push(endOfDayStr(creacionHasta)); }
        sub += `)`;
        whereConditions += ` AND ${sub}`;
      }

      // Filtro por autorización de circuitos (mismo criterio que getAll/getStats;
      // con filtro de catorcena solo cuentan los circuitos que la solapan).
      if (autorizacionKeys.length > 0) {
        let catRango: { inicio: Date; fin: Date } | null = null;
        if (yearInicio && yearFin && catorcenaInicio && catorcenaFin) {
          const [ci, cf] = await Promise.all([
            prisma.catorcenas.findFirst({ where: { a_o: parseInt(yearInicio), numero_catorcena: parseInt(catorcenaInicio) } }),
            prisma.catorcenas.findFirst({ where: { a_o: parseInt(yearFin), numero_catorcena: parseInt(catorcenaFin) } }),
          ]);
          if (ci && cf) catRango = { inicio: ci.fecha_inicio, fin: cf.fecha_fin };
        }
        const ex = sqlStatusOAutorizacion('pr.status', statusLista, sqlExisteCaraConAutorizacion(autorizacionKeys, 'pr.id', periodoDesdeFiltro(rangoPeriodo ?? catRango, yearInicio, yearFin)));
        whereConditions += ` AND ${ex.sql}`;
        params.push(...ex.params);
      }

      // Visibility
      const userId = req.user?.userId;
      const userRol = req.user?.rol || '';
      if (userId && !hasFullVisibility(userRol)) {
        const teamIds = hasTeamVisibility(userRol) ? await getTeamMemberIds(prisma, userId) : undefined;
        const visibleIds = await getVisiblePropuestaIds(prisma, userId, teamIds);
        if (visibleIds.length === 0) { res.json({ success: true, data: emptyPayload }); return; }
        whereConditions += ` AND pr.id IN (${visibleIds.map(() => '?').join(',')})`;
        params.push(...visibleIds);
      }

      // 1. Get matching propuesta IDs. Si viene ?propuestaIds=1,2,3 (hasta 50),
      // se usa esa lista directamente (modo "detalle on-demand" para el desglose
      // que carga propuestas individuales al expandir). Si no, query normal.
      const propuestaIdsParam = req.query.propuestaIds as string | undefined;
      let allPropIds: number[];
      if (propuestaIdsParam) {
        const requested = propuestaIdsParam.split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n) && n > 0).slice(0, 50);
        if (requested.length === 0) { res.json({ success: true, data: emptyPayload }); return; }
        // Aplicar visibility filter sobre los IDs pedidos
        if (userId && !hasFullVisibility(userRol)) {
          const teamIds = hasTeamVisibility(userRol) ? await getTeamMemberIds(prisma, userId) : undefined;
          const visibleIds = await getVisiblePropuestaIds(prisma, userId, teamIds);
          const visibleSet = new Set(visibleIds);
          allPropIds = requested.filter(id => visibleSet.has(id));
        } else {
          allPropIds = requested;
        }
        if (allPropIds.length === 0) { res.json({ success: true, data: emptyPayload }); return; }
      } else {
        const idsResult = await prisma.$queryRawUnsafe<{ id: number }[]>(`
          SELECT DISTINCT pr.id FROM propuesta pr
          LEFT JOIN solicitud sl ON sl.id = pr.solicitud_id
          LEFT JOIN cliente cl ON cl.id = pr.cliente_id OR (cl.CUIC = pr.cliente_id AND (sl.sap_database IS NULL OR cl.sap_database = sl.sap_database))
          LEFT JOIN cotizacion ct ON ct.id_propuesta = pr.id
          LEFT JOIN campania cm ON cm.cotizacion_id = ct.id
          WHERE ${whereConditions}
          ORDER BY pr.id DESC
        `, ...params);
        allPropIds = idsResult.map(r => Number(r.id));
      }
      const total = allPropIds.length;
      if (total === 0) { res.json({ success: true, data: emptyPayload }); return; }

      const exportLayoutFlag = req.query.exportLayout === 'true' || req.query.exportLayout === '1';
      const offset = (propuestaIdsParam || exportLayoutFlag) ? 0 : (page - 1) * limit;
      const propIds = (propuestaIdsParam || exportLayoutFlag) ? allPropIds : allPropIds.slice(offset, offset + limit);
      if (propIds.length === 0) { res.json({ success: true, data: { ...emptyPayload, total } }); return; }
      const phIds = propIds.map(() => '?').join(',');

      // 2. Propuesta info — include cotizacion.nombre_campania (proper propuesta name pre-approval)
      const propInfoQuery = `
        SELECT
          pr.id AS propuesta_id, pr.status, pr.descripcion, pr.inversion, pr.asignado,
          cm.nombre AS campana_nombre, cm.fecha_inicio, cm.fecha_fin, cm.status AS campana_status,
          ct.nombre_campania AS nombre_campania,
          COALESCE(sl.marca_nombre, cl.T2_U_Marca, cl.T0_U_Cliente, '') AS anunciante,
          cl.CUIC AS cuic, sl.nombre_usuario AS vendedor,
          COALESCE(ct.tipo_periodo, 'catorcena') AS tipo_periodo,
          cat_ini.numero_catorcena AS catorcena_inicio_num, cat_ini.año AS catorcena_inicio_anio,
          cat_fin.numero_catorcena AS catorcena_fin_num, cat_fin.año AS catorcena_fin_anio
        FROM propuesta pr
          LEFT JOIN cotizacion ct ON ct.id_propuesta = pr.id
          LEFT JOIN campania cm ON cm.cotizacion_id = ct.id
          LEFT JOIN solicitud sl ON sl.id = pr.solicitud_id
          LEFT JOIN cliente cl ON cl.id = pr.cliente_id OR (cl.CUIC = pr.cliente_id AND (sl.sap_database IS NULL OR cl.sap_database = sl.sap_database))
          LEFT JOIN catorcenas cat_ini ON cm.fecha_inicio BETWEEN cat_ini.fecha_inicio AND cat_ini.fecha_fin
          LEFT JOIN catorcenas cat_fin ON cm.fecha_fin BETWEEN cat_fin.fecha_inicio AND cat_fin.fecha_fin
        WHERE pr.id IN (${phIds})
      `;

      // 3. Bulk inventory query (join through cotizacion to avoid CAST — enables index usage)
      const invQuery = `
        SELECT
          ct.id_propuesta AS propuesta_id,
          GROUP_CONCAT(DISTINCT rsv.id ORDER BY rsv.id SEPARATOR ',') as rsv_ids,
          MIN(i.id) as id,
          -- Des-agrupado: cada cara sale con su codigo_unico real y su Flujo/Contraflujo
          -- (antes se fusionaban los muebles completos en "BASE_completo_CIUDAD" / 'Completo').
          MIN(i.codigo_unico) as codigo_unico,
          MIN(i.tipo_de_cara) as tipo_de_cara,
          MIN(i.mueble) as mueble, MIN(i.plaza) as plaza, MIN(i.estado) as estado,
          MIN(i.tradicional_digital) as tradicional_digital,
          MIN(i.tarifa_publica) as tarifa_publica,
          MAX(rsv.estatus) as estatus_reserva,
          MAX(sc.id) AS solicitud_caras_id,
          MAX(sc.articulo) as articulo, MAX(sc.tipo) as tipo_medio,
          MAX(sc.inicio_periodo) as inicio_periodo, MAX(sc.fin_periodo) as fin_periodo,
          CAST(COUNT(DISTINCT rsv.id) AS UNSIGNED) AS caras_totales,
          MAX(sc.formato) as formato,
          COALESCE(MAX(sc.tarifa_publica), MIN(i.tarifa_publica), 0) as tarifa_publica_sc,
          MAX(sc.bonificacion) as bonificacion_sc,
          MAX(sc.costo) as renta, MAX(sc.cortesia) as cortesia,
          COALESCE(rsv.grupo_completo_id, rsv.id) as grupo_completo_id,
          cat.numero_catorcena, cat.año as anio_catorcena
        FROM solicitudCaras sc
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL
          INNER JOIN espacio_inventario epIn ON epIn.id = rsv.inventario_id
          INNER JOIN inventarios i ON i.id = epIn.inventario_id
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE ct.id_propuesta IN (${phIds})
        GROUP BY ct.id_propuesta, rsv.id, sc.id, cat.numero_catorcena, cat.año
        ORDER BY ct.id_propuesta, cat.año, cat.numero_catorcena
      `;

      // 4b. Resumen ligero por (propuesta, catorcena) — barato y siempre
      // disponible. Sirve para que el front muestre los badges
      // (Circuitos/Caras/Bonif/Tarifa/Inversión) a nivel propuesta antes de
      // expandir, ya filtrados por la catorcena del bucket. La inversión por
      // catorcena se calcula sumando sc.costo de las caras de esa catorcena.
      const resumenCatorcenaQuery = `
        SELECT
          ct.id_propuesta AS propuesta_id,
          cat.numero_catorcena,
          cat.año AS anio_catorcena,
          COUNT(*) AS circuitos_count,
          COALESCE(SUM(sc.caras + sc.bonificacion), 0) AS caras_total,
          COALESCE(SUM(sc.bonificacion), 0) AS bonif_total,
          MAX(sc.tarifa_publica) AS tarifa_representativa,
          COALESCE(SUM(sc.costo), 0) AS inversion_catorcena
        FROM solicitudCaras sc
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE ct.id_propuesta IN (${phIds})
        GROUP BY ct.id_propuesta, cat.numero_catorcena, cat.año
      `;

      // 4. Caras info per propuesta (join through cotizacion + LEFT JOIN reservas to avoid correlated subquery)
      const carasQuery = `
        SELECT
          ct.id_propuesta AS propuesta_id,
          sc.id AS sc_id, sc.articulo, sc.ciudad, sc.formato,
          sc.tarifa_publica,
          sc.caras AS caras_solicitadas, sc.bonificacion,
          (sc.caras + sc.bonificacion) AS caras_esperadas,
          COUNT(r2.id) AS reservas_count,
          cat.numero_catorcena, cat.año AS anio_catorcena
        FROM solicitudCaras sc
          INNER JOIN cotizacion ct ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
          LEFT JOIN reservas r2 ON r2.solicitudCaras_id = sc.id AND r2.deleted_at IS NULL
          LEFT JOIN catorcenas cat ON sc.inicio_periodo BETWEEN cat.fecha_inicio AND cat.fecha_fin
        WHERE ct.id_propuesta IN (${phIds})
        GROUP BY ct.id_propuesta, sc.id, sc.articulo, sc.ciudad, sc.formato,
                 sc.tarifa_publica, sc.caras, sc.bonificacion, cat.numero_catorcena, cat.año
        ORDER BY ct.id_propuesta, cat.año, cat.numero_catorcena
      `;

      // Modo ligero: cuando ?lite=true, solo devuelve propuestasInfo. Esto evita
      // las dos queries pesadas (inventarios + caras) que con muchos miles de
      // reservas estaban saturando memoria y conexiones de DB (Hostinger pruebas
      // capeaba a ~100 conexiones, los joins masivos las agotaban).
      // El front del desglose usa lite=true por default y agrupa solo sobre
      // propuestasInfo. Si en el futuro hace falta inventarios al expandir,
      // se carga on-demand por propuesta.
      const lite = req.query.lite === 'true' || req.query.lite === '1';
      // exportLayout: replica el patrón del versionario de campañas. El back
      // procesa TODOS los propuestaIds filtrados en batches secuenciales
      // (30 a la vez) sin tope de 1000 propIds. Devuelve full data en una
      // sola request — el front no tiene que hacer 16 round-trips.
      const exportLayout = req.query.exportLayout === 'true' || req.query.exportLayout === '1';

      const QUERY_TIMEOUT = 60000;
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Versionario query timeout')), QUERY_TIMEOUT)
      );

      // Si hay filtro de rango catorcena, restringir invs/caras a ese rango.
      // Aplica al flujo regular (lite=false) Y al exportLayout — así footer y
      // export usan el mismo criterio: "propuestas con circuitos EN el rango".
      //
      // Optimización: en lugar de `(cat.año * 100 + cat.numero_catorcena) BETWEEN ...`
      // (expresión computada, NO usa índice), resolvemos las fechas reales
      // del rango y usamos `sc.inicio_periodo BETWEEN fecha_ini AND fecha_fin`,
      // que SÍ usa índice y reduce tiempo ~50-70%.
      const hasCatRange = !!(yearInicio && yearFin && catorcenaInicio && catorcenaFin);
      let catWhereInv = '';
      if (hasCatRange) {
        const catRows = await prisma.$queryRawUnsafe<{ inicio: Date | string | null; fin: Date | string | null }[]>(`
          SELECT
            (SELECT fecha_inicio FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1) AS inicio,
            (SELECT fecha_fin    FROM catorcenas WHERE año = ? AND numero_catorcena = ? LIMIT 1) AS fin
        `, parseInt(yearInicio), parseInt(catorcenaInicio), parseInt(yearFin), parseInt(catorcenaFin));
        const r = catRows[0];
        if (r?.inicio && r?.fin) {
          const fmt = (d: Date | string): string => {
            const dt = d instanceof Date ? d : new Date(d);
            const yy = dt.getUTCFullYear();
            const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
            const dd = String(dt.getUTCDate()).padStart(2, '0');
            return `${yy}-${mm}-${dd}`;
          };
          catWhereInv = ` AND sc.inicio_periodo BETWEEN '${fmt(r.inicio)}' AND '${fmt(r.fin)}'`;
        }
      }
      const filteredInvQuery = catWhereInv
        ? invQuery.replace(`WHERE ct.id_propuesta IN (${phIds})`, `WHERE ct.id_propuesta IN (${phIds})${catWhereInv}`)
        : invQuery;
      const filteredCarasQuery = catWhereInv
        ? carasQuery.replace(`WHERE ct.id_propuesta IN (${phIds})`, `WHERE ct.id_propuesta IN (${phIds})${catWhereInv}`)
        : carasQuery;

      let propInfo: any, inventario: any, carasInfo: any, resumenCatorcena: any;
      if (exportLayout) {
        const injectCatFilterInv = (sql: string) => sql; // ya está filtrado arriba

        // Batches de 30, secuenciales, para no saturar conexiones DB.
        const BATCH_SIZE = 30;
        const propInfoArr: any[] = [];
        const inventarioArr: any[] = [];
        const carasArr: any[] = [];
        const resumenArr: any[] = [];
        for (let i = 0; i < propIds.length; i += BATCH_SIZE) {
          const batch = propIds.slice(i, i + BATCH_SIZE);
          const batchPh = batch.map(() => '?').join(',');
          const bPropQ = propInfoQuery.replace(`pr.id IN (${phIds})`, `pr.id IN (${batchPh})`);
          const bInvQ = injectCatFilterInv(filteredInvQuery).replace(`ct.id_propuesta IN (${phIds})`, `ct.id_propuesta IN (${batchPh})`);
          const bCarQ = injectCatFilterInv(filteredCarasQuery).replace(`ct.id_propuesta IN (${phIds})`, `ct.id_propuesta IN (${batchPh})`);
          const bResQ = resumenCatorcenaQuery.replace(`ct.id_propuesta IN (${phIds})`, `ct.id_propuesta IN (${batchPh})`);
          const [pi, inv, ci, rc] = await Promise.all([
            prisma.$queryRawUnsafe<any[]>(bPropQ, ...batch),
            prisma.$queryRawUnsafe<any[]>(bInvQ, ...batch),
            prisma.$queryRawUnsafe<any[]>(bCarQ, ...batch),
            prisma.$queryRawUnsafe<any[]>(bResQ, ...batch),
          ]);
          propInfoArr.push(...pi);
          inventarioArr.push(...inv);
          carasArr.push(...ci);
          resumenArr.push(...rc);
        }
        propInfo = propInfoArr;
        inventario = inventarioArr;
        carasInfo = carasArr;
        resumenCatorcena = resumenArr;
      } else if (lite) {
        [propInfo, resumenCatorcena] = await Promise.race([
          Promise.all([
            prisma.$queryRawUnsafe(propInfoQuery, ...propIds),
            prisma.$queryRawUnsafe(resumenCatorcenaQuery, ...propIds),
          ]),
          timeoutPromise as never,
        ]);
        inventario = [];
        carasInfo = [];
      } else {
        [propInfo, inventario, carasInfo, resumenCatorcena] = await Promise.race([
          Promise.all([
            prisma.$queryRawUnsafe(propInfoQuery, ...propIds),
            prisma.$queryRawUnsafe(filteredInvQuery, ...propIds),
            prisma.$queryRawUnsafe(filteredCarasQuery, ...propIds),
            prisma.$queryRawUnsafe(resumenCatorcenaQuery, ...propIds),
          ]),
          timeoutPromise as never,
        ]);
      }

      const result = JSON.parse(JSON.stringify({
        inventarios: inventario,
        propuestasInfo: propInfo,
        carasInfo: carasInfo,
        resumenPorCatorcena: resumenCatorcena,
        total,
        page,
        limit,
      }, (_, value) => typeof value === 'bigint' ? Number(value) : value));

      res.json({ success: true, data: result });
    } catch (error) {
      console.error('Error en getVersionarioData:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener datos del versionario';
      res.status(500).json({ success: false, error: message });
    }
  }

  async getInventarioReservado(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const propuestaId = parseInt(id);

      // Red de seguridad del versionado: si algun flujo que creo reservas no
      // paso por los ganchos (o el circuito se completo por otra via), al abrir
      // la Vista Compartir se registra la version. Es idempotente y barato.
      await evaluarCompletadoSeguro(propuestaId, {
        usuarioId: req.user?.userId,
        usuarioNombre: req.user?.nombre,
        origen: 'lectura-compartir',
      });

      // Ultima version completada de cada circuito + 'no_vigente' en gris.
      // Mismo SQL base que el endpoint publico (inventario-propuesta.service).
      const inventario = await getInventarioPropuestaConVersion(propuestaId);

      res.json({
        success: true,
        data: inventario,
      });
    } catch (error) {
      console.error('Error en getInventarioReservado propuesta:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener inventario';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Public endpoint (no auth): descarga KML del inventario seleccionado de una propuesta.
  // Lo usa el visor de mapa publico (boton "Descargar KML").
  // ?ids=1,2,3 -> ids de inventario seleccionados; sin ids se exporta todo el inventario.
  async getPublicKML(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const propuestaId = parseInt(id);

      const idsParam = typeof req.query.ids === 'string' ? req.query.ids : '';
      const selectedIds = new Set(
        idsParam.split(',').map(s => parseInt(s.trim(), 10)).filter(n => Number.isFinite(n))
      );

      // Mismas filas que la vista publica (ultima version completada por
      // circuito; las piezas desplazadas/quitadas vienen como 'no_vigente').
      const inventario = await getInventarioPropuestaConVersion(propuestaId);

      // Filtrar por seleccion y dedup por id de inventario (un punto por ubicacion).
      // Si una pieza aparece vigente en una catorcena y no vigente en otra, gana la vigente.
      const porInv = new Map<number, typeof inventario[number]>();
      for (const item of inventario) {
        const invId = Number(item.id);
        if (selectedIds.size > 0 && !selectedIds.has(invId)) continue;
        if (item.latitud == null || item.longitud == null) continue;
        const prev = porInv.get(invId);
        if (!prev || (prev.estado_version === 'no_vigente' && item.estado_version !== 'no_vigente')) porInv.set(invId, item);
      }
      const puntos = [...porInv.values()];

      const esc = (v: any) => String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

      const placemarks = puntos.map(i => `
    <Placemark>
      <name>${esc(i.codigo_unico)}${i.estado_version === 'no_vigente' ? ' (Reasignando)' : ''}${i.origen_reserva === 'campana' ? ' [Nuevo en campaña]' : ''}</name>
      <description><![CDATA[Plaza: ${i.plaza || 'N/A'}<br/>Tipo: ${i.tipo_de_cara || 'N/A'}<br/>Formato: ${i.mueble || 'N/A'}<br/>Ubicacion: ${i.ubicacion || 'N/A'}<br/>Caras: ${Number(i.caras_totales)}${i.estado_version === 'no_vigente' ? '<br/><b>Estado:</b> Reasignando' : ''}]]></description>
      <Point><coordinates>${i.longitud},${i.latitud},0</coordinates></Point>
    </Placemark>`).join('');

      const kml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>Propuesta ${propuestaId} - ${puntos.length} ubicaciones</name>${placemarks}
  </Document>
</kml>`;

      res.setHeader('Content-Type', 'application/vnd.google-earth.kml+xml; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="propuesta_${propuestaId}.kml"`);
      res.send(kml);
    } catch (error) {
      console.error('Error en getPublicKML propuesta:', error);
      res.status(500).send('Error al generar KML');
    }
  }

  // Public endpoint for client view (no auth required)
  async getPublicDetails(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const propuestaId = parseInt(id);

      // Get propuesta
      const propuesta = await prisma.propuesta.findFirst({
        where: { id: propuestaId, deleted_at: null },
      });

      if (!propuesta) {
        res.status(404).json({ success: false, error: 'Propuesta no encontrada' });
        return;
      }

      // Get related data
      const [solicitud, cotizacion, campania, caras] = await Promise.all([
        prisma.solicitud.findUnique({ where: { id: propuesta.solicitud_id } }),
        prisma.cotizacion.findFirst({ where: { id_propuesta: propuestaId } }),
        prisma.campania.findFirst({
          where: {
            cotizacion_id: { in: (await prisma.cotizacion.findMany({ where: { id_propuesta: propuestaId }, select: { id: true } })).map(c => c.id) }
          }
        }),
        prisma.solicitudCaras.findMany({ where: { idquote: String(propuestaId) } }),
      ]);

      // Get cliente name - try by CUIC first (cliente_id stores CUIC), then by id, then fallback
      let clienteNombre = '';
      if (solicitud?.cuic) {
        const cliente = await prisma.cliente.findFirst({ where: { CUIC: parseInt(solicitud.cuic) } });
        clienteNombre = cliente?.T0_U_Cliente || solicitud.marca_nombre || solicitud.razon_social || '';
      } else if (solicitud?.cliente_id) {
        const cliente = await prisma.cliente.findUnique({ where: { id: solicitud.cliente_id } });
        clienteNombre = cliente?.T0_U_Cliente || solicitud.marca_nombre || solicitud.razon_social || '';
      } else {
        clienteNombre = solicitud?.marca_nombre || solicitud?.razon_social || '';
      }

      // Get catorcena info from campaign dates
      let catorcenaInicio = null;
      let anioInicio = null;
      let catorcenaFin = null;
      let anioFin = null;

      if (campania) {
        // Get catorcena for fecha_inicio
        const catInicio = await prisma.$queryRaw<any[]>`
          SELECT numero_catorcena, año as anio
          FROM catorcenas
          WHERE ${campania.fecha_inicio} BETWEEN fecha_inicio AND fecha_fin
          LIMIT 1
        `;
        if (catInicio.length > 0) {
          catorcenaInicio = Number(catInicio[0].numero_catorcena);
          anioInicio = Number(catInicio[0].anio);
        }

        // Get catorcena for fecha_fin
        const catFin = await prisma.$queryRaw<any[]>`
          SELECT numero_catorcena, año as anio
          FROM catorcenas
          WHERE ${campania.fecha_fin} BETWEEN fecha_inicio AND fecha_fin
          LIMIT 1
        `;
        if (catFin.length > 0) {
          catorcenaFin = Number(catFin[0].numero_catorcena);
          anioFin = Number(catFin[0].anio);
        }
      }

      // Inventario: ultima version completada de cada circuito (las piezas
      // desplazadas/quitadas despues vienen como estado_version 'no_vigente').
      // Endpoint publico: solo lee, NO evalua/escribe versiones.
      // El motivo técnico de una pieza no vigente (desplazada, eliminada,
      // reasignada) es información interna: al cliente solo le llega el estado
      // "Reasignando". Se quita del payload aquí, no en el front.
      const serializedInventario = (await getInventarioPropuestaConVersion(propuestaId))
        .map(({ motivo_no_vigente: _motivo, ...fila }) => fila);

      // Capas de POI / poligonos con las que Trafico armo cada circuito. Al
      // cliente solo le llegan las marcadas visible_cliente (lo decide Trafico
      // por capa). Ver capas-mapa.service.ts.
      const capas = await listarCapasPropuesta(propuestaId, { soloVisibles: true });

      // Métricas de audiencia (servicio único) sobre lo reservado/vendido. Solo
      // viajan si la propuesta las muestra (interruptor al compartir).
      const audienciaVisible = await mostrarAudienciaPropuesta(propuestaId);
      // Campaña viva = se calcula sobre lo vendido; si no, sobre lo reservado.
      const campaniaViva = !!campania && !['inactiva', 'rechazada', 'cancelada'].includes((campania.status || '').toLowerCase());
      const audiencia = audienciaVisible
        ? await calcularAudienciaRegistro(campaniaViva ? 'campania' : 'propuesta', campaniaViva ? campania!.id : propuestaId)
        : null;
      const inventarioCliente = audienciaVisible
        ? serializedInventario
        : serializedInventario.map(({ aud_impactos: _i, aud_alcance: _a, aud_frecuencia: _f, aud_nivel: _n, ...fila }) => fila);

      res.json({
        success: true,
        data: {
          propuesta: {
            id: propuesta.id,
            status: propuesta.status,
            descripcion: propuesta.descripcion,
            notas: propuesta.notas,
            fecha: propuesta.fecha,
            catorcena_inicio: catorcenaInicio,
            anio_inicio: anioInicio,
            catorcena_fin: catorcenaFin,
            anio_fin: anioFin,
          },
          solicitud: solicitud ? {
            cuic: solicitud.cuic,
            cliente: clienteNombre,
            razon_social: solicitud.razon_social,
            unidad_negocio: solicitud.unidad_negocio,
            marca_nombre: solicitud.marca_nombre,
            asesor: solicitud.asesor,
            agencia: solicitud.agencia,
            producto_nombre: solicitud.producto_nombre,
            categoria_nombre: solicitud.categoria_nombre,
          } : null,
          cotizacion: cotizacion ? {
            nombre_campania: cotizacion.nombre_campania,
            fecha_inicio: cotizacion.fecha_inicio,
            fecha_fin: cotizacion.fecha_fin,
            numero_caras: cotizacion.numero_caras,
            bonificacion: cotizacion.bonificacion,
            precio: cotizacion.precio,
            tipo_periodo: cotizacion.tipo_periodo,
          } : null,
          campania: campania ? {
            id: campania.id,
            nombre: campania.nombre,
            status: campania.status,
          } : null,
          caras,
          inventario: inventarioCliente,
          capas,
          audiencia_visible: audienciaVisible,
          audiencia,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al obtener detalles';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Create reservas for a propuesta
  async createReservas(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const propuestaId = parseInt(id);
      const { reservas, solicitudCaraId, clienteId, fechaInicio, fechaFin } = req.body;
      // [Muebles completos — separación total] Ya NO se ligan las caras con
      // grupo_completo_id. Reservar-juntos sigue creando ambas caras (vienen en
      // `reservas`), pero cada una queda independiente. Se ignora a propósito el
      // flag `agruparComoCompleto` del body.
      const agruparComoCompleto = false;

      if (!reservas || !Array.isArray(reservas) || reservas.length === 0) {
        res.status(400).json({ success: false, error: 'No hay reservas para guardar' });
        return;
      }

      // Bloqueo Ajuste Comercial: Tráfico no reserva mientras el asesor la tiene.
      const bloqueoAC = await bloqueoAjusteComercialPropuesta(prisma, propuestaId, req.user?.rol);
      if (bloqueoAC) {
        res.status(403).json({ success: false, error: bloqueoAC });
        return;
      }

      // 0. Get all solicitudCaras IDs for duplicate check
      const proposalCaras = await prisma.solicitudCaras.findMany({
        where: { idquote: String(propuestaId) },
        select: { id: true }
      });
      const proposalCaraIds = proposalCaras.map(p => p.id);

      // Verify propuesta exists
      const propuesta = await prisma.propuesta.findFirst({
        where: { id: propuestaId, deleted_at: null },
      });

      if (!propuesta) {
        res.status(404).json({ success: false, error: 'Propuesta no encontrada' });
        return;
      }

      // Guard: no reservar sobre propuesta ya pasada a ventas. El modal de Ajuste de Caras
      // en NotificacionesPage dejaba agregar caras aquí y nacían 'Reservado' colgadas
      // (caso Oral B 30-oct-2026: 116 caras cat 23 invisibles para candados).
      if (propuesta.status === 'Aprobada' || propuesta.status === 'Pase a ventas') {
        res.status(403).json({
          success: false,
          error: 'La propuesta ya tiene la venta confirmada. Agrega las reservas desde Campañas.',
        });
        return;
      }

      // Check authorization only for the specific cara being reserved (not all caras in propuesta)
      let esCortesia = false;
      if (solicitudCaraId) {
        const caraToReserve = await prisma.solicitudCaras.findUnique({
          where: { id: parseInt(solicitudCaraId) },
          select: { id: true, autorizacion_dg: true, autorizacion_dcm: true, cortesia: true }
        });
        if (caraToReserve) {
          esCortesia = caraToReserve.cortesia === 1;
          // Demo: sin autorizaciones de Dirección no se bloquea por pendientes.
          const pendingDg = AUTORIZACIONES_DIRECCION_HABILITADAS && caraToReserve.autorizacion_dg === 'pendiente';
          const pendingDcm = AUTORIZACIONES_DIRECCION_HABILITADAS && caraToReserve.autorizacion_dcm === 'pendiente';
          if (pendingDg || pendingDcm) {
            const reasons = [];
            if (pendingDg) reasons.push('Dirección General');
            if (pendingDcm) reasons.push('DCM');
            res.status(400).json({
              success: false,
              error: `No se puede asignar inventario a esta cara. Pendiente de autorización: ${reasons.join(' y ')}.`,
              autorizacion: { pendientesDg: pendingDg ? 1 : 0, pendientesDcm: pendingDcm ? 1 : 0 }
            });
            return;
          }
        }
      }

      // CANDADO anti-desfase: la fecha debe caer dentro del periodo (catorcena)
      // de la cara. Antes el server no lo validaba y se colaban reservas en una
      // catorcena distinta a la del circuito (bug periodo↔calendario).
      if (solicitudCaraId) {
        const errPeriodo = await validarFechaEnPeriodoCara(solicitudCaraId, fechaInicio);
        if (errPeriodo) {
          res.status(400).json({ success: false, error: errPeriodo });
          return;
        }
      }

      // Create calendario entry. Anti-calendario-inflado (bug 81543): CATORCENA se
      // ancla a la catorcena real de la fecha; MENSUAL respeta el rango.
      const cotizPeriodoCr = await prisma.cotizacion.findFirst({
        where: { id_propuesta: propuestaId },
        select: { tipo_periodo: true },
      });
      const calendario = await resolverCalendarioReserva(
        prisma,
        new Date(fechaInicio),
        new Date(fechaFin),
        cotizPeriodoCr?.tipo_periodo === 'mensual',
      );

      // Espacios ya bloqueados en el período (excluyendo los de esta propuesta).
      // Helper centralizado: ver inventario-bloqueo.service.ts. Usa rango de
      // fechas directo contra solicitudCaras.inicio_periodo (no via calendario_id,
      // que tenía data sucia y dejaba colar dupes).
      const fechaIni = new Date(fechaInicio);
      const fechaFinDate = new Date(fechaFin);
      const espaciosReservadosEnPeriodo = await getEspaciosBloqueados({
        fechaInicio: fechaIni,
        fechaFin: fechaFinDate,
        excludeCaraIds: proposalCaraIds,
      });

      // Group reservas by whether they are completo (flujo + contraflujo at same location)
      const gruposCompletos: Map<string, number[]> = new Map();
      let reservasNormales: typeof reservas = [];

      // Only group if agruparComoCompleto is enabled
      if (agruparComoCompleto) {
        // First pass: identify grupos completos by location
        const locationMap: Map<string, typeof reservas> = new Map();
        for (const reserva of reservas) {
          const locationKey = `${reserva.latitud}-${reserva.longitud}`;
          if (!locationMap.has(locationKey)) {
            locationMap.set(locationKey, []);
          }
          locationMap.get(locationKey)!.push(reserva);
        }

        // Get max grupo_completo_id from database to avoid collisions
        const maxGrupoResult = await prisma.$queryRaw<[{ max_grupo: number | null }]>`
          SELECT MAX(grupo_completo_id) as max_grupo FROM reservas WHERE grupo_completo_id IS NOT NULL
        `;
        let nextGrupoCompletoId = (maxGrupoResult[0]?.max_grupo || 0) + 1;

        // Second pass: determine if location has both flujo and contraflujo
        for (const [locationKey, locationReservas] of locationMap) {
          const hasFlujo = locationReservas.some(r => r.tipo === 'Flujo');
          const hasContraflujo = locationReservas.some(r => r.tipo === 'Contraflujo');

          if (hasFlujo && hasContraflujo) {
            // This is a grupo completo - use sequential ID
            const grupoId = nextGrupoCompletoId++;
            for (const reserva of locationReservas) {
              if (reserva.tipo === 'Flujo' || reserva.tipo === 'Contraflujo') {
                if (!gruposCompletos.has(String(grupoId))) {
                  gruposCompletos.set(String(grupoId), []);
                }
                gruposCompletos.get(String(grupoId))!.push(reserva.inventario_id);
              }
            }
          } else {
            reservasNormales.push(...locationReservas);
          }
        }
      } else {
        // No grouping - all reservas are treated as normal
        reservasNormales = [...reservas];
      }

      // Get espacio_inventario ids for the inventario_ids (only for items without espacio_id)
      const inventarioIdsWithoutEspacio = reservas.filter(r => !r.espacio_id).map(r => r.inventario_id);
      const espacios = inventarioIdsWithoutEspacio.length > 0
        ? await prisma.espacio_inventario.findMany({
            where: { inventario_id: { in: inventarioIdsWithoutEspacio } },
            orderBy: { numero_espacio: 'asc' },
          })
        : [];

      // Agrupar espacios por inventario_id para encontrar el primer disponible
      const espaciosPorInventario = new Map<number, number[]>();
      for (const esp of espacios) {
        if (!espaciosPorInventario.has(esp.inventario_id)) {
          espaciosPorInventario.set(esp.inventario_id, []);
        }
        espaciosPorInventario.get(esp.inventario_id)!.push(esp.id);
      }

      // Función helper para encontrar el primer espacio disponible de un inventario
      const encontrarEspacioDisponible = (inventarioId: number): number | null => {
        const espaciosDelInventario = espaciosPorInventario.get(inventarioId);
        if (!espaciosDelInventario) return null;

        for (const espacioId of espaciosDelInventario) {
          if (!espaciosReservadosEnPeriodo.has(espacioId)) {
            return espacioId;
          }
        }
        return null; // Todos los espacios están ocupados
      };

      // Create reservas
      const createdReservas: { id: number }[] = [];
      // Detalle de lo que NO se pudo reservar, con motivo. Antes cada descarte
      // era un console.warn y el front solo recibia un numero: el usuario nunca
      // sabia CUALES piezas se perdieron ni por que (y re-reservaba a ciegas).
      const omitidosDetalle: { inventario_id: number; motivo: string }[] = [];
      const totalReservas = reservas.length;
      let reservasProcesadas = 0;

      // PREFETCH 1: reservas ACTIVAS de esta cara (1 query) para dedup en memoria,
      // en vez de un findFirst por item (antes ~1 query por reserva).
      const existentesCara = new Set<number>(
        (await prisma.reservas.findMany({
          where: { solicitudCaras_id: solicitudCaraId, deleted_at: null },
          select: { inventario_id: true },
        })).map(r => r.inventario_id)
      );

      // PLANIFICACIÓN (serial, en memoria): asigna espacio a cada item respetando
      // el Set de bloqueados/usados y descarta los que no aplican. El Set se marca
      // AQUÍ para que dos items del request no tomen el mismo espacio. La garantía
      // anti-doble-booking real (cross-request) sigue siendo el SELECT FOR UPDATE
      // dentro de createReservaConLock.
      type WorkItem = { espacioId: number; estatus: string; grupoCompletoId: number | null; invId: number };
      const workList: WorkItem[] = [];
      const planItem = (reserva: typeof reservas[number], grupoCompletoId: number | null): void => {
        const espacioId = reserva.espacio_id || encontrarEspacioDisponible(reserva.inventario_id);
        if (!espacioId) {
          console.warn(`No hay espacios disponibles para inventario_id ${reserva.inventario_id}`);
          omitidosDetalle.push({ inventario_id: reserva.inventario_id, motivo: 'Sin espacio disponible en el periodo' });
          reservasProcesadas++;
          return;
        }
        if (espaciosReservadosEnPeriodo.has(espacioId)) {
          console.warn(`El espacio ${espacioId} ya está reservado en el período`);
          omitidosDetalle.push({ inventario_id: reserva.inventario_id, motivo: 'Ocupado en el periodo' });
          reservasProcesadas++;
          return;
        }
        if (existentesCara.has(espacioId)) {
          omitidosDetalle.push({ inventario_id: reserva.inventario_id, motivo: 'Ya está reservado para este circuito' });
          reservasProcesadas++;
          return;
        }
        const estatus = (reserva.tipo === 'Bonificacion' || esCortesia) ? 'Bonificado' : 'Reservado';
        espaciosReservadosEnPeriodo.add(espacioId);
        workList.push({ espacioId, estatus, grupoCompletoId, invId: reserva.inventario_id });
      };

      // Grupos completos primero (cada invId del grupo), luego las normales.
      for (const [grupoId, invIds] of gruposCompletos) {
        for (const invId of invIds) {
          const reserva = reservas.find(r => r.inventario_id === invId);
          if (!reserva) continue;
          planItem(reserva, parseInt(grupoId));
        }
      }
      for (const reserva of reservasNormales) {
        planItem(reserva, null);
      }

      // PREFETCH 2: inventario_id padre de cada espacio (1 query) para que
      // createReservaConLock no haga ese SELECT por item (solo lo usa el emit).
      const invPadrePorEspacio = new Map<number, number | null>();
      if (workList.length > 0) {
        const filas = await prisma.espacio_inventario.findMany({
          where: { id: { in: workList.map(w => w.espacioId) } },
          select: { id: true, inventario_id: true },
        });
        for (const f of filas) invPadrePorEspacio.set(f.id, f.inventario_id);
      }

      // EJECUCIÓN paralela en lotes acotados. El cuello de botella eran las ~60
      // transacciones EN SERIE contra una BD remota (latencia de red). Con lotes
      // de BATCH_SIZE concurrentes se reduce ~2.5-3.5x. Pool = 30, así que 5 deja
      // holgura. SELECT FOR UPDATE serializa por-espacio dentro de la BD.
      const BATCH_SIZE = 5;
      for (let i = 0; i < workList.length; i += BATCH_SIZE) {
        const lote = workList.slice(i, i + BATCH_SIZE);
        const resultados = await Promise.all(lote.map(async (w) => {
          try {
            const lockResult = await createReservaConLock({
              inventario_id: w.espacioId,
              calendario_id: calendario.id,
              cliente_id: clienteId,
              solicitudCaras_id: solicitudCaraId,
              estatus: w.estatus,
              estatus_original: w.estatus,
              arte_aprobado: 'Pendiente',
              comentario_rechazo: '',
              fecha_testigo: new Date(),
              imagen_testigo: '',
              instalado: false,
              tarea: '',
              grupo_completo_id: w.grupoCompletoId,
            }, fechaIni, fechaFinDate, proposalCaraIds, invPadrePorEspacio.get(w.espacioId) ?? null);
            return { w, lockResult, inesperado: false };
          } catch (err) {
            console.error(`[Reserva] error inesperado en espacio ${w.espacioId}:`, err);
            // Antes esto se enmascaraba como OCCUPIED y el usuario leia "ocupado"
            // ante un timeout de BD. Ahora el motivo distingue la causa real.
            return { w, lockResult: { ok: false as const, reason: 'OCCUPIED' as const }, inesperado: true };
          }
        }));
        for (const { w, lockResult, inesperado } of resultados) {
          reservasProcesadas++;
          if (lockResult.ok) {
            createdReservas.push(lockResult.reserva);
          } else {
            console.warn(`[Race] espacio ${w.espacioId} conflicto de reserva en período`);
            const motivo = lockResult.reason === 'BLOCKED'
              ? 'Inventario no disponible/inhabilitado'
              : inesperado ? 'Error inesperado al reservar — reintenta' : 'Ocupado en el periodo (lo ganó otra reserva)';
            omitidosDetalle.push({ inventario_id: w.invId, motivo });
          }
        }
        // Progreso por lote
        emitToPropuesta(propuestaId, SOCKET_EVENTS.RESERVA_PROGRESO, {
          propuestaId,
          procesadas: reservasProcesadas,
          total: totalReservas,
          creadas: createdReservas.length,
          porcentaje: Math.round((reservasProcesadas / totalReservas) * 100)
        });
      }

      // Update solicitudCaras totals if needed
      await this.updateSolicitudCarasTotals(solicitudCaraId);

      // Emit socket event for real-time updates
      if (createdReservas.length > 0) {
        emitToPropuesta(propuestaId, SOCKET_EVENTS.RESERVA_CREADA, { propuestaId });
        emitToAll(SOCKET_EVENTS.RESERVA_CREADA, { propuestaId });
      }

      // Crear notificaciones para usuarios asignados a la propuesta
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';

      if (propuesta.id_asignado && createdReservas.length > 0) {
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
              titulo: 'Nuevas reservas creadas',
              descripcion: `${userName} ha creado ${createdReservas.length} reserva(s) en la propuesta`,
              tipo: 'Notificación',
              estatus: 'Pendiente',
              id_responsable: responsableId,
              asignado: userName,
              id_asignado: userId?.toString() || '',
              id_solicitud: propuesta.solicitud_id?.toString() || '',
              id_propuesta: propuesta.id.toString(),
              fecha_inicio: now,
              fecha_fin: now,
            },
          });
        }
      }

      // Resolver codigos de lo omitido para que el front pueda listarlos.
      const codigosOmitidos = new Map<number, string | null>();
      if (omitidosDetalle.length > 0) {
        const invsOm = await prisma.inventarios.findMany({
          where: { id: { in: [...new Set(omitidosDetalle.map(o => o.inventario_id))] } },
          select: { id: true, codigo_unico: true },
        });
        for (const i of invsOm) codigosOmitidos.set(i.id, i.codigo_unico);
      }

      // Versionado Vista Compartir: si algun circuito llego a N/N, guardar la
      // fecha de completado y la foto de sus reservas. Acotado a los circuitos
      // de lo recien creado (evaluar toda la propuesta cuesta ~0.9 s en las grandes).
      if (createdReservas.length > 0) {
        await evaluarCompletadoPorReservasSeguro(createdReservas.map(r => r.id), { usuarioId: req.user?.userId, usuarioNombre: req.user?.nombre, origen: 'createReservas' });
      }

      // Audit historial 'Creación de reservas' (hueco previo al caso Oral B:
      // se auditaba eliminación pero no creación — por eso no se sabía quién
      // habia agregado las 116 caras colgadas). Espeja a 'Eliminación de reservas'.
      if (createdReservas.length > 0 && solicitudCaraId) {
        try {
          const caraInfo = await prisma.solicitudCaras.findUnique({
            where: { id: parseInt(solicitudCaraId) },
            select: { articulo: true, formato: true, inicio_periodo: true },
          });
          const catorcena = caraInfo?.inicio_periodo ? await catorcenaLabel(caraInfo.inicio_periodo) : null;
          await prisma.historial.create({
            data: {
              tipo: 'Propuesta',
              ref_id: propuestaId,
              accion: 'Creación de reservas',
              fecha_hora: new Date(),
              detalles: JSON.stringify({
                usuario: userName,
                usuarioId: userId,
                origen: 'propuesta',
                reservas_creadas: createdReservas.length,
                circuitos: [{ articulo: caraInfo?.articulo, formato: caraInfo?.formato, catorcena }],
              }),
            },
          });
        } catch (err) {
          console.error('[audit creación de reservas propuesta] fallo:', err);
        }
      }

      res.json({
        success: true,
        data: {
          calendarioId: calendario.id,
          reservasCreadas: createdReservas.length,
          reservasOmitidas: Math.max(0, totalReservas - createdReservas.length),
          // Detalle por pieza de lo que no se reservo (codigo + motivo).
          omitidos: omitidosDetalle.map(o => ({
            inventario_id: o.inventario_id,
            codigo_unico: codigosOmitidos.get(o.inventario_id) ?? null,
            motivo: o.motivo,
          })),
        },
      });
    } catch (error) {
      console.error('Error creating reservas:', error);
      const message = error instanceof Error ? error.message : 'Error al crear reservas';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Helper to update solicitudCaras totals after reservas
  private async updateSolicitudCarasTotals(solicitudCaraId: number): Promise<void> {
    try {
      // Count reservas for this solicitudCara
      const reservasCount = await prisma.reservas.count({
        where: {
          solicitudCaras_id: solicitudCaraId,
          deleted_at: null,
        },
      });

      const bonificadasCount = await prisma.reservas.count({
        where: {
          solicitudCaras_id: solicitudCaraId,
          deleted_at: null,
          estatus: 'Bonificado',
        },
      });

      // Update solicitudCaras with new counts
      await prisma.solicitudCaras.update({
        where: { id: solicitudCaraId },
        data: {
          // These fields might need adjustment based on actual schema
        },
      });
    } catch (error) {
      console.error('Error updating solicitudCaras totals:', error);
    }
  }

  // Get reservas for modal (individual, not grouped)
  async getReservasForModal(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const propuestaId = parseInt(id);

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
          sc.articulo
        FROM reservas rsv
          INNER JOIN espacio_inventario epIn ON rsv.inventario_id = epIn.id
          INNER JOIN inventarios i ON epIn.inventario_id = i.id
          INNER JOIN solicitudCaras sc ON sc.id = rsv.solicitudCaras_id
        WHERE sc.idquote = ?
          AND rsv.deleted_at IS NULL
        ORDER BY rsv.id DESC
      `;

      const reservas = await prisma.$queryRawUnsafe(query, String(propuestaId));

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

  // Historial de inventario del circuito: reservas que salieron (quitadas /
  // desplazadas / por bloqueo) — reservas SOFT-eliminadas (deleted_at != null).
  // Devuelve además `disponible` (si se puede volver a reservar hoy en el
  // periodo de la cara) y `motivo_salida` (Bloqueado / Desplazado / Quitado).
  // El tab "Historial" del buscador filtra por cara en el front.
  async getReservasHistorial(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const propuestaId = parseInt(id);

      // Reservas soft-eliminadas del circuito + estado actual del inventario +
      // ¿el espacio está ocupado FIRME por alguien más en el periodo de la cara?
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

      // Motivo de salida: cruzar con historial 'Reservas desplazadas' (guarda los
      // codigo_unico desplazados). Bloqueado manda; si no, desplazado vs quitado.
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
          } catch { /* detalles no-JSON: ignorar */ }
        }
      } catch { /* sin historial: ignorar */ }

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
      console.error('Error en getReservasHistorial:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener historial';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Delete reservas
  async deleteReservas(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { reservaIds } = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';

      if (!reservaIds || !Array.isArray(reservaIds) || reservaIds.length === 0) {
        res.status(400).json({ success: false, error: 'No hay reservas para eliminar' });
        return;
      }

      // Bloqueo Ajuste Comercial: Tráfico no elimina mientras el asesor la tiene.
      const bloqueoACDel = await bloqueoAjusteComercialPropuesta(prisma, parseInt(id), req.user?.rol);
      if (bloqueoACDel) {
        res.status(403).json({ success: false, error: bloqueoACDel });
        return;
      }

      // Obtener propuesta para notificar a usuarios asignados
      const propuestaId = id ? parseInt(id) : null;
      const propuesta = propuestaId ? await prisma.propuesta.findFirst({
        where: { id: propuestaId, deleted_at: null },
      }) : null;

      // Obtener info de reservas antes de eliminar para historial + emit liberación
      const reservasInfo = await prisma.reservas.findMany({
        where: { id: { in: reservaIds } },
        select: { id: true, solicitudCaras_id: true, inventario_id: true, APS: true },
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
        select: { id: true, articulo: true, formato: true, inicio_periodo: true, fin_periodo: true },
      }) : [];

      // Soft delete reservas
      await prisma.reservas.updateMany({
        where: { id: { in: reservaIds } },
        data: { deleted_at: new Date() },
      });

      // Emitir INVENTARIO_LIBERADO por cada espacio liberado (para que los
      // buscadores en vivo lo agreguen a sus listas de disponibles).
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
      if (propuestaId) {
        // Enriquecer con CATORCENA (feedback Jos: antes no decía de qué cat).
        const circuitosElim = await Promise.all(carasInfo.map(async c => ({
          articulo: c.articulo,
          formato: c.formato,
          catorcena: await catorcenaLabel(c.inicio_periodo),
        })));
        await prisma.historial.create({
          data: {
            tipo: 'Propuesta',
            ref_id: propuestaId,
            accion: 'Eliminación de reservas',
            fecha_hora: new Date(),
            detalles: JSON.stringify({
              usuario: userName,
              origen: 'propuesta',
              reservas_eliminadas: reservaIds.length,
              circuitos: circuitosElim,
            }),
          },
        });
      }

      // Crear notificaciones para usuarios asignados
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
              titulo: 'Reservas eliminadas',
              descripcion: `${userName} ha eliminado ${reservaIds.length} reserva(s) de la propuesta`,
              tipo: 'Notificación',
              estatus: 'Pendiente',
              id_responsable: responsableId,
              asignado: userName,
              id_asignado: userId?.toString() || '',
              id_solicitud: propuesta.solicitud_id?.toString() || '',
              id_propuesta: propuesta.id.toString(),
              fecha_inicio: now,
              fecha_fin: now,
            },
          });
        }
      }

      // Emitir evento de socket para actualización en tiempo real
      if (propuestaId) {
        emitToPropuesta(propuestaId, SOCKET_EVENTS.RESERVA_ELIMINADA, { propuestaId });
        emitToAll(SOCKET_EVENTS.RESERVA_ELIMINADA, { propuestaId });
      }

      res.json({
        success: true,
        message: `${reservaIds.length} reservas eliminadas`,
      });

      // Emitir eventos WebSocket
      if (propuestaId) {
        emitToPropuesta(propuestaId, SOCKET_EVENTS.RESERVA_ELIMINADA, {
          propuestaId,
          reservaIds,
          usuario: userName,
        });
        emitToPropuestas(SOCKET_EVENTS.PROPUESTA_ACTUALIZADA, {
          propuestaId,
          usuario: userName,
        });
      }
      emitToDashboard(SOCKET_EVENTS.DASHBOARD_UPDATED, { tipo: 'reserva', accion: 'eliminada' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al eliminar reservas';
      res.status(500).json({ success: false, error: message });
    }
  }


  // Bloquear / desbloquear un circuito (solicitudCaras) de la propuesta. SOLO
  // Tráfico. Al bloquear, las reservas del circuito pasan a EXCLUSIVAS
  // ('Reservado Bloqueado'): ocupan como un vendido (nadie más las aparta ni las
  // roba una campaña) y se le quita la pieza a otras propuestas que la tenían en
  // multireserva. Al desbloquear regresan a 'Reservado' (vuelve la multireserva).
  async toggleBloqueoCircuito(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id, caraId } = req.params;
      const propuestaId = parseInt(id);
      const solicitudCaraId = parseInt(caraId);
      const activo = req.body?.activo === true || req.body?.activo === 'true';

      // Gate de rol: solo Tráfico gestiona el bloqueo de circuitos.
      if (!esTrafico(req.user?.rol)) {
        res.status(403).json({ success: false, error: 'Solo Tráfico puede bloquear o desbloquear circuitos.' });
        return;
      }

      // La cara debe pertenecer a esta propuesta (idquote = id de la propuesta).
      const cara = await prisma.solicitudCaras.findUnique({
        where: { id: solicitudCaraId },
        select: { id: true, idquote: true },
      });
      if (!cara || String(cara.idquote) !== String(propuestaId)) {
        res.status(404).json({ success: false, error: 'Circuito no encontrado en esta propuesta.' });
        return;
      }

      const ctx = { usuarioNombre: req.user?.nombre, usuarioId: req.user?.userId };
      if (activo) {
        const r = await bloquearCircuitoPropuesta(solicitudCaraId, ctx);
        res.json({
          success: true,
          bloqueado: true,
          bloqueadas: r.bloqueadas,
          desplazadas: r.desplazadas.length,
          message: r.bloqueadas > 0
            ? `Circuito bloqueado (${r.bloqueadas} reserva(s) apartadas en exclusiva` +
              (r.desplazadas.length ? `, ${r.desplazadas.length} desplazada(s) de otras propuestas).` : ').')
            : 'El circuito no tiene reservas que bloquear.',
        });
      } else {
        const r = await desbloquearCircuitoPropuesta(solicitudCaraId, ctx);
        res.json({
          success: true,
          bloqueado: false,
          desbloqueadas: r.desbloqueadas,
          message: r.desbloqueadas > 0
            ? `Circuito desbloqueado (${r.desbloqueadas} reserva(s) regresan a multireserva).`
            : 'El circuito no estaba bloqueado.',
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al cambiar el bloqueo del circuito';
      res.status(500).json({ success: false, error: message });
    }
  }


  // Toggle reserva (Immediate Save)
  async toggleReserva(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const propuestaId = parseInt(id);
      const { inventarioId, solicitudCaraId, clienteId, tipo, fechaInicio, fechaFin } = req.body;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';

      // Bloqueo Ajuste Comercial: Tráfico no reserva mientras el asesor la tiene.
      const bloqueoACToggle = await bloqueoAjusteComercialPropuesta(prisma, propuestaId, req.user?.rol);
      if (bloqueoACToggle) {
        res.status(403).json({ success: false, error: bloqueoACToggle });
        return;
      }

      // 0. Get all solicitudCaras IDs for duplicates check
      const proposalCaras = await prisma.solicitudCaras.findMany({
        where: { idquote: String(propuestaId) },
        select: { id: true }
      });
      const proposalCaraIds = proposalCaras.map(p => p.id);

      // 1. Check if ANY active reservation exists for this inventory in this proposal
      const existingReserva = await prisma.reservas.findFirst({
        where: {
          inventario_id: parseInt(inventarioId),
          solicitudCaras_id: { in: proposalCaraIds },
          deleted_at: null
        }
      });

      if (existingReserva) {
        // DELETE (Soft delete)
        await prisma.reservas.update({
          where: { id: existingReserva.id },
          data: { deleted_at: new Date() }
        });

        // Also delete if it's part of a group group_completo_id
        if (existingReserva.grupo_completo_id) {
          await prisma.reservas.updateMany({
            where: {
              grupo_completo_id: existingReserva.grupo_completo_id,
              id: { not: existingReserva.id }
            },
            data: { deleted_at: new Date() }
          });
        }

        // Notificar sobre eliminación de reserva
        const propuestaForDelete = await prisma.propuesta.findFirst({
          where: { id: propuestaId, deleted_at: null },
        });

        if (propuestaForDelete?.id_asignado) {
          const involucrados = new Set<number>();
          propuestaForDelete.id_asignado.split(',').forEach(idStr => {
            const parsed = parseInt(idStr.trim());
            if (!isNaN(parsed) && parsed !== userId) {
              involucrados.add(parsed);
            }
          });

          const now = new Date();
          for (const responsableId of involucrados) {
            await prisma.tareas.create({
              data: {
                titulo: 'Reserva eliminada',
                descripcion: `${userName} ha eliminado una reserva de la propuesta`,
                tipo: 'Notificación',
                estatus: 'Pendiente',
                id_responsable: responsableId,
                asignado: userName,
                id_asignado: userId?.toString() || '',
                id_solicitud: propuestaForDelete.solicitud_id?.toString() || '',
                id_propuesta: propuestaForDelete.id.toString(),
                fecha_inicio: now,
                fecha_fin: now,
              },
            });
          }
        }

        // Emitir evento de socket
        emitToPropuesta(propuestaId, SOCKET_EVENTS.RESERVA_ELIMINADA, { propuestaId });
        emitToAll(SOCKET_EVENTS.RESERVA_ELIMINADA, { propuestaId });

        res.json({
          success: true,
          data: {
            action: 'deleted',
          },
          message: 'Reserva eliminada'
        });
        return;
      }

      // CREATE
      const propuesta = await prisma.propuesta.findFirst({
        where: { id: propuestaId, deleted_at: null },
      });

      if (!propuesta) {
        res.status(404).json({ success: false, error: 'Propuesta no encontrada' });
        return;
      }

      // CANDADO anti-desfase: validar que la fecha caiga dentro del periodo de la cara.
      if (solicitudCaraId) {
        const errPeriodo = await validarFechaEnPeriodoCara(solicitudCaraId, fechaInicio);
        if (errPeriodo) {
          res.status(400).json({ success: false, error: errPeriodo });
          return;
        }
      }

      // Anti-calendario-inflado (bug 81543): para CATORCENA ancla el calendario a la
      // catorcena real de la fecha, para que un `fin` inflado no cree un calendario de
      // varias catorcenas que "sangre" el hold. MENSUAL respeta el rango.
      const cotizPeriodo = await prisma.cotizacion.findFirst({
        where: { id_propuesta: Number(propuestaId) },
        select: { tipo_periodo: true },
      });
      const calendario = await resolverCalendarioReserva(
        prisma,
        new Date(fechaInicio),
        new Date(fechaFin),
        cotizPeriodo?.tipo_periodo === 'mensual',
      );

      const espacio = await prisma.espacio_inventario.findFirst({
        where: { inventario_id: parseInt(inventarioId) }
      });

      if (!espacio) {
        res.status(400).json({ success: false, error: 'Espacio de inventario no encontrado' });
        return;
      }

      // CANDADO DE ESTATUS: necesario aquí porque la REACTIVACIÓN de una reserva
      // soft-deleted (más abajo) NO pasa por createReservaConLock. Sin esto,
      // bloquear una pieza (lo que libera su reserva) y volver a pedirla la
      // reactivaba aunque estuviera No Disponible/Inhabilitada (QA dev 14-oct,
      // reserva 678075). Para el branch de crear es redundante pero inofensivo:
      // el check race-safe sigue viviendo dentro del lock.
      const invEstatusToggle = await prisma.inventarios.findUnique({
        where: { id: parseInt(inventarioId) },
        select: { estatus: true },
      });
      if (esInventarioNoUtilizable(invEstatusToggle?.estatus)) {
        res.status(409).json({
          success: false,
          error: 'Este inventario está marcado como No Disponible o Inhabilitado y no se puede reservar.',
        });
        return;
      }

      // Validar que el espacio no esté ya bloqueado por OTRA propuesta en el
      // período. Antes este endpoint no validaba contra otras propuestas y por
      // ahí se colaba parte de las dupes en producción.
      const proposalCaraIdsToggle = (await prisma.solicitudCaras.findMany({
        where: { idquote: String(propuestaId) },
        select: { id: true },
      })).map(c => c.id);
      const espaciosBloqueados = await getEspaciosBloqueados({
        fechaInicio: new Date(fechaInicio),
        fechaFin: new Date(fechaFin),
        excludeCaraIds: proposalCaraIdsToggle,
      });
      if (espaciosBloqueados.has(espacio.id)) {
        res.status(409).json({
          success: false,
          error: 'Conflicto de reserva: el inventario ya está ocupado en este período. Refresca y vuelve a intentar.',
        });
        return;
      }

      const caraInfo = await prisma.solicitudCaras.findUnique({
        where: { id: parseInt(solicitudCaraId) },
        select: { cortesia: true }
      });
      const esCortesia = caraInfo?.cortesia === 1;

      const estatus = (tipo === 'Bonificacion' || esCortesia) ? 'Bonificado' : 'Reservado';

      // Fix flujo "quitar→regresar": antes de crear nueva reserva, buscar
      // si existe una soft-deleted con mismos datos (inv+sc) y reactivarla.
      // Antes este path creaba SIEMPRE una reserva nueva con id incremental,
      // dejando fantasmas en BD cuando el usuario hacía toggle clic repetido.
      const reservaPrevia = await prisma.reservas.findFirst({
        where: {
          inventario_id: espacio.id,
          solicitudCaras_id: parseInt(solicitudCaraId),
          deleted_at: { not: null },
        },
        orderBy: { id: 'desc' },
      });

      let newReserva: { id: number };
      if (reservaPrevia) {
        newReserva = await prisma.reservas.update({
          where: { id: reservaPrevia.id },
          data: {
            deleted_at: null,
            calendario_id: calendario.id,
            cliente_id: clienteId,
            estatus,
            estatus_original: estatus,
            arte_aprobado: 'Pendiente',
            comentario_rechazo: '',
            fecha_testigo: new Date(),
            imagen_testigo: '',
            instalado: false,
            tarea: '',
            APS: null,
          },
        });
      } else {
        const lockResult = await createReservaConLock({
          inventario_id: espacio.id,
          calendario_id: calendario.id,
          cliente_id: clienteId,
          solicitudCaras_id: solicitudCaraId,
          estatus,
          estatus_original: estatus,
          arte_aprobado: 'Pendiente',
          comentario_rechazo: '',
          fecha_testigo: new Date(),
          imagen_testigo: '',
          instalado: false,
          tarea: '',
          grupo_completo_id: null,
        }, new Date(fechaInicio), new Date(fechaFin), proposalCaraIdsToggle);
        if (!lockResult.ok) {
          res.status(409).json({
            success: false,
            error: lockResult.reason === 'BLOCKED'
              ? 'Este inventario está marcado como No Disponible o Inhabilitado y no se puede reservar.'
              : 'Conflicto de reserva: el inventario ya está ocupado en este período. Refresca y vuelve a intentar.',
          });
          return;
        }
        newReserva = lockResult.reserva;
      }

      // Simple implementation for "completo" logic if needed immediately:
      // If user selected a "Completo" item in frontend, frontend sends one request.
      // But if it's "Flujo" and has a "Contraflujo" pair at same location... we might need to handle that.
      // For now, let's stick to 1:1 unless we see the frontend sending special flags.

      // Notificar sobre creación de reserva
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
              titulo: 'Nueva reserva creada',
              descripcion: `${userName} ha creado una reserva en la propuesta`,
              tipo: 'Notificación',
              estatus: 'Pendiente',
              id_responsable: responsableId,
              asignado: userName,
              id_asignado: userId?.toString() || '',
              id_solicitud: propuesta.solicitud_id?.toString() || '',
              id_propuesta: propuesta.id.toString(),
              fecha_inicio: now,
              fecha_fin: now,
            },
          });
        }
      }

      // Emitir evento de socket
      emitToPropuesta(propuestaId, SOCKET_EVENTS.RESERVA_CREADA, { propuestaId });
      emitToAll(SOCKET_EVENTS.RESERVA_CREADA, { propuestaId });

      // Versionado Vista Compartir (ver circuito-completado.service). Acotado a
      // la reserva recien creada: el toggle se usa pieza por pieza y evaluar
      // toda la propuesta en cada clic era medio segundo extra por clic.
      await evaluarCompletadoPorReservasSeguro([newReserva.id], { usuarioId: userId, usuarioNombre: userName, origen: 'toggleReserva' });

      // Audit historial 'Creación de reservas' (toggle individual). Hueco previo al
      // caso Oral B: createReservas lo audita pero toggleReserva pasaba silencioso.
      try {
        const caraForAudit = await prisma.solicitudCaras.findUnique({
          where: { id: parseInt(solicitudCaraId) },
          select: { articulo: true, formato: true, inicio_periodo: true },
        });
        const catorcena = caraForAudit?.inicio_periodo ? await catorcenaLabel(caraForAudit.inicio_periodo) : null;
        await prisma.historial.create({
          data: {
            tipo: 'Propuesta',
            ref_id: propuestaId,
            accion: 'Creación de reservas',
            fecha_hora: new Date(),
            detalles: JSON.stringify({
              usuario: userName,
              usuarioId: userId,
              origen: 'propuesta',
              reservas_creadas: 1,
              via: 'toggleReserva',
              circuitos: [{ articulo: caraForAudit?.articulo, formato: caraForAudit?.formato, catorcena }],
            }),
          },
        });
      } catch (err) {
        console.error('[audit creación de reservas toggleReserva] fallo:', err);
      }

      res.json({
        success: true,
        data: {
          action: 'created',
          reserva: {
            ...newReserva,
            inventario_id: inventarioId // Return original intentario ID for frontend mapping
          }
        }
      });

    } catch (error) {
      console.error('Error toggling reserva:', error);
      const message = error instanceof Error ? error.message : 'Error al cambiar reserva';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Update propuesta general fields
  async updatePropuesta(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const {
        nombre_campania, notas, descripcion, year_inicio, catorcena_inicio, year_fin, catorcena_fin,
        // Client fields
        cliente_id, cuic, razon_social, unidad_negocio, marca_id, marca_nombre,
        asesor, producto_id, producto_nombre, agencia, categoria_id, categoria_nombre,
        card_code, salesperson_code, sap_database,
      } = req.body;

      const propuestaId = parseInt(id);
      const userName = req.user?.nombre || 'Usuario';

      const anterior = await prisma.propuesta.findUnique({
        where: { id: propuestaId },
        select: { notas: true, descripcion: true, cliente_id: true },
      });
      const cotAnterior = nombre_campania !== undefined
        ? await prisma.cotizacion.findFirst({
            where: { id_propuesta: propuestaId },
            select: { nombre_campania: true },
          })
        : null;

      // Remapeo cliente_id: el front a veces manda CUIC en lugar del id interno
      // (el modal usa SAPCuicItem que sólo tiene CUIC). Resolvemos al cliente.id real.
      let cliente_id_final: number | undefined = cliente_id !== undefined ? Number(cliente_id) : undefined;
      let card_code_final: string | undefined = card_code;
      let salesperson_code_final: number | undefined = salesperson_code != null ? Number(salesperson_code) : undefined;
      let sap_database_final: string | undefined = sap_database;
      if (cliente_id !== undefined) {
        const clienteRow = await prisma.cliente.findFirst({
          where: { id: Number(cliente_id) },
          select: { id: true, card_code: true, salesperson_code: true, sap_database: true },
        });
        // No fallback por CUIC (CUIC se duplica). El front resuelve a cliente.id antes.
        if (clienteRow) {
          cliente_id_final = clienteRow.id;
          card_code_final = card_code_final ?? clienteRow.card_code ?? undefined;
          salesperson_code_final = salesperson_code_final ?? clienteRow.salesperson_code ?? undefined;
          sap_database_final = sap_database_final ?? clienteRow.sap_database ?? undefined;
        } else {
          res.status(400).json({
            success: false,
            error: `cliente_id inválido (${cliente_id}). Debe ser un cliente.id existente.`,
          });
          return;
        }
      }

      // Update propuesta fields
      const updatedPropuesta = await prisma.propuesta.update({
        where: { id: parseInt(id) },
        data: {
          notas: notas !== undefined ? notas : undefined,
          descripcion: descripcion !== undefined ? descripcion : undefined,
          ...(cliente_id_final !== undefined && { cliente_id: cliente_id_final }),
          updated_at: new Date(),
        },
      });

      // Update solicitud client fields if provided
      if (cliente_id_final !== undefined) {
        await prisma.solicitud.update({
          where: { id: updatedPropuesta.solicitud_id },
          data: {
            cliente_id: cliente_id_final,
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
            card_code: card_code_final,
            salesperson_code: salesperson_code_final,
            sap_database: sap_database_final,
          },
        });

        // Also update cotizacion client reference
        await prisma.cotizacion.updateMany({
          where: { id_propuesta: parseInt(id) },
          data: { clientes_id: cliente_id_final },
        });

        // CANDADO cliente: propagar el cliente TAMBIEN a la campania. Antes este
        // flujo actualizaba solicitud/propuesta/cotizacion pero NO la campania, y
        // esta se quedaba con el cliente viejo/generico (p.ej. el placeholder cuya
        // razon_social es '123' y card_code/sap NULL, que luego se posteaba a SAP).
        // Se localiza igual que el espejo de nombre_campania (cotizacion_id).
        const cotForCliente = await prisma.cotizacion.findFirst({
          where: { id_propuesta: parseInt(id) },
          select: { id: true },
        });
        if (cotForCliente) {
          await prisma.campania.updateMany({
            where: { cotizacion_id: cotForCliente.id },
            data: { cliente_id: cliente_id_final },
          });
        }
      }

      // Update cotizacion nombre_campania if provided
      if (nombre_campania !== undefined) {
        await prisma.cotizacion.updateMany({
          where: { id_propuesta: parseInt(id) },
          data: { nombre_campania },
        });
        // Espejar en campania.nombre: el listado de propuestas y el de
        // campañas leen cm.nombre, no ct.nombre_campania.
        const cotForCampania = await prisma.cotizacion.findFirst({
          where: { id_propuesta: parseInt(id) },
          select: { id: true },
        });
        if (cotForCampania) {
          await prisma.campania.updateMany({
            where: { cotizacion_id: cotForCampania.id },
            data: { nombre: nombre_campania },
          });
        }
      }

      // Update campania dates if provided
      // Historial: capturar periodo ANTES→DESPUÉS del cambio de fechas para que el
      // BI pueda mostrar el traslado. fmtP → YYYY-MM-DD en UTC (evita el shift de TZ).
      let periodoAntes = '';
      let periodoDespues = '';
      const fmtP = (d?: Date | null): string => d ? `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}` : '';
      if (year_inicio !== undefined || catorcena_inicio !== undefined || year_fin !== undefined || catorcena_fin !== undefined) {
        // Find the cotizacion and campania
        const cotizacion = await prisma.cotizacion.findFirst({
          where: { id_propuesta: parseInt(id) },
        });

        if (cotizacion) {
          // Periodo ANTERIOR (aún no actualizado): fechas actuales de la cotización.
          const oldIni = (cotizacion as { fecha_inicio?: Date | null }).fecha_inicio ?? null;
          const oldFin = (cotizacion as { fecha_fin?: Date | null }).fecha_fin ?? null;
          periodoAntes = `${fmtP(oldIni)} – ${fmtP(oldFin)}`;
          // Detectar tipo_periodo para interpretar correctamente catorcena_inicio/catorcena_fin
          const tipoPeriodo = (cotizacion as { tipo_periodo?: string }).tipo_periodo || 'catorcena';
          let fechaInicio: Date | undefined;
          let fechaFin: Date | undefined;

          if (tipoPeriodo === 'mensual') {
            // En mensual los valores son mes 1-12; construir primer/último día del mes
            if (year_inicio && catorcena_inicio) {
              fechaInicio = new Date(Date.UTC(year_inicio, catorcena_inicio - 1, 1));
            }
            if (year_fin && catorcena_fin) {
              fechaFin = new Date(Date.UTC(year_fin, catorcena_fin, 0));
            }
          } else {
            if (year_inicio && catorcena_inicio) {
              const catInicio = await prisma.catorcenas.findFirst({
                where: { a_o: year_inicio, numero_catorcena: catorcena_inicio },
              });
              if (catInicio) {
                fechaInicio = catInicio.fecha_inicio;
              }
            }

            if (year_fin && catorcena_fin) {
              const catFin = await prisma.catorcenas.findFirst({
                where: { a_o: year_fin, numero_catorcena: catorcena_fin },
              });
              if (catFin) {
                fechaFin = catFin.fecha_fin;
              }
            }
          }

          // Periodo NUEVO: fechas calculadas (o las viejas si ese extremo no cambió).
          const newIni = fechaInicio ?? oldIni;
          const newFin = fechaFin ?? oldFin;
          periodoDespues = `${fmtP(newIni)} – ${fmtP(newFin)}`;

          if (fechaInicio || fechaFin) {
            // Update cotizacion dates (source of truth for frontend)
            await prisma.cotizacion.update({
              where: { id: cotizacion.id },
              data: {
                ...(fechaInicio && { fecha_inicio: fechaInicio }),
                ...(fechaFin && { fecha_fin: fechaFin }),
              },
            });

            // Update campania dates
            await prisma.campania.updateMany({
              where: { cotizacion_id: cotizacion.id },
              data: {
                ...(fechaInicio && { fecha_inicio: fechaInicio }),
                ...(fechaFin && { fecha_fin: fechaFin }),
              },
            });
          }
        }
      }

      const cambiosDetalle: { campo: string; label: string; antes: string; despues: string }[] = [];
      const addC = (label: string, antes: unknown, despues: unknown) => {
        cambiosDetalle.push({ campo: label, label, antes: antes != null ? String(antes) : '', despues: despues != null ? String(despues) : '' });
      };
      if (notas !== undefined && notas !== anterior?.notas) addC('Notas', anterior?.notas, notas);
      if (descripcion !== undefined && descripcion !== anterior?.descripcion) addC('Descripción', anterior?.descripcion, descripcion);
      if (cliente_id !== undefined && cliente_id !== anterior?.cliente_id) addC('Cliente', anterior?.cliente_id, razon_social || cliente_id);
      if (nombre_campania !== undefined && nombre_campania !== cotAnterior?.nombre_campania) addC('Nombre de campaña', cotAnterior?.nombre_campania, nombre_campania);
      if (year_inicio !== undefined || catorcena_inicio !== undefined || year_fin !== undefined || catorcena_fin !== undefined) addC('Período', periodoAntes, periodoDespues || 'modificado');

      if (cambiosDetalle.length > 0) {
        await prisma.historial.create({
          data: {
            tipo: 'Propuesta',
            ref_id: propuestaId,
            accion: 'Edición',
            fecha_hora: new Date(),
            detalles: JSON.stringify({ usuario: userName, cambios: cambiosDetalle }),
          },
        });
      }

      cache.deletePattern('propuestas:list:');
      cache.deletePattern('campanas:list:');

      res.json({ success: true, data: updatedPropuesta });

      // Emitir eventos WebSocket
      emitToPropuesta(propuestaId, SOCKET_EVENTS.PROPUESTA_ACTUALIZADA, {
        propuestaId,
        usuario: userName,
      });
      emitToPropuestas(SOCKET_EVENTS.PROPUESTA_ACTUALIZADA, {
        propuestaId,
        usuario: userName,
      });
      emitToDashboard(SOCKET_EVENTS.DASHBOARD_UPDATED, { tipo: 'propuesta', accion: 'actualizada' });
    } catch (error) {
      console.error('Error updating propuesta:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar propuesta';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Upload archivo for propuesta
  async uploadArchivo(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      // Multer middleware ya procesó el archivo y está en req.file
      if (!req.file) {
        res.status(400).json({ success: false, error: 'No se proporcionó archivo' });
        return;
      }

      const uploaded = await uploadBufferToSpaces(req.file.buffer, {
        folder: 'propuestas',
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
      });

      // Update propuesta with file URL in database
      await prisma.propuesta.update({
        where: { id: parseInt(id) },
        data: {
          archivo: uploaded.url,
          updated_at: new Date(),
        },
      });

      res.json({ success: true, data: { url: uploaded.url } });
    } catch (error) {
      console.error('Error uploading archivo:', error);
      const message = error instanceof Error ? error.message : 'Error al subir archivo';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Update a solicitudCara
  async updateCara(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { caraId } = req.params;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const userRol = req.user?.rol || '';

      // Bloqueo Edición Asesores — Estatus Ajuste CTO: un asesor comercial no puede
      // editar circuitos existentes mientras la propuesta esté en "Ajuste Cto-Cliente".
      if (esAsesorComercial(userRol)) {
        const propAjuste = await prisma.propuesta.findUnique({ where: { id: parseInt(req.params.id) }, select: { status: true } });
        if (propAjuste?.status === 'Ajuste Cto-Cliente' || propAjuste?.status === 'Ajuste Inventario') {
          res.status(403).json({ success: false, error: `Los asesores comerciales no pueden editar circuitos mientras la propuesta está en ${propAjuste.status}.` });
          return;
        }
      }

      const {
        ciudad,
        estados,
        tipo,
        flujo,
        bonificacion,
        caras,
        nivel_socioeconomico,
        formato,
        costo,
        tarifa_publica,
        inicio_periodo,
        fin_periodo,
        caras_flujo,
        caras_contraflujo,
        articulo,
        descuento,
        grupo_rt_bf,
        hora_inicio: horaInicioRaw,
        hora_fin: horaFinRaw,
        zona_mapa: zonaMapaRaw,
        aplicarAGrupo, // si true, propaga campos no-temporales a las demás caras con el mismo grupo_masivo_id
      } = req.body;

      // Validar fechas obligatorias. Aplica si el cliente está mandando
      // updates de fechas (si no manda nada, no las tocamos).
      if (inicio_periodo !== undefined && !inicio_periodo) {
        res.status(400).json({ success: false, error: 'inicio_periodo no puede ser vacío' });
        return;
      }
      if (fin_periodo !== undefined && !fin_periodo) {
        res.status(400).json({ success: false, error: 'fin_periodo no puede ser vacío' });
        return;
      }

      // Get current cara to compare auth-affecting fields
      const currentCara = await prisma.solicitudCaras.findUnique({
        where: { id: parseInt(caraId) },
      });

      if (!currentCara) {
        res.status(404).json({ success: false, error: 'Cara no encontrada' });
        return;
      }

      // Candado Tráfico (server-side): Tráfico no puede modificar tarifa/costo/caras.
      // Espejo de la regla del front; cierra el bypass por API directa.
      const bloqTrafUpP = cambiosTarifaCostoProhibidos(userRol, { tarifa_publica, costo, caras }, currentCara);
      if (bloqTrafUpP.length) {
        logIntentoTrafico({ userId, userName }, caraId, bloqTrafUpP, { tarifa_publica, costo, caras }, currentCara);
        res.status(403).json({ success: false, error: mensajeBloqueoTrafico(bloqTrafUpP) });
        return;
      }

      const { snapshotCaras, registrarCambiosCaras } = await import('../utils/historialCaras');
      const beforeSnap = await snapshotCaras([parseInt(caraId)]);

      // Only recalculate authorization if auth-affecting fields changed (not ciudad/NSE).
      // Comparación de decimales con toFixed(2) para evitar falsos positivos por
      // precisión float (ej. 120 * 3327.28 = 399273.59999999997 en JS) que disparaban
      // recalc cuando el usuario solo cambiaba NSE.
      const decimalEq = (a: unknown, b: unknown) =>
        parseFloat(String(a)).toFixed(2) === Number(b).toFixed(2);
      const periodoCambioAuth = (
        (inicio_periodo !== undefined && (!currentCara.inicio_periodo || new Date(inicio_periodo).getTime() !== new Date(currentCara.inicio_periodo).getTime())) ||
        (fin_periodo !== undefined && (!currentCara.fin_periodo || new Date(fin_periodo).getTime() !== new Date(currentCara.fin_periodo).getTime()))
      );
      const authFieldsChanged = (
        (caras !== undefined && parseInt(caras) !== currentCara.caras) ||
        (bonificacion !== undefined && !decimalEq(bonificacion, currentCara.bonificacion)) ||
        (tarifa_publica !== undefined && !decimalEq(tarifa_publica, currentCara.tarifa_publica)) ||
        (formato !== undefined && formato !== currentCara.formato) ||
        (tipo !== undefined && tipo !== currentCara.tipo) ||
        (articulo !== undefined && articulo !== currentCara.articulo) ||
        // Cambio de periodo tambien debe recalcular autorizacion (ver fix equivalente
        // en campanas.controller.ts). Feedback Jos 2026-10-06 campania 81633.
        periodoCambioAuth
      );

      let autorizacion_dg = currentCara.autorizacion_dg || 'aprobado';
      let autorizacion_dcm = currentCara.autorizacion_dcm || 'aprobado';

      // Recalcular si campos de auth cambiaron, O si la cara está rechazada / en corrección
      // (al editar o REENVIAR un circuito rechazado o devuelto a corrección se resetea a
      // pendiente/aprobado). 'correccion' aquí es la señal EXPLÍCITA del reenvío tras el
      // filtro DG: antes esta transición vivía en verificarCarasPendientes y se disparaba
      // en cualquier consulta, reventando el estado antes de tiempo (caso 81406).
      const wasRejected = autorizacion_dg === 'rechazado' || autorizacion_dcm === 'rechazado' || autorizacion_dg === 'correccion';
      if (authFieldsChanged || wasRejected) {
        const artUpperUpd = ((articulo || currentCara.articulo) || '').toUpperCase();
        const isRtRowUpd = !!(currentCara.grupo_rt_bf) && !artUpperUpd.startsWith('BF') && !artUpperUpd.startsWith('CF');
        let bonificacionForAuth = bonificacion ? parseFloat(bonificacion) : 0;
        if (isRtRowUpd) {
          const bfPair = await prisma.solicitudCaras.findFirst({
            where: { grupo_rt_bf: currentCara.grupo_rt_bf!, id: { not: parseInt(caraId) } },
            select: { bonificacion: true }
          });
          if (bfPair) bonificacionForAuth = Number(bfPair.bonificacion) || 0;
        }
        const estadoResultCalc = await calcularEstadoAutorizacion({
          ciudad: ciudad || undefined,
          estado: estados || undefined,
          formato: formato || '',
          tipo: tipo || undefined,
          caras: caras ? parseInt(caras) : 0,
          bonificacion: bonificacionForAuth,
          costo: costo ? parseFloat(costo) : 0,
          tarifa_publica: tarifa_publica ? parseFloat(tarifa_publica) : 0,
          articulo: articulo || null,
          sap_database: await getSapDatabaseDePropuesta(parseInt(String(currentCara.idquote || '0'))),
        }, userId);
        // Direcciones Aprobadas: si ya estaba aprobada y costo/caras NO bajan, se
        // conserva la aprobación (sin nueva autorización). Valores efectivos:
        // si el campo no viene en la edición, se usa el actual de la cara.
        const effCostoAuth = costo !== undefined && costo !== null ? parseFloat(costo) : Number(currentCara.costo || 0);
        const effCarasAuth = caras !== undefined && caras !== null ? parseInt(caras) : Number(currentCara.caras || 0);
        const estadoResult = conservarAprobacionSiIncrementa(
          estadoResultCalc,
          { autorizacion_dg: currentCara.autorizacion_dg, autorizacion_dcm: currentCara.autorizacion_dcm, costo: Number(currentCara.costo || 0), caras: Number(currentCara.caras || 0) },
          { costo: effCostoAuth, caras: effCarasAuth, tarifa_publica: tarifa_publica !== undefined && tarifa_publica !== null ? parseFloat(tarifa_publica) : Number(currentCara.tarifa_publica || 0) }
        );
        autorizacion_dg = estadoResult.autorizacion_dg;
        autorizacion_dcm = estadoResult.autorizacion_dcm;
      }

      // BF/CF/CT: conteo total a bonificacion; caras/flujo/contra = 0
      // (split de bonificadas es front-only — corrige y autocura CT-DIG).
      // Usa valores efectivos (nuevo si viene, si no el actual).
      const effArtUp = articulo ?? currentCara.articulo;
      const effCarasUp = caras !== undefined && caras !== null ? caras : currentCara.caras;
      const effBonifUp = bonificacion !== undefined && bonificacion !== null ? bonificacion : currentCara.bonificacion;
      const effCfUp = caras_flujo !== undefined && caras_flujo !== null ? caras_flujo : currentCara.caras_flujo;
      const effCcUp = caras_contraflujo !== undefined && caras_contraflujo !== null ? caras_contraflujo : currentCara.caras_contraflujo;
      const bonifOvUp = bonifCaraOverride(effArtUp, effCarasUp as any, effBonifUp as any, effCfUp as any, effCcUp as any);

      // Invariante RT: caras == caras_flujo + caras_contraflujo (solo RT, no BF/CF/CT).
      // Normaliza/valida ANTES de persistir; split-only que no suma el total → 400.
      const rtInvUp = bonifOvUp ? null : rtCarasInvariante(effArtUp, { caras, caras_flujo, caras_contraflujo }, currentCara);
      if (rtInvUp && rtInvUp.ok === false) {
        res.status(400).json({ success: false, error: rtInvUp.error });
        return;
      }
      // Valores finales de caras/split (BF/CF/CT → bonifOv; RT → invariante; si
      // ninguno aplica, el valor crudo del payload o undefined para no tocar).
      const finalCarasUp = bonifOvUp ? bonifOvUp.caras : (rtInvUp ? rtInvUp.caras : (caras !== undefined && caras !== null ? parseInt(caras) : undefined));
      const finalCfUp = bonifOvUp ? bonifOvUp.caras_flujo : (rtInvUp ? rtInvUp.caras_flujo : (caras_flujo !== undefined && caras_flujo !== null ? parseInt(caras_flujo) : undefined));
      const finalCcUp = bonifOvUp ? bonifOvUp.caras_contraflujo : (rtInvUp ? rtInvUp.caras_contraflujo : (caras_contraflujo !== undefined && caras_contraflujo !== null ? parseInt(caras_contraflujo) : undefined));

      // Cambio de periodo o de ARTÍCULO con reservas: liberar el circuito completo
      // (cara + pareja RT/BF) ANTES de reubicarlo/reasignarlo, en la misma
      // transacción que el update. El inventario reservado pertenece al artículo y
      // al periodo anteriores, así que no puede arrastrarse al nuevo.
      const periodoCambioUp = (
        (!!inicio_periodo && (!currentCara.inicio_periodo || new Date(inicio_periodo).getTime() !== new Date(currentCara.inicio_periodo).getTime())) ||
        (!!fin_periodo && (!currentCara.fin_periodo || new Date(fin_periodo).getTime() !== new Date(currentCara.fin_periodo).getTime()))
      );
      const articuloCambioUp = cambioTipoOperacion(currentCara.articulo, articulo);
      const motivoLiberacionUp = periodoCambioUp ? 'periodo' : 'artículo';

      // Anclar periodo del sc a su catorcena al editar (evita re-inflar el sc). Ver anclarPeriodoCatorcena.
      const _scPerUp = inicio_periodo
        ? await anclarPeriodoCatorcena(prisma, currentCara.idquote, inicio_periodo, fin_periodo || inicio_periodo)
        : null;

      // Horario digital: undefined = no tocar; si la cara pasa a Tradicional se
      // limpia (null); si es digital y viene valor, se normaliza a HH:MM.
      const horaIniUp = tipo === 'Tradicional'
        ? null
        : (horaInicioRaw === undefined ? undefined : normalizaHoraHHMM(horaInicioRaw));
      const horaFinUp = tipo === 'Tradicional'
        ? null
        : (horaFinRaw === undefined ? undefined : normalizaHoraHHMM(horaFinRaw));

      let updatedCara;
      let reservasLiberadasUp = 0;
      try {
        updatedCara = await prisma.$transaction(async (tx) => {
          if (periodoCambioUp || articuloCambioUp) {
            const { liberadas } = await liberarReservasCircuitoPorEdicion(tx, parseInt(caraId), motivoLiberacionUp);
            reservasLiberadasUp = liberadas;
          }
          return tx.solicitudCaras.update({
            where: { id: parseInt(caraId) },
            data: {
              ciudad,
              estados,
              tipo,
              flujo,
              bonificacion: bonifOvUp ? bonifOvUp.bonificacion : (bonificacion !== undefined && bonificacion !== null ? parseFloat(bonificacion) : undefined),
              caras: finalCarasUp,
              nivel_socioeconomico,
              formato,
              costo: costo !== undefined && costo !== null ? parseFloat(costo) : undefined,
              tarifa_publica: tarifa_publica !== undefined && tarifa_publica !== null ? parseFloat(tarifa_publica) : undefined,
              inicio_periodo: _scPerUp ? _scPerUp.inicio : (inicio_periodo ? new Date(inicio_periodo) : undefined),
              fin_periodo: _scPerUp ? _scPerUp.fin : (fin_periodo ? new Date(fin_periodo) : undefined),
              caras_flujo: finalCfUp,
              caras_contraflujo: finalCcUp,
              articulo,
              descuento: descuento !== undefined && descuento !== null ? parseFloat(descuento) : undefined,
              grupo_rt_bf: grupo_rt_bf !== undefined ? (grupo_rt_bf || null) : undefined,
              autorizacion_dg,
              autorizacion_dcm,
              cortesia: (articulo || '').toUpperCase().startsWith('CT') ? 1 : 0,
              hora_inicio: horaIniUp,
              hora_fin: horaFinUp,
              zona_mapa: normalizarZona(zonaMapaRaw),
              modo_tarifa: req.body?.modo_tarifa !== undefined ? normalizarModoTarifa(req.body.modo_tarifa) : undefined,
            },
          });
        });
      } catch (e: any) {
        res.status(400).json({ success: false, error: e?.message || 'No se pudo actualizar el circuito' });
        return;
      }

      if (reservasLiberadasUp > 0 && currentCara.idquote) {
        await prisma.historial.create({
          data: {
            tipo: 'Propuesta',
            ref_id: parseInt(currentCara.idquote) || 0,
            accion: `Liberación de reservas por cambio de ${motivoLiberacionUp}`,
            fecha_hora: new Date(),
            detalles: JSON.stringify({ usuario: userName, origen: 'propuesta', motivo: motivoLiberacionUp, reservas_liberadas: reservasLiberadasUp }),
          },
        });
      }

      // [APAGADO TEMPORAL 2026-05-07] Auto-reserva circuito digital al editar
      // cara — el equipo pidió tenerla deshabilitada por un rato.
      /*
      // Si cambió el itemCode o las fechas, re-reservar
      if (isCircuitoDigital(articulo)) {
        const fechasIguales = inicio_periodo && fin_periodo && currentCara.inicio_periodo && currentCara.fin_periodo
          && new Date(inicio_periodo).getTime() === new Date(currentCara.inicio_periodo).getTime()
          && new Date(fin_periodo).getTime() === new Date(currentCara.fin_periodo).getTime();
        const articuloIgual = (articulo || '') === (currentCara.articulo || '');
        if (!fechasIguales || !articuloIgual) {
          // Borrar reservas viejas y crear nuevas
          await prisma.reservas.deleteMany({ where: { solicitudCaras_id: parseInt(caraId) } });
          try {
            const propuestaDB = await prisma.propuesta.findFirst({
              where: { id: parseInt(currentCara.idquote || '0') },
              select: { cliente_id: true },
            });
            const cotiTPUpd = await prisma.$queryRawUnsafe<{ tipo_periodo: string | null }[]>(
              `SELECT tipo_periodo FROM cotizacion WHERE id_propuesta = ? LIMIT 1`,
              parseInt(currentCara.idquote || '0')
            );
            const tipoPeriodoUpd = (cotiTPUpd[0]?.tipo_periodo === 'mensual' ? 'mensual' : 'catorcena') as 'mensual' | 'catorcena';
            // Para BF: la cantidad real está en bonificacion (caras es 0)
            const tieneGrupoBfUpd = !!currentCara.grupo_rt_bf;
            const esBfArt = (articulo || '').toUpperCase().startsWith('BF') || (articulo || '').toUpperCase().startsWith('CF');
            const cantidadReal = esBfArt
              ? (bonificacion !== undefined && bonificacion !== null ? parseFloat(bonificacion) : Number(currentCara.bonificacion || 0))
              : (caras !== undefined && caras !== null ? parseInt(caras) : Number(currentCara.caras || 0));
            await autoReservarCircuito({
              solicitudCaraId: parseInt(caraId),
              itemCode: articulo,
              clienteId: propuestaDB?.cliente_id || 0,
              calendarioId: null,
              fechaInicio: inicio_periodo ? new Date(inicio_periodo) : new Date(),
              fechaFin: fin_periodo ? new Date(fin_periodo) : new Date(),
              cantidad: tieneGrupoBfUpd && cantidadReal > 0 ? cantidadReal : undefined,
              tipoPeriodo: tipoPeriodoUpd,
            });
          } catch (e: any) {
            res.status(400).json({ success: false, error: e?.message || 'Error al re-reservar circuito' });
            return;
          }
        } else if (currentCara.grupo_rt_bf) {
          // Mismas fechas + mismo articulo: solo cambió cantidad → redistribuir entre RT/BF
          // del mismo grupo, moviendo reservas en lugar de borrar y recrear.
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
      if (authFieldsChanged && currentCara.grupo_rt_bf) {
        await prisma.solicitudCaras.updateMany({
          where: { grupo_rt_bf: currentCara.grupo_rt_bf, id: { not: parseInt(caraId) } },
          data: { autorizacion_dg, autorizacion_dcm },
        });
      }

      // Propagar a grupo masivo: copiar campos NO temporales a las demás caras del grupo
      // (deja inicio_periodo / fin_periodo intactos en cada cara — cada periodo es propio)
      if (aplicarAGrupo) {
        const grupoRow = await prisma.$queryRawUnsafe<{ grupo_masivo_id: number | null }[]>(
          `SELECT grupo_masivo_id FROM solicitudCaras WHERE id = ? LIMIT 1`,
          parseInt(caraId)
        );
        const grupoMasivoId = grupoRow[0]?.grupo_masivo_id;
        if (grupoMasivoId) {
          // Construir SET clause solo con campos definidos
          const setParts: string[] = [];
          const values: any[] = [];
          const addField = (col: string, val: any) => {
            if (val !== undefined && val !== null) { setParts.push(`${col} = ?`); values.push(val); }
          };
          addField('ciudad', ciudad);
          addField('estados', estados);
          addField('tipo', tipo);
          addField('flujo', flujo);
          addField('bonificacion', bonificacion !== undefined && bonificacion !== null ? parseFloat(bonificacion) : undefined);
          addField('caras', finalCarasUp);
          addField('nivel_socioeconomico', nivel_socioeconomico);
          addField('formato', formato);
          addField('costo', costo !== undefined && costo !== null ? parseFloat(costo) : undefined);
          addField('tarifa_publica', tarifa_publica !== undefined && tarifa_publica !== null ? parseFloat(tarifa_publica) : undefined);
          addField('caras_flujo', finalCfUp);
          addField('caras_contraflujo', finalCcUp);
          addField('articulo', articulo);
          addField('descuento', descuento !== undefined && descuento !== null ? parseFloat(descuento) : undefined);
          if (setParts.length > 0) {
            const sql = `UPDATE solicitudCaras SET ${setParts.join(', ')} WHERE grupo_masivo_id = ? AND id <> ?`;
            await prisma.$executeRawUnsafe(sql, ...values, grupoMasivoId, parseInt(caraId));
          }
        }
      }

      // Registrar cambios en historial
      const refIdHistorial = parseInt(currentCara.idquote || caraId);
      await registrarCambiosCaras(refIdHistorial, 'propuesta', userName, beforeSnap, [parseInt(caraId)]);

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
            'propuesta'
          );
        }
      }
      // Reconciliar: cerrar tareas de autorización huérfanas si ya no hay pendientes.
      if (userId) {
        await reconciliarCierreTareasAutorizacion(idquote, undefined, autorizacion.pendientesDg, autorizacion.pendientesDcm);
      }

      // Build response message
      let mensaje = 'Circuito actualizado exitosamente';
      if (autorizacion.tienePendientes) {
        const totalPendientes = autorizacion.pendientesDg.length + autorizacion.pendientesDcm.length;
        mensaje = `Circuito actualizado. ${totalPendientes} circuito(s) requieren autorización.`;
      }

      // Versionado Vista Compartir: cambiar caras/bonificacion puede dejar el
      // circuito en N/N sin tocar reservas.
      await evaluarCompletadoSeguro(updatedCara?.idquote, { usuarioId: req.user?.userId, usuarioNombre: req.user?.nombre, origen: 'updateCara' });

      res.json({
        success: true,
        data: updatedCara,
        message: mensaje,
        autorizacion: {
          tienePendientes: autorizacion.tienePendientes,
          pendientesDg: autorizacion.pendientesDg.length,
          pendientesDcm: autorizacion.pendientesDcm.length
        }
      });
    } catch (error) {
      console.error('Error updating cara:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar cara';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Create a new solicitudCara
  async createCara(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params; // propuesta id
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const {
        ciudad,
        estados,
        tipo,
        flujo,
        bonificacion,
        caras,
        nivel_socioeconomico,
        formato,
        costo,
        tarifa_publica,
        inicio_periodo,
        fin_periodo,
        caras_flujo,
        caras_contraflujo,
        articulo,
        descuento,
        grupo_rt_bf: grupoRtBfCreate,
        // Horario diario (solo circuitos DIGITALES): franja "HH:MM" que aplica a
        // todos los dias del rango. Feature "Horario inicio/fin - Digital".
        hora_inicio: horaInicioRaw,
        hora_fin: horaFinRaw,
        zona_mapa: zonaMapaCreate,
        // Direcciones/autorización: cuando el circuito se agrega DURANTE la edición
        // de una propuesta (modal), el front manda deferAuth=true para que la cara
        // se persista (necesita id para reservas) PERO no se dispare la autorización
        // todavía: no se contamina a otras caras (impar→DCM) ni se crea la tarea de
        // autorización. Todo eso se evalúa una sola vez al dar "Guardar Cambios"
        // (bulkUpdateCaras). Así se respeta que editar no mande a autorización.
        deferAuth: deferAuthRaw,
      } = req.body;
      const deferAuth = deferAuthRaw === true || deferAuthRaw === 'true';

      // Bloqueo Ajuste Comercial: Tráfico no agrega circuitos mientras el asesor la tiene.
      const bloqueoACCreateCara = await bloqueoAjusteComercialPropuesta(prisma, parseInt(id), req.user?.rol);
      if (bloqueoACCreateCara) {
        res.status(403).json({ success: false, error: bloqueoACCreateCara });
        return;
      }

      // Guard: no agregar caras sobre propuesta ya pasada a ventas. Mismo motivo que
      // createReservas más arriba (caso Oral B 30-oct-2026). Hay que agregar desde Campañas.
      const propuestaStatus = await prisma.propuesta.findUnique({
        where: { id: parseInt(id) },
        select: { status: true },
      });
      if (propuestaStatus?.status === 'Aprobada' || propuestaStatus?.status === 'Pase a ventas') {
        res.status(403).json({
          success: false,
          error: 'La propuesta ya tiene la venta confirmada. Agrega los circuitos desde Campañas.',
        });
        return;
      }

      // Validar fechas obligatorias.
      if (!inicio_periodo || !fin_periodo) {
        res.status(400).json({
          success: false,
          error: 'inicio_periodo y fin_periodo son obligatorios. Define las fechas del periodo de la cara antes de guardar.',
        });
        return;
      }

      // Validar tipo (Digital/Tradicional). Sin esto el back defaulteaba
      // silenciosamente a 'Tradicional' cuando el front omitia el campo
      // (caso 70739: caras Digital cambiaban a Tradicional al re-crear).
      if (!tipo || (tipo !== 'Digital' && tipo !== 'Tradicional')) {
        res.status(400).json({
          success: false,
          error: `El campo 'tipo' es obligatorio y debe ser 'Digital' o 'Tradicional' (recibido: ${tipo === undefined ? 'undefined' : `'${tipo}'`})`,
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
        const artUpGuard = (articulo || '').toUpperCase();
        const esArtBonifOSinBonif =
          artUpGuard.startsWith('BF') || artUpGuard.startsWith('CF') ||
          artUpGuard.startsWith('CT') || artUpGuard.startsWith('IM') ||
          artUpGuard.startsWith('IN') || artUpGuard.startsWith('ESP') ||
          artUpGuard.startsWith('ES-');
        const bonifNumGuard = Number(bonificacion) || 0;
        if (!esArtBonifOSinBonif && bonifNumGuard > 0 && !grupoRtBfCreate) {
          res.status(400).json({
            success: false,
            error: 'Una renta con bonificación debe crear su línea BF aparte (grupo_rt_bf). No se permite la bonificación embebida en la RT.',
          });
          return;
        }
      }

      // Bloqueo: no permitir AGREGAR un circuito nuevo si la propuesta ya tiene
      // circuito(s) con autorización de dirección pendiente (DG/DCM). Candado de
      // servidor — el front ya deshabilita el botón, esto evita saltarlo por API.
      //
      // EXCEPCIÓN pareja RT/BF: una bonificada crea su cara BF y su cara RT en la
      // misma acción (dos POST consecutivos con el mismo grupo_rt_bf; el front crea
      // la BF primero). La BF queda 'pendiente' y bloquearía a su propia pareja RT
      // con 409. Solo bloqueamos si hay pendientes que NO pertenezcan al par que se
      // está creando ahora (grupoRtBfCreate).
      // [deferAuth] Durante la edición (modal) NO se aplica este candado: el asesor
      // debe poder agregar VARIOS circuitos aunque los recién agregados queden
      // 'pendiente' (su badge Pend. DG/DCM es informativo). La autorización real —y
      // este bloqueo— se resuelve al guardar. Sin esto, el primer circuito bonificado
      // dejaba una cara pendiente que bloqueaba agregar el segundo con "Error al guardar".
      const pendCrP = deferAuth
        ? { tienePendientes: false, pendientesDg: [] as number[], pendientesDcm: [] as number[] }
        : await verificarCarasPendientes(id);
      if (pendCrP.tienePendientes) {
        const grupoActualCrP = grupoRtBfCreate ? parseInt(grupoRtBfCreate) : null;
        const idsPendientesCrP = [...new Set([...pendCrP.pendientesDg, ...pendCrP.pendientesDcm])];
        let hayPendientesExternas = idsPendientesCrP.length > 0;
        if (grupoActualCrP != null && idsPendientesCrP.length > 0) {
          const pendientesRows = await prisma.solicitudCaras.findMany({
            where: { id: { in: idsPendientesCrP } },
            select: { grupo_rt_bf: true },
          });
          // Externa = pendiente que no es de la pareja RT/BF que se crea ahora.
          hayPendientesExternas = pendientesRows.some(c => c.grupo_rt_bf !== grupoActualCrP);
        }
        if (hayPendientesExternas) {
          res.status(409).json({
            success: false,
            error: 'No se puede agregar un circuito: la propuesta tiene circuito(s) pendientes de autorización de dirección (DG/DCM). Espera la aprobación o rechazo antes de agregar nuevos.',
          });
          return;
        }
      }

      // Calculate authorization state — use BF pair's bonificacion for RT rows
      const artUpperCrP = (articulo || '').toUpperCase();
      const isRtRowCrP = !!grupoRtBfCreate && !artUpperCrP.startsWith('BF') && !artUpperCrP.startsWith('CF');
      let bonificacionForAuthCrP = bonificacion ? parseFloat(bonificacion) : 0;
      if (isRtRowCrP) {
        const bfPairCrP = await prisma.solicitudCaras.findFirst({
          where: { grupo_rt_bf: parseInt(grupoRtBfCreate) },
          select: { bonificacion: true }
        });
        if (bfPairCrP) bonificacionForAuthCrP = Number(bfPairCrP.bonificacion) || 0;
      }
      const estadoResult = await calcularEstadoAutorizacion({
        ciudad,
        estado: estados,
        formato: formato || '',
        tipo,
        caras: caras ? parseInt(caras) : 0,
        bonificacion: bonificacionForAuthCrP,
        costo: costo ? parseFloat(costo) : 0,
        tarifa_publica: tarifa_publica ? parseFloat(tarifa_publica) : 0,
        articulo: articulo || null,
        sap_database: await getSapDatabaseDePropuesta(parseInt(id)),
      }, userId);

      // BF/CF/CT: conteo total a bonificacion; caras/flujo/contra = 0
      // (split de bonificadas es front-only — corrige CT-DIG).
      const bonifOvCrP = bonifCaraOverride(articulo, caras, bonificacion, caras_flujo, caras_contraflujo);
      // Anclar el periodo del sc a su catorcena real: sin esto una cara CATORCENA
      // nace con `fin` inflado (fin de campaña) y el candado (getEspaciosBloqueados,
      // por sc.inicio_periodo/fin_periodo) la ve ocupada en varias catorcenas.
      // Mensual respeta el rango. Ver anclarPeriodoCatorcena.
      const _scPer = inicio_periodo
        ? await anclarPeriodoCatorcena(prisma, id, inicio_periodo, fin_periodo || inicio_periodo)
        : { inicio: new Date(), fin: new Date() };
      const newCara = await prisma.solicitudCaras.create({
        data: {
          idquote: id, // Link to propuesta
          ciudad,
          estados,
          tipo, // validado al inicio del handler (Digital/Tradicional)
          flujo,
          bonificacion: bonifOvCrP ? bonifOvCrP.bonificacion : (bonificacion ? parseFloat(bonificacion) : 0),
          caras: bonifOvCrP ? bonifOvCrP.caras : (caras ? parseInt(caras) : 0),
          nivel_socioeconomico: nivel_socioeconomico || '',
          formato: formato || '',
          costo: costo ? parseFloat(costo) : 0,
          tarifa_publica: tarifa_publica ? parseFloat(tarifa_publica) : 0,
          inicio_periodo: _scPer.inicio,
          fin_periodo: _scPer.fin,
          caras_flujo: bonifOvCrP ? bonifOvCrP.caras_flujo : (caras_flujo ? parseInt(caras_flujo) : 0),
          caras_contraflujo: bonifOvCrP ? bonifOvCrP.caras_contraflujo : (caras_contraflujo ? parseInt(caras_contraflujo) : 0),
          articulo,
          descuento: descuento ? parseFloat(descuento) : 0,
          grupo_rt_bf: grupoRtBfCreate ? parseInt(grupoRtBfCreate) : null,
          autorizacion_dg: estadoResult.autorizacion_dg,
          autorizacion_dcm: estadoResult.autorizacion_dcm,
          cortesia: (articulo || '').toUpperCase().startsWith('CT') ? 1 : 0,
          // Horario solo para digital; en tradicional se guarda null (no aplica).
          hora_inicio: tipo === 'Digital' ? normalizaHoraHHMM(horaInicioRaw) : null,
          hora_fin: tipo === 'Digital' ? normalizaHoraHHMM(horaFinRaw) : null,
          zona_mapa: normalizarZona(zonaMapaCreate) ?? null,
          modo_tarifa: normalizarModoTarifa(req.body?.modo_tarifa),
        },
      });

      // [APAGADO TEMPORAL 2026-05-07] Auto-reserva circuito digital al crear
      // cara — el equipo pidió tenerla deshabilitada por un rato.
      /*
      // Si falla, rollback: borrar la cara.
      if (isCircuitoDigital(articulo)) {
        try {
          const propuestaDB = await prisma.propuesta.findUnique({
            where: { id: parseInt(id) },
            select: { cliente_id: true },
          });
          // tipo_periodo vive en cotizacion (cotizacion.id_propuesta = propuesta.id)
          const cotiTP = await prisma.$queryRawUnsafe<{ tipo_periodo: string | null }[]>(
            `SELECT tipo_periodo FROM cotizacion WHERE id_propuesta = ? LIMIT 1`,
            parseInt(id)
          );
          const tipoPeriodoCre = (cotiTP[0]?.tipo_periodo === 'mensual' ? 'mensual' : 'catorcena') as 'mensual' | 'catorcena';
          // Para BF: la cantidad real está en bonificacion (caras es 0)
          const tieneGrupoBfNew = !!grupoRtBfCreate;
          const esBfArtNew = (articulo || '').toUpperCase().startsWith('BF') || (articulo || '').toUpperCase().startsWith('CF');
          const cantidadNew = esBfArtNew
            ? (bonificacion !== undefined && bonificacion !== null ? parseFloat(bonificacion) : 0)
            : (caras !== undefined && caras !== null ? parseInt(caras) : 0);
          await autoReservarCircuito({
            solicitudCaraId: newCara.id,
            itemCode: articulo,
            clienteId: propuestaDB?.cliente_id || 0,
            calendarioId: null,
            fechaInicio: inicio_periodo ? new Date(inicio_periodo) : new Date(),
            fechaFin: fin_periodo ? new Date(fin_periodo) : new Date(),
            cantidad: tieneGrupoBfNew && cantidadNew > 0 ? cantidadNew : undefined,
            tipoPeriodo: tipoPeriodoCre,
          });
        } catch (e: any) {
          console.error('[propuestas createCara] Error auto-reservar circuito:', e?.message, e?.stack);
          // Rollback manual
          await prisma.solicitudCaras.delete({ where: { id: newCara.id } }).catch(() => {});
          res.status(400).json({ success: false, error: e?.message || 'Error al auto-reservar circuito' });
          return;
        }
      }
      */

      // Demo: disponibilidad al agregar el circuito (Autoseleccionar / Elegir en el
      // mapa), igual que al crear la propuesta: se reservan las caras elegidas.
      let seleccionCircuito: Awaited<ReturnType<typeof reservarSelecciones>>[number] | null = null;
      const idsElegidos: number[] = Array.isArray(req.body?.inventario_ids)
        ? (req.body.inventario_ids as unknown[]).map(Number).filter((n) => Number.isFinite(n) && n > 0)
        : [];
      if (idsElegidos.length > 0) {
        const propSel = await prisma.propuesta.findUnique({ where: { id: parseInt(id) }, select: { cliente_id: true } });
        const r = await reservarSelecciones(parseInt(id), Number(propSel?.cliente_id) || 0, new Map([[newCara.id, idsElegidos]]));
        seleccionCircuito = r[0] ?? null;
      }

      // Registrar nueva cara en historial
      const { registrarCaraNueva } = await import('../utils/historialCaras');
      await registrarCaraNueva(parseInt(id), 'propuesta', userName, newCara.id);

      // Mantener solicitud.presupuesto sincronizado con la nueva suma real
      // de caras (Jos 2026-11-10, ticket #516). Fire-and-forget.
      void recalcularPresupuestoSolicitud(id);

      let mensaje = 'Circuito creado exitosamente';
      // Default vacío para la respuesta cuando se difiere la autorización (deferAuth).
      let autorizacion: { tienePendientes: boolean; pendientesDg: number[]; pendientesDcm: number[] } =
        { tienePendientes: false, pendientesDg: [], pendientesDcm: [] };
      // [deferAuth] Cuando el circuito se agrega durante la edición (modal), NO se
      // dispara la autorización aquí: ni la contaminación impar→DCM a otras caras
      // (que congelaba toda la propuesta), ni la creación de la tarea. Todo se evalúa
      // al guardar (bulkUpdateCaras hace verificarCarasPendientes + crearTareasAutorizacion
      // una sola vez). La cara ya quedó persistida (con id para reservas); si el usuario
      // sale sin guardar, el front hace rollback.
      if (!deferAuth) {
        // [Regla GLOBAL de paridad ELIMINADA] La oddness se evalúa POR CIRCUITO en
        // calcularEstadoAutorizacion (renta + bonificación del par), no sobre el total
        // de toda la propuesta — así no se re-envenenan circuitos ya aprobados.

        // Check for pending authorizations and create tasks if needed
        autorizacion = await verificarCarasPendientes(id);
        if (autorizacion.tienePendientes && userId) {
          // Get solicitud_id from propuesta
          const propuesta = await prisma.propuesta.findUnique({
            where: { id: parseInt(id) },
            select: { solicitud_id: true }
          });

          if (propuesta?.solicitud_id) {
            await crearTareasAutorizacion(
              propuesta.solicitud_id,
              parseInt(id),
              userId,
              userName,
              autorizacion.pendientesDg,
              autorizacion.pendientesDcm,
              'propuesta'
            );
          }
        }
        // Reconciliar: cerrar tareas de autorización huérfanas si ya no hay pendientes.
        if (userId) {
          await reconciliarCierreTareasAutorizacion(id, undefined, autorizacion.pendientesDg, autorizacion.pendientesDcm);
        }

        if (autorizacion.tienePendientes) {
          const totalPendientes = autorizacion.pendientesDg.length + autorizacion.pendientesDcm.length;
          mensaje = `Circuito creado. ${totalPendientes} circuito(s) requieren autorización.`;
        }
      }

      // Versionado Vista Compartir (circuitos digitales se auto-reservan al crearse).
      await evaluarCompletadoSeguro(id, { usuarioId: req.user?.userId, usuarioNombre: req.user?.nombre, origen: 'createCara' });

      res.json({
        success: true,
        // Con selección, el circuito queda con las caras que sí se reservaron.
        data: seleccionCircuito ? ((await prisma.solicitudCaras.findUnique({ where: { id: newCara.id } })) ?? newCara) : newCara,
        seleccion: seleccionCircuito,
        message: mensaje,
        autorizacion: {
          tienePendientes: autorizacion.tienePendientes,
          pendientesDg: autorizacion.pendientesDg.length,
          pendientesDcm: autorizacion.pendientesDcm.length
        }
      });
    } catch (error) {
      console.error('Error creating cara:', error);
      const message = error instanceof Error ? error.message : 'Error al crear cara';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Bulk update multiple solicitudCaras in a single transaction (1 task instead of N)
  async bulkUpdateCaras(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params; // propuesta id
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const userRol = req.user?.rol || '';

      // Bloqueo Edición Asesores — un asesor comercial no puede editar circuitos
      // existentes mientras la propuesta esté en "Ajuste Cto-Cliente" o "Ajuste Inventario".
      if (esAsesorComercial(userRol)) {
        const propAjuste = await prisma.propuesta.findUnique({ where: { id: parseInt(id) }, select: { status: true } });
        if (propAjuste?.status === 'Ajuste Cto-Cliente' || propAjuste?.status === 'Ajuste Inventario') {
          res.status(403).json({ success: false, error: `Los asesores comerciales no pueden editar circuitos mientras la propuesta está en ${propAjuste.status}.` });
          return;
        }
      }

      const { caras: carasToUpdate } = req.body;

      if (!Array.isArray(carasToUpdate) || carasToUpdate.length === 0) {
        res.json({ success: true, data: [], message: 'No hay cambios que guardar' });
        return;
      }

      console.log(`[bulkUpdateCaras] Updating ${carasToUpdate.length} caras for propuesta ${id}`);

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
      const sapDbAuthBulkP = await getSapDatabaseDePropuesta(parseInt(id));

      // Pre-compute BF bonif map from batch for RT auth evaluation
      const bfBonifByGrupoP: Record<number, number> = {};
      for (const item of carasToUpdate) {
        const art = (item.data.articulo || '').toUpperCase();
        if ((art.startsWith('BF') || art.startsWith('CF')) && item.data.grupo_rt_bf) {
          bfBonifByGrupoP[parseInt(item.data.grupo_rt_bf)] = parseFloat(item.data.bonificacion || '0') || 0;
        }
      }

      // Run all updates in a single transaction.
      // Timeout extendido: con grupos masivos puede iterar 10+ caras,
      // cada una con evaluarAutorizacion + redistribuirReservasCircuito.
      let totalReservasLiberadas = 0;
      const motivosLiberacion = new Set<string>();
      const updatedCaras = await prisma.$transaction(async (tx) => {
        const results = [];
        // Grupos cuyas reservas se liberaron por cambio de periodo: se saltan
        // en el post-pass de redistribución (ya no tienen reservas activas).
        const gruposLiberados = new Set<number>();

        for (const item of carasToUpdate) {
          const { caraId, data } = item;

          // Get current cara to check if auth-affecting fields changed
          const currentCara = await tx.solicitudCaras.findUnique({ where: { id: parseInt(caraId) } });

          // Cambio de periodo o de ARTÍCULO con reservas: liberar el circuito
          // completo (cara + pareja RT/BF) y dejarlo en 0. El inventario reservado
          // pertenece al artículo/periodo anteriores y no puede arrastrarse.
          const periodoCambioP = !!currentCara && (
            (!!data.inicio_periodo && (!currentCara.inicio_periodo || new Date(data.inicio_periodo).getTime() !== new Date(currentCara.inicio_periodo).getTime())) ||
            (!!data.fin_periodo && (!currentCara.fin_periodo || new Date(data.fin_periodo).getTime() !== new Date(currentCara.fin_periodo).getTime()))
          );
          const articuloCambioP = !!currentCara && cambioTipoOperacion(currentCara.articulo, data.articulo);
          if (periodoCambioP || articuloCambioP) {
            const motivoP = periodoCambioP ? 'periodo' : 'artículo';
            const { liberadas } = await liberarReservasCircuitoPorEdicion(tx, parseInt(caraId), motivoP);
            totalReservasLiberadas += liberadas;
            if (liberadas > 0) motivosLiberacion.add(motivoP);
            if (currentCara?.grupo_rt_bf) gruposLiberados.add(currentCara.grupo_rt_bf);
          }

          // Decimales con toFixed(2) para evitar falsos positivos por precisión float.
          const decimalEqP = (a: unknown, b: unknown) =>
            parseFloat(String(a)).toFixed(2) === Number(b).toFixed(2);
          const authFieldsChanged = currentCara && (
            (data.caras !== undefined && parseInt(data.caras) !== currentCara.caras) ||
            (data.bonificacion !== undefined && !decimalEqP(data.bonificacion, currentCara.bonificacion)) ||
            (data.tarifa_publica !== undefined && !decimalEqP(data.tarifa_publica, currentCara.tarifa_publica)) ||
            (data.formato !== undefined && data.formato !== currentCara.formato) ||
            (data.tipo !== undefined && data.tipo !== currentCara.tipo) ||
            (data.articulo !== undefined && data.articulo !== currentCara.articulo) ||
            // Cambio de periodo tambien recalcula autorizacion. Feedback Jos 2026-10-06 campania 81633.
            periodoCambioP
          );

          let autorizacion_dg = currentCara?.autorizacion_dg || 'aprobado';
          let autorizacion_dcm = currentCara?.autorizacion_dcm || 'aprobado';

          // Recalcular si cambiaron campos de auth O si la cara venía rechazada / en corrección
          // (refresh/reenviar a autorización: resetea rechazado o corrección -> pendiente/aprobado).
          // 'correccion' = reenvío tras filtro DG (antes se transicionaba en
          // verificarCarasPendientes y se reventaba en cualquier consulta — caso 81406).
          const wasRejectedBk = autorizacion_dg === 'rechazado' || autorizacion_dcm === 'rechazado' || autorizacion_dg === 'correccion';
          if (authFieldsChanged || wasRejectedBk) {
            const artUpperP = ((data.articulo || currentCara?.articulo) || '').toUpperCase();
            const isRtRowP = !!(currentCara?.grupo_rt_bf) && !artUpperP.startsWith('BF') && !artUpperP.startsWith('CF');
            let bonificacionForAuthP = data.bonificacion ? parseFloat(data.bonificacion) : 0;
            if (isRtRowP) {
              const grupoId = currentCara!.grupo_rt_bf!;
              if (bfBonifByGrupoP[grupoId] !== undefined) {
                bonificacionForAuthP = bfBonifByGrupoP[grupoId];
              } else {
                const bfPairP = await tx.solicitudCaras.findFirst({
                  where: { grupo_rt_bf: grupoId, id: { not: parseInt(caraId) } },
                  select: { bonificacion: true }
                });
                if (bfPairP) bonificacionForAuthP = Number(bfPairP.bonificacion) || 0;
              }
            }
            const estadoResultCalcBk = await calcularEstadoAutorizacion({
              ciudad: data.ciudad || undefined,
              estado: data.estados || undefined,
              formato: data.formato || '',
              tipo: data.tipo || undefined,
              caras: data.caras ? parseInt(data.caras) : 0,
              bonificacion: bonificacionForAuthP,
              costo: data.costo ? parseFloat(data.costo) : 0,
              tarifa_publica: data.tarifa_publica ? parseFloat(data.tarifa_publica) : 0,
              articulo: data.articulo || null,
              sap_database: sapDbAuthBulkP,
            }, userId);
            // Direcciones Aprobadas: conservar aprobación si costo/caras no bajan.
            const effCostoBkAuth = data.costo !== undefined && data.costo !== null ? parseFloat(data.costo) : Number(currentCara?.costo || 0);
            const effCarasBkAuth = data.caras !== undefined && data.caras !== null ? parseInt(data.caras) : Number(currentCara?.caras || 0);
            const estadoResult = conservarAprobacionSiIncrementa(
              estadoResultCalcBk,
              { autorizacion_dg: currentCara?.autorizacion_dg, autorizacion_dcm: currentCara?.autorizacion_dcm, costo: Number(currentCara?.costo || 0), caras: Number(currentCara?.caras || 0) },
              { costo: effCostoBkAuth, caras: effCarasBkAuth, tarifa_publica: data.tarifa_publica !== undefined && data.tarifa_publica !== null ? parseFloat(data.tarifa_publica) : Number(currentCara?.tarifa_publica || 0) }
            );
            autorizacion_dg = estadoResult.autorizacion_dg;
            autorizacion_dcm = estadoResult.autorizacion_dcm;
          }

          // BF/CF/CT: conteo total a bonificacion; caras/flujo/contra = 0.
          const effArtBk = data.articulo ?? currentCara?.articulo;
          const effCarasBk = data.caras !== undefined && data.caras !== null ? data.caras : currentCara?.caras;
          const effBonifBk = data.bonificacion !== undefined && data.bonificacion !== null ? data.bonificacion : currentCara?.bonificacion;
          const effCfBk = data.caras_flujo !== undefined && data.caras_flujo !== null ? data.caras_flujo : currentCara?.caras_flujo;
          const effCcBk = data.caras_contraflujo !== undefined && data.caras_contraflujo !== null ? data.caras_contraflujo : currentCara?.caras_contraflujo;
          const bonifOvBk = bonifCaraOverride(effArtBk, effCarasBk as any, effBonifBk as any, effCfBk as any, effCcBk as any);
          // Invariante RT ya validado/normalizado en el pre-pass.
          const rtInvBk = bonifOvBk ? undefined : rtInvByCara.get(parseInt(caraId));

          // Anclar periodo del sc a su catorcena (bulk). Ver anclarPeriodoCatorcena.
          const _scPerBk = data.inicio_periodo
            ? await anclarPeriodoCatorcena(prisma, currentCara?.idquote, data.inicio_periodo, data.fin_periodo || data.inicio_periodo)
            : null;

          // Horario digital (bulk): undefined = no tocar; Tradicional limpia a null.
          const effTipoBk = data.tipo ?? currentCara?.tipo;
          const horaIniBk = effTipoBk === 'Tradicional'
            ? null
            : (data.hora_inicio === undefined ? undefined : normalizaHoraHHMM(data.hora_inicio));
          const horaFinBk = effTipoBk === 'Tradicional'
            ? null
            : (data.hora_fin === undefined ? undefined : normalizaHoraHHMM(data.hora_fin));

          const updatedCara = await tx.solicitudCaras.update({
            where: { id: parseInt(caraId) },
            data: {
              ciudad: data.ciudad,
              estados: data.estados,
              tipo: data.tipo,
              flujo: data.flujo,
              bonificacion: bonifOvBk ? bonifOvBk.bonificacion : (data.bonificacion !== undefined && data.bonificacion !== null ? parseFloat(data.bonificacion) : undefined),
              caras: bonifOvBk ? bonifOvBk.caras : (rtInvBk ? rtInvBk.caras : (data.caras !== undefined && data.caras !== null ? parseInt(data.caras) : undefined)),
              nivel_socioeconomico: data.nivel_socioeconomico,
              formato: data.formato,
              costo: data.costo !== undefined && data.costo !== null ? parseFloat(data.costo) : undefined,
              tarifa_publica: data.tarifa_publica !== undefined && data.tarifa_publica !== null ? parseFloat(data.tarifa_publica) : undefined,
              inicio_periodo: _scPerBk ? _scPerBk.inicio : (data.inicio_periodo ? new Date(data.inicio_periodo) : undefined),
              fin_periodo: _scPerBk ? _scPerBk.fin : (data.fin_periodo ? new Date(data.fin_periodo) : undefined),
              caras_flujo: bonifOvBk ? bonifOvBk.caras_flujo : (rtInvBk ? rtInvBk.caras_flujo : (data.caras_flujo !== undefined && data.caras_flujo !== null ? parseInt(data.caras_flujo) : undefined)),
              caras_contraflujo: bonifOvBk ? bonifOvBk.caras_contraflujo : (rtInvBk ? rtInvBk.caras_contraflujo : (data.caras_contraflujo !== undefined && data.caras_contraflujo !== null ? parseInt(data.caras_contraflujo) : undefined)),
              articulo: data.articulo,
              descuento: data.descuento !== undefined && data.descuento !== null ? parseFloat(data.descuento) : undefined,
              grupo_rt_bf: data.grupo_rt_bf !== undefined ? (data.grupo_rt_bf || null) : undefined,
              autorizacion_dg,
              autorizacion_dcm,
              cortesia: (data.articulo || '').toUpperCase().startsWith('CT') ? 1 : 0,
              hora_inicio: horaIniBk,
              hora_fin: horaFinBk,
              zona_mapa: normalizarZona(data.zona_mapa),
              modo_tarifa: data.modo_tarifa !== undefined ? normalizarModoTarifa(data.modo_tarifa) : undefined,
            },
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
            await tx.solicitudCaras.updateMany({
              where: { grupo_rt_bf: result.grupo_rt_bf, id: { not: result.id } },
              data: { autorizacion_dg: result.autorizacion_dg || 'aprobado', autorizacion_dcm: result.autorizacion_dcm || 'aprobado' },
            });
          }
        }

        // Post-pass: redistribuir reservas RT/BF para circuitos digitales con cambio de cantidad
        const gruposRedistribuidos = new Set<number>();
        for (const result of results) {
          if (!result.grupo_rt_bf || gruposRedistribuidos.has(result.grupo_rt_bf)) continue;
          if (gruposLiberados.has(result.grupo_rt_bf)) continue; // reservas liberadas por cambio de periodo
          if (!isCircuitoDigital(result.articulo || '')) continue;
          gruposRedistribuidos.add(result.grupo_rt_bf);
          try {
            await redistribuirReservasCircuito(tx, result.id);
          } catch (e) {
            console.error('[bulkUpdateCaras] Error redistribuyendo reservas circuito:', e);
          }
        }

        return results;
      }, { maxWait: 15000, timeout: 60000 });

      // Registrar cambios en historial
      await registrarCambiosCaras(parseInt(id as string), 'propuesta', userName, beforeSnap, allCaraIds);

      // bulkUpdate puede haber cambiado costos → recalcular solicitud.presupuesto
      // (Jos 2026-11-10, ticket #516). El idquote de las caras es el id de la
      // propuesta, que coincide con el id de la solicitud en QEB.
      void recalcularPresupuestoSolicitud(id as string);

      // Historial: reservas liberadas por cambio de periodo y/o de artículo
      if (totalReservasLiberadas > 0) {
        const motivosTxt = [...motivosLiberacion].join(' y ') || 'periodo';
        await prisma.historial.create({
          data: {
            tipo: 'Propuesta',
            ref_id: parseInt(id as string) || 0,
            accion: `Liberación de reservas por cambio de ${motivosTxt}`,
            fecha_hora: new Date(),
            detalles: JSON.stringify({ usuario: userName, origen: 'propuesta', motivo: motivosTxt, reservas_liberadas: totalReservasLiberadas }),
          },
        });
      }

      // [Regla GLOBAL de paridad ELIMINADA]
      // Antes: si el total de caras NO-digitales de TODA la propuesta era impar, se
      // mandaban TODAS las caras (incluidas las ya APROBADAS) a DCM pendiente —
      // envenenando la propuesta al Guardar. La oddness se evalúa AHORA solo POR
      // CIRCUITO en calcularEstadoAutorizacion (totalCaras = caras renta + bonificación
      // del par RT/BF), igual que en campañas. Ej: 69 renta + 1 bonif = 70 = PAR → NO
      // va a DCM por impar, y los circuitos ya aprobados no se re-envenenan.

      // After ALL updates: check for pending authorizations ONCE and create ONE task
      const autorizacion = await verificarCarasPendientes(String(id));
      if (autorizacion.tienePendientes && userId) {
        const propuesta = await prisma.propuesta.findUnique({
          where: { id: parseInt(id as string) },
          select: { solicitud_id: true }
        });

        if (propuesta?.solicitud_id) {
          await crearTareasAutorizacion(
            propuesta.solicitud_id,
            parseInt(id as string),
            userId,
            userName,
            autorizacion.pendientesDg,
            autorizacion.pendientesDcm,
            'propuesta'
          );
        }
      }
      // Reconciliar: cerrar tareas de autorización huérfanas si ya no hay pendientes.
      if (userId) {
        await reconciliarCierreTareasAutorizacion(String(id), undefined, autorizacion.pendientesDg, autorizacion.pendientesDcm);
      }

      // Build response
      let mensaje = `${updatedCaras.length} circuito(s) actualizados exitosamente`;
      if (autorizacion.tienePendientes) {
        const totalPendientes = autorizacion.pendientesDg.length + autorizacion.pendientesDcm.length;
        mensaje = `${updatedCaras.length} circuito(s) actualizados. ${totalPendientes} requieren autorización.`;
      }

      console.log(`[bulkUpdateCaras] Done. ${updatedCaras.length} updated, pendientes: ${autorizacion.tienePendientes}`);

      // Versionado Vista Compartir.
      await evaluarCompletadoSeguro(id, { usuarioId: req.user?.userId, usuarioNombre: req.user?.nombre, origen: 'bulkUpdateCaras' });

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
      console.error('Error in bulkUpdateCaras:', error);
      const message = error instanceof Error ? error.message : 'Error al actualizar caras en lote';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Delete a solicitudCara
  async deleteCara(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { caraId } = req.params;
      const userId = req.user?.userId;
      const userName = req.user?.nombre || 'Usuario';
      const id = parseInt(caraId);
      const eliminarGrupo = req.query.eliminarGrupo === 'true' || req.body?.eliminarGrupo === true;

      // Bloqueo Ajuste Comercial: Tráfico no elimina circuitos mientras el asesor
      // la tiene. OJO: aquí `id` es la CARA — la propuesta viene en req.params.id.
      const bloqueoACDelCara = await bloqueoAjusteComercialPropuesta(prisma, parseInt(req.params.id), req.user?.rol);
      if (bloqueoACDelCara) {
        res.status(403).json({ success: false, error: bloqueoACDelCara });
        return;
      }

      // Si eliminarGrupo: borra todas las caras con el mismo grupo_masivo_id (RT y BF)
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

      // Snapshot antes de borrar para poder loguear qué se elimino.
      const carasSnapshot = await prisma.solicitudCaras.findMany({
        where: { id: { in: idsToDelete } },
        select: { id: true, idquote: true, articulo: true, ciudad: true, formato: true, tipo: true, caras: true, costo: true, autorizacion_dg: true, autorizacion_dcm: true },
      });

      await prisma.$transaction([
        prisma.reservas.updateMany({
          where: { solicitudCaras_id: { in: idsToDelete }, deleted_at: null },
          data: { deleted_at: new Date() },
        }),
        prisma.solicitudCaras.deleteMany({
          where: { id: { in: idsToDelete } },
        }),
      ]);

      // Log al historial de la propuesta involucrada para auditoria.
      const propuestaId = carasSnapshot[0]?.idquote ? parseInt(carasSnapshot[0].idquote) : NaN;
      if (!Number.isNaN(propuestaId)) {
        await logHistorial({
          tipo: 'Propuesta',
          refId: propuestaId,
          accion: `Eliminación de ${carasSnapshot.length} circuito(s) desde el modal de propuesta`,
          usuario: userName,
          usuarioId: userId,
          usuarioRol: req.user?.rol,
          origen: 'propuesta_delete_cara',
          extras: { caras_eliminadas: carasSnapshot, eliminarGrupo },
        });
      }

      // Recalcular solicitud.presupuesto para las solicitudes afectadas
      // (Jos 2026-11-10, ticket #516). Puede haber caras de varias
      // propuestas/solicitudes en una misma llamada, así que usamos la
      // variante bulk sobre los idquote únicos del snapshot.
      void recalcularPresupuestoMultiple(carasSnapshot.map(c => c.idquote));

      res.json({ success: true, eliminadas: idsToDelete.length });
    } catch (error) {
      console.error('Error deleting cara:', error);
      const message = error instanceof Error ? error.message : 'Error al eliminar cara';
      res.status(500).json({ success: false, error: message });
    }
  }

  async getHistorial(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const propuestaId = parseInt(id);

      const historial = await prisma.historial.findMany({
        where: { ref_id: propuestaId },
        orderBy: { fecha_hora: 'asc' },
      });

      res.json({ success: true, data: serializeBigInt(historial) });
    } catch (error) {
      console.error('Error en getHistorial propuesta:', error);
      const message = error instanceof Error ? error.message : 'Error al obtener historial';
      res.status(500).json({ success: false, error: message });
    }
  }
}

export const propuestasController = new PropuestasController();
