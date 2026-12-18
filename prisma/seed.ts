import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcrypt';

const prisma = new PrismaClient();

// Password unico para todos los usuarios del demo: demo1234
const DEMO_PASSWORD = 'demo1234';

const DEMO_USERS = [
  {
    nombre: 'Admin Demo',
    correo_electronico: 'admin@qeb-demo.mx',
    area: 'Sistemas',
    puesto: 'Administrador',
    user_role: 'DEV',
  },
  {
    nombre: 'Director General Demo',
    correo_electronico: 'director@qeb-demo.mx',
    area: 'Direccion',
    puesto: 'Director General',
    user_role: 'Director General',
  },
  {
    nombre: 'Gerente Comercial Demo',
    correo_electronico: 'gerente@qeb-demo.mx',
    area: 'Comercial',
    puesto: 'Gerente Comercial',
    user_role: 'Gerente Comercial',
  },
  {
    nombre: 'Asesor Comercial Demo',
    correo_electronico: 'asesor@qeb-demo.mx',
    area: 'Comercial',
    puesto: 'Asesor Comercial',
    user_role: 'Asesor Comercial',
  },
  // Jos 2026-12-18 (Asana 1221569063086516): sin usuarios de Diseño el back no
  // crea la tarea de Revisión de artes (pruebas de color / Revisión Anticipada)
  // y sin Operaciones no se pueden asignar instalación ni testigos en el gestor.
  {
    nombre: 'Coordinación de Diseño Demo',
    correo_electronico: 'coordinacion@qeb-demo.mx',
    area: 'Diseño',
    puesto: 'Coordinador de Diseño',
    user_role: 'Coordinador de Diseño',
  },
  {
    nombre: 'Diseñador Demo',
    correo_electronico: 'diseno@qeb-demo.mx',
    area: 'Diseño',
    puesto: 'Diseñador',
    user_role: 'Diseñadores',
  },
  {
    nombre: 'Operaciones Demo',
    correo_electronico: 'operaciones@qeb-demo.mx',
    area: 'Operaciones',
    puesto: 'Jefe de Operaciones Digital',
    user_role: 'Jefe de Operaciones Digital',
  },
];

async function main() {
  console.log('QEB DEMO - Seed iniciando...');

  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);

  for (const u of DEMO_USERS) {
    const exists = await prisma.usuario.findFirst({
      where: { correo_electronico: u.correo_electronico },
    });
    if (exists) {
      console.log(`  = skip ${u.correo_electronico} (ya existe)`);
      continue;
    }
    await prisma.usuario.create({
      data: { ...u, user_password: hash },
    });
    console.log(`  + created ${u.correo_electronico} [${u.user_role}]`);
  }

  const versionExists = await prisma.version.findFirst();
  if (!versionExists) {
    await prisma.version.create({
      data: { numero: '1.0.0-demo', fecha: new Date() },
    });
    console.log('  + created version 1.0.0-demo');
  }

  const total = await prisma.usuario.count();
  console.log(`\nTotal usuarios: ${total}`);
  console.log(`\nPassword para todos: ${DEMO_PASSWORD}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
