/**
 * Switch de disponibilidad — endpoints.
 *
 * Internos (con sesión, bajo /api/propuestas/:id/...):
 *   GET    /:id/disponibilidad               panel de la propuesta
 *   PUT    /:id/disponibilidad               prender/apagar switch, piezas y datos visibles
 *   POST   /:id/disponibilidad/enviar        marca la vista como enviada al cliente
 *   GET    /:id/disponibilidad/alternativas/:caraId   para sustituir
 *   POST   /:id/disponibilidad/sustituir     reemplaza una reserva ocupada
 *   POST   /:id/disponibilidad/reabrir       el cliente vuelve a elegir (ajustes antes del pase a ventas)
 *   GET    /:id/chat   POST /:id/chat        chat con el cliente (lado asesor)
 *
 * Públicos (sin sesión, por token, bajo /api/public/disponibilidad/:token):
 *   GET    /                                 vista del cliente
 *   PUT    /seleccion                        elegir / quitar una pieza
 *   PUT    /cantidad                         subir / bajar cantidad de un circuito
 *   POST   /chat                             mensaje del cliente
 *   POST   /enviar                           enviar selección → reservas en la propuesta
 */
import { parseZona, dentroDeZona, normalizarZona } from '../utils/zonaMapa';
import { Request, Response } from 'express';
import prisma from '../utils/prisma';
import { AuthRequest } from '../types';
import { logHistorial } from '../utils/historial';
import {
  PIEZAS_VALIDAS, DATOS_VALIDOS, PiezaDisponible, EstadoCircuito,
  getConfig, getConfigPorToken, nuevoToken, limpiarCsv, estadoCircuitos, getCarasPropuesta,
  reservasPropuesta, disponiblesCara, reservarPieza, recomendarSwitch, notificarPropuesta,
  listarChat, emitirCambio, emitirChat, etiquetaCara, esCaraBonificada, caraEntraADisponibilidad,
  folioPropuesta, campaniaDePropuesta, sembrarSeleccion, reabrirSeleccion, sincronizarAjustes,
} from '../services/disponibilidad.service';
import { mostrarAudienciaPropuesta } from '../services/audiencia.service';
import { esEstatusTentativo } from '../services/inventario-bloqueo.service';

const STATUS_CERRADOS = ['Aprobada', 'Pase a ventas', 'Rechazada', 'Cancelada'];

const err = (res: Response, code: number, error: string, extra: Record<string, unknown> = {}) => {
  res.status(code).json({ success: false, error, ...extra });
};

/**
 * Cerrada = ya no admite cambios. Una propuesta aprobada / en pase a ventas
 * sigue abierta si su campaña está viva: desde Campañas se completan circuitos
 * o se atienden circuitos nuevos con la misma vista del cliente.
 */
async function contexto(propuesta: { id: number; status: string }) {
  const campania = await campaniaDePropuesta(propuesta.id);
  const cerrada = ['Rechazada', 'Cancelada'].includes(propuesta.status)
    || (STATUS_CERRADOS.includes(propuesta.status) && !campania);
  return { campania, cerrada };
}

async function propuestaViva(id: number) {
  if (!id || Number.isNaN(id)) return null;
  return prisma.propuesta.findFirst({ where: { id, deleted_at: null } });
}

async function contarReservasActivas(propuestaId: number): Promise<number> {
  const caras = await prisma.solicitudCaras.findMany({ where: { idquote: String(propuestaId) }, select: { id: true } });
  if (!caras.length) return 0;
  return prisma.reservas.count({ where: { deleted_at: null, solicitudCaras_id: { in: caras.map((c) => c.id) } } });
}

/** Marca interna en `datos`: la propuesta muestra métricas de audiencia. */
const AUDIENCIA = '__audiencia';

/** Proyección de una pieza según los datos visibles elegidos para el cliente. */
function piezaParaCliente(p: PiezaDisponible, datos: Set<string>) {
  return {
    id: p.id,
    codigo_unico: p.codigo_unico,
    mueble: p.mueble,
    plaza: p.plaza,
    tradicional_digital: p.tradicional_digital,
    medidas: p.ancho && p.alto ? `${p.ancho} × ${p.alto} m` : null,
    // El pin del mapa siempre necesita coordenadas; "coordenadas" solo decide si se MUESTRAN como texto.
    latitud: p.latitud,
    longitud: p.longitud,
    ubicacion: datos.has('ubicacion') ? p.ubicacion : null,
    municipio: datos.has('ubicacion') ? p.municipio : null,
    entre_calles: datos.has('ubicacion') ? [p.entre_calle_1, p.entre_calle_2].filter(Boolean).join(' y ') || null : null,
    orientacion: datos.has('ubicacion') ? p.orientacion : null,
    tarifa_publica: datos.has('tarifa') ? p.tarifa_publica : null,
    tipo_de_cara: datos.has('flujo_nse') ? p.tipo_de_cara : null,
    nivel_socioeconomico: datos.has('flujo_nse') ? p.nivel_socioeconomico : null,
    fuera_zona: !!p.fuera_zona,
    // Ficha del proveedor: siempre visible (material comercial).
    cto: p.cto ?? null,
    imagen_url: p.imagen_url ?? null,
    ficha_url: p.ficha_url ?? null,
    // Métricas del operador por cara (dato, no cálculo): solo si la propuesta
    // las muestra (interruptor "Mostrar métricas de audiencia").
    aud_impactos: datos.has(AUDIENCIA) ? p.aud_impactos ?? null : null,
    aud_alcance: datos.has(AUDIENCIA) ? p.aud_alcance ?? null : null,
    aud_frecuencia: datos.has(AUDIENCIA) ? p.aud_frecuencia ?? null : null,
    aud_nivel: datos.has(AUDIENCIA) ? p.aud_nivel ?? null : null,
  };
}

async function piezasPorId(ids: number[]) {
  if (!ids.length) return new Map<number, PiezaDisponible>();
  const rows = await prisma.inventarios.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, codigo_unico: true, ubicacion: true, mueble: true, tipo_de_mueble: true, tipo_de_cara: true,
      plaza: true, estado: true, municipio: true, nivel_socioeconomico: true, tradicional_digital: true,
      latitud: true, longitud: true, ancho: true, alto: true, tarifa_publica: true, orientacion: true,
      entre_calle_1: true, entre_calle_2: true,
      cto: true, imagen_url: true, ficha_url: true, aud_impactos: true, aud_alcance: true, aud_frecuencia: true, aud_nivel: true,
    },
  });
  return new Map(rows.map((r) => [r.id, { ...r, tarifa_publica: r.tarifa_publica != null ? Number(r.tarifa_publica) : null, aud_frecuencia: r.aud_frecuencia != null ? Number(r.aud_frecuencia) : null, espaciosLibres: [] } as PiezaDisponible]));
}

/** Un circuito como lo ve el cliente (lo disponible + lo que eligió aunque ya se haya vendido). */
async function circuitoCliente(est: EstadoCircuito, todos: EstadoCircuito[], datos: Set<string>) {
  const elegidoEnOtro = new Set<number>();
  todos.forEach((o) => { if (o.cara.id !== est.cara.id) o.seleccion.forEach((k) => elegidoEnOtro.add(k)); });
  const dispIds = new Set(est.disponibles.map((p) => p.id));
  const vendidosIds = est.seleccion.filter((k) => !dispIds.has(k));
  const vendidos = await piezasPorId(vendidosIds);
  const zona = parseZona(est.cara.zona_mapa);
  const items = [
    ...est.disponibles.filter((p) => !elegidoEnOtro.has(p.id)).map((p) => ({ ...piezaParaCliente(p, datos), vendido: false })),
    ...vendidosIds.map((k) => vendidos.get(k)).filter(Boolean).map((p) => ({
      ...piezaParaCliente(p as PiezaDisponible, datos),
      vendido: true,
      fuera_zona: !dentroDeZona((p as PiezaDisponible).latitud, (p as PiezaDisponible).longitud, zona),
    })),
  ];
  const maxCantidad = est.disponibles.filter((p) => !elegidoEnOtro.has(p.id)).length;
  return {
    id: est.cara.id,
    etiqueta: etiquetaCara(est.cara),
    articulo: est.cara.articulo,
    formato: est.cara.formato,
    tipo: est.cara.tipo,
    inicio_periodo: est.cara.inicio_periodo,
    fin_periodo: est.cara.fin_periodo,
    bonificado: esCaraBonificada(est.cara),
    cantidad_propuesta: est.cantidadBase,
    cantidad: est.cantidadObjetivo,
    max_cantidad: maxCantidad,
    seleccion: est.seleccion,
    // Zona por mapa (pines y radios) para dibujarla en la vista del cliente.
    zona,
    items,
  };
}

export const disponibilidadController = {
  // ═══════════════════════════ INTERNO ═══════════════════════════

  /** Ids de propuestas con el switch encendido (para resaltar el botón en el listado). */
  async activas(_req: AuthRequest, res: Response): Promise<void> {
    try {
      const rows = await prisma.propuesta_disponibilidad.findMany({ where: { activo: true }, select: { propuesta_id: true, estado: true } });
      res.json({ success: true, data: rows });
    } catch (e) {
      console.error('[disponibilidad.activas]', e);
      err(res, 500, 'Error al listar disponibilidades');
    }
  },


  /**
   * Disponibles por circuito ANTES de que exista la propuesta (captura de
   * cotización / "Crear disponibilidad"). Usa los mismos filtros que la vista
   * del cliente. Body: { caras: [{ key, formato, tipo, nivel_socioeconomico,
   * estados, ciudad, inicio_periodo, fin_periodo, articulo, id? }] }.
   * Devuelve [{ key, disponibles }]. `id` (cara ya guardada) se excluye para que
   * lo que ya tiene vendido ese mismo circuito no le reste.
   */
  async preview(req: AuthRequest, res: Response): Promise<void> {
    try {
      const lista = Array.isArray(req.body?.caras) ? req.body.caras.slice(0, 200) : [];
      const data = await Promise.all(lista.map(async (c: Record<string, unknown>) => {
        const key = String(c.key ?? '');
        const ini = c.inicio_periodo ? new Date(String(c.inicio_periodo)) : null;
        const fin = c.fin_periodo ? new Date(String(c.fin_periodo)) : null;
        if (!c.formato || !ini || !fin || Number.isNaN(ini.getTime()) || Number.isNaN(fin.getTime())) {
          return { key, disponibles: null };
        }
        if (!caraEntraADisponibilidad({ articulo: (c.articulo as string) || null })) return { key, disponibles: null };
        const cara = {
          formato: String(c.formato),
          tipo: (c.tipo as string) || null,
          nivel_socioeconomico: (c.nivel_socioeconomico as string) || null,
          estados: (c.estados as string) || null,
          ciudad: (c.ciudad as string) || null,
          inicio_periodo: ini,
          fin_periodo: fin,
          zona_mapa: normalizarZona(c.zona_mapa) ?? null,
        } as unknown as Parameters<typeof disponiblesCara>[0];
        const id = Number(c.id);
        const piezas = await disponiblesCara(cara, Number.isFinite(id) && id > 0 ? [id] : []);
        return { key, disponibles: piezas.length };
      }));
      res.json({ success: true, data });
    } catch (e) {
      console.error('[disponibilidad.preview]', e);
      err(res, 500, 'Error al calcular disponibilidad');
    }
  },

  async getPanel(req: AuthRequest, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id, 10);
      const propuesta = await propuestaViva(id);
      if (!propuesta) return err(res, 404, 'Propuesta no encontrada');
      const ctx = await contexto(propuesta);
      if (!ctx.cerrada) await sincronizarAjustes(id);
      const config = await getConfig(id);
      const caras = await getCarasPropuesta(id);
      const reservas = await reservasPropuesta(id);
      const reservasCount = reservas.length;

      let circuitos: unknown[] = [];
      if (config?.activo) {
        const est = await estadoCircuitos(id);
        circuitos = est.map((e) => ({
          id: e.cara.id,
          etiqueta: e.etiqueta,
          articulo: e.cara.articulo,
          formato: e.cara.formato,
          tipo: e.cara.tipo,
          nse: e.cara.nivel_socioeconomico,
          inicio_periodo: e.cara.inicio_periodo,
          fin_periodo: e.cara.fin_periodo,
          cantidad_propuesta: e.cantidadBase,
          cantidad: e.cantidadObjetivo,
          cantidad_original: e.cantidadOriginal,
          disponibles: e.disponibles.length,
          seleccionados: e.seleccion.length,
          reservados: reservas.filter((r) => r.solicitudCaras_id === e.cara.id).length,
          zona: parseZona(e.cara.zona_mapa),
          fuera_zona: reservas.filter((r) => r.solicitudCaras_id === e.cara.id && r.fuera_zona).length
            + e.disponibles.filter((p) => p.fuera_zona && e.seleccion.includes(p.id) && !reservas.some((r) => r.solicitudCaras_id === e.cara.id && r.inventario_id === p.id)).length,
          reservas: reservas.filter((r) => r.solicitudCaras_id === e.cara.id),
        }));
      }

      res.json({
        success: true,
        data: {
          propuesta: { id: propuesta.id, folio: await folioPropuesta(id), status: propuesta.status, cliente_id: propuesta.cliente_id },
          // Ajuste: la selección ya había llegado y se reabrió al cliente para completar/cambiar.
          ajuste: !!config?.activo && !!config.seleccion_at && config.estado === 'enviada',
          config: config
            ? {
              activo: config.activo,
              token: config.token,
              piezas: config.piezas.split(',').filter(Boolean),
              datos: config.datos.split(',').filter(Boolean),
              estado: config.estado,
              origen: config.origen,
              enviada_at: config.enviada_at,
              seleccion_at: config.seleccion_at,
            }
            : null,
          recomendado: recomendarSwitch(caras),
          reservas_activas: reservasCount,
          hay_ocupados: reservas.some((r) => r.ocupado),
          cerrada: ctx.cerrada,
          campania: ctx.campania,
          circuitos,
          chat: config?.activo ? await listarChat(id) : [],
        },
      });
    } catch (e) {
      console.error('[disponibilidad.getPanel]', e);
      err(res, 500, 'Error al cargar la disponibilidad');
    }
  },

  async updateConfig(req: AuthRequest, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id, 10);
      const propuesta = await propuestaViva(id);
      if (!propuesta) return err(res, 404, 'Propuesta no encontrada');
      const ctx = await contexto(propuesta);
      if (ctx.cerrada) return err(res, 409, `La propuesta está en "${propuesta.status}": ya no se puede cambiar el método.`);

      const { activo, piezas, datos, origen } = req.body as { activo?: boolean; piezas?: unknown; datos?: unknown; origen?: string };
      const actual = await getConfig(id);
      const data: Record<string, unknown> = {};
      const piezasCsv = limpiarCsv(piezas, PIEZAS_VALIDAS);
      const datosCsv = limpiarCsv(datos, DATOS_VALIDOS);
      if (piezasCsv !== undefined) data.piezas = piezasCsv || 'mapa';
      if (datosCsv !== undefined) data.datos = datosCsv;
      if (origen === 'directo' || origen === 'cotizacion') data.origen = origen;

      if (typeof activo === 'boolean' && activo !== !!actual?.activo) {
        if (activo) {
          const n = await contarReservasActivas(id);
          // En una campaña lo ya vendido se queda: el cliente lo ve marcado y completa lo que falta.
          if (n > 0 && !ctx.campania) {
            return err(res, 409, `La propuesta ya tiene ${n} reserva(s) hechas a mano. Quítalas antes de encender el switch de disponibilidad.`);
          }
          data.activo = true;
          data.estado = 'borrador';
        } else {
          if (actual?.estado === 'seleccion_recibida' || actual?.seleccion_at) {
            return err(res, 409, 'La selección del cliente ya llegó a la propuesta: el switch ya no se puede apagar. Gestiona las reservas como siempre.');
          }
          data.activo = false;
          data.estado = 'borrador';
          data.enviada_at = null;
          await prisma.propuesta_disponibilidad_sel.deleteMany({ where: { propuesta_id: id } });
          await prisma.propuesta_disponibilidad_cant.deleteMany({ where: { propuesta_id: id } });
        }
      }

      const config = actual
        ? await prisma.propuesta_disponibilidad.update({ where: { propuesta_id: id }, data })
        : await prisma.propuesta_disponibilidad.create({
          data: { propuesta_id: id, token: nuevoToken(), created_by: req.user?.userId ?? null, ...data },
        });
      if (data.activo === true && ctx.campania) await sembrarSeleccion(id);
      emitirCambio(id, config.token, 'config');
      res.json({ success: true, data: config });
    } catch (e) {
      console.error('[disponibilidad.updateConfig]', e);
      err(res, 500, 'Error al guardar el switch de disponibilidad');
    }
  },

  async enviar(req: AuthRequest, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id, 10);
      const config = await getConfig(id);
      if (!config?.activo) return err(res, 409, 'Enciende el switch de disponibilidad primero.');
      const yaEnviada = config.estado !== 'borrador';
      const upd = yaEnviada ? config : await prisma.propuesta_disponibilidad.update({
        where: { propuesta_id: id },
        data: { estado: 'enviada', enviada_at: new Date() },
      });
      const chat = await prisma.propuesta_chat.count({ where: { propuesta_id: id } });
      if (!chat) {
        const msg = await prisma.propuesta_chat.create({
          data: {
            propuesta_id: id, autor: 'asesor', usuario_id: req.user?.userId ?? null, nombre: req.user?.nombre || 'Asesor',
            mensaje: 'Hola, te comparto la disponibilidad para tu campaña. Si tienes dudas, escríbeme por aquí.',
          },
        });
        emitirChat(id, config.token, msg);
      }
      emitirCambio(id, config.token, 'enviada');
      res.json({ success: true, data: { token: upd.token, estado: upd.estado } });
    } catch (e) {
      console.error('[disponibilidad.enviar]', e);
      err(res, 500, 'Error al enviar la vista');
    }
  },

  async alternativas(req: AuthRequest, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id, 10);
      const caraId = parseInt(req.params.caraId, 10);
      const cara = await prisma.solicitudCaras.findFirst({ where: { id: caraId, idquote: String(id) } });
      if (!cara) return err(res, 404, 'Circuito no encontrado');
      const carasIds = (await prisma.solicitudCaras.findMany({ where: { idquote: String(id) }, select: { id: true } })).map((c) => c.id);
      const usados = new Set((await reservasPropuesta(id)).map((r) => r.inventario_id));
      const disp = (await disponiblesCara(cara, carasIds)).filter((p) => !usados.has(p.id));
      res.json({
        success: true,
        data: disp.map((p) => ({ id: p.id, codigo_unico: p.codigo_unico, ubicacion: p.ubicacion, plaza: p.plaza, tarifa_publica: p.tarifa_publica })),
      });
    } catch (e) {
      console.error('[disponibilidad.alternativas]', e);
      err(res, 500, 'Error al buscar alternativas');
    }
  },

  async sustituir(req: AuthRequest, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id, 10);
      const { reservaId, inventarioId } = req.body as { reservaId: number; inventarioId: number };
      const propuesta = await propuestaViva(id);
      if (!propuesta) return err(res, 404, 'Propuesta no encontrada');
      const ctx = await contexto(propuesta);
      if (ctx.cerrada) return err(res, 409, `La propuesta está en "${propuesta.status}".`);
      const reservas = await reservasPropuesta(id);
      const vieja = reservas.find((r) => r.reserva_id === Number(reservaId));
      if (!vieja) return err(res, 404, 'Reserva no encontrada en esta propuesta');
      const cara = await prisma.solicitudCaras.findUnique({ where: { id: vieja.solicitudCaras_id } });
      if (!cara) return err(res, 404, 'Circuito no encontrado');
      const carasIds = (await prisma.solicitudCaras.findMany({ where: { idquote: String(id) }, select: { id: true } })).map((c) => c.id);
      const pieza = (await disponiblesCara(cara, carasIds)).find((p) => p.id === Number(inventarioId));
      if (!pieza) return err(res, 409, 'Ese espacio ya no está disponible. Elige otro.');
      if (reservas.some((r) => r.inventario_id === pieza.id)) return err(res, 409, 'Ese espacio ya está en la propuesta.');

      const r = await reservarPieza({
        propuestaId: id, clienteId: propuesta.cliente_id, cara, pieza, excludeCaraIds: carasIds,
        espaciosUsados: new Set(reservas.map((x) => x.espacio_id)), tipoPeriodo: null,
        vendido: !!ctx.campania && !esEstatusTentativo(vieja.estatus),
      });
      if (!r.ok) return err(res, 409, `No se pudo reservar: ${r.motivo}`);
      await prisma.reservas.update({ where: { id: vieja.reserva_id }, data: { deleted_at: new Date() } });

      // La selección guardada del cliente refleja la sustitución.
      if (vieja.inventario_id) {
        await prisma.propuesta_disponibilidad_sel.deleteMany({
          where: { propuesta_id: id, solicitudCaras_id: cara.id, inventario_id: vieja.inventario_id },
        });
      }
      await prisma.propuesta_disponibilidad_sel.upsert({
        where: { propuesta_id_solicitudCaras_id_inventario_id: { propuesta_id: id, solicitudCaras_id: cara.id, inventario_id: pieza.id } },
        create: { propuesta_id: id, solicitudCaras_id: cara.id, inventario_id: pieza.id },
        update: {},
      }).catch(() => undefined);

      const config = await getConfig(id);
      emitirCambio(id, config?.token, 'sustitucion');
      res.json({ success: true, data: { anterior: vieja.codigo_unico, nueva: pieza.codigo_unico, reservaId: r.reservaId } });
    } catch (e) {
      console.error('[disponibilidad.sustituir]', e);
      err(res, 500, 'Error al sustituir');
    }
  },

  /** El asesor devuelve la vista al cliente para que complete o cambie su selección. */
  async reabrir(req: AuthRequest, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id, 10);
      const propuesta = await propuestaViva(id);
      if (!propuesta) return err(res, 404, 'Propuesta no encontrada');
      if ((await contexto(propuesta)).cerrada) return err(res, 409, `La propuesta está en "${propuesta.status}": ya no se puede reabrir.`);
      const config = await getConfig(id);
      if (!config?.activo) return err(res, 409, 'Enciende el switch de disponibilidad primero.');
      if (config.estado !== 'seleccion_recibida') return err(res, 409, 'El cliente ya puede elegir: la vista está abierta.');
      await reabrirSeleccion(id);
      const texto = String(req.body?.mensaje || '').trim().slice(0, 2000)
        || 'Te reabrí la selección para hacer unos ajustes. Lo que ya tenías se queda marcado: completa lo que falta y vuelve a enviar.';
      const msg = await prisma.propuesta_chat.create({
        data: { propuesta_id: id, autor: 'asesor', usuario_id: req.user?.userId ?? null, nombre: req.user?.nombre || 'Asesor', mensaje: texto },
      });
      emitirChat(id, config.token, msg);
      emitirCambio(id, config.token, 'ajuste');
      res.json({ success: true });
    } catch (e) {
      console.error('[disponibilidad.reabrir]', e);
      err(res, 500, 'Error al reabrir la selección');
    }
  },

  async getChat(req: AuthRequest, res: Response): Promise<void> {
    try {
      res.json({ success: true, data: await listarChat(parseInt(req.params.id, 10)) });
    } catch (e) {
      console.error('[disponibilidad.getChat]', e);
      err(res, 500, 'Error al cargar el chat');
    }
  },

  async postChatAsesor(req: AuthRequest, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id, 10);
      const mensaje = String(req.body?.mensaje || '').trim().slice(0, 2000);
      if (!mensaje) return err(res, 400, 'Escribe un mensaje');
      const config = await getConfig(id);
      if (!config?.activo) return err(res, 409, 'El chat solo está disponible con el switch de disponibilidad encendido.');
      const msg = await prisma.propuesta_chat.create({
        data: { propuesta_id: id, autor: 'asesor', usuario_id: req.user?.userId ?? null, nombre: req.user?.nombre || 'Asesor', mensaje },
      });
      emitirChat(id, config.token, msg);
      res.status(201).json({ success: true, data: msg });
    } catch (e) {
      console.error('[disponibilidad.postChatAsesor]', e);
      err(res, 500, 'Error al enviar el mensaje');
    }
  },

  // ═══════════════════════════ PÚBLICO (cliente) ═══════════════════════════

  async publicView(req: Request, res: Response): Promise<void> {
    try {
      const config = await getConfigPorToken(req.params.token);
      if (!config?.activo) return err(res, 404, 'Este enlace ya no está disponible.');
      const id = config.propuesta_id;
      const propuesta = await propuestaViva(id);
      if (!propuesta) return err(res, 404, 'Este enlace ya no está disponible.');
      const ctx = await contexto(propuesta);
      if (!ctx.cerrada && await sincronizarAjustes(id)) {
        Object.assign(config, await getConfig(id));
      }
      const folio = await folioPropuesta(id);
      const [solicitud, cotizacion] = await Promise.all([
        prisma.solicitud.findUnique({
          where: { id: propuesta.solicitud_id },
          select: { razon_social: true, marca_nombre: true, asesor: true, nombre_usuario: true },
        }),
        prisma.cotizacion.findFirst({ where: { id_propuesta: id }, select: { nombre_campania: true, fecha_inicio: true, fecha_fin: true } }),
      ]);
      const datos = new Set(config.datos.split(',').filter(Boolean));
      const audienciaVisible = await mostrarAudienciaPropuesta(id);
      const datosPiezas = new Set(datos);
      if (audienciaVisible) datosPiezas.add(AUDIENCIA);
      const est = await estadoCircuitos(id);
      const circuitos = [];
      for (const e of est) circuitos.push(await circuitoCliente(e, est, datosPiezas));

      // Ya enviada: el cliente ve lo que quedó reservado en la propuesta.
      let reservado: unknown[] = [];
      if (config.estado === 'seleccion_recibida') {
        reservado = (await reservasPropuesta(id)).map((r) => ({
          solicitudCaras_id: r.solicitudCaras_id, inventario_id: r.inventario_id, codigo_unico: r.codigo_unico,
          ubicacion: datos.has('ubicacion') ? r.ubicacion : null, plaza: r.plaza,
        }));
      }

      res.json({
        success: true,
        data: {
          propuesta: { id, folio, status: propuesta.status },
          campania: cotizacion?.nombre_campania || propuesta.descripcion || `Propuesta #${folio}`,
          cliente: solicitud?.razon_social || solicitud?.marca_nombre || null,
          asesor: solicitud?.asesor || solicitud?.nombre_usuario || null,
          fecha_inicio: cotizacion?.fecha_inicio ?? null,
          fecha_fin: cotizacion?.fecha_fin ?? null,
          piezas: config.piezas.split(',').filter(Boolean),
          datos: [...datos],
          estado: config.estado,
          seleccion_at: config.seleccion_at,
          ajuste: !!config.seleccion_at && config.estado === 'enviada',
          cerrada: ctx.cerrada,
          en_campania: !!ctx.campania,
          audiencia_visible: audienciaVisible,
          circuitos,
          reservado,
          chat: (await listarChat(id)).map((m) => ({ id: m.id, autor: m.autor, nombre: m.autor === 'asesor' ? (m.nombre || 'Asesor') : 'Tú', mensaje: m.mensaje, created_at: m.created_at })),
        },
      });
    } catch (e) {
      console.error('[disponibilidad.publicView]', e);
      err(res, 500, 'No se pudo cargar la disponibilidad');
    }
  },

  async publicSeleccion(req: Request, res: Response): Promise<void> {
    try {
      const config = await getConfigPorToken(req.params.token);
      if (!config?.activo) return err(res, 404, 'Este enlace ya no está disponible.');
      if (config.estado === 'seleccion_recibida') return err(res, 409, 'Tu selección ya se envió.');
      const id = config.propuesta_id;
      const caraId = Number(req.body?.caraId);
      const inventarioId = Number(req.body?.inventarioId);
      const seleccionado = !!req.body?.seleccionado;
      const est = await estadoCircuitos(id);
      const c = est.find((e) => e.cara.id === caraId);
      if (!c) return err(res, 404, 'Circuito no encontrado');

      if (!seleccionado) {
        // Lo vendido (ajuste tras pase a ventas, o campaña en curso) no se quita desde la vista del cliente.
        const firme = (await reservasPropuesta(id)).some((r) => r.solicitudCaras_id === caraId && r.inventario_id === inventarioId && !esEstatusTentativo(r.estatus));
        if (firme) return err(res, 409, 'Ese espacio ya quedó vendido para tu campaña: no se puede quitar.');
        await prisma.propuesta_disponibilidad_sel.deleteMany({ where: { propuesta_id: id, solicitudCaras_id: caraId, inventario_id: inventarioId } });
      } else {
        if (!c.disponibles.some((p) => p.id === inventarioId)) return err(res, 409, 'Ese espacio ya no está disponible.');
        if (est.some((o) => o.cara.id !== caraId && o.seleccion.includes(inventarioId))) return err(res, 409, 'Ese espacio ya lo elegiste en otro circuito.');
        const dispIds = new Set(c.disponibles.map((p) => p.id));
        const vigentes = c.seleccion.filter((k) => dispIds.has(k) && k !== inventarioId).length;
        if (vigentes >= c.cantidadObjetivo) {
          return err(res, 409, `Ya elegiste ${c.cantidadObjetivo} en este circuito. Sube la cantidad si quieres más.`, { code: 'CANTIDAD_ALCANZADA' });
        }
        await prisma.propuesta_disponibilidad_sel.upsert({
          where: { propuesta_id_solicitudCaras_id_inventario_id: { propuesta_id: id, solicitudCaras_id: caraId, inventario_id: inventarioId } },
          create: { propuesta_id: id, solicitudCaras_id: caraId, inventario_id: inventarioId },
          update: {},
        });
      }
      emitirCambio(id, null, 'seleccion');
      res.json({ success: true });
    } catch (e) {
      console.error('[disponibilidad.publicSeleccion]', e);
      err(res, 500, 'No se pudo guardar tu selección');
    }
  },

  /** La cantidad de caras la define la solicitud: el cliente la pide por el chat y el asesor ajusta el circuito. */
  async publicCantidad(_req: Request, res: Response): Promise<void> {
    err(res, 409, 'La cantidad la define tu asesor. Si quieres más o menos espacios, pídeselo por el chat.');
  },

  async publicChat(req: Request, res: Response): Promise<void> {
    try {
      const config = await getConfigPorToken(req.params.token);
      if (!config?.activo) return err(res, 404, 'Este enlace ya no está disponible.');
      const mensaje = String(req.body?.mensaje || '').trim().slice(0, 2000);
      if (!mensaje) return err(res, 400, 'Escribe un mensaje');
      const id = config.propuesta_id;
      const msg = await prisma.propuesta_chat.create({ data: { propuesta_id: id, autor: 'cliente', nombre: 'Cliente', mensaje } });
      emitirChat(id, config.token, msg);
      void notificarPropuesta(id, `Mensaje del cliente · Propuesta #${await folioPropuesta(id)}`, mensaje.slice(0, 300), { categoria: 'comentario', autor: 'Cliente' });
      res.status(201).json({ success: true, data: { id: msg.id, autor: 'cliente', nombre: 'Tú', mensaje: msg.mensaje, created_at: msg.created_at } });
    } catch (e) {
      console.error('[disponibilidad.publicChat]', e);
      err(res, 500, 'No se pudo enviar tu mensaje');
    }
  },

  async publicEnviar(req: Request, res: Response): Promise<void> {
    try {
      const config = await getConfigPorToken(req.params.token);
      if (!config?.activo) return err(res, 404, 'Este enlace ya no está disponible.');
      if (config.estado === 'seleccion_recibida') return err(res, 409, 'Tu selección ya se envió.');
      const id = config.propuesta_id;
      const propuesta = await propuestaViva(id);
      if (!propuesta) return err(res, 404, 'Este enlace ya no está disponible.');
      const ctx = await contexto(propuesta);
      if (ctx.cerrada) return err(res, 409, 'Esta propuesta ya está cerrada.');

      const est = await estadoCircuitos(id);
      // Validación: cada circuito completo (o con todo lo que hay, si hay menos
      // disponibles que la cantidad) y nada vendido entre lo elegido.
      for (const e of est) {
        const dispIds = new Set(e.disponibles.map((p) => p.id));
        if (e.seleccion.some((k) => !dispIds.has(k))) return err(res, 409, `En ${e.etiqueta} hay un espacio que ya se vendió. Cámbialo antes de enviar.`);
        const elegidoEnOtro = new Set<number>();
        est.forEach((o) => { if (o.cara.id !== e.cara.id) o.seleccion.forEach((k) => elegidoEnOtro.add(k)); });
        const requerido = Math.min(e.cantidadObjetivo, e.disponibles.filter((p) => !elegidoEnOtro.has(p.id)).length);
        if (e.seleccion.length > e.cantidadObjetivo) return err(res, 409, `En ${e.etiqueta} elegiste más de ${e.cantidadObjetivo}.`);
        if (e.seleccion.length < requerido) return err(res, 409, `Completa ${e.etiqueta}: llevas ${e.seleccion.length} de ${requerido}.`);
      }

      const carasIds = (await prisma.solicitudCaras.findMany({ where: { idquote: String(id) }, select: { id: true } })).map((c) => c.id);
      const cot = await prisma.cotizacion.findFirst({ where: { id_propuesta: id }, select: { tipo_periodo: true } });
      // En un ajuste la propuesta ya tiene reservas: solo se agrega lo nuevo y se quita lo que el cliente desmarcó.
      const yaReservadas = await reservasPropuesta(id);
      const espaciosUsados = new Set<number>(yaReservadas.map((r) => r.espacio_id));
      const fallidos: string[] = [];
      let creadas = 0;
      let quitadas = 0;
      for (const e of est) {
        const piezas = new Map(e.disponibles.map((p) => [p.id, p]));
        const propias = yaReservadas.filter((r) => r.solicitudCaras_id === e.cara.id);
        const sel = new Set(e.seleccion);
        for (const r of propias) {
          if (r.inventario_id != null && !sel.has(r.inventario_id) && esEstatusTentativo(r.estatus)) {
            await prisma.reservas.update({ where: { id: r.reserva_id }, data: { deleted_at: new Date() } });
            quitadas++;
          }
        }
        const reservadasIds = new Set(propias.map((r) => r.inventario_id));
        for (const k of e.seleccion) {
          if (reservadasIds.has(k)) continue;
          const pieza = piezas.get(k)!;
          const r = await reservarPieza({
            propuestaId: id, clienteId: propuesta.cliente_id, cara: e.cara, pieza,
            excludeCaraIds: carasIds, espaciosUsados, tipoPeriodo: cot?.tipo_periodo,
            vendido: !!ctx.campania,
          });
          if (r.ok) creadas++; else fallidos.push(`${pieza.codigo_unico || k} (${r.motivo})`);
        }

        // Cantidad ajustada por el cliente → el circuito de la propuesta toma la nueva cantidad.
        if (e.cantidadObjetivo !== e.cantidadBase) {
          const piezasSel = e.seleccion.map((k) => piezas.get(k)!).filter(Boolean);
          const contra = piezasSel.filter((p) => (p.tipo_de_cara || '').toLowerCase() === 'contraflujo').length;
          const unit = e.cantidadBase > 0 ? Number(e.cara.costo) / e.cantidadBase : Number(e.cara.tarifa_publica);
          const art = (e.cara.articulo || '').toUpperCase();
          const esBF = art.startsWith('BF') || art.startsWith('CF');
          await prisma.solicitudCaras.update({
            where: { id: e.cara.id },
            data: {
              ...(esBF ? { bonificacion: e.cantidadObjetivo } : { caras: e.cantidadObjetivo }),
              caras_flujo: e.cantidadObjetivo - contra,
              caras_contraflujo: contra,
              costo: Math.round(unit * e.cantidadObjetivo * 100) / 100,
            },
          });
        }
      }

      // Inversión de la propuesta = suma de los circuitos.
      const carasAct = await prisma.solicitudCaras.findMany({ where: { idquote: String(id) }, select: { costo: true } });
      const inversion = carasAct.reduce((s, c) => s + Number(c.costo || 0), 0);
      await prisma.propuesta.update({ where: { id }, data: { inversion, precio: inversion } });

      await prisma.propuesta_disponibilidad.update({
        where: { propuesta_id: id },
        data: { estado: 'seleccion_recibida', seleccion_at: new Date() },
      });

      const cambios = est.filter((e) => e.cantidadObjetivo !== e.cantidadBase)
        .map((e) => `${e.etiqueta}: ${e.cantidadBase} → ${e.cantidadObjetivo}`);
      const ajuste = !!config.seleccion_at;
      const folio = await folioPropuesta(id);
      const desc = (ajuste
        ? `El cliente completó el ajuste: ${creadas} espacio(s) nuevos${quitadas ? `, ${quitadas} quitado(s)` : ''}.`
        : `El cliente eligió ${creadas} espacio(s).`) +
        (cambios.length ? ` Cambió cantidades: ${cambios.join('; ')}.` : '') +
        (fallidos.length ? ` No se pudieron reservar: ${fallidos.join(', ')}.` : '');
      void notificarPropuesta(id, `${ajuste ? 'Ajuste' : 'Selección'} del cliente · ${ctx.campania ? 'Campaña' : 'Propuesta'} #${folio}`, desc, { categoria: 'cambio_estatus', autor: 'Cliente' });
      await logHistorial({
        tipo: 'propuesta', refId: id, accion: `Selección del cliente (switch de disponibilidad) en propuesta #${id}`,
        usuario: 'Cliente', origen: 'Vista de disponibilidad', extras: { creadas, quitadas, ajuste, cambios, fallidos },
      });

      emitirCambio(id, config.token, 'seleccion_enviada');
      res.json({ success: true, data: { creadas, quitadas, fallidos, cambios } });
    } catch (e) {
      console.error('[disponibilidad.publicEnviar]', e);
      err(res, 500, 'No se pudo enviar tu selección');
    }
  },
};
