import { Server as SocketServer } from 'socket.io';
import { Server as HttpServer } from 'http';
import { canonicalizarTipoTarea } from '../constants/notificaciones';

let io: SocketServer | null = null;

// Parse FRONTEND_URL: puede ser un solo URL o múltiples separados por coma
const getAllowedOrigins = (): string[] => {
  const defaultOrigins = [
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:5175',
    'http://localhost:5176',
    'http://localhost:5177',
    'http://localhost:3000',
    'https://front-qeb.vercel.app',
    'https://front-qeb-pi.vercel.app',
    'https://front-16yzokren-qeb.vercel.app',
    'https://app.qeb.mx',
    'https://jos.qeb.mx',
    'https://pruebas.qeb.mx',
  ];

  const envUrl = process.env.FRONTEND_URL;
  if (!envUrl) {
    return defaultOrigins;
  }
  // Si contiene comas, separar en array
  if (envUrl.includes(',')) {
    const envOrigins = envUrl.split(',').map(url => url.trim());
    return [...new Set([...defaultOrigins, ...envOrigins])];
  }
  return [...new Set([...defaultOrigins, envUrl])];
};

export function initializeSocket(httpServer: HttpServer): SocketServer {
  const allowedOrigins = getAllowedOrigins();
  console.log('[Socket] Orígenes permitidos:', allowedOrigins);

  io = new SocketServer(httpServer, {
    cors: {
      origin: allowedOrigins,
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });

  io.on('connection', (socket) => {
    console.log(`[Socket] Cliente conectado: ${socket.id}`);

    // Unirse a un room específico de campaña
    socket.on('join-campana', (campanaId: number) => {
      socket.join(`campana-${campanaId}`);
      console.log(`[Socket] ${socket.id} se unió a campana-${campanaId}`);
    });

    // Salir del room de campaña
    socket.on('leave-campana', (campanaId: number) => {
      socket.leave(`campana-${campanaId}`);
      console.log(`[Socket] ${socket.id} salió de campana-${campanaId}`);
    });

    // Unirse a un room específico de propuesta
    socket.on('join-propuesta', (propuestaId: number) => {
      socket.join(`propuesta-${propuestaId}`);
      console.log(`[Socket] ${socket.id} se unió a propuesta-${propuestaId}`);
    });

    // Vista pública del cliente (switch de disponibilidad): room por TOKEN, no por
    // id, para que el cliente no reciba eventos internos de la propuesta.
    socket.on('join-disponibilidad', (token: string) => {
      if (typeof token === 'string' && /^[a-f0-9]{16,64}$/i.test(token)) socket.join(`disp-${token}`);
    });
    socket.on('leave-disponibilidad', (token: string) => {
      if (typeof token === 'string') socket.leave(`disp-${token}`);
    });

    // Salir del room de propuesta
    socket.on('leave-propuesta', (propuestaId: number) => {
      socket.leave(`propuesta-${propuestaId}`);
      console.log(`[Socket] ${socket.id} salió de propuesta-${propuestaId}`);
    });

    // Unirse a rooms específicos de cada módulo
    socket.on('join-solicitudes', () => {
      socket.join('solicitudes');
      console.log(`[Socket] ${socket.id} se unió a solicitudes`);
    });

    socket.on('leave-solicitudes', () => {
      socket.leave('solicitudes');
      console.log(`[Socket] ${socket.id} salió de solicitudes`);
    });

    // Unirse al room de una solicitud específica
    socket.on('join-solicitud', (solicitudId: number) => {
      socket.join(`solicitud-${solicitudId}`);
      console.log(`[Socket] ${socket.id} se unió a solicitud-${solicitudId}`);
    });

    // Salir del room de solicitud específica
    socket.on('leave-solicitud', (solicitudId: number) => {
      socket.leave(`solicitud-${solicitudId}`);
      console.log(`[Socket] ${socket.id} salió de solicitud-${solicitudId}`);
    });

    socket.on('join-propuestas', () => {
      socket.join('propuestas');
      console.log(`[Socket] ${socket.id} se unió a propuestas`);
    });

    socket.on('leave-propuestas', () => {
      socket.leave('propuestas');
      console.log(`[Socket] ${socket.id} salió de propuestas`);
    });

    socket.on('join-campanas', () => {
      socket.join('campanas');
      console.log(`[Socket] ${socket.id} se unió a campanas`);
    });

    socket.on('leave-campanas', () => {
      socket.leave('campanas');
      console.log(`[Socket] ${socket.id} salió de campanas`);
    });

    socket.on('join-clientes', () => {
      socket.join('clientes');
      console.log(`[Socket] ${socket.id} se unió a clientes`);
    });

    socket.on('leave-clientes', () => {
      socket.leave('clientes');
      console.log(`[Socket] ${socket.id} salió de clientes`);
    });

    socket.on('join-proveedores', () => {
      socket.join('proveedores');
      console.log(`[Socket] ${socket.id} se unió a proveedores`);
    });

    socket.on('leave-proveedores', () => {
      socket.leave('proveedores');
      console.log(`[Socket] ${socket.id} salió de proveedores`);
    });

    socket.on('join-dashboard', () => {
      socket.join('dashboard');
      console.log(`[Socket] ${socket.id} se unió a dashboard`);
    });

    socket.on('leave-dashboard', () => {
      socket.leave('dashboard');
      console.log(`[Socket] ${socket.id} salió de dashboard`);
    });

    socket.on('join-inventario', () => {
      socket.join('inventario');
      console.log(`[Socket] ${socket.id} se unió a inventario`);
    });

    socket.on('leave-inventario', () => {
      socket.leave('inventario');
      console.log(`[Socket] ${socket.id} salió de inventario`);
    });

    socket.on('join-chatbot-admin', () => {
      socket.join('chatbot-admin');
      console.log(`[Socket] ${socket.id} se unió a chatbot-admin`);
    });

    socket.on('leave-chatbot-admin', () => {
      socket.leave('chatbot-admin');
      console.log(`[Socket] ${socket.id} salió de chatbot-admin`);
    });

    // Tickets historial rooms
    socket.on('join-tickets-historial', () => {
      socket.join('tickets-historial');
      console.log(`[Socket] ${socket.id} se unió a tickets-historial`);
    });

    socket.on('leave-tickets-historial', () => {
      socket.leave('tickets-historial');
      console.log(`[Socket] ${socket.id} salió de tickets-historial`);
    });

    socket.on('join-ticket', (ticketId: number) => {
      socket.join(`ticket-${ticketId}`);
      console.log(`[Socket] ${socket.id} se unió a ticket-${ticketId}`);
    });

    socket.on('leave-ticket', (ticketId: number) => {
      socket.leave(`ticket-${ticketId}`);
      console.log(`[Socket] ${socket.id} salió de ticket-${ticketId}`);
    });

    // User notification rooms (per-user, for unread indicators)
    socket.on('join-user-notifications', (userId: number) => {
      socket.join(`user-notifications-${userId}`);
      console.log(`[Socket] ${socket.id} se unió a user-notifications-${userId}`);
    });

    socket.on('leave-user-notifications', (userId: number) => {
      socket.leave(`user-notifications-${userId}`);
      console.log(`[Socket] ${socket.id} salió de user-notifications-${userId}`);
    });

    // Ticket chat de soporte rooms
    socket.on('join-ticket-chat', (ticketId: number) => {
      socket.join(`ticket-chat-${ticketId}`);
      console.log(`[Socket] ${socket.id} se unió a ticket-chat-${ticketId}`);
    });

    socket.on('leave-ticket-chat', (ticketId: number) => {
      socket.leave(`ticket-chat-${ticketId}`);
      console.log(`[Socket] ${socket.id} salió de ticket-chat-${ticketId}`);
    });

    socket.on('join-historial', () => {
      socket.join('historial');
      console.log(`[Socket] ${socket.id} se unió a historial`);
    });

    socket.on('leave-historial', () => {
      socket.leave('historial');
      console.log(`[Socket] ${socket.id} salió de historial`);
    });

    socket.on('disconnect', () => {
      console.log(`[Socket] Cliente desconectado: ${socket.id}`);
    });
  });

  return io;
}

export function getIO(): SocketServer {
  if (!io) {
    throw new Error('Socket.io no ha sido inicializado');
  }
  return io;
}

// Eventos que se pueden emitir
export const SOCKET_EVENTS = {
  // Switch de disponibilidad (vista del cliente + panel de la propuesta)
  DISPONIBILIDAD_ACTUALIZADA: 'disponibilidad:actualizada',
  PROPUESTA_CHAT_NUEVO: 'propuesta:chat:nuevo',

  // Tareas
  TAREA_CREADA: 'tarea:creada',
  TAREA_ACTUALIZADA: 'tarea:actualizada',
  TAREA_ELIMINADA: 'tarea:eliminada',

  // Notificaciones
  NOTIFICACION_NUEVA: 'notificacion:nueva',
  NOTIFICACION_LEIDA: 'notificacion:leida',

  // Artes
  ARTE_SUBIDO: 'arte:subido',
  ARTE_APROBADO: 'arte:aprobado',
  ARTE_RECHAZADO: 'arte:rechazado',
  ARTE_ESTATUS_OPERACIONES_ACTUALIZADO: 'arte:estatus-operaciones:actualizado',

  // Inventario
  INVENTARIO_ACTUALIZADO: 'inventario:actualizado',
  INVENTARIO_CREADO: 'inventario:creado',
  INVENTARIO_ELIMINADO: 'inventario:eliminado',
  // Real-time: cuando alguien reserva/libera un espacio, los demás
  // usuarios con buscadores de inventario abiertos ven el cambio en vivo.
  INVENTARIO_OCUPADO: 'inventario:ocupado',
  INVENTARIO_LIBERADO: 'inventario:liberado',

  // Reservas y Propuestas
  RESERVA_CREADA: 'reserva:creada',
  RESERVA_ELIMINADA: 'reserva:eliminada',
  RESERVA_PROGRESO: 'reserva:progreso',
  PROPUESTA_ACTUALIZADA: 'propuesta:actualizada',
  PROPUESTA_CREADA: 'propuesta:creada',
  PROPUESTA_ELIMINADA: 'propuesta:eliminada',
  PROPUESTA_STATUS_CHANGED: 'propuesta:status:changed',

  // Autorizaciones
  AUTORIZACION_APROBADA: 'autorizacion:aprobada',
  AUTORIZACION_RECHAZADA: 'autorizacion:rechazada',

  // Equipos
  EQUIPO_MIEMBROS_ACTUALIZADO: 'equipo:miembros:actualizado',

  // Solicitudes
  SOLICITUD_CREADA: 'solicitud:creada',
  SOLICITUD_ACTUALIZADA: 'solicitud:actualizada',
  SOLICITUD_ELIMINADA: 'solicitud:eliminada',
  SOLICITUD_STATUS_CHANGED: 'solicitud:status:changed',

  // Campañas
  CAMPANA_CREADA: 'campana:creada',
  CAMPANA_ACTUALIZADA: 'campana:actualizada',
  CAMPANA_ELIMINADA: 'campana:eliminada',
  CAMPANA_STATUS_CHANGED: 'campana:status:changed',
  CAMPANA_COMENTARIO_CREADO: 'campana:comentario:creado',
  CAMPANA_APS_POSTED: 'campana:aps:posted',

  // Clientes
  CLIENTE_CREADO: 'cliente:creado',
  CLIENTE_ACTUALIZADO: 'cliente:actualizado',
  CLIENTE_ELIMINADO: 'cliente:eliminado',

  // Proveedores
  PROVEEDOR_CREADO: 'proveedor:creado',
  PROVEEDOR_ACTUALIZADO: 'proveedor:actualizado',
  PROVEEDOR_ELIMINADO: 'proveedor:eliminado',

  // Dashboard
  DASHBOARD_UPDATED: 'dashboard:updated',
  DASHBOARD_STATS_CHANGED: 'dashboard:stats:changed',

  // General
  DATOS_ACTUALIZADOS: 'datos:actualizados',

  // Chatbot
  CHATBOT_LOG_NUEVO: 'chatbot:log:nuevo',

  // Tickets Historial
  TICKET_MENSAJE_NUEVO: 'ticket:mensaje:nuevo',
  TICKET_STATUS_CHANGED: 'ticket:status:changed',
  TICKET_CHAT_NUEVO: 'ticket:chat:nuevo',

  // Historial de Acciones
  HISTORIAL_NUEVA: 'historial:nueva',
};

// Helper para emitir a una campaña específica
export function emitToCampana(campanaId: number, event: string, data: unknown): void {
  if (io) {
    io.to(`campana-${campanaId}`).emit(event, data);
    console.log(`[Socket] Emitido ${event} a campana-${campanaId}`);
  }
}

// Helper para emitir a todos los clientes
export function emitToAll(event: string, data: unknown): void {
  if (io) {
    io.emit(event, data);
    console.log(`[Socket] Emitido ${event} a todos`);
  }
}

/**
 * Emite el popup/refresh para una fila de `tareas` recién creada. Lo llama el
 * middleware de Prisma en `tareas.create`, así cualquier notificación o tarea
 * (actual o futura) avisa a sus destinatarios sin tocar cada controlador.
 *
 * - Emite UN evento por fila, con su propio `tarea_id`, de modo que al hacer
 *   clic en el toast se abra exactamente esa notificación/tarea.
 * - 'Notificación': destinatario = id_responsable (en estas filas id_asignado
 *   es el AUTOR, por eso no se incluye). categoria = la de la fila.
 * - Tareas reales: destinatarios = id_responsable + id_asignado.
 * - 'Recordatorio' se omite: emite su propio evento (con fecha_entrega) desde su
 *   servicio. El frontend solo muestra popup si el usuario está en destinatarios.
 */
export function emitTareaCreadaPopup(tarea: {
  id: number;
  tipo?: string | null;
  categoria?: string | null;
  titulo?: string | null;
  descripcion?: string | null;
  id_responsable?: number | null;
  id_asignado?: string | null;
}, extraDestinatarios?: number[]): void {
  if (!io) return;
  const tipo = tarea.tipo || '';
  if (!tipo || tipo === 'Recordatorio') return;

  const esNotif = tipo === 'Notificación';
  // Tipos donde id_responsable es el CREADOR (no un destinatario): autorización
  // (originador) y tareas de diseño asignadas (Revisión de artes / Corrección,
  // creadas desde gestor de artes con id_responsable = quien la crea). En estos
  // el destinatario real es id_asignado, así que NO se notifica al responsable.
  const tipoNorm = tipo.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const creadorEsResponsable =
    tipoNorm.startsWith('autorizacion') ||
    tipoNorm.startsWith('revision de artes') ||
    tipoNorm.startsWith('correccion') ||
    tipoNorm.startsWith('facturacion odc');
  const destinatarios = new Set<number>();
  if (tarea.id_responsable && !creadorEsResponsable) destinatarios.add(tarea.id_responsable);
  if (!esNotif && tarea.id_asignado) {
    for (const s of String(tarea.id_asignado).split(',')) {
      const n = parseInt(s.trim(), 10);
      if (!isNaN(n)) destinatarios.add(n);
    }
  }
  // Supervisores que también deben ver el popup (p.ej. Coordinador de Diseño
  // recibe lo de sus Diseñadores), calculados por el middleware.
  if (extraDestinatarios) {
    for (const id of extraDestinatarios) destinatarios.add(id);
  }
  if (destinatarios.size === 0) return;

  emitToAll(SOCKET_EVENTS.NOTIFICACION_NUEVA, {
    tipo,
    clase: esNotif ? 'notificacion' : 'tarea',
    categoria: esNotif ? (tarea.categoria || 'general') : undefined,
    // Clave canónica para que el front haga match con el catálogo de toggles.
    clave: esNotif ? undefined : canonicalizarTipoTarea(tipo),
    titulo: tarea.titulo || tipo,
    descripcion: tarea.descripcion || undefined,
    tarea_id: tarea.id,
    destinatarios: Array.from(destinatarios),
  });
}

// Helper para emitir a la vista pública de disponibilidad (room por token)
export function emitToDisponibilidad(token: string, event: string, data: unknown): void {
  if (io) io.to(`disp-${token}`).emit(event, data);
}

// Helper para emitir a una propuesta específica
export function emitToPropuesta(propuestaId: number, event: string, data: unknown): void {
  if (io) {
    io.to(`propuesta-${propuestaId}`).emit(event, data);
    console.log(`[Socket] Emitido ${event} a propuesta-${propuestaId}`);
  }
}

// Helper para emitir a todos los que están en el módulo de solicitudes
export function emitToSolicitudes(event: string, data: unknown): void {
  if (io) {
    io.to('solicitudes').emit(event, data);
    console.log(`[Socket] Emitido ${event} a solicitudes`);
  }
}

// Helper para emitir a una solicitud específica
export function emitToSolicitud(solicitudId: number, event: string, data: unknown): void {
  if (io) {
    io.to(`solicitud-${solicitudId}`).emit(event, data);
    console.log(`[Socket] Emitido ${event} a solicitud-${solicitudId}`);
  }
}

// Helper para emitir a todos los que están en el módulo de propuestas
export function emitToPropuestas(event: string, data: unknown): void {
  if (io) {
    io.to('propuestas').emit(event, data);
    console.log(`[Socket] Emitido ${event} a propuestas`);
  }
}

// Helper para emitir a todos los que están en el módulo de campañas
export function emitToCampanas(event: string, data: unknown): void {
  if (io) {
    io.to('campanas').emit(event, data);
    console.log(`[Socket] Emitido ${event} a campanas`);
  }
}

// Helper para emitir a todos los que están en el módulo de clientes
export function emitToClientes(event: string, data: unknown): void {
  if (io) {
    io.to('clientes').emit(event, data);
    console.log(`[Socket] Emitido ${event} a clientes`);
  }
}

// Helper para emitir a todos los que están en el módulo de proveedores
export function emitToProveedores(event: string, data: unknown): void {
  if (io) {
    io.to('proveedores').emit(event, data);
    console.log(`[Socket] Emitido ${event} a proveedores`);
  }
}

// Helper para emitir a todos los que están en el dashboard
export function emitToDashboard(event: string, data: unknown): void {
  if (io) {
    io.to('dashboard').emit(event, data);
    console.log(`[Socket] Emitido ${event} a dashboard`);
  }
}

// Helper para emitir a todos los que están en el módulo de inventario
export function emitToInventario(event: string, data: unknown): void {
  if (io) {
    io.to('inventario').emit(event, data);
    console.log(`[Socket] Emitido ${event} a inventario`);
  }
}

// Helper para emitir al room de historial de acciones
export function emitToHistorial(event: string, data: unknown): void {
  if (io) {
    io.to('historial').emit(event, data);
    console.log(`[Socket] Emitido ${event} a historial`);
  }
}

// Helper para emitir a los admins del historial de chatbot
export function emitToChatbotAdmin(data: unknown): void {
  if (io) {
    io.to('chatbot-admin').emit(SOCKET_EVENTS.CHATBOT_LOG_NUEVO, data);
    console.log(`[Socket] Emitido chatbot:log:nuevo a chatbot-admin`);
  }
}
