/**
 * Inventario de ejemplo del documento "Flujo comercial con disponibilidad".
 * Parabuses: claves, ubicaciones y coordenadas del Excel de programación del cliente (GDL/ZAP).
 * Espectaculares y pantallas: de ejemplo, como en el simulador.
 *
 * Solo agrega: si el codigo_unico ya existe, lo salta. Uso:
 *   npx ts-node prisma/seed-inventario-disponibilidad.ts
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

type Pieza = {
  k: string; u: string; mun: 'GUADALAJARA' | 'ZAPOPAN'; lat: number; lng: number;
  mueble: 'PARABÚS' | 'ESPECTACULAR' | 'PANTALLA LED'; td: 'Tradicional' | 'Digital';
  flujo: 'Flujo' | 'Contraflujo'; nse: string; tar: number; ancho: number; alto: number; espacios: number;
};

const par = (k: string, u: string, mun: Pieza['mun'], flujo: Pieza['flujo'], lat: number, lng: number): Pieza =>
  ({ k, u, mun, lat, lng, mueble: 'PARABÚS', td: 'Tradicional', flujo, nse: 'ABC', tar: 4500, ancho: 1.2, alto: 1.8, espacios: 1 });
const esp = (k: string, u: string, mun: Pieza['mun'], lat: number, lng: number, tar: number): Pieza =>
  ({ k, u, mun, lat, lng, mueble: 'ESPECTACULAR', td: 'Tradicional', flujo: 'Flujo', nse: 'ABC', tar, ancho: 12.9, alto: 7.2, espacios: 1 });
const dig = (k: string, u: string, mun: Pieza['mun'], lat: number, lng: number, tar: number): Pieza =>
  ({ k, u, mun, lat, lng, mueble: 'PANTALLA LED', td: 'Digital', flujo: 'Flujo', nse: 'ABC', tar, ancho: 6, alto: 3, espacios: 6 });

const PIEZAS: Pieza[] = [
  par('11072A', 'Ávila Camacho – Magisterio', 'GUADALAJARA', 'Flujo', 20.696157, -103.349738),
  par('11810A', 'Av. Ávila Camacho – Av. Patria', 'ZAPOPAN', 'Flujo', 20.713419, -103.377157),
  par('141002A', 'Arboledas – C.C. Arboledas', 'GUADALAJARA', 'Flujo', 20.6479, -103.387),
  par('151001A', 'Américas – Brasilia', 'GUADALAJARA', 'Flujo', 20.708967, -103.378403),
  par('151002A', 'Américas – Colomos', 'GUADALAJARA', 'Flujo', 20.6943, -103.373),
  par('151004A', 'Américas – Manuel Acuña', 'GUADALAJARA', 'Flujo', 20.684917, -103.373566),
  par('151016A', 'Américas – Av. Providencia', 'GUADALAJARA', 'Flujo', 20.703, -103.376),
  par('151201B', 'Américas – Av. Vallarta', 'GUADALAJARA', 'Contraflujo', 20.6749, -103.374),
  par('161005A', 'Mariano Otero – Av. Las Rosas', 'GUADALAJARA', 'Flujo', 20.655406, -103.391209),
  par('161008A', 'Mariano Otero – Las Rosas (P–O)', 'GUADALAJARA', 'Flujo', 20.654783, -103.391853),
  par('171813A', 'Av. Patria – Av. Tepeyac', 'ZAPOPAN', 'Flujo', 20.65378, -103.422921),
  par('171902A', 'Av. Patria – Res. Patria Colomos', 'ZAPOPAN', 'Flujo', 20.705924, -103.413002),
  esp('ESP-101', 'López Mateos y Periférico', 'ZAPOPAN', 20.656, -103.415, 42000),
  esp('ESP-102', 'Vallarta y Chapultepec', 'GUADALAJARA', 20.6745, -103.364, 38000),
  esp('ESP-103', 'Periférico y Av. Patria', 'ZAPOPAN', 20.71, -103.405, 35000),
  esp('ESP-104', 'Av. México y Américas', 'GUADALAJARA', 20.68, -103.372, 40000),
  esp('ESP-105', 'Av. Acueducto', 'ZAPOPAN', 20.705, -103.39, 36000),
  dig('DIG-201', 'Av. Lázaro Cárdenas', 'GUADALAJARA', 20.66, -103.36, 30000),
  dig('DIG-202', 'Av. Guadalupe', 'ZAPOPAN', 20.665, -103.41, 33000),
];

async function main() {
  let creadas = 0;
  for (const p of PIEZAS) {
    const ya = await prisma.inventarios.findFirst({ where: { codigo_unico: p.k }, select: { id: true } });
    if (ya) { console.log(`= ${p.k} ya existe (#${ya.id})`); continue; }
    const inv = await prisma.inventarios.create({
      data: {
        codigo_unico: p.k,
        ubicacion: p.u,
        tipo_de_cara: p.flujo,
        cara: p.k.endsWith('B') ? 'B' : 'A',
        mueble: p.mueble,
        tipo_de_mueble: p.mueble,
        latitud: p.lat,
        longitud: p.lng,
        plaza: 'GUADALAJARA',
        estado: 'Jalisco',
        municipio: p.mun,
        tradicional_digital: p.td,
        nivel_socioeconomico: p.nse,
        ancho: p.ancho,
        alto: p.alto,
        total_espacios: p.espacios,
        estatus: 'Disponible',
        codigo: p.k,
        orientacion: 'Vista frontal',
        tarifa_piso: Math.round(p.tar * 0.6),
        tarifa_publica: p.tar,
      },
    });
    for (let n = 1; n <= p.espacios; n++) {
      await prisma.espacio_inventario.create({ data: { inventario_id: inv.id, numero_espacio: n } });
    }
    creadas++;
    console.log(`+ ${p.k} (#${inv.id}) ${p.mueble} · ${p.mun}`);
  }
  console.log(`\n${creadas} piezas nuevas.`);
}

main().finally(() => prisma.$disconnect());
