import { randomBytes } from 'node:crypto';
import prisma from '../utils/prisma';
import type { PrefillSolicitud } from './solicitud';

/**
 * Prellenados preparados desde el conector externo (/mcp).
 *
 * En QEBooh el prellenado viaja en la respuesta del chat y el front lo convierte en un
 * botón. Claude y ChatGPT no tienen ese botón: aquí se guarda el MISMO prellenado y la
 * herramienta devuelve un enlace al front (?prefill=<id>). Al abrirlo, el front lo pide
 * con la sesión del usuario y abre el formulario igual que el botón de QEBooh.
 *
 * No es un registro de negocio: nada en QEB lo lee salvo su dueño al abrir el enlace,
 * y caduca solo. La tabla es nueva y aislada; se crea sola la primera vez.
 */

const VIDA_HORAS = 72;
const MAX_BYTES = 512 * 1024;

let tablaLista = false;

async function asegurarTabla(): Promise<void> {
  if (tablaLista) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS mcp_prefills (
      id         CHAR(32)   NOT NULL,
      usuario_id INT        NOT NULL,
      datos      MEDIUMTEXT NOT NULL,
      creado_en  DATETIME   NOT NULL,
      expira_en  DATETIME   NOT NULL,
      PRIMARY KEY (id),
      KEY idx_mcp_prefills_expira (expira_en)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  tablaLista = true;
}

/** Guarda el prellenado del usuario y devuelve su id (aleatorio, no adivinable). */
export async function guardarPrefill(usuarioId: number, datos: PrefillSolicitud): Promise<string> {
  const json = JSON.stringify(datos);
  if (Buffer.byteLength(json) > MAX_BYTES) throw new Error('El prellenado es demasiado grande; reduce el número de circuitos.');
  await asegurarTabla();
  const id = randomBytes(16).toString('hex');
  await prisma.$executeRaw`DELETE FROM mcp_prefills WHERE expira_en < NOW()`;
  await prisma.$executeRaw`
    INSERT INTO mcp_prefills (id, usuario_id, datos, creado_en, expira_en)
    VALUES (${id}, ${usuarioId}, ${json}, NOW(), DATE_ADD(NOW(), INTERVAL ${VIDA_HORAS} HOUR))`;
  return id;
}

/** El prellenado, solo si es de ese usuario y sigue vigente. */
export async function leerPrefill(id: string, usuarioId: number): Promise<PrefillSolicitud | null> {
  if (!/^[a-f0-9]{32}$/.test(id)) return null;
  await asegurarTabla();
  const filas = await prisma.$queryRaw<{ datos: string }[]>`
    SELECT datos FROM mcp_prefills
    WHERE id = ${id} AND usuario_id = ${usuarioId} AND expira_en > NOW() LIMIT 1`;
  if (!filas.length) return null;
  try {
    return JSON.parse(filas[0].datos) as PrefillSolicitud;
  } catch {
    return null;
  }
}

export const PREFILL_VIDA_HORAS = VIDA_HORAS;
