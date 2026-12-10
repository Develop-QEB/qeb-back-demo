/**
 * Zona de un circuito por mapa: pines con radio (solicitudCaras.zona_mapa).
 *
 * NULL = zona por campos (estado / ciudad / municipio, como siempre).
 * Con zona: la plaza (estados) sigue obligatoria y los municipios (ciudad) se
 * sustituyen por los pines. Una cara entra si está dentro de al menos un radio
 * (se cuenta una vez aunque esté en varios). Formato, periodo y NSE siguen
 * aplicando. Los pines viajan con el circuito de solicitud a propuesta y
 * campaña (es la misma fila).
 */
export interface PinZona { lat: number; lng: number; range: number; name?: string }
export interface ZonaMapa { pines: PinZona[] }

const MAX_PINES = 300;
const RANGO_MIN = 50;
const RANGO_MAX = 50_000;

/** Valida lo que manda el front. Devuelve el JSON a guardar, null (sin zona) o undefined (no vino). */
export function normalizarZona(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  const lista = Array.isArray((obj as ZonaMapa)?.pines) ? (obj as ZonaMapa).pines : [];
  const pines: PinZona[] = [];
  for (const p of lista.slice(0, MAX_PINES)) {
    const lat = Number(p?.lat);
    const lng = Number(p?.lng);
    const range = Math.round(Number(p?.range));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    if (!Number.isFinite(range)) continue;
    const pin: PinZona = { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, range: Math.min(RANGO_MAX, Math.max(RANGO_MIN, range)) };
    const name = typeof p?.name === 'string' ? p.name.trim().slice(0, 120) : '';
    if (name) pin.name = name;
    pines.push(pin);
  }
  return pines.length ? JSON.stringify({ pines }) : null;
}

export function parseZona(s: string | null | undefined): ZonaMapa | null {
  if (!s) return null;
  try {
    const z = JSON.parse(s) as ZonaMapa;
    return Array.isArray(z?.pines) && z.pines.length ? z : null;
  } catch {
    return null;
  }
}

const R = 6_371_000;
const rad = (g: number) => (g * Math.PI) / 180;

export function distanciaM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function dentroDeZona(lat: number | null | undefined, lng: number | null | undefined, zona: ZonaMapa | null): boolean {
  if (!zona) return true;
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return false;
  return zona.pines.some((p) => distanciaM(la, ln, p.lat, p.lng) <= p.range);
}
