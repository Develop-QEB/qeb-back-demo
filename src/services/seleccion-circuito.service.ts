/**
 * Demo SANKOFA — crear propuesta con el inventario ya elegido (15-dic-2026).
 *
 * Cada circuito llega con las caras que el usuario apartó: las que el sistema
 * autoseleccionó (las primeras disponibles que cumplen el circuito) o las que
 * eligió en el mapa. Aquí se reservan de verdad, se ajusta el número de caras
 * del circuito a lo que sí se pudo reservar y se recalcula el costo
 * (suma de tarifas de las caras con el descuento del circuito).
 */
import prisma from '../utils/prisma';
import { disponiblesCara, reservarPieza, type CaraRow, type PiezaDisponible } from './disponibilidad.service';
import { normalizarZona } from '../utils/zonaMapa';
import { sincronizarCostoPorInventario } from './tarifa-inventario.service';

export interface ResultadoSeleccion {
  solicitudCaraId: number;
  pedidas: number;
  reservadas: number;
  noDisponibles: number[];
}

/** Reserva las caras elegidas de cada circuito de una propuesta recién creada. */
export async function reservarSelecciones(
  propuestaId: number,
  clienteId: number,
  selecciones: Map<number, number[]>,
  opts: { vendido?: boolean } = {},
): Promise<ResultadoSeleccion[]> {
  const caras = await prisma.solicitudCaras.findMany({ where: { idquote: String(propuestaId) } });
  // Solo se ignoran las reservas de los circuitos que se están eligiendo: las de los
  // demás circuitos de la propuesta sí ocupan (al agregar a una propuesta existente).
  const idsPropuesta = [...selecciones.keys()];
  const espaciosUsados = new Set<number>();
  const out: ResultadoSeleccion[] = [];
  // Espacios que otros circuitos de esta propuesta ya tienen (cualquier estatus):
  // no se repite la misma cara dentro de la propuesta en fechas que se enciman.
  const otras = caras.filter((c) => !selecciones.has(c.id));
  const ocupadosPorCara = new Map<number, Set<number>>();
  if (otras.length > 0) {
    const filas = await prisma.$queryRawUnsafe<{ inventario_id: number; solicitudCaras_id: number }[]>(
      `SELECT inventario_id, solicitudCaras_id FROM reservas
        WHERE deleted_at IS NULL AND solicitudCaras_id IN (${otras.map(() => '?').join(',')})`,
      ...otras.map((c) => c.id),
    );
    for (const f of filas) {
      const set = ocupadosPorCara.get(Number(f.solicitudCaras_id)) || new Set<number>();
      set.add(Number(f.inventario_id));
      ocupadosPorCara.set(Number(f.solicitudCaras_id), set);
    }
  }
  const encima = (a: { inicio_periodo: Date | null; fin_periodo: Date | null }, b: { inicio_periodo: Date | null; fin_periodo: Date | null }) =>
    !!a.inicio_periodo && !!a.fin_periodo && !!b.inicio_periodo && !!b.fin_periodo
    && a.inicio_periodo <= b.fin_periodo && b.inicio_periodo <= a.fin_periodo;

  for (const [scId, pedidos] of selecciones) {
    const cara = caras.find((c) => c.id === scId);
    if (!cara || pedidos.length === 0) continue;
    for (const o of otras) {
      if (!encima(o, cara)) continue;
      for (const e of ocupadosPorCara.get(o.id) || []) espaciosUsados.add(e);
    }
    const libres = await disponiblesCara(cara as CaraRow, idsPropuesta);
    const porId = new Map<number, PiezaDisponible>(libres.map((p) => [p.id, p]));
    let reservadas = 0;
    const noDisponibles: number[] = [];
    for (const invId of pedidos) {
      const pieza = porId.get(invId);
      if (!pieza) { noDisponibles.push(invId); continue; }
      const r = await reservarPieza({
        propuestaId, clienteId, cara: cara as CaraRow, pieza,
        excludeCaraIds: idsPropuesta, espaciosUsados, tipoPeriodo: 'mensual',
        vendido: opts.vendido,
      });
      if (r.ok) reservadas++; else noDisponibles.push(invId);
    }
    // El circuito queda con las caras que sí se reservaron (sin bonificación ni contraflujo).
    await prisma.solicitudCaras.update({
      where: { id: scId },
      data: { caras: reservadas, caras_flujo: reservadas, caras_contraflujo: 0, bonificacion: 0 },
    });
    out.push({ solicitudCaraId: scId, pedidas: pedidos.length, reservadas, noDisponibles });
  }

  await sincronizarCostoPorInventario(propuestaId);
  return out;
}

/** Caras libres de un circuito todavía sin guardar (para autoseleccionar o pintar el mapa). */
export async function disponiblesParaCircuito(c: Record<string, unknown>): Promise<PiezaDisponible[] | null> {
  const ini = c.inicio_periodo ? new Date(String(c.inicio_periodo)) : null;
  const fin = c.fin_periodo ? new Date(String(c.fin_periodo)) : null;
  if (!c.formato || !ini || !fin || Number.isNaN(ini.getTime()) || Number.isNaN(fin.getTime())) return null;
  const cara = {
    id: Number(c.id) || 0,
    formato: String(c.formato),
    tipo: (c.tipo as string) || null,
    nivel_socioeconomico: (c.nivel_socioeconomico as string) || null,
    estados: (c.estados as string) || null,
    ciudad: (c.ciudad as string) || null,
    inicio_periodo: ini,
    fin_periodo: fin,
    zona_mapa: normalizarZona(c.zona_mapa) ?? null,
  } as unknown as CaraRow;
  const id = Number(c.id);
  return disponiblesCara(cara, Number.isFinite(id) && id > 0 ? [id] : []);
}
