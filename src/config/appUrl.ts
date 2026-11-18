/**
 * URL pública del front para los links de correos y tareas. Se toma el primer
 * valor de FRONTEND_URL (la misma variable que alimenta CORS). Sin variable,
 * los links apuntan a localhost: nunca a una instancia real del sistema.
 */
export const APP_URL = (process.env.FRONTEND_URL?.split(',')[0]?.trim() || 'http://localhost:5173').replace(/\/+$/, '');
