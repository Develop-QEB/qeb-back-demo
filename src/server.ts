import 'dotenv/config';
import { createServer } from 'http';
import app from './app';
import prisma from './utils/prisma';
import { initializeSocket } from './config/socket';
import { AUTORIZACIONES_DIRECCION_HABILITADAS } from './config/demo';
import { enviarResumenAutorizacionesPendientes, depurarTareasAutorizacionResueltas } from './services/autorizacion.service';
import { detectarYLimpiarZombis } from './services/zombi-monitor.service';
import { enviarRecordatoriosPendientes, enviarRecordatoriosActividadComercial } from './services/recordatorios.service';
import { finalizarCampanasPorIniciarVencidas, inicializarCampanasPorIniciarActivas } from './services/campania-status.service';
import { liberarReservasPropuestasVencidas } from './services/liberacion-reservas.service';
import { ejecutarMonitorConflictos } from './services/conflictos-ocupacion.service';
import { procesarVigenciasBloqueo } from './services/vigencia-bloqueo.service';
import { chatbotController } from './controllers/chatbot.controller';

if (process.env.NODE_ENV !== 'production') {
  console.warn(`[Config] NODE_ENV=${process.env.NODE_ENV || 'undefined'}; forcing production mode`);
  process.env.NODE_ENV = 'production';
} 
 
const PORT = process.env.PORT || 3000;

// Crear servidor HTTP para Socket.io
const httpServer = createServer(app);

/**
 * Programa una ejecución diaria a una hora fija en zona horaria America/Mexico_City.
 * Tras ejecutar, se reagenda para el día siguiente a la misma hora.
 */
function programarDiario(hora: number, etiqueta: string, callback: () => Promise<void>): void {
  const scheduleNext = () => {
    const ahora = new Date();
    const ahoraMx = new Date(ahora.toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
    const objetivoMx = new Date(ahoraMx);
    objetivoMx.setHours(hora, 0, 0, 0);
    if (objetivoMx.getTime() <= ahoraMx.getTime()) {
      objetivoMx.setDate(objetivoMx.getDate() + 1);
    }
    const msRestantes = objetivoMx.getTime() - ahoraMx.getTime();
    console.log(`[CRON] ${etiqueta} programado en ${Math.round(msRestantes / 60000)} min (próxima ejecución ${objetivoMx.toISOString()} CDMX)`);
    setTimeout(async () => {
      try {
        await callback();
      } catch (err) {
        console.error(`[CRON] Error en ${etiqueta}:`, err);
      }
      scheduleNext();
    }, msRestantes);
  };
  scheduleNext();
}

const MAX_RETRIES = 10;
const BASE_DELAY_MS = 2000;

async function connectWithRetry(): Promise<void> {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      await prisma.$connect();
      console.log('[DB] Connected successfully');
      return;
    } catch (error) {
      const msg = (error as Error).message?.split('\n')[0] || 'Unknown error';
      console.error(`[DB] Attempt ${attempt}/${MAX_RETRIES} failed: ${msg}`);
      if (attempt === MAX_RETRIES) {
        throw error;
      }
      // Exponential backoff: 2s, 4s, 6s, 8s... capped at 15s
      const delay = Math.min(BASE_DELAY_MS * attempt, 15000);
      console.log(`[DB] Retrying in ${delay / 1000}s...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

async function main() {
  // Inicializar Socket.io
  initializeSocket(httpServer);
  console.log('[Socket] WebSocket server inicializado');

  // Arrancar servidor HTTP PRIMERO para pasar health checks
  httpServer.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
  });

  // Conectar a DB en background (no bloquea el health check)
  try {
    await connectWithRetry();

    // DISABLE_STARTUP_CRONS=true → para correr el back local contra una BD
    // distinta a la habitual (ej. prod, para reproducir un bug) SIN que los
    // crones de arranque ni los programados muten la BD.
    if (process.env.DISABLE_STARTUP_CRONS === 'true') {
      console.log('[CRON] DISABLE_STARTUP_CRONS=true — todos los crones desactivados.');
    } else {
      // CRON Limpieza de reservas DESACTIVADO: el flujo soft-deleteaba reservas
      // Reservado/Bonificado sin generar historial. Si se reactiva, hacerlo a través
      // de un endpoint con auditoría, no como tarea automática.
      // Procesar tickets pendientes sin respuesta de soporte
      chatbotController.processarTicketsPendientes().catch(err => {
        console.error('[AutoTicket] Error en procesamiento inicial:', err);
      });

      // Demo: sin autorizaciones de Dirección no corren la depuración de tareas
      // ni el resumen de pendientes por correo a directores.
      if (AUTORIZACIONES_DIRECCION_HABILITADAS) {
        // Depurar tareas de autorización resueltas al arrancar
        depurarTareasAutorizacionResueltas().catch((err: unknown) => {
          console.error('[DepurarAutorizaciones] Error en depuración inicial:', err);
        });

        // Programar resumen diario de autorizaciones pendientes a directores (9am y 4pm CDMX)
        programarDiario(9, 'ResumenAutorizaciones 09:00', enviarResumenAutorizacionesPendientes);
        programarDiario(16, 'ResumenAutorizaciones 16:00', enviarResumenAutorizacionesPendientes);
      }

      // Detectar y limpiar reservas zombi cada día (3am CDMX, hora valle).
      // Soft-deletea las que NO tienen APS y loguea las que SÍ para revisión manual
      // (no se borran automáticamente porque su APS ya está en SAP como documento).
      programarDiario(3, 'ZombiMonitor 03:00', async () => { await detectarYLimpiarZombis(); });

      // Depurar tareas de autorización + reparar huérfanos (caras pendientes
      // sin tarea visible para DG/DCM). 4am CDMX, antes de que el equipo abra.
      if (AUTORIZACIONES_DIRECCION_HABILITADAS) {
        programarDiario(4, 'DepurarAutorizaciones 04:00', async () => { await depurarTareasAutorizacionResueltas(); });
      }

      // Recordatorios de historial (Acciones Manuales con fecha programada).
      // Cada dia a las 8am CDMX revisa entradas listas para notificar segun
      // fecha_entrega - recordar_dias_antes y crea tareas de tipo "Recordatorio".
      // Akary 2026-11-17: tambien dispara recordatorios de Actividad Comercial
      // (tareas tipo='Actividad Comercial' con activar_recordatorio en el JSON
      // contenido). Son 2 flujos independientes: si uno truena, el otro sigue.
      programarDiario(8, 'Recordatorios 08:00', async () => {
        try { await enviarRecordatoriosPendientes(); }
        catch (err) { console.error('[Recordatorios] Error en enviarRecordatoriosPendientes:', err); }
        try { await enviarRecordatoriosActividadComercial(); }
        catch (err) { console.error('[RecordatoriosAC] Error en enviarRecordatoriosActividadComercial:', err); }
      });
      // Tambien dispara al arrancar para procesar pendientes acumulados (idempotente).
      enviarRecordatoriosPendientes().catch((err: unknown) => {
        console.error('[Recordatorios] Error en ejecucion inicial:', err);
      });
      enviarRecordatoriosActividadComercial().catch((err: unknown) => {
        console.error('[RecordatoriosAC] Error en ejecucion inicial:', err);
      });

      // A medianoche CDMX: ciclo de vida automatico del status de campaña alineado
      // a sus fechas: "Por iniciar" (futura) -> "Inicializada" (activa) ->
      // "finalizada" (pasada). Solo toca esos estatus automaticos; nunca los
      // manuales (Cancelada/Rechazada/Pausada/inactiva/En Operacion, etc.).
      // Se corre finalizar y luego inicializar (rangos de fecha disjuntos).
      programarDiario(0, 'CicloStatusCampanas 00:00', async () => {
        await finalizarCampanasPorIniciarVencidas();
        await inicializarCampanasPorIniciarActivas();
      });
      // Tambien corre al arrancar para alinear las ya vencidas/activas (idempotente).
      finalizarCampanasPorIniciarVencidas()
        .then(() => inicializarCampanasPorIniciarActivas())
        .catch((err: unknown) => {
          console.error('[CicloStatusCampanas] Error en ejecucion inicial:', err);
        });

      // Monitor de conflictos de ocupacion sobre las catorcenas vigentes.
      // Corre CADA HORA: la deteccion es una query agregada (~2s sobre el
      // inventario completo). Solo cuenta reservas FIRMES; notifica SOLO lo
      // nuevo (estado en `conflictos_ocupacion`) en un digest por persona, y
      // auto-limpia duplicados y choques (en choques conserva la venta mas
      // antigua). `monitorEnCurso` evita corridas encimadas.
      {
        let monitorEnCurso = false;
        const MONITOR_INTERVALO_MS = 60 * 60 * 1000; // 1 hora
        setInterval(() => {
          if (monitorEnCurso) {
            console.warn('[MonitorConflictos] corrida anterior sigue activa; se salta esta.');
            return;
          }
          monitorEnCurso = true;
          ejecutarMonitorConflictos()
            .then(r => console.log(`[MonitorConflictos] detectados=${r.detectados} nuevos=${r.nuevos} (choque=${r.nuevosChoque} dup=${r.nuevosDuplicado}) resueltos=${r.resueltos} avisados=${r.notificados}`))
            .catch((err: unknown) => console.error('[MonitorConflictos] Error en corrida horaria:', err))
            .finally(() => { monitorEnCurso = false; });
        }, MONITOR_INTERVALO_MS);
      }
      // Al arrancar corre SIN notificar (y sin limpiar): siembra el estado con
      // lo que ya existe para que el primer aviso real sea de lo nuevo.
      ejecutarMonitorConflictos({ notificar: false })
        .then(r => console.log(`[MonitorConflictos] siembra inicial: ${r.detectados} conflictos registrados sin notificar`))
        .catch((err: unknown) => {
          console.error('[MonitorConflictos] Error en ejecucion inicial:', err);
        });

      // Liberacion de reservas por Criterio 1 (30 dias). Cada dia a las 2am CDMX
      // (hora valle) libera las reservas de inventario de las propuestas creadas
      // hace >=30 dias que NO se mandaron a ventas/campañas y cuyo inventario aun
      // no cae en las 2 catorcenas inmediatas siguientes. Las pasa a 'Liberada'
      // (no las cancela ni borra). Idempotente + con historial.
      programarDiario(2, 'LiberacionReservas 02:00', async () => { await liberarReservasPropuestasVencidas(); });
      // Tambien corre al arrancar para procesar las ya vencidas (idempotente).
      liberarReservasPropuestasVencidas().catch((err: unknown) => {
        console.error('[LiberacionReservas] Error en ejecucion inicial:', err);
      });

      // Vigencia de bloqueos de inventario (No Disponible / Inhabilitado). Cada
      // dia a las 00:00 CDMX: aplica los bloqueos programados cuya fecha de
      // inicio ya llego y crea la tarea 'Vigencia Bloqueo Inventario' a quien
      // bloqueo cuando se cumple la fecha fin (desde la tarea se rehabilita).
      // Idempotente (bloqueo_aviso_at) + corrida inicial al arrancar.
      programarDiario(0, 'VigenciaBloqueos 00:00', async () => { await procesarVigenciasBloqueo(); });
      procesarVigenciasBloqueo().catch((err: unknown) => {
        console.error('[VigenciaBloqueos] Error en ejecucion inicial:', err);
      });

      // Monitor de conflictos de ocupacion sobre las catorcenas vigentes.
      // Corre CADA HORA: la deteccion es una sola query agregada (~2s sobre el
      // inventario completo), asi que el costo es despreciable, y el peor caso
      // de enterarse de un choque baja de 24h a 1h. Correr mas seguido NO
      // genera mas notificaciones: el estado en `conflictos_ocupacion` hace que
      // solo se avise lo NUEVO, en un solo digest por persona.
      // `guardado` evita corridas encimadas si una se alarga o la BD se pone lenta.
      {
        let monitorEnCurso = false;
        const MONITOR_INTERVALO_MS = 60 * 60 * 1000; // 1 hora
        setInterval(() => {
          if (monitorEnCurso) {
            console.warn('[MonitorConflictos] corrida anterior sigue activa; se salta esta.');
            return;
          }
          monitorEnCurso = true;
          // autoLimpiar:false — decisión 2026-09-02: el monitor solo detecta y
          // notifica; la limpieza de duplicados se hace únicamente con el botón
          // de la auditoría (con revisión humana de qué se libera).
          ejecutarMonitorConflictos({ autoLimpiar: false })
            .then(r => console.log(`[MonitorConflictos] detectados=${r.detectados} nuevos=${r.nuevos} (choque=${r.nuevosChoque} dup=${r.nuevosDuplicado}) resueltos=${r.resueltos} avisados=${r.notificados}`))
            .catch((err: unknown) => console.error('[MonitorConflictos] Error en corrida horaria:', err))
            .finally(() => { monitorEnCurso = false; });
        }, MONITOR_INTERVALO_MS);
      }
      // Al arrancar corre SIN notificar: siembra el estado con lo que ya existe
      // para que el primer aviso real sea solo de lo que aparezca despues.
      ejecutarMonitorConflictos({ notificar: false })
        .then(r => console.log(`[MonitorConflictos] siembra inicial: ${r.detectados} conflictos registrados sin notificar`))
        .catch((err: unknown) => {
          console.error('[MonitorConflictos] Error en ejecucion inicial:', err);
        });
    }
  } catch (error) {
    console.error('[DB] Could not connect to database after all retries:', error);
    console.log('[DB] Server running without DB — requests will retry on demand.');
  }
}

// Graceful shutdown: disconnect DB immediately, then close HTTP
async function gracefulShutdown(signal: string) {
  console.log(`[Shutdown] ${signal} received, closing gracefully...`);
  // 1. Disconnect Prisma FIRST to release DB connections immediately
  try {
    await prisma.$disconnect();
    console.log('[Shutdown] Prisma disconnected');
  } catch (err) {
    console.error('[Shutdown] Error disconnecting Prisma:', err);
  }
  // 2. Close HTTP server
  httpServer.close(() => {
    console.log('[Shutdown] HTTP server closed');
  });
  // 3. Force exit after 3s if still hanging
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

process.on('unhandledRejection', (reason, promise) => {
  console.error('[FATAL] Unhandled Promise Rejection:', reason);
  console.error('[FATAL] Promise:', promise);
});

process.on('uncaughtException', (error) => {
  console.error('[FATAL] Uncaught Exception:', error);
  // Dar tiempo para loguear y luego salir con código de error
  setTimeout(() => process.exit(1), 1000);
});

main();
